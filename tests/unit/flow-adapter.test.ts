import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AdapterRegistry,
  FlowReadOnlyAdapter,
  createAiStudioAdapter,
  createColabAdapter,
  flowAdapter,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { HubService, formatSnapshotAsText } from "../../src/server/snapshot.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  isHubError,
  type HostDiagnostics,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const {
  FLOW_OFFICIAL_URL,
  GFLOW_BASELINE_VERSION,
  InMemoryFlowReadOnlyCache,
  NodeFlowCommandExecutor,
  DefaultFlowExecutableLocator,
  assertReadOnlyArgv,
} = flowAdapter;

const HEADLESS_HOST: HostDiagnostics = {
  clientName: "t03-unit-client",
  clientVersion: "1.0.0",
  protocolVersion: "2025-11-25",
  supportsMcpUi: false,
  supportsAntigravityAuxPane: false,
  uiRenderMode: "text_only",
  uiRenderNote: "测试客户端仅验证结构化快照与文字摘要。",
};

interface MockCallRecord {
  action: flowAdapter.FlowReadOnlyAction;
  argv: readonly string[];
}

function createStaticLocator(found: boolean, locationLabel = "隔离目录（Scripts/gflow.exe）"): flowAdapter.FlowExecutableLocator {
  return {
    locate: () => ({
      found,
      disabled: false,
      executablePath: found ? "C:\\IsolatedMock\\Scripts\\gflow.exe" : null,
      source: found ? "option_dir" : "none",
      locationLabel: found ? locationLabel : "未在隔离配置或本机 PATH 中检测到 gflow-cli",
    }),
  };
}

function createScriptedExecutor(
  handler: (req: flowAdapter.FlowCommandRequest) => flowAdapter.FlowCommandResult,
): { executor: flowAdapter.FlowCommandExecutor; calls: MockCallRecord[] } {
  const calls: MockCallRecord[] = [];
  const executor: flowAdapter.FlowCommandExecutor = {
    async run(req) {
      calls.push({ action: req.action, argv: [...req.argv] });
      return handler(req);
    },
  };
  return { executor, calls };
}

const NOT_INSTALLED_COLAB_RUNNER: ColabCliRunner = {
  async locate() {
    return {
      found: false,
      locationLabel: "未检测到本机 colab 可执行文件",
      checkedHints: ["PATH", "~/.local/bin/"],
    };
  },
  async exec() {
    throw new Error("Should not execute when Colab CLI is not installed");
  },
};

function createHubWithFlow(adapter: FlowReadOnlyAdapter): { db: HubDatabase; service: HubService } {
  const db = new HubDatabase(":memory:");
  const registry = new AdapterRegistry([
    createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
    adapter,
    createAiStudioAdapter(),
  ]);
  const service = new HubService({ db, adapters: registry });
  return { db, service };
}

