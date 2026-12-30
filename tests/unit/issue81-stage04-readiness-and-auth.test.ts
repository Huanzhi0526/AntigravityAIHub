import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ColabManagedInstaller,
  DefaultOfflineSafeFlowSetupTransport,
  FlowManagedSetupManager,
  UnconfiguredColabInstallerTransport,
} from "../../src/adapters/index.js";
import { evaluatePlatformReadiness, hasDiagnosticsRedirectCopy } from "../../src/capabilities/next-step-router.js";
import { HUB_ERROR_CODES, type PlatformStatusSummary } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function makeBaseStatus(
  id: "colab" | "flow" | "aistudio",
  overrides: Partial<PlatformStatusSummary> = {},
): PlatformStatusSummary {
  return {
    id,
    displayName: id,
    connectionStatus: "unconfigured",
    connectionStatusLabel: "未配置",
    capabilityLevel: "unconfigured",
    capabilityLevelLabel: "未配置",
    accountAlias: "未绑定",
    sampledAt: null,
    dataSourceLabel: "test",
    metrics: [],
    missingPreconditions: [],
    nextStep: "",
    officialUrl: "https://example.invalid",
    dependency: {
      toolName: id,
      installed: false,
      expectedVersion: "1.0.0",
      detectedVersion: null,
      versionStatus: "not_installed",
      locationLabel: "none",
    },
    ...overrides,
  };
}

describe("Issue #81 Stage 04: Unified readiness assessment, transport capabilities & Flow Agent auth guards", () => {
  it("distinguishes unconfigured Colab installer capability_unavailable from transient network_error", async () => {
    const transport = new UnconfiguredColabInstallerTransport();
    const caps = transport.getCapabilities();
    assert.equal(caps.downloadAvailable, false);
    assert.equal(caps.managedInstallAvailable, false);

    await assert.rejects(
      () => transport.prepareStagingArtifacts(),
      (err: { kind?: string }) => err.kind === "capability_unavailable",
    );

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s04-colab-"));
    try {
      const db = new HubDatabase(tmp);
      const installer = new ColabManagedInstaller({ db, dataDir: tmp, transport });
      const summary = installer.getStatus();
      assert.equal(summary.transportCapabilities?.downloadAvailable, false);
      assert.equal(summary.transportCapabilities?.managedInstallAvailable, false);

      const readiness = evaluatePlatformReadiness({
        platform: "colab",
        status: makeBaseStatus("colab", { colabManagedInstall: summary }),
      });
      assert.equal(readiness.capabilityUnavailable, true);
      assert.equal(readiness.transientNetworkError, false);
      assert.notEqual(readiness.recommendedActionKind, "install_and_connect");
      assert.equal(hasDiagnosticsRedirectCopy(readiness.reason), false);
      assert.equal(hasDiagnosticsRedirectCopy(readiness.nextStepHint), false);

      // Genuine transient network error yields retry/recheck guidance (NOT capability_unavailable)
      const netReadiness = evaluatePlatformReadiness({
        platform: "colab",
        status: makeBaseStatus("colab", {
          colabManagedInstall: {
            ...summary,
            transportCapabilities: { downloadAvailable: true, managedInstallAvailable: true },
            lastFailureKind: "network_error",
            lastFailureMessage: "连接超时",
          },
        }),
      });
      assert.equal(netReadiness.transientNetworkError, true);
      assert.equal(netReadiness.capabilityUnavailable, false);
      assert.equal(netReadiness.recommendedActionKind, "recheck");

      db.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports explicit Flow setup capabilities and unconditionally rejects BOTH Flow Agent bypasses", async () => {
    const transport = new DefaultOfflineSafeFlowSetupTransport();
    const caps = transport.getCapabilities();
    assert.equal(caps.downloadAvailable, false);
    assert.equal(caps.interactiveLoginAvailable, false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s04-flow-"));
    try {
      const db = new HubDatabase(tmp);
      const mgr = new FlowManagedSetupManager({
        db,
        managedRootDir: path.join(tmp, "managed-tools", "flow"),
        transport,
      });

      const summary = mgr.getSummary();
      assert.equal(summary.transportCapabilities?.downloadAvailable, false);
      assert.equal(summary.transportCapabilities?.interactiveLoginAvailable, false);

      // Readiness never recommends install_and_connect or login when capabilities are false
      const rNotInstalled = evaluatePlatformReadiness({
        platform: "flow",
        status: makeBaseStatus("flow", { flowManagedSetup: summary }),
      });
      assert.notEqual(rNotInstalled.recommendedActionKind, "install_and_connect");
      assert.equal(rNotInstalled.capabilityUnavailable, true);
      assert.equal(hasDiagnosticsRedirectCopy(rNotInstalled.reason), false);

      const rLoginReq = evaluatePlatformReadiness({
        platform: "flow",
        status: makeBaseStatus("flow", {
          connectionStatus: "disconnected",
          dependency: {
            toolName: "gflow-cli",
            installed: true,
            expectedVersion: "0.124.0",
            detectedVersion: "0.124.0",
            versionStatus: "pinned_match",
            locationLabel: "local",
          },
          error: {
            code: HUB_ERROR_CODES.AUTH_REQUIRED,
            message: "未登录",
            retryable: false,
            possibleCharge: false,
            nextAction: "请登录",
          },
          flowManagedSetup: summary,
        }),
      });
      assert.notEqual(rLoginReq.recommendedActionKind, "login");
      assert.equal(rLoginReq.capabilityUnavailable, true);

      // Bypass #1: Agent calling `install` or `retry_install` WITH disclosureAcknowledged=true MUST be rejected!
      const agentInstall = await mgr.performAction(
        { action: "install", disclosureAcknowledged: true },
        "agent",
      );
      assert.equal(agentInstall.ok, false);
      assert.equal(agentInstall.errorCode, HUB_ERROR_CODES.CONFIRMATION_REQUIRED);

      // Even after panel discloses first, Agent STILL cannot call `retry_install`!
      await mgr.performAction({ action: "disclose" }, "panel");
      const agentRetry = await mgr.performAction(
        { action: "retry_install", disclosureAcknowledged: true },
        "agent",
      );
      assert.equal(agentRetry.ok, false);
      assert.equal(agentRetry.errorCode, HUB_ERROR_CODES.CONFIRMATION_REQUIRED);

      // Bypass #2: Agent calling `reject_account_switch` MUST be rejected!
      const agentRejectSwitch = await mgr.performAction(
        { action: "reject_account_switch" },
        "agent",
      );
      assert.equal(agentRejectSwitch.ok, false);
      assert.equal(agentRejectSwitch.errorCode, HUB_ERROR_CODES.CONFIRMATION_REQUIRED);

      // Verify capability_unavailable vs network_error on default transport installManaged()
      const panelInstall = await transport.installManaged();
      assert.equal(panelInstall.ok, false);
      assert.equal(panelInstall.capabilityUnavailable, true);
      assert.equal(panelInstall.networkInterrupted, false);

      db.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
