import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FLOW_AUTH_STATUS_REAL_ARGV,
  FLOW_CREDITS_USER_REAL_ARGV,
  FLOW_LOGIN_COMMAND_ARGV,
  FLOW_PINNED_RELEASE,
  FlowManagedSetupManager,
  buildIsolatedFlowEnv,
  flowAdapter,
  parseHonestFlowBalance,
  type FlowSetupTransport,
} from "../../src/adapters/index.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const { ALLOWED_FLOW_READONLY_ARGV, assertReadOnlyArgv, parseFlowAuthStatus } = flowAdapter;

const TEST_ALICE_ID = ["alice", "example.invalid"].join("@");
const TEST_BOB_ID = ["bob", "example.invalid"].join("@");
const TEST_FIRST_ID = ["first", "example.invalid"].join("@");
const TEST_SECOND_ID = ["second", "example.invalid"].join("@");

function createMockContract(status: "verified" | "drifted") {
  return {
    status,
    statusLabel: status === "verified" ? "已识别真实帮助契约" : "漂移",
    toolName: "gflow-cli",
    expectedVersion: "0.124.0",
    detectedVersion: status === "verified" ? "0.124.0" : "0.125.0",
    schemaVersion: 1,
    totalCommands: 105,
    helpDigest: "abc123def4567890",
    helpSource: "help_json" as const,
    checkedAt: "2026-12-30T02:00:00.000Z",
    isolatedHomeUsed: true,
    helpVerifiedDoesNotImplyOnlineReady: true as const,
    onlineReadyClaimed: false as const,
    offlineOnlyDisclaimer: "帮助契约核对绝不代表已登录或可线上执行。",
    driftDetails: status === "drifted" ? ["检测到未知版本 0.125.0"] : [],
    blockedFakeCommands: [],
    blockedFakeFlags: [],
    actions: [],
    unsupportedActions: [],
    summaryNote: status === "verified" ? "帮助契约匹配" : "帮助契约漂移",
  };
}

function createScriptedTransport(overrides: Partial<FlowSetupTransport> = {}): {
  transport: FlowSetupTransport;
  calls: string[];
  lastEnvRef: { isolatedHome?: string; profileDir?: string; cleanCwd?: string; stripped?: string[] };
} {
  const calls: string[] = [];
  const lastEnvRef: { isolatedHome?: string; profileDir?: string; cleanCwd?: string; stripped?: string[] } = {};
  const transport: FlowSetupTransport = {
    async detectCompatibleExisting(ctx) {
      calls.push("detectCompatibleExisting");
      lastEnvRef.isolatedHome = ctx.isolatedEnv.managedHomeDir;
      lastEnvRef.profileDir = ctx.isolatedEnv.browserProfileDir;
      lastEnvRef.cleanCwd = ctx.isolatedEnv.cleanCwd;
      lastEnvRef.stripped = ctx.isolatedEnv.strippedKeys;
      return { detected: false, sourceLabel: null, detectedVersion: null, executablePath: null };
    },
    async installManaged(ctx) {
      calls.push("installManaged");
      lastEnvRef.isolatedHome = ctx.isolatedEnv.managedHomeDir;
      lastEnvRef.profileDir = ctx.isolatedEnv.browserProfileDir;
      lastEnvRef.cleanCwd = ctx.isolatedEnv.cleanCwd;
      lastEnvRef.stripped = ctx.isolatedEnv.strippedKeys;
      return { ok: true, executablePath: path.join(ctx.managedRootDir, "venv", "Scripts", "gflow.exe") };
    },
    async inspectContract() {
      calls.push("inspectContract");
      return createMockContract("verified");
    },
    async launchDedicatedLogin() {
      calls.push("launchDedicatedLogin");
      return { ok: true, commandArgv: FLOW_LOGIN_COMMAND_ARGV };
    },
    async checkAuthStatus() {
      calls.push("checkAuthStatus");
      return {
        commandResult: {
          exitCode: 0,
          stdout: `Profile: default\nAccount: ${TEST_ALICE_ID}\nStatus: Authenticated\n`,
          stderr: "",
          timedOut: false,
        },
        rawAccountIdentity: TEST_ALICE_ID,
      };
    },
    async queryCreditsUser() {
      calls.push("queryCreditsUser");
      return {
        exitCode: 0,
        stdout: JSON.stringify({ credits: 450 }),
        stderr: "",
        timedOut: false,
      };
    },
    async removeManaged() {
      calls.push("removeManaged");
      return {
        removed: true,
        detail: "已仅移除受管隔离目录，本机已有 gflow 与日常浏览器未受影响。",
      };
    },
    ...overrides,
  };
  return { transport, calls, lastEnvRef };
}

