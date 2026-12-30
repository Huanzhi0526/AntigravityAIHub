import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const realHelpFixturePath = path.resolve(
  __dirname,
  "..",
  "fixtures",
  "gflow-0.124.0-help-sample.json",
);
const realHelpFixtureRaw = fs.readFileSync(realHelpFixturePath, "utf-8");

const {
  DefaultFlowCommandContractInspector,
  FORBIDDEN_FAKE_FLOW_COMMANDS,
  FORBIDDEN_FAKE_FLOW_FLAGS,
  assertContractInspectionArgv,
  assertFlowArgsMatchRealContract,
  buildMissingFlowCommandContractSummary,
  evaluateFlowCommandContract,
  parseGflowHelpJson,
  parseGflowHelpText,
} = flowAdapter;

const HEADLESS_HOST: HostDiagnostics = {
  clientName: "r03-unit-client",
  clientVersion: "1.0.0",
  protocolVersion: "2025-11-25",
  supportsMcpUi: false,
  supportsAntigravityAuxPane: false,
  uiRenderMode: "text_only",
  uiRenderNote: "R03 契约检查单元测试客户端。",
};

const NOT_INSTALLED_COLAB_RUNNER: ColabCliRunner = {
  async locate() {
    return {
      found: false,
      locationLabel: "未检测到本机 colab 可执行文件",
      checkedHints: ["PATH"],
    };
  },
  async exec() {
    throw new Error("Colab CLI should not be called in R03 Flow contract tests");
  },
};

function makeProbe(found: boolean, disabled = false): flowAdapter.FlowExecutableProbeResult {
  return {
    found,
    disabled,
    executablePath: found ? "mock-isolated-gflow" : null,
    source: disabled ? "disabled" : found ? "option_bin" : "none",
    locationLabel: disabled
      ? "已单独禁用 Flow"
      : found
        ? "隔离测试可执行文件"
        : "未检测到 gflow-cli",
  };
}