describe("T03 FlowReadOnlyAdapter: locator, version pinning, disable switch, and risk notice", () => {
  it("reports uninstalled gflow-cli with uv Python 3.13 pinned v0.124.0 guide, risk notice, official URL, and unknown metrics", async () => {
    const { executor, calls } = createScriptedExecutor(() => {
      throw new Error("Executor must not be called when gflow is not installed");
    });
    const adapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(false),
      executor,
    });
    const { db, service } = createHubWithFlow(adapter);

    try {
      const { snapshot, isError } = await service.getStatus(
        { projectAlias: "Flow未安装验证" },
        HEADLESS_HOST,
      );
      assert.equal(isError, false);
      assert.equal(calls.length, 0, "Uninstalled flow adapter must make zero CLI calls");

      const flow = snapshot.platforms.find((p) => p.id === "flow");
      assert.ok(flow);
      assert.equal(flow.connectionStatus, "unconfigured");
      assert.equal(flow.capabilityLevel, "unconfigured");
      assert.equal(flow.officialUrl, FLOW_OFFICIAL_URL);
      assert.equal(flow.dependency?.installed, false);
      assert.equal(flow.dependency?.expectedVersion, GFLOW_BASELINE_VERSION);
      assert.equal(flow.dependency?.versionStatus, "not_installed");
      assert.ok(flow.dependency?.installHint?.includes("uv"));
      assert.ok(flow.dependency?.installHint?.includes("3.13"));
      assert.ok(flow.dependency?.installHint?.includes("0.124.0"));
      assert.ok(flow.riskNotice?.includes("非官方"));
      assert.ok(flow.riskNotice?.includes("风控"));
      assert.equal(flow.sampledAt, null);

      assert.deepEqual(
        flow.metrics.map((m) => m.key),
        ["daily_flow_credits", "monthly_flow_credits", "other_ai_credits", "image_quota"],
      );
      for (const metric of flow.metrics) {
        assert.equal(metric.value, null);
        assert.equal(metric.displayValue, "未知");
        assert.equal(metric.source, "unknown");
      }
      const otherAi = flow.metrics.find((m) => m.key === "other_ai_credits");
      assert.equal(otherAi?.autoFallbackAllowed, false);

      const text = formatSnapshotAsText(snapshot);
      assert.ok(text.includes(FLOW_OFFICIAL_URL));
      assert.ok(text.includes("0.124.0"));
      assert.ok(text.includes("非官方"));
      assert.equal(detectSensitivePatterns(JSON.stringify(snapshot)).length, 0);
      assert.equal(detectSensitivePatterns(text).length, 0);
    } finally {
      db.close();
    }
  });

  it("supports individually disabling Flow without affecting Colab or AI Studio", async () => {
    const { executor, calls } = createScriptedExecutor(() => {
      throw new Error("Executor must not be called when Flow is disabled");
    });
    const adapter = new FlowReadOnlyAdapter({
      disabled: true,
      executor,
    });
    const { db, service } = createHubWithFlow(adapter);

    try {
      const { snapshot } = await service.getStatus({ projectAlias: "Flow单独禁用" }, HEADLESS_HOST);
      assert.equal(calls.length, 0);
      const flow = snapshot.platforms.find((p) => p.id === "flow");
      const colab = snapshot.platforms.find((p) => p.id === "colab");
      const aistudio = snapshot.platforms.find((p) => p.id === "aistudio");

      assert.equal(flow?.disabled, true);
      assert.equal(flow?.guardState, "disabled");
      assert.equal(flow?.dependency?.versionStatus, "disabled");
      assert.equal(flow?.officialUrl, FLOW_OFFICIAL_URL);
      assert.equal(colab?.connectionStatus, "unconfigured");
      assert.equal(aistudio?.connectionStatus, "unconfigured");
    } finally {
      db.close();
    }
  });

  it("validates isolated directories, rejects unsafe URL/traversal/wrapper paths, and never leaks personal paths", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-gflow-iso-"));
    try {
      const scriptsDir = path.join(tempDir, "Scripts");
      fs.mkdirSync(scriptsDir, { recursive: true });
      const fakeExe = path.join(scriptsDir, "gflow.exe");
      fs.writeFileSync(fakeExe, "stub", "utf-8");

      const dirLocator = new DefaultFlowExecutableLocator({
        isolatedDir: tempDir,
        platform: "win32",
        allowPathFallback: false,
      });
      const dirProbe = dirLocator.locate();
      assert.equal(dirProbe.found, true);
      assert.equal(dirProbe.source, "option_dir");
      assert.equal(dirProbe.locationLabel, "隔离安装目录（Scripts/gflow.exe）");
      assert.equal(detectSensitivePatterns(dirProbe.locationLabel).length, 0);

      // Reject URL in AI_HUB_GFLOW_BIN
      const urlLocator = new DefaultFlowExecutableLocator({
        env: { AI_HUB_GFLOW_BIN: "https://evil.example/gflow.exe" },
        allowPathFallback: false,
      });
      const urlProbe = urlLocator.locate();
      assert.equal(urlProbe.found, false);
      assert.ok(urlProbe.warning?.includes("URL"));

      // Reject parent traversal (..)
      const traversalLocator = new DefaultFlowExecutableLocator({
        env: { AI_HUB_GFLOW_DIR: "D:\\Safe\\..\\Secret" },
        allowPathFallback: false,
      });
      const traversalProbe = traversalLocator.locate();
      assert.equal(traversalProbe.found, false);
      assert.ok(traversalProbe.warning?.includes(".."));

      // Reject Windows .cmd wrapper for shell-free security
      const cmdFile = path.join(tempDir, "gflow.cmd");
      fs.writeFileSync(cmdFile, "@echo off", "utf-8");
      const cmdLocator = new DefaultFlowExecutableLocator({
        executablePath: cmdFile,
        platform: "win32",
        allowPathFallback: false,
      });
      const cmdProbe = cmdLocator.locate();
      assert.equal(cmdProbe.found, false);
      assert.ok(cmdProbe.warning?.includes("gflow.exe"));
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("T03 FlowReadOnlyAdapter: multi-pool distinction, missing fields, and version mismatch", () => {
  it("distinguishes daily Flow credits, monthly Flow credits, other AI credits (no auto-fallback), and image quota with reset times", async () => {
    const fixedNow = new Date("2026-12-28T14:30:00.000Z");
    const { executor, calls } = createScriptedExecutor((req) => {
      if (req.action === "version") {
        return { exitCode: 0, stdout: "gflow-cli 0.124.0\n", stderr: "", timedOut: false };
      }
      if (req.action === "auth_status") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            authenticated: true,
            profile: "studio-demo",
            email: "creator.demo@example.com",
          }),
          stderr: "",
          timedOut: false,
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          channel: "flow",
          daily_flow_credits: {
            remaining: 45,
            limit: 50,
            reset_at: "2026-12-29T00:00:00Z",
          },
          monthly_flow_credits: {
            remaining: 820,
            limit: 1000,
            reset_at: "2027-01-15T00:00:00Z",
          },
          ai_credits: {
            remaining: 1200,
            reset_at: "2027-01-01T00:00:00Z",
          },
          image_quota: {
            remaining: 18,
            limit: 20,
            reset_at: "2026-12-29T00:00:00Z",
          },
        }),
        stderr: "",
        timedOut: false,
      };
    });

    const adapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(true),
      executor,
      now: () => fixedNow,
    });
    const { db, service } = createHubWithFlow(adapter);

    try {
      const { snapshot, isError } = await service.getStatus(
        { projectAlias: "Flow完整分项" },
        HEADLESS_HOST,
      );
      assert.equal(isError, false);
      assert.deepEqual(
        calls.map((c) => c.argv),
        [
          ["--version"],
          ["auth", "status", "--json"],
          ["credits", "user", "--json"],
        ],
      );

      const flow = snapshot.platforms.find((p) => p.id === "flow");
      assert.ok(flow);
      assert.equal(flow.connectionStatus, "connected");
      assert.equal(flow.capabilityLevel, "readonly");
      assert.equal(flow.sampledAt, "2026-12-28T14:30:00.000Z");
      assert.equal(flow.dependency?.detectedVersion, "0.124.0");
      assert.equal(flow.dependency?.versionStatus, "pinned_match");
      assert.equal(flow.accountAlias, "Flow 账号（studio-demo）");

      const daily = flow.metrics.find((m) => m.key === "daily_flow_credits");
      const monthly = flow.metrics.find((m) => m.key === "monthly_flow_credits");
      const otherAi = flow.metrics.find((m) => m.key === "other_ai_credits");
      const image = flow.metrics.find((m) => m.key === "image_quota");

      assert.equal(daily?.value, 45);
      assert.equal(daily?.displayValue, "45 / 50 积分");
      assert.equal(daily?.source, "platform_verified");
      assert.equal(daily?.freshness, "verified");
      assert.equal(daily?.resetAt, "2026-12-29T00:00:00.000Z");
      assert.ok(daily?.resetDisplay?.includes("2026-12-29 00:00 UTC"));

      assert.equal(monthly?.value, 820);
      assert.equal(monthly?.displayValue, "820 / 1000 积分");
      assert.equal(monthly?.source, "platform_verified");
      assert.equal(monthly?.resetAt, "2027-01-15T00:00:00.000Z");

      assert.equal(otherAi?.value, 1200);
      assert.equal(otherAi?.displayValue, "1200 AI 积分");
      assert.equal(otherAi?.source, "platform_verified");
      assert.equal(otherAi?.autoFallbackAllowed, false);
      assert.ok(otherAi?.note?.includes("默认不作为自动补扣池"));

      assert.equal(image?.value, 18);
      assert.equal(image?.displayValue, "剩余 18 / 20 次");
      assert.equal(image?.source, "platform_verified");
      assert.ok(image?.note?.includes("官网活动页"));

      assert.ok((flow.verificationBoundary?.cliVerifiedItems.length ?? 0) >= 4);
      assert.ok(
        flow.verificationBoundary?.officialWebOnlyItems.some((s) => s.includes("官网完整活动明细")),
      );

      // Email must NEVER leak into snapshot or text
      const text = formatSnapshotAsText(snapshot);
      assert.ok(text.includes("每日 Flow 积分: 45 / 50 积分"));
      assert.ok(text.includes("月度 Flow 积分: 820 / 1000 积分"));
      assert.ok(text.includes("默认不自动补扣"));
      assert.ok(text.includes("图片用量 / 可用次数: 剩余 18 / 20 次"));
      assert.ok(!JSON.stringify(snapshot).includes("creator.demo@example.com"));
      assert.equal(detectSensitivePatterns(JSON.stringify(snapshot)).length, 0);
      assert.equal(detectSensitivePatterns(text).length, 0);
      assert.equal(snapshot.tasks.externalSubmissionCount, 0);
    } finally {
      db.close();
    }
  });

  it("marks missing credit pools as 未知 (never 0) while preserving legitimate 0 and handles unsplit v0.124.0 balance honestly", async () => {
    // Part A: daily=0 (legitimate zero), monthly=null (missing), ai_credits omitted, image omitted
    const { executor: partialExec } = createScriptedExecutor((req) => {
      if (req.action === "version") {
        return { exitCode: 0, stdout: "gflow-cli 0.124.0", stderr: "", timedOut: false };
      }
      if (req.action === "auth_status") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ authenticated: true, email: "alice.member@example.com" }),
          stderr: "",
          timedOut: false,
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          daily_flow_credits: { remaining: 0 },
          monthly_flow_credits: null,
        }),
        stderr: "",
        timedOut: false,
      };
    });

    const partialAdapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(true),
      executor: partialExec,
      now: () => new Date("2026-12-28T15:00:00.000Z"),
    });
    const partialRes = await partialAdapter.getStatus({ projectId: "p1", refresh: true });

    assert.equal(partialRes.connectionStatus, "degraded");
    assert.equal(partialRes.capabilityLevel, "readonly");
    assert.equal(partialRes.accountAlias, "Flow 账号（ali*** · 已脱敏）");
    assert.equal(detectSensitivePatterns(JSON.stringify(partialRes)).length, 0);

    const daily = partialRes.metrics.find((m) => m.key === "daily_flow_credits");
    const monthly = partialRes.metrics.find((m) => m.key === "monthly_flow_credits");
    const otherAi = partialRes.metrics.find((m) => m.key === "other_ai_credits");
    const image = partialRes.metrics.find((m) => m.key === "image_quota");

    assert.equal(daily?.value, 0, "Legitimate numeric 0 must be preserved");
    assert.equal(daily?.displayValue, "0 积分");
    assert.equal(daily?.source, "platform_verified");
    assert.equal(daily?.resetAt, null);
    assert.ok(daily?.resetDisplay?.includes("未知"));

    assert.equal(monthly?.value, null, "Missing monthly pool must NEVER be guessed as 0");
    assert.equal(monthly?.displayValue, "未知");
    assert.equal(monthly?.source, "unknown");

    assert.equal(otherAi?.value, null, "Omitted AI credits must NEVER be guessed as 0");
    assert.equal(otherAi?.displayValue, "未知");
    assert.equal(otherAi?.source, "unknown");
    assert.equal(otherAi?.autoFallbackAllowed, false);

    assert.equal(image?.value, null, "Omitted image quota must NEVER be guessed as 0");
    assert.equal(image?.displayValue, "未知");
    assert.equal(image?.source, "unknown");

    assert.ok(
      partialRes.verificationBoundary?.officialWebOnlyItems.some((item) => item.includes("月度 Flow")),
    );
    assert.ok(
      partialRes.verificationBoundary?.officialWebOnlyItems.some((item) => item.includes("重置时间")),
    );

    // Part B: upstream v0.124.0 combined-only credits JSON (sku/tier/subscription_credits null) + version mismatch
    const { executor: combinedExec } = createScriptedExecutor((req) => {
      if (req.action === "version") {
        return { exitCode: 0, stdout: "gflow-cli 0.126.1", stderr: "", timedOut: false };
      }
      if (req.action === "auth_status") {
        return { exitCode: 0, stdout: JSON.stringify({ authenticated: true }), stderr: "", timedOut: false };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          credits: 450,
          sku: null,
          service_tier: null,
          user_paygate_tier: null,
          subscription_credits: null,
        }),
        stderr: "",
        timedOut: false,
      };
    });

    const combinedAdapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(true),
      executor: combinedExec,
    });
    const combinedRes = await combinedAdapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(combinedRes.dependency?.detectedVersion, "0.126.1");
    assert.equal(combinedRes.dependency?.versionStatus, "version_mismatch");
    assert.equal(combinedRes.connectionStatus, "degraded");

    const totalCombined = combinedRes.metrics.find((m) => m.key === "flow_total_credits");
    const combinedDaily = combinedRes.metrics.find((m) => m.key === "daily_flow_credits");
    const combinedMonthly = combinedRes.metrics.find((m) => m.key === "monthly_flow_credits");
    assert.equal(totalCombined?.value, 450);
    assert.equal(totalCombined?.source, "platform_verified");
    assert.equal(combinedDaily?.value, null);
    assert.equal(combinedDaily?.displayValue, "未知");
    assert.equal(combinedMonthly?.value, null);
    assert.equal(combinedMonthly?.displayValue, "未知");
  });
});