describe("R13 (#61) Flow managed isolated setup, dedicated login & account-switch guard", () => {
  it("pins gflow-cli==0.124.0, Python 3.13, MIT, unofficial risk disclosures & keeps login separate from read-only allowlist", () => {
    assert.equal(FLOW_PINNED_RELEASE.packageName, "gflow-cli");
    assert.equal(FLOW_PINNED_RELEASE.version, "0.124.0");
    assert.equal(FLOW_PINNED_RELEASE.pythonVersion, "3.13");
    assert.equal(FLOW_PINNED_RELEASE.license, "MIT");
    assert.equal(FLOW_PINNED_RELEASE.isUnofficialThirdParty, true);
    assert.ok(FLOW_PINNED_RELEASE.estimatedDownloadMb > 0);
    assert.ok(FLOW_PINNED_RELEASE.riskReferences.some((r) => r.includes("GOOGLE_FLOW_API.md")));
    assert.ok(FLOW_PINNED_RELEASE.riskReferences.some((r) => r.includes("ACCOUNT_SAFETY.md")));
    assert.ok(FLOW_PINNED_RELEASE.removalInstructions.includes("managed-tools/flow/"));
    assert.deepEqual(FLOW_LOGIN_COMMAND_ARGV, ["auth", "login", "--browser", "chrome"]);
    assert.deepEqual(FLOW_AUTH_STATUS_REAL_ARGV, ["auth", "status"]);
    assert.deepEqual(FLOW_CREDITS_USER_REAL_ARGV, ["credits", "user", "--json"]);

    // Dedicated login MUST remain strictly blocked by read-only allowlist!
    assert.throws(() => assertReadOnlyArgv(FLOW_LOGIN_COMMAND_ARGV));
    assert.ok(
      !Object.values(ALLOWED_FLOW_READONLY_ARGV).some((argv) => argv.includes("login")),
    );
    assert.equal(detectSensitivePatterns(JSON.stringify(FLOW_PINNED_RELEASE)).length, 0);
  });

  it("builds strictly isolated env stripping vendor keys, dotenv & daily Chrome vars with clean cwd", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r13-env-"));
    try {
      const result = buildIsolatedFlowEnv({
        managedRootDir: tmpRoot,
        ensureDirs: true,
        sourceEnv: {
          PATH: "C:\\Windows\\System32",
          GEMINI_API_KEY: "secret-gemini-placeholder",
          OPENAI_API_KEY: "secret-openai-placeholder",
          ANTHROPIC_API_KEY: "secret-anthropic-placeholder",
          DOTENV_CONFIG_PATH: "D:\\fake-project\\.env",
          CHROME_USER_DATA_DIR: "D:\\fake-daily-chrome\\User Data",
          CUSTOM_ACCESS_TOKEN: "secret-token-placeholder",
        },
      });
      assert.equal(result.dailyChromeTouched, false);
      assert.equal(result.dotEnvRead, false);
      assert.equal(result.updateCheckDisabled, true);
      assert.equal(result.env.GFLOW_CLI_UPDATE_CHECK, "0");
      assert.equal(result.env.GFLOW_CLI_DISABLE_DOTENV, "1");
      assert.ok(result.env.GFLOW_CLI_HOME?.startsWith(path.resolve(tmpRoot)));
      assert.ok(result.env.GFLOW_CLI_BROWSER_PROFILE_DIR?.startsWith(path.resolve(tmpRoot)));
      assert.ok(result.cleanCwd.startsWith(path.resolve(tmpRoot)));
      assert.equal(result.env.GEMINI_API_KEY, undefined);
      assert.equal(result.env.OPENAI_API_KEY, undefined);
      assert.equal(result.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(result.env.DOTENV_CONFIG_PATH, undefined);
      assert.equal(result.env.CHROME_USER_DATA_DIR, undefined);
      assert.equal(result.env.CUSTOM_ACCESS_TOKEN, undefined);
      assert.ok(result.strippedKeys.includes("GEMINI_API_KEY"));
      assert.ok(result.strippedKeys.includes("OPENAI_API_KEY"));
      assert.ok(result.strippedKeys.includes("DOTENV_CONFIG_PATH"));
      assert.ok(fs.existsSync(result.cleanCwd));
      assert.ok(fs.existsSync(result.managedHomeDir));
      assert.ok(fs.existsSync(result.browserProfileDir));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("parses plain-text gflow auth status (no --json flag in 0.124.0) with redacted alias", () => {
    const okPlain = parseFlowAuthStatus({
      exitCode: 0,
      stdout: `Profile: default\nAccount: ${TEST_BOB_ID}\nStatus: Authenticated\n`,
      stderr: "",
      timedOut: false,
    });
    assert.equal(okPlain.authenticated, true);
    assert.ok(okPlain.accountAlias.includes("bob***"));
    assert.ok(!okPlain.accountAlias.includes("@"));
    assert.equal(detectSensitivePatterns(okPlain.accountAlias).length, 0);

    const loggedOut = parseFlowAuthStatus({
      exitCode: 0,
      stdout: "Profile: default\nStatus: not logged in\n",
      stderr: "",
      timedOut: false,
    });
    assert.equal(loggedOut.authenticated, false);
    assert.equal(loggedOut.issue.kind, "auth_required");
  });

  it("reports honest credits balance and never guesses unknown daily/monthly/purchased splits", () => {
    const totalOnly = parseHonestFlowBalance(JSON.stringify({ credits: 450 }), "2026-12-30T02:00:00Z");
    assert.equal(totalOnly.totalCredits, 450);
    assert.equal(totalOnly.poolBreakdownStatus, "unknown_unreturned");
    assert.equal(totalOnly.dailyCredits, null);
    assert.equal(totalOnly.monthlyCredits, null);
    assert.equal(totalOnly.purchasedCredits, null);
    assert.ok(totalOnly.poolBreakdownLabel.includes("未知"));

    const split = parseHonestFlowBalance(
      JSON.stringify({ credits: 450, daily_flow_credits: 50, monthly_flow_credits: 400 }),
      "2026-12-30T02:00:00Z",
    );
    assert.equal(split.totalCredits, 450);
    assert.equal(split.poolBreakdownStatus, "verified_split");
    assert.equal(split.dailyCredits, 50);
    assert.equal(split.monthlyCredits, 400);
    assert.equal(split.purchasedCredits, null);
  });

  it("preserves draft across disclose -> network drop -> retry -> cancel -> resume -> install -> login -> auto-recheck", async () => {
    const db = new HubDatabase(":memory:");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r13-flow-"));
    let installAttempt = 0;

    const { transport, calls, lastEnvRef } = createScriptedTransport({
      async installManaged(ctx) {
        installAttempt += 1;
        calls.push(`installManaged#${installAttempt}`);
        lastEnvRef.isolatedHome = ctx.isolatedEnv.managedHomeDir;
        lastEnvRef.profileDir = ctx.isolatedEnv.browserProfileDir;
        lastEnvRef.cleanCwd = ctx.isolatedEnv.cleanCwd;
        lastEnvRef.stripped = ctx.isolatedEnv.strippedKeys;
        if (installAttempt === 1) {
          return {
            ok: false,
            executablePath: null,
            networkInterrupted: true,
            errorMessage: "下载中断（simulated timeout）",
          };
        }
        return {
          ok: true,
          executablePath: path.join(ctx.managedRootDir, "venv", "Scripts", "gflow.exe"),
        };
      },
      async detectCompatibleExisting() {
        calls.push("detectCompatibleExisting");
        return {
          detected: true,
          sourceLabel: "本机 PATH（gflow.exe）",
          detectedVersion: "0.124.0",
          executablePath: "C:\\ExistingMock\\gflow.exe",
        };
      },
    });

    const mgr = new FlowManagedSetupManager({
      db,
      managedRootDir: tmpRoot,
      transport,
      sourceEnv: { PATH: "C:\\Windows\\System32", GEMINI_API_KEY: "strip-me-placeholder" },
    });

    try {
      const draft = {
        draftId: "draft-poster-01",
        prompt: "雨夜霓虹街景电影感海报",
        mode: "image" as const,
        modelId: "nano3",
        aspectRatio: "16:9",
        selectedAssets: ["C:\\FakeFolder\\ref-city.png"],
      };

      // 1. Disclose (saves draft & detects compatible existing env without overwriting)
      const disclosed = await mgr.performAction({ action: "disclose", draft }, "panel");
      assert.equal(disclosed.ok, true);
      assert.equal(disclosed.summary.phase, "disclosed");
      assert.equal(disclosed.summary.compatibleExistingDetected, true);
      assert.equal(disclosed.summary.existingInstallPreserved, true);
      assert.equal(disclosed.summary.draft?.prompt, draft.prompt);
      assert.deepEqual(disclosed.summary.draft?.selectedAssets, ["ref-city.png"]);

      // 2. Install without ack must be blocked
      const noAck = await mgr.performAction({ action: "install" }, "panel");
      assert.equal(noAck.ok, false);
      assert.equal(noAck.summary.phase, "disclosed");

      // 3. First install hits network interruption -> network_retryable (draft preserved!)
      const netDrop = await mgr.performAction({ action: "install", disclosureAcknowledged: true }, "panel");
      assert.equal(netDrop.ok, false);
      assert.equal(netDrop.summary.phase, "network_retryable");
      assert.equal(netDrop.restoredDraft?.prompt, draft.prompt);

      // 4. Cancel & resume preserves draft
      const cancelled = await mgr.performAction({ action: "cancel" }, "panel");
      assert.equal(cancelled.summary.phase, "cancelled");
      assert.equal(cancelled.restoredDraft?.prompt, draft.prompt);

      const resumed = await mgr.performAction({ action: "resume" }, "panel");
      assert.equal(resumed.summary.phase, "network_retryable");
      assert.equal(resumed.restoredDraft?.prompt, draft.prompt);

      // 5. Retry install succeeds & verifies contract
      const installed = await mgr.performAction({ action: "retry_install", disclosureAcknowledged: true }, "panel");
      assert.equal(installed.ok, true);
      assert.equal(installed.summary.phase, "installed_unauthenticated");
      assert.equal(installed.summary.retryCount, 1);
      assert.equal(installed.summary.contractStatus, "verified");
      assert.equal(installed.summary.existingInstallPreserved, true);

      // 6. Agent MUST be blocked from interactive login
      const agentLogin = await mgr.performAction({ action: "login" }, "agent");
      assert.equal(agentLogin.ok, false);

      // 7. Panel dedicated login launches & auto-rechecks contract + auth + honest balance -> returns to original draft
      const loggedIn = await mgr.performAction({ action: "login" }, "panel");
      assert.equal(loggedIn.ok, true);
      assert.equal(loggedIn.summary.phase, "connected_verified");
      assert.equal(loggedIn.summary.authVerified, true);
      assert.ok(loggedIn.summary.verifiedAccountAlias?.includes("ali***"));
      assert.equal(loggedIn.summary.balance.totalCredits, 450);
      assert.equal(loggedIn.summary.balance.poolBreakdownStatus, "unknown_unreturned");
      assert.equal(loggedIn.summary.balance.dailyCredits, null);
      assert.equal(loggedIn.restoredDraft?.prompt, draft.prompt);
      assert.equal(loggedIn.restoredDraft?.restoredAfterRecheck, true);
      assert.ok(lastEnvRef.stripped?.includes("GEMINI_API_KEY"));
      assert.ok(loggedIn.summary.strippedEnvKeysCount >= 1);
      assert.equal(detectSensitivePatterns(JSON.stringify(loggedIn)).length, 0);
      assert.ok(calls.includes("launchDedicatedLogin"));
      assert.ok(calls.includes("checkAuthStatus"));
      assert.ok(calls.includes("queryCreditsUser"));
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("enforces mandatory re-confirmation on account switch and blocks Agent auto-confirm", async () => {
    const db = new HubDatabase(":memory:");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r13-switch-"));
    let activeEmail = TEST_FIRST_ID;

    const { transport } = createScriptedTransport({
      async checkAuthStatus() {
        return {
          commandResult: {
            exitCode: 0,
            stdout: `Profile: default\nAccount: ${activeEmail}\nStatus: Authenticated\n`,
            stderr: "",
            timedOut: false,
          },
          rawAccountIdentity: activeEmail,
        };
      },
    });

    const mgr = new FlowManagedSetupManager({ db, managedRootDir: tmpRoot, transport });
    try {
      await mgr.performAction(
        { action: "install", disclosureAcknowledged: true, draft: { prompt: "保留原稿测试", mode: "image" } },
        "panel",
      );
      const firstLogin = await mgr.performAction({ action: "login" }, "panel");
      assert.equal(firstLogin.summary.phase, "connected_verified");
      const firstAlias = firstLogin.summary.verifiedAccountAlias;

      // Switch account identity -> recheck must freeze old session & require explicit confirmation
      activeEmail = TEST_SECOND_ID;
      const switched = await mgr.performAction({ action: "recheck" }, "panel");
      assert.equal(switched.summary.phase, "account_switch_confirm_required");
      assert.equal(switched.summary.authVerified, false);
      assert.equal(switched.summary.previousAccountAlias, firstAlias);
      assert.ok(switched.summary.pendingAccountAlias?.includes("sec***"));
      assert.equal(switched.requiresUserAction, true);

      // Agent MUST NOT auto-confirm account switch
      const agentConfirm = await mgr.performAction(
        { action: "confirm_account_switch", confirmAccountSwitch: true },
        "agent",
      );
      assert.equal(agentConfirm.ok, false);
      assert.equal(agentConfirm.summary.phase, "account_switch_confirm_required");

      // User confirms switch -> isolates previous account's draft (NEVER handed to new account!)
      const confirmed = await mgr.performAction(
        { action: "confirm_account_switch", confirmAccountSwitch: true },
        "panel",
      );
      assert.equal(confirmed.ok, true);
      assert.equal(confirmed.summary.phase, "connected_verified");
      assert.equal(confirmed.summary.authVerified, true);
      assert.ok(confirmed.summary.verifiedAccountAlias?.includes("sec***"));
      assert.equal(confirmed.restoredDraft, null);
      assert.equal(confirmed.summary.draft, null);

      // New account saves its own draft; managed-only remove leaves existing install untouched & preserves new account's draft
      await mgr.performAction(
        { action: "save_draft", draft: { prompt: "新账号独立原稿", mode: "image" } },
        "panel",
      );
      const agentRemove = await mgr.performAction({ action: "remove" }, "agent");
      assert.equal(agentRemove.ok, false);

      const removed = await mgr.performAction({ action: "remove" }, "panel");
      assert.equal(removed.ok, true);
      assert.equal(removed.summary.phase, "idle");
      assert.equal(removed.summary.managedInstalled, false);
      assert.equal(removed.summary.authVerified, false);
      assert.equal(removed.restoredDraft, null);
      assert.equal(removed.summary.draft, null);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("halts at contract_drifted when post-install gflow --help --json drifts from 0.124.0", async () => {
    const db = new HubDatabase(":memory:");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r13-drift-"));
    const { transport } = createScriptedTransport({
      async inspectContract() {
        return createMockContract("drifted");
      },
    });
    const mgr = new FlowManagedSetupManager({ db, managedRootDir: tmpRoot, transport });
    try {
      const res = await mgr.performAction({ action: "install", disclosureAcknowledged: true }, "panel");
      assert.equal(res.ok, false);
      assert.equal(res.summary.phase, "contract_drifted");
      assert.equal(res.summary.contractStatus, "drifted");
      assert.equal(res.summary.authVerified, false);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