describe("R03 (#51) Flow real gflow-cli v0.124.0 command contract verification", () => {
  it("parses real sanitized gflow-cli 0.124.0 --help --json fixture as verified while keeping onlineReadyClaimed=false", () => {
    const parsed = parseGflowHelpJson(realHelpFixtureRaw);
    assert.ok(parsed);
    assert.equal(parsed.source, "help_json");
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.detectedVersion, "0.124.0");
    assert.equal(parsed.totalCommands, 56);

    const summary = evaluateFlowCommandContract(parsed, {
      checkedAt: "2026-12-30T02:00:00.000Z",
      isolatedHomeUsed: true,
    });
    assert.equal(summary.status, "verified");
    assert.equal(summary.statusLabel, "已识别真实帮助契约");
    assert.equal(summary.helpVerifiedDoesNotImplyOnlineReady, true);
    assert.equal(summary.onlineReadyClaimed, false);
    assert.equal(summary.driftDetails.length, 0);
    assert.ok(summary.helpDigest && /^[0-9a-f]{16}$/.test(summary.helpDigest));

    // Legacy 0.2 fake / drifted commands remain explicitly surfaced in unsupportedActions
    const legacyIds = new Set(summary.unsupportedActions.map((a) => a.commandPath));
    for (const expectedLegacy of [
      "image quote",
      "video quote",
      "media status",
      "media download",
      "image t2i --max-credits",
      "auth status --json",
    ]) {
      assert.ok(legacyIds.has(expectedLegacy), `Missing legacy notice for ${expectedLegacy}`);
    }

    assert.equal(detectSensitivePatterns(JSON.stringify(summary)).length, 0);
  });

  it("reports missing status with zero runner invocations when gflow-cli is absent or disabled", async () => {
    let calls = 0;
    const inspector = new DefaultFlowCommandContractInspector({
      runner: {
        async run() {
          calls += 1;
          throw new Error("Runner must not execute when CLI is missing/disabled");
        },
      },
    });

    const missing = await inspector.inspect(makeProbe(false));
    assert.equal(missing.status, "missing");
    assert.equal(calls, 0);
    assert.equal(missing.helpVerifiedDoesNotImplyOnlineReady, true);
    assert.equal(missing.onlineReadyClaimed, false);
    assert.ok(missing.actions.every((a) => a.status === "missing_cli"));
    assert.equal(missing.blockedFakeCommands.length, FORBIDDEN_FAKE_FLOW_COMMANDS.length);
    assert.equal(missing.blockedFakeFlags.length, FORBIDDEN_FAKE_FLOW_FLAGS.length);

    const disabled = await inspector.inspect(makeProbe(false, true));
    assert.equal(disabled.status, "missing");
    assert.equal(calls, 0);
    assert.ok(disabled.summaryNote.includes("缺失"));
    assert.equal(detectSensitivePatterns(JSON.stringify(missing)).length, 0);
  });

  it("detects drifted status for version mismatch, missing subcommand, missing flag, forbidden flag resurfaced, and choice drift", () => {
    const base = JSON.parse(realHelpFixtureRaw) as {
      schema: number;
      name: string;
      version: string;
      commands: Array<{
        path: string[];
        params: Array<{ name: string; opts: string[]; choices?: string[] }>;
      }>;
    };

    // 1. Version mismatch
    const wrongVer = structuredClone(base);
    wrongVer.version = "0.125.0";
    const sVer = evaluateFlowCommandContract(parseGflowHelpJson(JSON.stringify(wrongVer))!);
    assert.equal(sVer.status, "drifted");
    assert.ok(sVer.driftDetails.some((d) => d.includes("0.125.0")));

    // 2. Missing subcommand (`data download`)
    const missingCmd = structuredClone(base);
    missingCmd.commands = missingCmd.commands.filter((c) => c.path.join(" ") !== "data download");
    const sCmd = evaluateFlowCommandContract(parseGflowHelpJson(JSON.stringify(missingCmd))!);
    assert.equal(sCmd.status, "drifted");
    assert.ok(sCmd.driftDetails.some((d) => d.includes("data download")));

    // 3. Missing required flag (`--max-credits` on `video t2v`)
    const missingFlag = structuredClone(base);
    const t2v = missingFlag.commands.find((c) => c.path.join(" ") === "video t2v")!;
    t2v.params = t2v.params.filter((p) => !p.opts.includes("--max-credits"));
    const sFlag = evaluateFlowCommandContract(parseGflowHelpJson(JSON.stringify(missingFlag))!);
    assert.equal(sFlag.status, "drifted");
    assert.ok(sFlag.driftDetails.some((d) => d.includes("--max-credits")));

    // 4. Unexpected forbidden flag (`--json` on `auth status`)
    const badFlag = structuredClone(base);
    const authStatus = badFlag.commands.find((c) => c.path.join(" ") === "auth status")!;
    authStatus.params.push({ name: "--json", opts: ["--json"] });
    const sBad = evaluateFlowCommandContract(parseGflowHelpJson(JSON.stringify(badFlag))!);
    assert.equal(sBad.status, "drifted");
    assert.ok(sBad.driftDetails.some((d) => d.includes("--json")));

    // 5. Missing choice (`720p` on `video t2v --resolution`)
    const badChoice = structuredClone(base);
    const t2v2 = badChoice.commands.find((c) => c.path.join(" ") === "video t2v")!;
    const resParam = t2v2.params.find((p) => p.opts.includes("--resolution"))!;
    resParam.choices = ["360p"];
    const sChoice = evaluateFlowCommandContract(parseGflowHelpJson(JSON.stringify(badChoice))!);
    assert.equal(sChoice.status, "drifted");
    assert.ok(sChoice.driftDetails.some((d) => d.includes("720p")));
  });

  it("isolates GFLOW_CLI_HOME, runs only version/help commands, falls back to text help as drifted, and cleans temp dir", async () => {
    const recordedArgvs: string[][] = [];
    let seenHomeDir = "";

    const inspector = new DefaultFlowCommandContractInspector({
      runner: {
        async run(_exe, argv, opts) {
          recordedArgvs.push([...argv]);
          seenHomeDir = opts.isolatedHomeDir;
          assert.ok(fs.existsSync(opts.isolatedHomeDir), "Temp GFLOW_CLI_HOME must exist during run");
          if (argv[0] === "--version") {
            return { exitCode: 0, stdout: "gflow, version 0.124.0\n", stderr: "", timedOut: false };
          }
          if (argv[0] === "--help" && argv[1] === "--json") {
            return { exitCode: 0, stdout: realHelpFixtureRaw, stderr: "", timedOut: false };
          }
          throw new Error(`Unexpected non-help command: ${argv.join(" ")}`);
        },
      },
    });

    const summary = await inspector.inspect(makeProbe(true));
    assert.equal(summary.status, "verified");
    assert.equal(summary.isolatedHomeUsed, true);
    assert.deepEqual(recordedArgvs, [["--version"], ["--help", "--json"]]);
    assert.ok(seenHomeDir.includes("aihub-gflow-contract-"));
    assert.equal(fs.existsSync(seenHomeDir), false, "Isolated temp GFLOW_CLI_HOME must be removed");

    // Text fallback lowers confidence and reports drifted (never falsely verified)
    const fallback = evaluateFlowCommandContract(
      parseGflowHelpText("gflow, version 0.124.0", {
        "auth status": "Options:\n  --profile TEXT",
      }),
    );
    assert.equal(fallback.status, "drifted");
    assert.equal(fallback.helpSource, "help_text");
    assert.ok(fallback.driftDetails.some((d) => d.includes("--help --json")));
  });

  it("blocks non-help commands in contract inspection whitelist", () => {
    for (const forbidden of [
      ["auth", "login"],
      ["auth", "status"],
      ["credits", "user", "--json"],
      ["image", "t2i", "cat"],
      ["video", "t2v", "dog"],
      ["data", "download", "abc"],
      ["--help;rm"],
    ]) {
      assert.throws(
        () => assertContractInspectionArgv(forbidden),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.READ_ONLY_BLOCKED,
        `Should block inspection argv: ${forbidden.join(" ")}`,
      );
    }

    // Allowed help invocations
    assert.doesNotThrow(() => assertContractInspectionArgv(["--version"]));
    assert.doesNotThrow(() => assertContractInspectionArgv(["--help", "--json"]));
    assert.doesNotThrow(() => assertContractInspectionArgv(["data", "media", "--help"]));
  });

  it("hard-blocks all hallucinated 0.2 commands and flags while allowing real v0.124.0 argv", () => {
    const blockedCases: Array<{ argv: string[]; code: string }> = [
      { argv: ["image", "quote", "--model", "nano3"], code: HUB_ERROR_CODES.READ_ONLY_BLOCKED },
      { argv: ["video", "quote", "--model", "veo-lite"], code: HUB_ERROR_CODES.READ_ONLY_BLOCKED },
      { argv: ["media", "status", "--id", "abc"], code: HUB_ERROR_CODES.READ_ONLY_BLOCKED },
      { argv: ["media", "download", "--id", "abc"], code: HUB_ERROR_CODES.READ_ONLY_BLOCKED },
      { argv: ["video", "status", "--id", "abc"], code: HUB_ERROR_CODES.READ_ONLY_BLOCKED },
      { argv: ["video", "scene", "create"], code: HUB_ERROR_CODES.READ_ONLY_BLOCKED },
      { argv: ["image", "t2i", "cat", "--pool", "daily_flow_credits"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["image", "t2i", "cat", "--item-index", "1"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["video", "t2v", "cat", "--idempotency-key", "k1"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["image", "t2i", "cat", "--max-credits", "5"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["image", "i2i", "cat", "--no-max-credits"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["auth", "status", "--json"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["auth", "status", "-o", "json"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["video", "i2v", "--start-frame", "./a.png", "pan"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["video", "i2v", "--input-mode", "reference_assets", "pan"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["video", "t2v", "pan", "--provider", "flow"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["video", "extend", "--source", "id1"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["video", "extend", "--model", "veo-lite"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["video", "extend", "--prompt", "next"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["image", "t2i", "--prompt", "cat"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["image", "t2i", "cat", "--output", "out.png"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["image", "t2i", "cat", "--provider", "gemini"], code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED },
      { argv: ["video", "t2v", "pan", "--model", "veo-3-fast"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["video", "t2v", "pan", "--resolution", "1080p"], code: HUB_ERROR_CODES.INVALID_INPUT },
      { argv: ["video", "t2v", "pan", "--aspect", "1:1"], code: HUB_ERROR_CODES.INVALID_INPUT },
    ];

    for (const tc of blockedCases) {
      assert.throws(
        () => assertFlowArgsMatchRealContract(tc.argv),
        (err) => isHubError(err) && err.code === tc.code,
        `Expected ${tc.code} for argv: ${tc.argv.join(" ")}`,
      );
    }

    const validCases: string[][] = [
      ["auth", "status", "--profile", "demo"],
      ["credits", "user", "--json"],
      ["image", "t2i", "a calm lake", "--provider", "flow", "--model", "nano3", "--aspect", "1:1", "-n", "1", "--out", "./out", "--json"],
      ["image", "layers", "./a.png", "--prompt", "split foreground", "--json"],
      ["video", "i2v", "--initial-frame", "./s.png", "--end-frame", "./e.png", "slow zoom", "--model", "veo-lite", "--duration", "5", "--resolution", "720p", "--aspect", "16:9", "--max-credits", "20", "--json"],
      ["data", "media", "11111111-1111-1111-1111-111111111111", "--check", "--json"],
      ["data", "download", "11111111-1111-1111-1111-111111111111", "--out", "./out", "--json"],
      ["scene", "create", "--project", "p1", "clip1", "--json"],
    ];

    for (const argv of validCases) {
      assert.doesNotThrow(
        () => assertFlowArgsMatchRealContract(argv),
        `Valid v0.124.0 argv should pass: ${argv.join(" ")}`,
      );
    }
  });

  it("surfaces flowCommandContract in HubService snapshot and text summary without claiming online readiness", async () => {
    const verifiedSummary = evaluateFlowCommandContract(parseGflowHelpJson(realHelpFixtureRaw)!, {
      checkedAt: "2026-12-30T02:00:00.000Z",
    });
    const adapter = new FlowReadOnlyAdapter({
      locator: makeProbe(false) ? { locate: () => makeProbe(false) } : undefined,
      contractSummary: verifiedSummary,
    });
    // Missing CLI overrides contractSummary to missing safely
    const db = new HubDatabase(":memory:");
    const service = new HubService({
      db,
      adapters: new AdapterRegistry([
        createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
        adapter,
        createAiStudioAdapter(),
      ]),
    });

    try {
      const { snapshot } = await service.getStatus({ projectAlias: "R03契约检查" }, HEADLESS_HOST);
      const flow = snapshot.platforms.find((p) => p.id === "flow");
      assert.ok(flow?.flowCommandContract);
      assert.equal(flow.flowCommandContract.status, "missing");
      assert.equal(flow.flowCommandContract.helpVerifiedDoesNotImplyOnlineReady, true);
      assert.equal(flow.flowCommandContract.onlineReadyClaimed, false);

      const text = formatSnapshotAsText(snapshot);
      assert.ok(text.includes("Flow 真实命令契约（missing / 缺失"));
      assert.ok(text.includes("image quote"));
      assert.ok(text.includes("--max-credits(image)"));
      assert.ok(text.includes("绝不代表已登录"));
      assert.equal(detectSensitivePatterns(text).length, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(snapshot)).length, 0);
    } finally {
      db.close();
    }

    // Verify missing helper directly stays sanitized
    const directMissing = buildMissingFlowCommandContractSummary();
    assert.equal(detectSensitivePatterns(JSON.stringify(directMissing)).length, 0);
  });
});