describe("T03 FlowReadOnlyAdapter: strict read-only whitelist and zero forbidden invocations", () => {
  it("hard-blocks generation, upload, local asset write, recharge, browser login, and external paid providers with 0 executor calls", async () => {
    const { executor, calls } = createScriptedExecutor(() => ({
      exitCode: 0,
      stdout: "{}",
      stderr: "",
      timedOut: false,
    }));
    const adapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(true),
      executor,
    });

    const forbiddenActions = [
      "generate_image",
      "generate_video",
      "upload_asset",
      "write_local_asset",
      "top_up",
      "recharge",
      "gemini_api",
      "switch_provider",
      "auth_login",
      "auth_renew",
      "mcp_run",
    ];

    for (const action of forbiddenActions) {
      assert.throws(
        () => adapter.assertAllowedOperation(action),
        (err: unknown) =>
          isHubError(err) &&
          err.code === HUB_ERROR_CODES.READ_ONLY_BLOCKED &&
          err.possibleCharge === false &&
          err.retryable === false,
        `Forbidden action "${action}" must be blocked`,
      );
    }

    const forbiddenArgvs: string[][] = [
      ["generate", "image", "--prompt", "cat"],
      ["video", "veo", "--prompt", "dog"],
      ["upload", "reference.png"],
      ["download", "--output", "out.png"],
      ["billing", "topup"],
      ["credits", "user", "--refresh"],
      ["credits", "user", "--provider", "gemini"],
      ["credits", "user", "--provider", "elevenlabs"],
      ["auth", "login"],
      ["auth", "renew"],
      ["mcp", "run", "--no-spend"],
      ["credits", "user", "--json", "; rm -rf /"],
    ];

    for (const argv of forbiddenArgvs) {
      assert.throws(
        () => assertReadOnlyArgv(argv),
        (err: unknown) =>
          isHubError(err) &&
          err.code === HUB_ERROR_CODES.READ_ONLY_BLOCKED &&
          err.possibleCharge === false,
        `Forbidden argv ${JSON.stringify(argv)} must be blocked`,
      );
    }

    assert.equal(calls.length, 0, "Zero forbidden invocations may ever reach the executor");
  });

  it("NodeFlowCommandExecutor runs whitelisted --version with shell:false and rejects non-whitelisted args before spawn", async () => {
    const nodeExecutor = new NodeFlowCommandExecutor();

    // Real subprocess check using node.exe --version (whitelisted read-only argv!)
    const versionRes = await nodeExecutor.run({
      action: "version",
      executablePath: process.execPath,
      argv: ["--version"],
      timeoutMs: 5000,
    });
    assert.equal(versionRes.exitCode, 0);
    assert.equal(versionRes.timedOut, false);
    assert.match(versionRes.stdout.trim(), /^v\d+\.\d+\.\d+/);

    // Must reject arbitrary script execution before spawning
    await assert.rejects(
      () =>
        nodeExecutor.run({
          action: "version",
          executablePath: process.execPath,
          argv: ["-e", "process.exit(0)"],
          timeoutMs: 5000,
        }),
      (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.READ_ONLY_BLOCKED,
    );
  });
});

