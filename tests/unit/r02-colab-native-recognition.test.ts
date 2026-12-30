import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AdapterRegistry,
  COLAB_TARGET_CLI_VERSION,
  ColabReadOnlyAdapter,
  classifyColabVersionCompatibility,
  createAiStudioAdapter,
  createFlowAdapter,
  isReadOnlyColabArgs,
  locateColabCli,
  recognizeLocalColabCli,
  resolveColabLocatorOptions,
  type ColabCliExecResult,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { HubService, formatSnapshotAsText } from "../../src/server/snapshot.js";
import {
  COLAB_METRIC_TRI_STATE_LABELS,
  COLAB_RECOGNITION_STATUS_LABELS,
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type HostDiagnostics,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const HEADLESS_HOST: HostDiagnostics = {
  clientName: "r02-unit-test-client",
  clientVersion: "0.3.0",
  protocolVersion: "2025-11-25",
  supportsMcpUi: false,
  supportsAntigravityAuxPane: false,
  uiRenderMode: "text_only",
  uiRenderNote: "R02 单元测试无界面客户端。",
};

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createScriptedRunner(
  handler: (args: readonly string[]) => Partial<ColabCliExecResult>,
  options: { found?: boolean; executablePath?: string; locationLabel?: string } = {},
): { runner: ColabCliRunner; calls: string[][] } {
  const calls: string[][] = [];
  const found = options.found ?? true;
  const executablePath = options.executablePath ?? "D:\\SyntheticTools\\colab.exe";

  const runner: ColabCliRunner = {
    async locate() {
      if (!found) {
        return {
          found: false,
          locationLabel: "未检测到本机 colab 可执行文件",
          checkedHints: ["PATH", "~/.local/bin/", "uv tools"],
        };
      }
      return {
        found: true,
        executablePath,
        locationLabel: options.locationLabel ?? "PATH 中的 colab.exe",
        source: "path",
      };
    },
    async exec(_exe, args) {
      calls.push([...args]);
      assert.equal(isReadOnlyColabArgs(args), true, `Must stay strictly read-only: ${args.join(" ")}`);
      assert.notEqual(args[0], "--version", "0.8.1 rejects top-level --version; must use `version`");
      return {
        args: [...args],
        exitCode: 0,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 6,
        ...handler(args),
      };
    },
  };

  return { runner, calls };
}

describe("R02 (#50) Colab native recognition & 5-way diagnostic classification", () => {
  it("resolves unified locator options without requiring AI_HUB_COLAB_CLI_PATH and ignores directories", () => {
    const tmpDir = createTempDir("ai-hub-r02-loc-");
    try {
      const fakeDir = path.join(tmpDir, "colab.exe");
      fs.mkdirSync(fakeDir, { recursive: true });
      const opts = resolveColabLocatorOptions({
        env: { PATH: tmpDir, USERPROFILE: path.join(tmpDir, "empty-home") },
        platform: "win32",
      });
      assert.equal(opts.explicitExecutablePath, undefined);
      const res = locateColabCli(opts);
      assert.equal(res.found, false, "Directory named colab.exe must not be treated as a binary");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("classifies version compatibility against pinned 0.8.1 baseline accurately", () => {
    assert.equal(classifyColabVersionCompatibility("0.8.1"), "exact_match");
    assert.equal(classifyColabVersionCompatibility("0.8.2"), "patch_compatible");
    assert.equal(classifyColabVersionCompatibility("0.8.0"), "patch_compatible");
    assert.equal(classifyColabVersionCompatibility("0.7.9"), "incompatible");
    assert.equal(classifyColabVersionCompatibility("1.0.0"), "incompatible");
    assert.equal(classifyColabVersionCompatibility("nightly"), "incompatible");
    assert.equal(classifyColabVersionCompatibility(null), "unknown");
    assert.equal(classifyColabVersionCompatibility(""), "unknown");
  });

  it("reports `not_found` with `no_record` tri-state and zero exec calls", async () => {
    const { runner, calls } = createScriptedRunner(() => ({}), { found: false });
    const report = await recognizeLocalColabCli({ runner, platform: "win32" });

    assert.equal(report.recognition.status, "not_found");
    assert.equal(report.recognition.statusLabel, COLAB_RECOGNITION_STATUS_LABELS.not_found);
    assert.equal(report.recognition.usageTriState, "no_record");
    assert.equal(report.recognition.usageTriStateLabel, COLAB_METRIC_TRI_STATE_LABELS.no_record);
    assert.equal(report.recognition.fingerprint, null);
    assert.equal(report.recognition.executionUnlocked, false);
    assert.equal(report.recognition.existingConfigPreserved, true);
    assert.equal(calls.length, 0);

    const adapter = new ColabReadOnlyAdapter({ runner, freshTtlMs: 0, platform: "win32" });
    const summary = await adapter.getStatus({ projectId: null, refresh: true });
    assert.equal(summary.colabRecognition?.status, "not_found");
    assert.equal(summary.colabRecognition?.usageTriState, "no_record");
    assert.equal(summary.dependency?.versionStatus, "not_installed");
    for (const metric of summary.metrics) {
      assert.equal(metric.value, null);
      assert.equal(metric.triState, "no_record");
    }
    assert.equal(detectSensitivePatterns(JSON.stringify(summary)).length, 0);
  });

  it("reports `log_not_writable` distinctly and NEVER misclassifies it as `not_found`", async () => {
    const cases: Array<{ label: string; handler: (args: readonly string[]) => Partial<ColabCliExecResult> }> = [
      {
        label: "Python PermissionError on log file during version",
        handler: () => ({
          exitCode: 1,
          stderr: "PermissionError: [Errno 13] Permission denied: '~/.local/share/colab_cli/history.log'",
        }),
      },
      {
        label: "WinError 5 on AppData colab_cli log during usage",
        handler: (args) => {
          if (args[0] === "version") return { stdout: "Version: 0.8.1\n" };
          return {
            exitCode: 1,
            stderr: "OSError: [WinError 5] Access is denied: 'AppData/Local/colab_cli/colab.log'",
          };
        },
      },
      {
        label: "spawn EACCES",
        handler: () => ({ exitCode: null, spawnErrorCode: "EACCES" }),
      },
      {
        label: "Read-only file system",
        handler: () => ({ exitCode: 1, stderr: "OSError: [Errno 30] Read-only file system" }),
      },
    ];

    for (const c of cases) {
      const { runner } = createScriptedRunner(c.handler);
      const report = await recognizeLocalColabCli({ runner, platform: "win32" });
      assert.equal(report.recognition.status, "log_not_writable", c.label);
      assert.equal(report.recognition.usageTriState, "query_failed", c.label);
      assert.equal(report.recognition.executionUnlocked, false, c.label);
      assert.ok(report.recognition.fingerprint?.pathFingerprint, c.label);
      assert.equal(report.recognition.existingConfigPreserved, true, c.label);

      const adapter = new ColabReadOnlyAdapter({ runner, freshTtlMs: 0, platform: "win32" });
      const summary = await adapter.getStatus({ projectId: "proj-r02-log", refresh: true });
      assert.equal(summary.colabRecognition?.status, "log_not_writable", c.label);
      assert.equal(summary.dependency?.installed, true, `${c.label}: must remain installed=true`);
      assert.equal(summary.error?.code, HUB_ERROR_CODES.ADAPTER_UNAVAILABLE, c.label);
      assert.equal(summary.colabUsageState, "read_error", c.label);
      for (const m of summary.metrics) {
        assert.equal(m.triState, "query_failed", c.label);
      }
      assert.equal(detectSensitivePatterns(JSON.stringify(summary)).length, 0, c.label);
    }
  });

  it("reports `not_logged_in` for OAuth2, ADC, and HTTP 401/403 without confusing with `log_not_writable`", async () => {
    const authCases = [
      {
        label: "OAuth2 EOF",
        stderr: "To authorize colab-cli, visit this URL:\nEnter the authorization code: EOFError",
      },
      {
        label: "ADC missing",
        stderr: "No valid default credentials found. Run gcloud auth application-default login",
      },
      {
        label: "HTTP 401 expired",
        stderr: "401 Unauthorized invalid_token Token has been expired or revoked",
      },
      {
        label: "HTTP 403 scope missing",
        stderr: "HTTP 403 Forbidden: insufficient scope for colaboratory",
      },
    ];

    for (const c of authCases) {
      const { runner, calls } = createScriptedRunner((args) => {
        if (args[0] === "version") return { stdout: "Version: 0.8.1\n" };
        return { exitCode: 1, stderr: c.stderr };
      });
      const report = await recognizeLocalColabCli({ runner, platform: "win32" });
      assert.equal(report.recognition.status, "not_logged_in", c.label);
      assert.equal(report.recognition.usageTriState, "query_failed", c.label);
      assert.equal(report.recognition.executionUnlocked, false, c.label);
      assert.equal(calls.some((args) => args[0] === "login"), false, c.label);

      const adapter = new ColabReadOnlyAdapter({ runner, freshTtlMs: 0, platform: "win32" });
      const summary = await adapter.getStatus({ projectId: "proj-r02-auth", refresh: true });
      assert.equal(summary.colabRecognition?.status, "not_logged_in", c.label);
      assert.equal(summary.error?.code, HUB_ERROR_CODES.AUTH_REQUIRED, c.label);
      for (const m of summary.metrics) {
        assert.equal(m.triState, "query_failed", c.label);
      }
    }
  });

  it("reports `version_incompatible` for rejected `version` subcommand or incompatible semver", async () => {
    // Subcommand rejection (exit code 2)
    const rejected = createScriptedRunner(() => ({
      exitCode: 2,
      stderr: "Usage: colab [OPTIONS] COMMAND [ARGS]...\nError: No such command 'version'.",
    }));
    const repRejected = await recognizeLocalColabCli({ runner: rejected.runner, platform: "win32" });
    assert.equal(repRejected.recognition.status, "version_incompatible");
    assert.equal(repRejected.recognition.versionCompatibility, "incompatible");
    assert.equal(repRejected.recognition.usageTriState, "query_failed");
    assert.equal(repRejected.recognition.executionUnlocked, false);

    // Incompatible version 0.7.0 with failing usage
    const oldVer = createScriptedRunner((args) => {
      if (args[0] === "version") return { stdout: "Version: 0.7.0\n" };
      return { exitCode: 1, stderr: "unknown output format" };
    });
    const adapter = new ColabReadOnlyAdapter({ runner: oldVer.runner, freshTtlMs: 0, platform: "win32" });
    const summary = await adapter.getStatus({ projectId: "proj-r02-ver", refresh: true });
    assert.equal(summary.colabRecognition?.status, "version_incompatible");
    assert.equal(summary.dependency?.versionStatus, "version_mismatch");
    assert.equal(summary.colabRecognition?.usageTriState, "query_failed");
    assert.equal(summary.colabRecognition?.executionUnlocked, false);

    // Patch-compatible 0.8.2 -> still accepted as readonly_only (never unlocks exec)
    const patchVer = createScriptedRunner((args) => {
      if (args[0] === "version") return { stdout: "Version: 0.8.2\n" };
      if (args[0] === "usage") {
        return { stdout: "Current balance: 10.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n" };
      }
      if (args[0] === "sessions") return { stdout: "[colab] No active sessions found on server.\n" };
      if (args[0] === "whoami") {
        return {
          stdout: [
            "Auth provider: oauth2",
            "Email: " + ["patch.tester", "example.test"].join("@"),
            "Scopes:",
            "  - https://www.googleapis.com/auth/colaboratory",
            "  - https://www.googleapis.com/auth/userinfo.email",
          ].join("\n"),
        };
      }
      return {};
    });
    const repPatch = await recognizeLocalColabCli({ runner: patchVer.runner, platform: "win32" });
    assert.equal(repPatch.recognition.status, "readonly_only");
    assert.equal(repPatch.recognition.versionCompatibility, "patch_compatible");
    assert.equal(repPatch.recognition.usageTriState, "present");
    assert.equal(repPatch.recognition.executionUnlocked, false);
  });

  it("distinguishes genuine `zero` vs `present`, binds sanitized fingerprint & scopes, respects Windows evidence without unlocking exec, and preserves user config", async () => {
    const tmpRoot = createTempDir("ai-hub-r02-preserve-");
    try {
      const fakeExe = path.join(tmpRoot, "colab.exe");
      const fakeExeBytes = Buffer.from("synthetic-colab-0.8.1-binary");
      fs.writeFileSync(fakeExe, fakeExeBytes);
      const expectedBinPrefix = createHash("sha256").update(fakeExeBytes).digest("hex").slice(0, 12);
      const expectedPathPrefix = createHash("sha256").update(fakeExe.toLowerCase()).digest("hex").slice(0, 12);

      const userCfg = path.join(tmpRoot, "colab-user-config.json");
      const originalCfgContent = JSON.stringify({ existingTokenRef: "preserve-me", theme: "dark" });
      fs.writeFileSync(userCfg, originalCfgContent, "utf-8");

      const { runner, calls } = createScriptedRunner(
        (args) => {
          if (args[0] === "version") return { stdout: "Version: 0.8.1\n" };
          if (args[0] === "usage") {
            return {
              stdout: "Current balance: 0.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n",
            };
          }
          if (args[0] === "sessions") {
            return { stdout: "[colab] No active sessions found on server.\n" };
          }
          if (args[0] === "whoami") {
            return {
              stdout: [
                "Auth provider: oauth2",
                "Email: " + ["owner.zero", "example.test"].join("@"),
                "Expires in: 59m",
                "Scopes:",
                "  - https://www.googleapis.com/auth/colaboratory",
                "  - https://www.googleapis.com/auth/userinfo.email",
              ].join("\n"),
            };
          }
          return {};
        },
        {
          executablePath: fakeExe,
          locationLabel: "用户工具目录（~/.local/bin/colab.exe）",
        },
      );

      const db = new HubDatabase(":memory:");
      try {
        const adapter = new ColabReadOnlyAdapter({
          runner,
          freshTtlMs: 0,
          platform: "win32",
          now: () => new Date("2026-12-30T02:00:00.000Z"),
        });
        const service = new HubService({
          db,
          adapters: new AdapterRegistry([adapter, createFlowAdapter({ env: {} }), createAiStudioAdapter()]),
        });

        const { snapshot, isError } = await service.getStatus({ refresh: true }, HEADLESS_HOST);
        assert.equal(isError, false);

        const colab = snapshot.platforms.find((p) => p.id === "colab");
        assert.ok(colab?.colabRecognition);
        const rec = colab.colabRecognition;

        // 5-way diagnostic state & Windows evidence-based policy (no blanket ban, no auto-unlock!)
        assert.equal(rec.status, "readonly_only");
        assert.equal(rec.expectedVersion, COLAB_TARGET_CLI_VERSION);
        assert.equal(rec.detectedVersion, "0.8.1");
        assert.equal(rec.versionCompatibility, "exact_match");
        assert.equal(rec.versionProbeCommand, "version");
        assert.equal(rec.platformEvidence.platform, "win32");
        assert.equal(rec.platformEvidence.upstreamOfficialSupport, false);
        assert.equal(rec.platformEvidence.evidenceBasedAccepted, true);
        assert.equal(rec.platformEvidence.executionUnlocked, false);
        assert.equal(rec.executionUnlocked, false);
        assert.equal(colab.capabilityLevel, "readonly");

        // Tri-state genuine zero
        assert.equal(rec.usageTriState, "zero");
        assert.equal(colab.colabUsageState, "verified_zero");
        assert.equal(colab.metrics.find((m) => m.key === "total_cu")?.triState, "zero");
        assert.equal(colab.metrics.find((m) => m.key === "burn_rate")?.triState, "zero");
        assert.equal(colab.metrics.find((m) => m.key === "active_runtimes")?.triState, "zero");

        // Sanitized executable fingerprint (zero raw path leaked)
        assert.equal(rec.fingerprint?.binarySha256Prefix, expectedBinPrefix);
        assert.equal(rec.fingerprint?.pathFingerprint, expectedPathPrefix);
        assert.equal(rec.fingerprint?.fileSizeBytes, fakeExeBytes.byteLength);

        // Permission scope binding (masked email)
        assert.equal(rec.permissionScope?.authProvider, "oauth2");
        assert.equal(rec.permissionScope?.accountVerified, true);
        assert.equal(rec.permissionScope?.hasColaboratoryScope, true);
        assert.equal(rec.permissionScope?.hasEmailScope, true);
        assert.equal(rec.permissionScope?.expiresIn, "59m");
        assert.equal(rec.permissionScope?.readOnlyCheckOnly, true);

        // Zero raw email or temp path in snapshot or Agent text summary
        const text = formatSnapshotAsText(snapshot);
        const serialized = JSON.stringify(snapshot);
        assert.ok(!serialized.includes(["owner.zero", "example.test"].join("@")));
        assert.ok(!serialized.includes(fakeExe));
        assert.ok(text.includes("Colab 本机识别：仅只读（待执行核验）（readonly_only）"));
        assert.ok(text.includes("用量三态：真实为零（zero）"));
        assert.ok(text.includes("执行已解锁：否"));
        assert.equal(detectSensitivePatterns(serialized).length, 0);
        assert.equal(detectSensitivePatterns(text).length, 0);

        // User config file MUST be completely untouched
        assert.equal(fs.readFileSync(userCfg, "utf-8"), originalCfgContent);
        // Zero `--version` and zero mutating calls
        assert.equal(calls.some((args) => args[0] === "--version"), false);
        assert.equal(calls.every((args) => isReadOnlyColabArgs(args)), true);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
