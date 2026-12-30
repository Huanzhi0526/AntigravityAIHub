import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  COLAB_PINNED_RELEASE,
  ColabInstallTransportError,
  ColabManagedInstaller,
  buildColabInstallDisclosure,
  buildColabManagedInstallInventory,
  buildColabUvDryRunArgs,
  buildColabUvStageInstallArgs,
  makeColabRecognitionSummary,
  selectColabInstallStrategy,
  type ColabInstallerTransport,
  type ColabNativeRecognitionReport,
} from "../../src/adapters/colab/index.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeReport(
  status: "not_found" | "not_logged_in" | "readonly_only" | "version_incompatible",
  detectedVersion: string | null,
  accountVerified = false,
): ColabNativeRecognitionReport {
  const checkedAt = "2026-12-30T02:00:00.000Z";
  if (status === "not_found") {
    return {
      recognition: makeColabRecognitionSummary({
        status: "not_found",
        usageTriState: "no_record",
        detectedVersion: null,
        versionCompatibility: "unknown",
        fingerprint: null,
        permissionScope: null,
        platform: "win32",
        evidenceBasedAccepted: false,
        diagnosticReason: "未检测到本机 colab 可执行文件。",
        nextAction: "请准备官方 google-colab-cli 0.8.1。",
        checkedAt,
        commandsExecuted: [],
      }),
      located: {
        found: false,
        locationLabel: "未检测到本机 colab 可执行文件",
        checkedHints: ["PATH", "~/.local/bin/"],
      },
      usage: null,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt: null,
      warnings: [],
    };
  }
  const compat =
    detectedVersion === "0.8.1"
      ? "exact_match"
      : detectedVersion
        ? "incompatible"
        : "unknown";
  return {
    recognition: makeColabRecognitionSummary({
      status,
      usageTriState: status === "readonly_only" ? "present" : "query_failed",
      detectedVersion,
      versionCompatibility: compat,
      fingerprint: {
        binarySha256Prefix: "abcdef012345",
        pathFingerprint: "112233445566",
        source: "path",
        locationLabel: "PATH 中的 colab.exe",
        fileSizeBytes: 4096,
      },
      permissionScope: accountVerified
        ? {
            authProvider: "oauth2",
            maskedAccountAlias: "demo-account",
            accountVerified: true,
            expiresIn: "3600s",
            hasColaboratoryScope: true,
            hasEmailScope: true,
            readOnlyCheckOnly: true,
          }
        : null,
      platform: "win32",
      evidenceBasedAccepted: status === "readonly_only",
      diagnosticReason: `测试状态：${status}`,
      nextAction: "测试下一步",
      checkedAt,
      commandsExecuted: ["version"],
    }),
    located: {
      found: true,
      executablePath: "D:\\IsolatedTestUserCli\\colab.exe",
      locationLabel: "PATH 中的 colab.exe",
      source: "path",
    },
    usage: null,
    whoami: null,
    runtimes: [],
    runtimeListStatus: "unknown",
    sampledAt: status === "readonly_only" ? checkedAt : null,
    warnings: [],
  };
}