describe("T03 FlowReadOnlyAdapter: auth failure, verification lockout, 429 backoff + stale snapshot, format drift, redaction, and fault isolation", () => {
  it("handles unauthenticated / expired session (AUTH_REQUIRED) without calling credits user or launching browser", async () => {
    const { executor, calls } = createScriptedExecutor((req) => {
      if (req.action === "version") {
        return { exitCode: 0, stdout: "gflow-cli 0.124.0", stderr: "", timedOut: false };
      }
      return {
        exitCode: 1,
        stdout: JSON.stringify({
          authenticated: false,
          error: "Session cookie expired (401 Unauthorized) at C:\\Users\\PrivateUser\\gflow\\cookies.json __Secure-1PSID=secret999",
        }),
        stderr: "",
        timedOut: false,
      };
    });

    const adapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(true),
      executor,
      now: () => new Date("2026-12-28T16:00:00.000Z"),
    });

    const summary = await adapter.getStatus({ projectId: "p1", refresh: true });
    assert.deepEqual(
      calls.map((c) => c.action),
      ["version", "auth_status"],
      "Must stop after auth_status failure and not call credits_user",
    );
    assert.equal(summary.connectionStatus, "disconnected");
    assert.equal(summary.error?.code, HUB_ERROR_CODES.AUTH_REQUIRED);
    assert.equal(summary.error?.possibleCharge, false);
    assert.equal(summary.officialUrl, FLOW_OFFICIAL_URL);
    assert.ok(summary.nextStep.includes("绝不自动弹出"));
    assert.equal(detectSensitivePatterns(JSON.stringify(summary)).length, 0);
    assert.ok(!JSON.stringify(summary).includes("PrivateUser"));
    assert.ok(!JSON.stringify(summary).includes("secret999"));
  });

  it("immediately halts retries on verification / anti-bot challenge until explicitly cleared", async () => {
    let phase: "challenge" | "ok" = "challenge";
    const { executor, calls } = createScriptedExecutor((req) => {
      if (req.action === "version") {
        return { exitCode: 0, stdout: "gflow-cli 0.124.0", stderr: "", timedOut: false };
      }
      if (phase === "challenge") {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "HTTP 403: reCAPTCHA verify you are human challenge required",
          timedOut: false,
        };
      }
      if (req.action === "auth_status") {
        return { exitCode: 0, stdout: JSON.stringify({ authenticated: true }), stderr: "", timedOut: false };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ daily_flow_credits: 50 }),
        stderr: "",
        timedOut: false,
      };
    });

    const adapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(true),
      executor,
    });

    const first = await adapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(first.error?.code, HUB_ERROR_CODES.VERIFICATION_REQUIRED);
    assert.equal(first.error?.retryable, false);
    assert.equal(first.error?.possibleCharge, false);
    assert.equal(first.guardState, "verification_halted");
    assert.equal(first.officialUrl, FLOW_OFFICIAL_URL);
    const callCountAfterChallenge = calls.length;

    // Subsequent calls MUST NOT invoke executor again while locked out!
    const second = await adapter.getStatus({ projectId: "p1", refresh: true });
    const third = await adapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(calls.length, callCountAfterChallenge, "Must make 0 additional CLI calls during challenge lockout");
    assert.equal(second.guardState, "verification_halted");
    assert.equal(third.error?.code, HUB_ERROR_CODES.VERIFICATION_REQUIRED);
    assert.equal(adapter.getGuardDiagnostics().challengeLocked, true);

    // After explicit user reset once handled on web page, read-only polling can resume
    phase = "ok";
    adapter.clearChallengeLockout();
    const resumed = await adapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(resumed.guardState, "normal");
    assert.equal(resumed.metrics.find((m) => m.key === "daily_flow_credits")?.value, 50);
  });

  it("handles 429 rate limit with safe backoff and preserves last verified snapshot as stale", async () => {
    let currentTimeMs = Date.parse("2026-12-28T17:00:00.000Z");
    let mode: "ok" | "rate_limit" | "timeout" = "ok";

    const { executor, calls } = createScriptedExecutor((req) => {
      if (req.action === "version") {
        return { exitCode: 0, stdout: "gflow-cli 0.124.0", stderr: "", timedOut: false };
      }
      if (req.action === "auth_status") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ authenticated: true, profile: "main-flow" }),
          stderr: "",
          timedOut: false,
        };
      }
      if (mode === "rate_limit") {
        return {
          exitCode: 1,
          stdout: JSON.stringify({ status_code: 429, error: "Too Many Requests", retry_after: 90 }),
          stderr: "",
          timedOut: false,
        };
      }
      if (mode === "timeout") {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "",
          timedOut: true,
          errorMessage: "ETIMEDOUT",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          daily_flow_credits: { remaining: 40, limit: 50, reset_at: "2026-12-29T00:00:00Z" },
          monthly_flow_credits: { remaining: 900, limit: 1000, reset_at: "2027-01-15T00:00:00Z" },
          ai_credits: { remaining: 600 },
          image_quota: { remaining: 15, limit: 20 },
        }),
        stderr: "",
        timedOut: false,
      };
    });

    const adapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(true),
      executor,
      cache: new InMemoryFlowReadOnlyCache(),
      now: () => new Date(currentTimeMs),
    });

    // 1. Initial successful read caches verified snapshot at 17:00:00Z
    const ok1 = await adapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(ok1.connectionStatus, "connected");
    assert.equal(ok1.sampledAt, "2026-12-28T17:00:00.000Z");
    assert.equal(ok1.metrics.find((m) => m.key === "daily_flow_credits")?.freshness, "verified");

    // 2. 5 minutes later, upstream returns 429 with Retry-After 90s -> preserves stale snapshot
    currentTimeMs += 5 * 60 * 1000;
    mode = "rate_limit";
    const rl1 = await adapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(rl1.connectionStatus, "degraded");
    assert.equal(rl1.guardState, "rate_limited");
    assert.equal(rl1.error?.code, HUB_ERROR_CODES.RATE_LIMITED);
    assert.equal(rl1.error?.possibleCharge, false);
    assert.equal(rl1.sampledAt, "2026-12-28T17:00:00.000Z", "Must preserve original sampledAt on stale snapshot");
    const staleDaily = rl1.metrics.find((m) => m.key === "daily_flow_credits");
    assert.equal(staleDaily?.value, 40);
    assert.equal(staleDaily?.freshness, "stale");

    const callsAfter429 = calls.length;

    // 3. 30 seconds later (still inside 90s backoff) -> 0 upstream calls!
    currentTimeMs += 30 * 1000;
    const rl2 = await adapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(calls.length, callsAfter429, "Must not hammer upstream during 429 backoff window");
    assert.equal(rl2.guardState, "rate_limited");
    assert.equal(rl2.metrics.find((m) => m.key === "daily_flow_credits")?.freshness, "stale");

    // 4. After 90s backoff expires, simulate timeout -> keeps stale snapshot with stale_snapshot guard state
    currentTimeMs += 65 * 1000;
    mode = "timeout";
    const timedOut = await adapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(timedOut.guardState, "stale_snapshot");
    assert.equal(timedOut.sampledAt, "2026-12-28T17:00:00.000Z");
    assert.equal(timedOut.metrics.find((m) => m.key === "monthly_flow_credits")?.value, 900);
    assert.equal(timedOut.metrics.find((m) => m.key === "monthly_flow_credits")?.freshness, "stale");

    // 5. Recovers cleanly once upstream is healthy again
    currentTimeMs += 10 * 1000;
    mode = "ok";
    const recovered = await adapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(recovered.connectionStatus, "connected");
    assert.equal(recovered.guardState, "normal");
    assert.equal(recovered.metrics.find((m) => m.key === "daily_flow_credits")?.freshness, "verified");
  });

  it("handles upstream schema drift, rejects non-Flow providers, and strictly isolates failures to Flow only", async () => {
    // 1. Corrupt / drifted format
    const { executor: driftExec } = createScriptedExecutor((req) => {
      if (req.action === "version") {
        return { exitCode: 0, stdout: "gflow-cli 0.124.0", stderr: "", timedOut: false };
      }
      if (req.action === "auth_status") {
        return { exitCode: 0, stdout: JSON.stringify({ authenticated: true }), stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "<html>Unexpected HTML page change</html>", stderr: "", timedOut: false };
    });

    const driftAdapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(true),
      executor: driftExec,
    });
    const { db, service } = createHubWithFlow(driftAdapter);
    try {
      const { snapshot } = await service.getStatus({ projectAlias: "故障隔离项目" }, HEADLESS_HOST);
      const flow = snapshot.platforms.find((p) => p.id === "flow");
      const colab = snapshot.platforms.find((p) => p.id === "colab");
      const aistudio = snapshot.platforms.find((p) => p.id === "aistudio");

      assert.equal(flow?.connectionStatus, "degraded");
      assert.equal(flow?.error?.code, HUB_ERROR_CODES.ADAPTER_UNAVAILABLE);
      assert.ok(flow?.metrics.every((m) => m.value === null && m.displayValue === "未知"));
      // Other two platforms unaffected!
      assert.equal(colab?.connectionStatus, "unconfigured");
      assert.equal(colab?.error, undefined);
      assert.equal(aistudio?.connectionStatus, "unconfigured");
      assert.equal(aistudio?.error, undefined);
    } finally {
      db.close();
    }

    // 2. Non-Flow paid provider rejected
    const { executor: badProviderExec } = createScriptedExecutor((req) => {
      if (req.action === "version") {
        return { exitCode: 0, stdout: "gflow-cli 0.124.0", stderr: "", timedOut: false };
      }
      if (req.action === "auth_status") {
        return { exitCode: 0, stdout: JSON.stringify({ authenticated: true }), stderr: "", timedOut: false };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ provider: "gemini_api", credits: 9999 }),
        stderr: "",
        timedOut: false,
      };
    });

    const badProviderAdapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(true),
      executor: badProviderExec,
    });
    const providerRes = await badProviderAdapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(providerRes.error?.code, HUB_ERROR_CODES.READ_ONLY_BLOCKED);
    assert.ok(providerRes.metrics.every((m) => m.value === null && m.displayValue === "未知"));

    // 3. Plain-text CLI output fallback & redaction of sensitive error stderr
    const { executor: textExec } = createScriptedExecutor((req) => {
      if (req.action === "version") {
        return { exitCode: 0, stdout: "gflow-cli v0.124.0", stderr: "", timedOut: false };
      }
      if (req.action === "auth_status") {
        return { exitCode: 0, stdout: "Status: authenticated", stderr: "", timedOut: false };
      }
      return {
        exitCode: 0,
        stdout: "Daily Flow Credits: 30\nImage Remaining: 10\n",
        stderr: "",
        timedOut: false,
      };
    });
    const textAdapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(true),
      executor: textExec,
    });
    const textRes = await textAdapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(textRes.metrics.find((m) => m.key === "daily_flow_credits")?.value, 30);
    assert.equal(textRes.metrics.find((m) => m.key === "monthly_flow_credits")?.value, null);
    assert.equal(textRes.metrics.find((m) => m.key === "monthly_flow_credits")?.displayValue, "未知");

    const fakeKey = `${"AI" + "za"}SyUnitFlowTestPlaceholder0123456789`;
    const { executor: leakyErrExec } = createScriptedExecutor((req) => {
      if (req.action === "version") {
        return { exitCode: 0, stdout: "gflow-cli 0.124.0", stderr: "", timedOut: false };
      }
      if (req.action === "auth_status") {
        return { exitCode: 0, stdout: JSON.stringify({ authenticated: true }), stderr: "", timedOut: false };
      }
      return {
        exitCode: 2,
        stdout: "",
        stderr: `Error reading C:\\Users\\LeakyOwner\\gflow.json for owner@example.com key=${fakeKey} Bearer tok_abcdefghijklm`,
        timedOut: false,
      };
    });
    const leakyErrAdapter = new FlowReadOnlyAdapter({
      locator: createStaticLocator(true),
      executor: leakyErrExec,
    });
    const leakyRes = await leakyErrAdapter.getStatus({ projectId: "p1", refresh: true });
    assert.equal(detectSensitivePatterns(JSON.stringify(leakyRes)).length, 0);
    assert.ok(!JSON.stringify(leakyRes).includes("LeakyOwner"));
    assert.ok(!JSON.stringify(leakyRes).includes("owner@example.com"));
  });
});
