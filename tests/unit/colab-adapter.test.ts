import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AdapterRegistry,
  ColabReadOnlyAdapter,
  InMemoryOwnedRuntimeLookup,
  ProcessColabCliRunner,
  assertReadOnlyColabArgs,
  createAiStudioAdapter,
  createFlowAdapter,
  isReadOnlyColabArgs,
  locateColabCli,
  type ColabCliExecResult,
  type ColabCliRunner,
  type PlatformAdapter,
} from "../../src/adapters/index.js";
import { HubService, formatSnapshotAsText } from "../../src/server/snapshot.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  isHubError,
  type HostDiagnostics,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const HEADLESS_HOST: HostDiagnostics = {
  clientName: "colab-t02-test-client",
  clientVersion: "1.0.0",
  protocolVersion: "2025-11-25",
  supportsMcpUi: false,
  supportsAntigravityAuxPane: false,
  uiRenderMode: "text_only",
  uiRenderNote: "测试无界面客户端仅核对文字摘要与结构化快照。",
};

const MUTATING_SUBCOMMANDS = [
  "login",
  "logout",
  "run",
  "new",
  "start",
  "exec",
  "repl",
  "ssh",
  "upload",
  "download",
  "edit",
  "rm",
  "ls",
  "install",
  "auth",
  "drivemount",
  "stop",
  "restart-kernel",
  "pay",
  "update",
  "url",
  "log",
];

interface RecordedCall {
  executablePath: string;
  args: readonly string[];
  timeoutMs: number;
}

function createScriptedRunner(
  handler: (args: readonly string[]) => Partial<ColabCliExecResult>,
  options: { found?: boolean; locationLabel?: string } = {},
): { runner: ColabCliRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const found = options.found ?? true;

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
        executablePath: "D:\\MockTools\\colab.exe",
        locationLabel: options.locationLabel ?? "PATH 中的 colab.exe",
        source: "path",
      };
    },
    async exec(executablePath, args, execOptions) {
      calls.push({ executablePath, args: [...args], timeoutMs: execOptions.timeoutMs });
      const partial = handler(args);
      return {
        args: [...args],
        exitCode: 0,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 12,
        ...partial,
      };
    },
  };

  return { runner, calls };
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("T02 Colab CLI read-only whitelist and auto-locator", () => {
  it("allows only strict read-only commands and blocks all mutating/interactive/shell-injected arguments", () => {
    const allowedExamples: string[][] = [
      ["version"],
      ["-h"],
      ["--help"],
      ["usage"],
      ["sessions"],
      ["status"],
      ["whoami"],
      ["help", "usage"],
      ["usage", "--json"],
      ["--auth=oauth2", "usage"],
      ["--auth=adc", "sessions"],
      ["--auth", "adc", "whoami"],
    ];
    for (const args of allowedExamples) {
      assert.equal(isReadOnlyColabArgs(args), true, `Expected read-only args to pass: ${args.join(" ")}`);
      assert.deepEqual(assertReadOnlyColabArgs(args), args);
    }

    for (const badCmd of MUTATING_SUBCOMMANDS) {
      assert.equal(
        isReadOnlyColabArgs([badCmd]),
        false,
        `Mutating command ${badCmd} must be blocked`,
      );
      assert.throws(
        () => assertReadOnlyColabArgs([badCmd]),
        (err: unknown) =>
          isHubError(err) &&
          err.code === HUB_ERROR_CODES.INVALID_INPUT &&
          err.possibleCharge === false,
      );
    }

    const maliciousCases: string[][] = [
      [],
      ["   "],
      ["usage", "; stop"],
      ["usage", "&&", "new"],
      ["usage", "--gpu", "A100"],
      ["status", "-s", "train-1"],
      ["--auth=invalid", "usage"],
      ["--config", "/tmp/x.json", "usage"],
      ["help", "stop"],
      ["-h", "extra"],
    ];
    for (const badArgs of maliciousCases) {
      assert.equal(
        isReadOnlyColabArgs(badArgs),
        false,
        `Unexpected/unsafe args must be rejected: ${JSON.stringify(badArgs)}`,
      );
    }
  });

  it("discovers colab executable from PATH or user-local directories without leaking personal paths", () => {
    const winHome = "C:\\Users\\SyntheticOwner";
    const winAppData = "C:\\Users\\SyntheticOwner\\AppData\\Roaming";
    const localBinExe = path.win32.join(winHome, ".local", "bin", "colab.exe");
    const pathExe = "D:\\Tools\\Bin\\colab.exe";
    const uvExe = path.win32.join(winAppData, "uv", "tools", "google-colab-cli", "Scripts", "colab.exe");

    const fromPath = locateColabCli({
      platform: "win32",
      env: { PATH: "D:\\Tools\\Bin;C:\\Windows\\System32", USERPROFILE: winHome },
      existsSync: (p) => p === pathExe,
    });
    assert.equal(fromPath.found, true);
    assert.equal(fromPath.source, "path");
    assert.equal(detectSensitivePatterns(fromPath.locationLabel).length, 0);

    const fromUserLocal = locateColabCli({
      platform: "win32",
      env: { PATH: "C:\\Windows\\System32", USERPROFILE: winHome },
      existsSync: (p) => p === localBinExe,
    });
    assert.equal(fromUserLocal.found, true);
    assert.equal(fromUserLocal.source, "user_local");
    assert.equal(detectSensitivePatterns(fromUserLocal.locationLabel).length, 0);
    assert.ok(!fromUserLocal.locationLabel.includes("SyntheticOwner"));

    const fromUvTools = locateColabCli({
      platform: "win32",
      env: { PATH: "", USERPROFILE: winHome, APPDATA: winAppData },
      existsSync: (p) => p === uvExe,
    });
    assert.equal(fromUvTools.found, true);
    assert.equal(detectSensitivePatterns(fromUvTools.locationLabel).length, 0);
    assert.ok(!fromUvTools.locationLabel.includes("SyntheticOwner"));

    const missing = locateColabCli({
      platform: "win32",
      env: { PATH: "", USERPROFILE: winHome },
      existsSync: () => false,
    });
    assert.equal(missing.found, false);
  });
});