describe("R07 (#55) Colab managed installer (google-colab-cli==0.8.1)", () => {
  it("pins official 0.8.1 metadata, SHA-256, dry-run 68 packages, clean-machine NOT_RUN, and safe uv args", () => {
    assert.equal(COLAB_PINNED_RELEASE.packageName, "google-colab-cli");
    assert.equal(COLAB_PINNED_RELEASE.version, "0.8.1");
    assert.equal(
      COLAB_PINNED_RELEASE.wheelSha256,
      "ea7cb8a6a2ec33ac02394dc7be8acd11ca1f31444e1fa529813e8298a1d0b29e",
    );
    assert.equal(COLAB_PINNED_RELEASE.dryRunResolvedPackageCount, 68);
    assert.equal(COLAB_PINNED_RELEASE.cleanMachineInstallEvidence, "NOT_RUN");

    const disclosure = buildColabInstallDisclosure();
    assert.equal(disclosure.resolvedPackageCount, 68);
    assert.equal(disclosure.noPreinstalledPythonRequired, true);
    assert.equal(disclosure.doesNotTouchMainConfig, true);
    assert.equal(disclosure.cleanMachineEvidence, "NOT_RUN");
    assert.ok(disclosure.sourceLabel.includes("0.8.1"));
    assert.ok(disclosure.uninstallInstructions.includes("移除受管安装"));
    assert.equal(detectSensitivePatterns(JSON.stringify(disclosure)).length, 0);

    const dryArgs = buildColabUvDryRunArgs("tmp/lock.txt");
    assert.ok(dryArgs.includes("--dry-run"));
    assert.ok(dryArgs.includes("--require-hashes"));
    assert.ok(dryArgs.includes("--only-binary"));

    const stageArgs = buildColabUvStageInstallArgs("tmp/stage", "tmp/lock.txt");
    assert.ok(stageArgs.includes("--require-hashes"));
    assert.ok(stageArgs.includes("--target"));
  });

  it("auto-skips compatible 0.8.1 CLI and preserves existing login/config without downloading", async () => {
    const tmpDir = createTempDir("ai-hub-r07-skip-");
    const db = new HubDatabase(tmpDir);
    let transportCalls = 0;
    const transport: ColabInstallerTransport = {
      async prepareStagingArtifacts() {
        transportCalls += 1;
        throw new Error("should never be called when skipping compatible 0.8.1");
      },
      async verifyStagedExecutable() {
        transportCalls += 1;
        return { ok: true, detectedVersion: "0.8.1", message: "ok" };
      },
    };

    try {
      const installer = new ColabManagedInstaller({
        db,
        dataDir: tmpDir,
        transport,
        recognizeFn: async () => makeReport("readonly_only", "0.8.1", true),
      });

      const res = await installer.buildColabInstallPlan({
        draft: { hardware: "t4", durationMinutes: "20", highMem: false, prompt: "保留原草稿" },
      });
      assert.equal(res.ok, true);
      assert.equal(res.summary.status, "skipped_existing_compatible");
      assert.equal(res.summary.strategy, "skip_reuse_compatible");
      assert.equal(res.summary.userCliPreserved, true);
      assert.equal(res.summary.existingConfigPreserved, true);
      assert.equal(res.summary.executionUnlocked, false);
      assert.equal(res.restoredDraft?.durationMinutes, "20");
      assert.equal(transportCalls, 0);
      assert.equal(fs.existsSync(installer.getStagingParentDir()), false);
      assert.equal(detectSensitivePatterns(JSON.stringify(res.summary)).length, 0);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks Agent from confirming or removing, and rejects wrong SHA-256 against official pinned hash with rollback", async () => {
    const tmpDir = createTempDir("ai-hub-r07-hash-");
    const db = new HubDatabase(tmpDir);
    const badWheel = Buffer.from("tampered-wheel-bytes");

    const transport: ColabInstallerTransport = {
      async prepareStagingArtifacts(ctx) {
        const fakeExe = path.join(ctx.stagingDir, "colab.exe");
        fs.writeFileSync(fakeExe, "fake-exe", "utf-8");
        return {
          wheelBytes: badWheel,
          dependencyLockVerified: true,
          resolvedPackageCount: 68,
          executablePath: fakeExe,
        };
      },
      async verifyStagedExecutable() {
        return { ok: true, detectedVersion: "0.8.1", message: "ok" };
      },
    };

    try {
      const installer = new ColabManagedInstaller({
        db,
        dataDir: tmpDir,
        transport,
        recognizeFn: async () => makeReport("not_found", null, false),
      });

      const planRes = await installer.buildColabInstallPlan({
        draft: { hardware: "l4", durationMinutes: "30", highMem: true },
      });
      assert.equal(planRes.ok, true);
      assert.equal(planRes.summary.status, "planned");
      const plan = planRes.summary.pendingPlan!;
      assert.ok(plan);

      // Agent MUST be rejected!
      const agentAttempt = await installer.confirmAndInstall({
        callerRole: "agent",
        planId: plan.planId,
        confirmationToken: plan.confirmationToken,
        userConfirmed: true,
      });
      assert.equal(agentAttempt.ok, false);
      assert.equal(agentAttempt.errorCode, "user_confirmation_required");

      // Panel confirm with tampered wheel bytes MUST fail SHA-256 check, rollback, clean staging, and preserve draft!
      const failRes = await installer.confirmAndInstall({
        callerRole: "panel",
        planId: plan.planId,
        confirmationToken: plan.confirmationToken,
        userConfirmed: true,
      });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.errorCode, "hash_mismatch");
      assert.equal(failRes.rollbackPerformed, true);
      assert.equal(failRes.stagingCleaned, true);
      assert.equal(failRes.summary.status, "rolled_back");
      assert.equal(failRes.summary.lastRollbackCleanedStaging, true);
      assert.equal(failRes.summary.executionUnlocked, false);
      assert.equal(failRes.restoredDraft?.hardware, "l4");
      assert.equal(failRes.restoredDraft?.durationMinutes, "30");
      assert.equal(fs.existsSync(installer.getCurrentInstallDir()), false);
      assert.equal(
        fs.existsSync(installer.getStagingParentDir())
          ? fs.readdirSync(installer.getStagingParentDir()).length
          : 0,
        0,
      );
      assert.equal(detectSensitivePatterns(JSON.stringify(failRes)).length, 0);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles incompatible CLI via parallel managed install, SHA-256 commit, post-login recheck restoring draft, and managed-only removal", async () => {
    const tmpDir = createTempDir("ai-hub-r07-parallel-");
    const userCliDir = path.join(tmpDir, "user-existing-cli");
    fs.mkdirSync(userCliDir, { recursive: true });
    const userCliPath = path.join(userCliDir, "colab.exe");
    fs.writeFileSync(userCliPath, "user-existing-0.6.0-binary", "utf-8");

    const db = new HubDatabase(tmpDir);
    const syntheticWheel = Buffer.from("verified-synthetic-colab-0.8.1-wheel");
    const syntheticSha = sha256(syntheticWheel);
    let loggedInAfterUserAction = false;

    const transport: ColabInstallerTransport = {
      async prepareStagingArtifacts(ctx) {
        const fakeExe = path.join(ctx.stagingDir, "Scripts", "colab.exe");
        fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
        fs.writeFileSync(fakeExe, "managed-0.8.1-exe", "utf-8");
        return {
          wheelBytes: syntheticWheel,
          dependencyLockVerified: true,
          resolvedPackageCount: 68,
          executablePath: fakeExe,
        };
      },
      async verifyStagedExecutable() {
        return { ok: true, detectedVersion: "0.8.1", message: "colab version == 0.8.1" };
      },
    };

    try {
      const installer = new ColabManagedInstaller({
        db,
        dataDir: tmpDir,
        transport,
        pinnedRelease: {
          ...COLAB_PINNED_RELEASE,
          wheelSha256: syntheticSha,
        },
        recognizeFn: async (opts) => {
          if (opts?.explicitExecutablePath) {
            return loggedInAfterUserAction
              ? makeReport("readonly_only", "0.8.1", true)
              : makeReport("not_logged_in", "0.8.1", false);
          }
          return makeReport("version_incompatible", "0.6.0", false);
        },
      });

      assert.equal(
        selectColabInstallStrategy(makeReport("version_incompatible", "0.6.0").recognition),
        "install_managed_parallel_keep_user",
      );

      const planRes = await installer.buildColabInstallPlan({
        draft: { hardware: "t4", durationMinutes: "25", highMem: true, prompt: "并行安装后恢复此草稿" },
      });
      assert.equal(planRes.summary.strategy, "install_managed_parallel_keep_user");
      const plan = planRes.summary.pendingPlan!;

      const installRes = await installer.confirmAndInstall({
        callerRole: "panel",
        planId: plan.planId,
        confirmationToken: plan.confirmationToken,
        userConfirmed: true,
      });
      assert.equal(installRes.ok, true);
      assert.equal(installRes.summary.status, "installed_awaiting_login");
      assert.equal(installRes.summary.activeReceipt?.version, "0.8.1");
      assert.equal(installRes.summary.activeReceipt?.wheelSha256Verified, true);
      assert.equal(installRes.summary.activeReceipt?.resolvedPackageCount, 68);
      assert.equal(installRes.summary.activeReceipt?.cleanMachineInstallEvidence, "NOT_RUN");
      assert.equal(installRes.summary.executionUnlocked, false);
      // Original user CLI untouched!
      assert.equal(fs.readFileSync(userCliPath, "utf-8"), "user-existing-0.6.0-binary");

      // Inventory API for R30 (#78)
      const invBefore = buildColabManagedInstallInventory({ db });
      assert.equal(invBefore.hasActiveManagedInstall, true);
      assert.equal(invBefore.activeReceipt?.version, "0.8.1");
      assert.equal(invBefore.touchesMainConfig, false);
      assert.equal(invBefore.cleanMachineInstallEvidence, "NOT_RUN");

      // Simulate user finishing login externally -> auto-recheck restores exact draft with exec still locked!
      loggedInAfterUserAction = true;
      const recheckRes = await installer.recheckAfterLogin();
      assert.equal(recheckRes.ok, true);
      assert.equal(recheckRes.summary.status, "installed_readonly_ready");
      assert.equal(recheckRes.summary.postLoginAccountVerified, true);
      assert.equal(recheckRes.summary.postLoginReturnedToDraft, true);
      assert.equal(recheckRes.summary.executionUnlocked, false);
      assert.equal(recheckRes.restoredDraft?.durationMinutes, "25");
      assert.equal(recheckRes.restoredDraft?.highMem, true);
      assert.equal(recheckRes.restoredDraft?.prompt, "并行安装后恢复此草稿");

      // Agent cannot remove managed install
      const agentRemove = await installer.removeManagedColabInstall({
        callerRole: "agent",
        userConfirmed: true,
      });
      assert.equal(agentRemove.ok, false);
      assert.equal(agentRemove.errorCode, "user_confirmation_required");

      // Panel safe managed-only remove leaves user CLI AND draft completely untouched!
      const removeRes = await installer.removeManagedColabInstall({
        callerRole: "panel",
        userConfirmed: true,
      });
      assert.equal(removeRes.ok, true);
      assert.equal(removeRes.summary.status, "removed");
      assert.equal(fs.existsSync(installer.getCurrentInstallDir()), false);
      assert.equal(fs.readFileSync(userCliPath, "utf-8"), "user-existing-0.6.0-binary");
      assert.equal(removeRes.restoredDraft?.durationMinutes, "25");

      const invAfter = buildColabManagedInstallInventory({ db });
      assert.equal(invAfter.hasActiveManagedInstall, false);
      assert.equal(invAfter.history[0]?.status, "removed");
      assert.equal(detectSensitivePatterns(JSON.stringify(invAfter)).length, 0);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rolls back cleanly on network_error, post_check_failed, and cancel while preserving draft", async () => {
    const tmpDir = createTempDir("ai-hub-r07-rollback-");
    const db = new HubDatabase(tmpDir);
    const wheel = Buffer.from("good-wheel-bytes");
    const wheelSha = sha256(wheel);
    let mode: "network" | "post_check" = "network";

    const transport: ColabInstallerTransport = {
      async prepareStagingArtifacts(ctx) {
        if (mode === "network") {
          fs.writeFileSync(path.join(ctx.stagingDir, "partial.tmp"), "partial", "utf-8");
          throw new ColabInstallTransportError("network_error", "模拟断网中断");
        }
        const exe = path.join(ctx.stagingDir, "colab.exe");
        fs.writeFileSync(exe, "bad-exe", "utf-8");
        return {
          wheelBytes: wheel,
          dependencyLockVerified: true,
          resolvedPackageCount: 68,
          executablePath: exe,
        };
      },
      async verifyStagedExecutable() {
        return { ok: false, detectedVersion: "0.7.9", message: "版本自检不匹配" };
      },
    };

    try {
      const installer = new ColabManagedInstaller({
        db,
        dataDir: tmpDir,
        transport,
        pinnedRelease: { ...COLAB_PINNED_RELEASE, wheelSha256: wheelSha },
        recognizeFn: async () => makeReport("not_found", null, false),
      });

      // 1. Network error rollback
      let plan = (
        await installer.buildColabInstallPlan({
          draft: { hardware: "cpu", durationMinutes: "15", prompt: "保持此草稿" },
        })
      ).summary.pendingPlan!;
      const netRes = await installer.confirmAndInstall({
        callerRole: "panel",
        planId: plan.planId,
        confirmationToken: plan.confirmationToken,
        userConfirmed: true,
      });
      assert.equal(netRes.ok, false);
      assert.equal(netRes.errorCode, "network_error");
      assert.equal(netRes.rollbackPerformed, true);
      assert.equal(netRes.stagingCleaned, true);
      assert.equal(netRes.restoredDraft?.prompt, "保持此草稿");

      // 2. Post-check failure rollback
      mode = "post_check";
      plan = (await installer.buildColabInstallPlan()).summary.pendingPlan!;
      const postRes = await installer.confirmAndInstall({
        callerRole: "panel",
        planId: plan.planId,
        confirmationToken: plan.confirmationToken,
        userConfirmed: true,
      });
      assert.equal(postRes.ok, false);
      assert.equal(postRes.errorCode, "post_check_failed");
      assert.equal(postRes.rollbackPerformed, true);
      assert.equal(postRes.stagingCleaned, true);
      assert.equal(postRes.restoredDraft?.prompt, "保持此草稿");

      // 3. Cancel pending plan preserves draft
      await installer.buildColabInstallPlan();
      const cancelRes = await installer.cancel();
      assert.equal(cancelRes.ok, true);
      assert.equal(cancelRes.summary.status, "rolled_back");
      assert.equal(cancelRes.summary.lastFailureKind, "cancelled");
      assert.equal(cancelRes.restoredDraft?.prompt, "保持此草稿");
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