describe("T02 ColabReadOnlyAdapter via shared Hub public interface", () => {
  it("parses normal balance, burn rate, 3-state runtime ownership, masked account alias, and enforces readonly capability", async () => {
    const db = new HubDatabase(":memory:");
    const alpha = db.upsertAliasProject({ projectAlias: "角色训练项目" });
    const beta = db.upsertAliasProject({ projectAlias: "另一个无关项目" });

    const fixedNow = new Date("2026-12-28T10:15:30.000Z");
    const { runner, calls } = createScriptedRunner((args) => {
      const cmd = args[0];
      if (cmd === "version") {
        return { stdout: "Version: 0.8.1\n" };
      }
      if (cmd === "usage") {
        return {
          stdout: [
            "Current balance: 88.50 compute units",
            "Usage rate: 2.35/hr",
            "Active assignments: 3",
          ].join("\n"),
        };
      }
      if (cmd === "sessions") {
        return {
          stdout: [
            "[colab] Pruned 1 stale local session(s).",
            "[aihub-job-101] m-s-hub-001 | Hardware: T4 | Shape: Standard | Variant: GPU",
            "[manual-notebook] m-s-ext-002 | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT",
            "[?] m-s-unk-003 | Hardware: L4 | Shape: Standard | Variant: GPU",
          ].join("\n"),
        };
      }
      if (cmd === "status") {
        return {
          stdout: [
            "[aihub-job-101] m-s-hub-001 | Hardware: T4 | Shape: Standard | Variant: GPU | Status: BUSY (train_smoke.py)",
            "  Last Execution: C:\\Users\\FakeDev\\Projects\\train_smoke.py at 2026-12-28T10:14:00Z",
            "[manual-notebook] m-s-ext-002 | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT | Status: IDLE",
          ].join("\n"),
        };
      }
      if (cmd === "whoami") {
        return {
          stdout: [
            "Auth provider: oauth2",
            "Email: sample.tester@example.com",
            "Audience: 000000000000-synthetic.apps.googleusercontent.com",
            "Expires in: 55m",
            "Scopes:",
            "  - https://www.googleapis.com/auth/colaboratory",
            "  - https://www.googleapis.com/auth/userinfo.email",
          ].join("\n"),
        };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const ownedLookup = new InMemoryOwnedRuntimeLookup([
      {
        endpoint: "m-s-hub-001",
        sessionName: "aihub-job-101",
        projectId: alpha.projectId,
        jobId: "job-101",
        origin: "hub_owned",
      },
    ]);

    const colabAdapter = new ColabReadOnlyAdapter({
      runner,
      ownedRuntimeLookup: ownedLookup,
      freshTtlMs: 0,
      now: () => fixedNow,
    });

    const service = new HubService({
      db,
      adapters: new AdapterRegistry([colabAdapter, createFlowAdapter({ env: {} }), createAiStudioAdapter()]),
    });

    const { snapshot, isError } = await service.openHub(
      { projectId: alpha.projectId, refresh: true },
      HEADLESS_HOST,
    );

    assert.equal(isError, false);
    const colab = snapshot.platforms.find((p) => p.id === "colab");
    assert.ok(colab);

    // Dependency, connection, and strict readonly capability
    assert.equal(colab.connectionStatus, "connected");
    assert.equal(colab.capabilityLevel, "readonly");
    assert.equal(colab.capabilityLevelLabel, "仅只读");
    assert.equal(colab.dependency?.installed, true);
    assert.equal(colab.dependency?.version, "0.8.1");
    assert.equal(colab.sampledAt, "2026-12-28T10:15:30.000Z");
    assert.equal(colab.freshness, "verified");
    assert.ok(colab.balanceDisclosure?.includes("混合总余额"));
    assert.ok(colab.balanceDisclosure?.includes("非纯赠额"));
    assert.ok(colab.capabilityDisclaimer?.includes("Windows 只读查询成功不代表算力创建/执行/释放能力已验证"));

    // Metrics exact parity
    const totalCu = colab.metrics.find((m) => m.key === "total_cu");
    const burnRate = colab.metrics.find((m) => m.key === "burn_rate");
    const activeRuntimes = colab.metrics.find((m) => m.key === "active_runtimes");
    assert.equal(totalCu?.value, 88.5);
    assert.equal(totalCu?.displayValue, "88.50 CU");
    assert.ok(totalCu?.label.includes("非纯赠额"));
    assert.equal(burnRate?.value, 2.35);
    assert.equal(burnRate?.displayValue, "2.35 CU/h");
    assert.equal(activeRuntimes?.value, 3);
    assert.equal(activeRuntimes?.displayValue, "3 个");

    // 3-state ownership classification
    assert.equal(colab.runtimeListStatus, "verified");
    assert.equal(colab.runtimes?.length, 3);
    const rtHub = colab.runtimes?.find((r) => r.id === "m-s-hub-001");
    const rtExt = colab.runtimes?.find((r) => r.id === "m-s-ext-002");
    const rtUnk = colab.runtimes?.find((r) => r.id === "m-s-unk-003");
    assert.equal(rtHub?.ownership, "hub_owned");
    assert.equal(rtHub?.ownershipLabel, "本任务自建");
    assert.equal(rtHub?.stopAllowed, false);
    assert.ok(rtHub?.status.includes("BUSY"));
    assert.equal(rtExt?.ownership, "external_owned");
    assert.equal(rtExt?.ownershipLabel, "其他来源");
    assert.equal(rtExt?.stopAllowed, false);
    assert.equal(rtUnk?.ownership, "ownership_unknown");
    assert.equal(rtUnk?.ownershipLabel, "归属未知（禁停）");
    assert.equal(rtUnk?.stopAllowed, false);

    // Cross-project safety: for Project Beta, Alpha's hub_owned runtime must be external_owned!
    const betaRes = await service.getStatus(
      { projectId: beta.projectId, refresh: true },
      HEADLESS_HOST,
    );
    const betaColab = betaRes.snapshot.platforms.find((p) => p.id === "colab");
    const betaViewOfAlphaRt = betaColab?.runtimes?.find((r) => r.id === "m-s-hub-001");
    assert.equal(betaViewOfAlphaRt?.ownership, "external_owned");

    // Redaction check: raw email and personal Windows path must NEVER appear in snapshot or text
    const text = formatSnapshotAsText(snapshot);
    const serialized = JSON.stringify(snapshot);
    assert.ok(!serialized.includes("sample.tester@example.com"));
    assert.ok(!text.includes("sample.tester@example.com"));
    assert.ok(!serialized.includes("FakeDev"));
    assert.ok(!text.includes("FakeDev"));
    assert.equal(detectSensitivePatterns(serialized).length, 0);
    assert.equal(detectSensitivePatterns(text).length, 0);

    // Text parity check
    assert.ok(text.includes("google-colab-cli — 已安装 v0.8.1"));
    assert.ok(text.includes("88.50 CU"));
    assert.ok(text.includes("2.35 CU/h"));
    assert.ok(text.includes("账户混合总余额"));
    assert.ok(text.includes("本任务自建"));
    assert.ok(text.includes("其他来源"));
    assert.ok(text.includes("归属未知（禁停）"));
    assert.ok(text.includes("2026-12-28T10:15:30.000Z"));
    assert.ok(text.includes("Windows 只读查询成功不代表算力创建/执行/释放能力已验证"));

    // Zero mutating side-effect calls
    const mutatingCalls = calls.filter((c) => MUTATING_SUBCOMMANDS.includes(c.args[0] ?? ""));
    assert.equal(mutatingCalls.length, 0);
    assert.ok(calls.every((c) => isReadOnlyColabArgs(c.args)));

    db.close();
  });

  it("handles zero active sessions cleanly without redundant colab status invocation", async () => {
    const { runner, calls } = createScriptedRunner((args) => {
      if (args[0] === "version") return { stdout: "Version: 0.8.1\n" };
      if (args[0] === "usage") {
        return {
          stdout: "Current balance: 120.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n",
        };
      }
      if (args[0] === "sessions") {
        return { stdout: "[colab] No active sessions found on server.\n" };
      }
      if (args[0] === "whoami") {
        return { stdout: "Auth provider: oauth2\nEmail: zero.case@example.com\nScopes:\n  - https://www.googleapis.com/auth/colaboratory\n" };
      }
      throw new Error(`Unexpected call: ${args.join(" ")}`);
    });

    const adapter = new ColabReadOnlyAdapter({ runner, freshTtlMs: 0 });
    const summary = await adapter.getStatus({ projectId: null, refresh: true });

    assert.equal(summary.connectionStatus, "connected");
    assert.equal(summary.capabilityLevel, "readonly");
    assert.equal(summary.runtimes?.length, 0);
    assert.equal(summary.runtimeListStatus, "verified");
    assert.equal(calls.some((c) => c.args[0] === "status"), false);
  });

  it("returns clear install guidance without crashing when Colab CLI is not installed", async () => {
    const { runner, calls } = createScriptedRunner(() => ({}), { found: false });
    const db = new HubDatabase(":memory:");
    const service = new HubService({
      db,
      adapters: new AdapterRegistry([
        new ColabReadOnlyAdapter({ runner }),
        createFlowAdapter({ env: {} }),
        createAiStudioAdapter(),
      ]),
    });

    const { snapshot, isError } = await service.getStatus({}, HEADLESS_HOST);
    assert.equal(isError, false);
    const colab = snapshot.platforms.find((p) => p.id === "colab");
    assert.ok(colab);
    assert.equal(colab.connectionStatus, "unconfigured");
    assert.equal(colab.capabilityLevel, "unconfigured");
    assert.equal(colab.dependency?.installed, false);
    assert.ok(colab.dependency?.installGuide?.includes("google-colab-cli"));
    assert.equal(colab.officialUrl, "https://colab.research.google.com/");
    for (const metric of colab.metrics) {
      assert.equal(metric.value, null);
      assert.equal(metric.displayValue, "未知");
    }
    assert.equal(calls.length, 0);
    db.close();
  });

  it("returns AUTH_REQUIRED for unauthenticated OAuth2 or ADC sessions without triggering login", async () => {
    const authSamples = [
      {
        label: "OAuth2 EOF prompt",
        stderr:
          "To authorize colab-cli, visit this URL in any browser:\n  https://accounts.google.com/o/oauth2/auth\nEnter the authorization code: EOFError",
      },
      {
        label: "ADC missing",
        stderr:
          "No valid default credentials found. To authenticate, run:\n  gcloud auth application-default login",
      },
      {
        label: "HTTP 401 revoked",
        stderr: "[colab] Warning: failed to fetch compute-unit info: 401 Unauthorized invalid_token",
      },
    ];

    for (const sample of authSamples) {
      const { runner, calls } = createScriptedRunner((args) => {
        if (args[0] === "version") return { stdout: "Version: 0.8.1\n" };
        return { exitCode: 1, stderr: sample.stderr };
      });
      const adapter = new ColabReadOnlyAdapter({ runner, freshTtlMs: 0 });
      const summary = await adapter.getStatus({ projectId: "proj-auth", refresh: true });

      assert.equal(summary.connectionStatus, "disconnected", sample.label);
      assert.equal(summary.capabilityLevel, "unconfigured", sample.label);
      assert.equal(summary.error?.code, HUB_ERROR_CODES.AUTH_REQUIRED, sample.label);
      assert.equal(summary.error?.possibleCharge, false, sample.label);
      assert.equal(summary.dependency?.installed, true, sample.label);
      assert.equal(summary.dependency?.version, "0.8.1", sample.label);
      for (const m of summary.metrics) {
        assert.equal(m.value, null, sample.label);
        assert.equal(m.displayValue, "未知", sample.label);
      }
      assert.equal(
        calls.some((c) => c.args[0] === "login"),
        false,
        "Must never trigger interactive colab login",
      );
    }
  });

  it("marks fields as unknown and emits format-change warning when upstream CLI output changes", async () => {
    // Case A: usage output changed completely
    const usageChanged = createScriptedRunner((args) => {
      if (args[0] === "version") return { stdout: "Version: 0.9.0\n" };
      if (args[0] === "usage") {
        return { stdout: "Compute Credits Summary\nRemaining: N/A\n" };
      }
      return { stdout: "" };
    });

    const adapterA = new ColabReadOnlyAdapter({ runner: usageChanged.runner, freshTtlMs: 0 });
    const summaryA = await adapterA.getStatus({ projectId: "proj-fmt", refresh: true });

    assert.equal(summaryA.connectionStatus, "degraded");
    assert.equal(summaryA.capabilityLevel, "readonly");
    assert.equal(summaryA.freshness, "unverified");
    assert.equal(summaryA.runtimeListStatus, "unknown");
    assert.ok(summaryA.error?.message.includes("格式发生变化"));
    for (const m of summaryA.metrics) {
      assert.equal(m.value, null, "Must never fabricate 0 when format changes");
      assert.equal(m.displayValue, "未知");
      assert.equal(m.source, "unknown");
    }

    // Case B: usage parses, but sessions output changed format
    const sessionsChanged = createScriptedRunner((args) => {
      if (args[0] === "version") return { stdout: "Version: 0.9.0\n" };
      if (args[0] === "usage") {
        return {
          stdout: "Current balance: 50.00 compute units\nUsage rate: 1.00/hr\nActive assignments: 1\n",
        };
      }
      if (args[0] === "sessions") {
        return { stdout: "RUNTIME_ID  GPU_TYPE\nrt-999      A100\n" };
      }
      if (args[0] === "whoami") {
        return { stdout: "Auth provider: oauth2\nEmail: fmt.user@example.com\n" };
      }
      return { stdout: "" };
    });

    const adapterB = new ColabReadOnlyAdapter({ runner: sessionsChanged.runner, freshTtlMs: 0 });
    const summaryB = await adapterB.getStatus({ projectId: "proj-fmt", refresh: true });

    assert.equal(summaryB.connectionStatus, "degraded");
    assert.equal(summaryB.runtimeListStatus, "unknown");
    assert.equal(summaryB.runtimes?.length, 0);
    assert.ok(summaryB.error?.message.includes("colab sessions 输出格式发生变化"));
  });

  it("preserves prior verified readings and original sampledAt as stale on timeout, including across restart via JSON cache", async () => {
    const tempDir = createTempDir("ai-hub-colab-cache-");
    const cacheFilePath = path.join(tempDir, "colab-readonly-cache.json");

    try {
      let currentClock = new Date("2026-12-28T08:00:00.000Z");
      let shouldTimeout = false;

      const { runner } = createScriptedRunner((args) => {
        if (args[0] === "version") return { stdout: "Version: 0.8.1\n" };
        if (shouldTimeout) {
          return { exitCode: null, timedOut: true, signal: "SIGTERM", durationMs: 15000 };
        }
        if (args[0] === "usage") {
          return {
            stdout: "Current balance: 64.25 compute units\nUsage rate: 1.50/hr\nActive assignments: 1\n",
          };
        }
        if (args[0] === "sessions") {
          return {
            stdout: "[?] m-s-orphan-77 | Hardware: T4 | Shape: Standard | Variant: GPU\n",
          };
        }
        if (args[0] === "whoami") {
          return {
            stdout: "Auth provider: oauth2\nEmail: cache.owner@example.com\nScopes:\n  - https://www.googleapis.com/auth/colaboratory\n",
          };
        }
        return { stdout: "" };
      });

      const db = new HubDatabase(":memory:");
      const project = db.upsertAliasProject({ projectAlias: "陈旧缓存验证项目" });

      const adapter1 = new ColabReadOnlyAdapter({
        runner,
        cacheFilePath,
        commandTimeoutMs: 200,
        freshTtlMs: 0,
        now: () => currentClock,
      });

      const service1 = new HubService({
        db,
        adapters: new AdapterRegistry([adapter1, createFlowAdapter({ env: {} }), createAiStudioAdapter()]),
      });

      // Step 1: Verified sampling at T1
      const first = await service1.getStatus(
        { projectId: project.projectId, refresh: true },
        HEADLESS_HOST,
      );
      const colab1 = first.snapshot.platforms.find((p) => p.id === "colab");
      assert.equal(colab1?.connectionStatus, "connected");
      assert.equal(colab1?.freshness, "verified");
      assert.equal(colab1?.sampledAt, "2026-12-28T08:00:00.000Z");
      assert.equal(colab1?.metrics.find((m) => m.key === "total_cu")?.value, 64.25);

      // Verify persisted JSON cache exists and contains ZERO sensitive patterns
      assert.ok(fs.existsSync(cacheFilePath));
      const persistedRaw = fs.readFileSync(cacheFilePath, "utf-8");
      assert.equal(detectSensitivePatterns(persistedRaw).length, 0);
      assert.ok(!persistedRaw.includes("cache.owner@example.com"));

      // Step 2: Refresh at T2 times out -> MUST preserve T1 values & T1 sampledAt, marked stale
      currentClock = new Date("2026-12-28T08:05:00.000Z");
      shouldTimeout = true;

      const second = await service1.getStatus(
        { projectId: project.projectId, refresh: true },
        HEADLESS_HOST,
      );
      const colab2 = second.snapshot.platforms.find((p) => p.id === "colab");
      assert.equal(colab2?.connectionStatus, "degraded");
      assert.equal(colab2?.capabilityLevel, "readonly");
      assert.equal(colab2?.freshness, "stale");
      assert.equal(colab2?.sampledAt, "2026-12-28T08:00:00.000Z", "Must preserve original T1 sampledAt");
      assert.equal(colab2?.metrics.find((m) => m.key === "total_cu")?.value, 64.25);
      assert.equal(colab2?.metrics.find((m) => m.key === "total_cu")?.freshness, "stale");
      assert.equal(colab2?.metrics.find((m) => m.key === "burn_rate")?.value, 1.5);
      assert.equal(colab2?.runtimeListStatus, "stale");
      assert.equal(colab2?.runtimes?.length, 1);
      assert.ok(colab2?.staleReason?.includes("超时"));
      assert.equal(colab2?.error?.possibleCharge, false);

      const staleText = formatSnapshotAsText(second.snapshot);
      assert.ok(staleText.includes("陈旧数据"));
      assert.ok(staleText.includes("2026-12-28T08:00:00.000Z"));
      assert.ok(staleText.includes("64.25 CU"));

      // Step 3: Fresh adapter instance after simulated restart recovers stale cache from JSON file
      const adapterAfterRestart = new ColabReadOnlyAdapter({
        runner,
        cacheFilePath,
        commandTimeoutMs: 200,
        freshTtlMs: 0,
        now: () => new Date("2026-12-28T08:10:00.000Z"),
      });
      const recovered = await adapterAfterRestart.getStatus({
        projectId: project.projectId,
        refresh: true,
      });
      assert.equal(recovered.freshness, "stale");
      assert.equal(recovered.sampledAt, "2026-12-28T08:00:00.000Z");
      assert.equal(recovered.metrics.find((m) => m.key === "total_cu")?.value, 64.25);

      db.close();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces real OS subprocess timeout cleanup and whitelist inside ProcessColabCliRunner", async () => {
    const tempDir = createTempDir("ai-hub-colab-proc-");
    try {
      // Create a JS script named `usage` so `node usage` acts as a real slow child process
      fs.writeFileSync(
        path.join(tempDir, "usage"),
        "setTimeout(() => { console.log('too late'); }, 30000);\n",
        "utf-8",
      );

      const runner = new ProcessColabCliRunner({ cwd: tempDir });

      // Mutating command must be rejected BEFORE any process is spawned
      await assert.rejects(
        () => runner.exec(process.execPath, ["stop"], { timeoutMs: 200 }),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
      );

      // Slow read-only command must time out promptly and terminate cleanly
      const result = await runner.exec(process.execPath, ["usage"], { timeoutMs: 150 });
      assert.equal(result.timedOut, true);
      assert.ok(result.durationMs < 5000, `Expected fast timeout termination, got ${result.durationMs}ms`);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("isolates Colab failure/exception without affecting Flow and AI Studio cards", async () => {
    const crashingColab: PlatformAdapter = {
      id: "colab",
      displayName: "Google Colab",
      officialUrl: "https://colab.research.google.com/",
      async getStatus() {
        throw new Error("Simulated Colab CLI crash at C:\\Users\\HiddenUser\\bin\\colab.exe");
      },
    };

    const db = new HubDatabase(":memory:");
    const service = new HubService({
      db,
      adapters: new AdapterRegistry([
        crashingColab,
        createFlowAdapter({ env: {} }),
        createAiStudioAdapter(),
      ]),
    });

    const { snapshot, isError } = await service.getStatus({}, HEADLESS_HOST);
    assert.equal(isError, false);
    assert.equal(snapshot.platforms.length, 3);

    const colab = snapshot.platforms.find((p) => p.id === "colab");
    const flow = snapshot.platforms.find((p) => p.id === "flow");
    const aistudio = snapshot.platforms.find((p) => p.id === "aistudio");

    assert.equal(colab?.connectionStatus, "disconnected");
    assert.equal(colab?.error?.code, HUB_ERROR_CODES.ADAPTER_UNAVAILABLE);
    assert.equal(colab?.error?.possibleCharge, false);
    assert.equal(detectSensitivePatterns(JSON.stringify(colab)).length, 0);

    // Remaining two platforms stay completely intact
    assert.equal(flow?.connectionStatus, "unconfigured");
    assert.equal(flow?.error, undefined);
    assert.equal(aistudio?.connectionStatus, "unconfigured");
    assert.equal(aistudio?.error, undefined);

    db.close();
  });
});
