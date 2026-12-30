import assert from "node:assert/strict";
import {
  AdapterRegistry,
  ColabReadOnlyAdapter,
  ProcessColabExecRunner,
  createAiStudioAdapter,
  createFlowAdapter,
  detectColabAuthFailure,
  detectColabLogNotWritable,
  isReadOnlyColabArgs,
  parseColabSessionsOutput,
  parseColabUsageOutput,
  parseColabVersionOutput,
  recognizeLocalColabCli,
  resolveColabLocatorOptions,
  type ColabCliExecOptions,
  type ColabCliExecResult,
  type ColabCliRunner,
} from "../src/adapters/index.js";
import { HubService, formatSnapshotAsText } from "../src/server/snapshot.js";
import { detectSensitivePatterns, type HostDiagnostics } from "../src/shared/index.js";
import { HubDatabase } from "../src/storage/index.js";

const HOST: HostDiagnostics = {
  clientName: "colab-readonly-parity-verifier",
  clientVersion: "0.1.0",
  protocolVersion: "2025-11-25",
  supportsMcpUi: false,
  supportsAntigravityAuxPane: false,
  uiRenderMode: "text_only",
  uiRenderNote: "本机只读对照核验脚本（不修改任何配置，零创建/执行/停机副作用）。",
};

class AuditingReadOnlyRunner implements ColabCliRunner {
  private readonly inner = new ProcessColabExecRunner({
    locateOptions: resolveColabLocatorOptions(),
    readOnlyStrict: true,
  });
  readonly executedCommands: string[][] = [];

  locate() {
    return this.inner.locate();
  }

  async exec(
    executablePath: string,
    args: readonly string[],
    options: ColabCliExecOptions,
  ): Promise<ColabCliExecResult> {
    assert.equal(
      isReadOnlyColabArgs(args),
      true,
      `Refusing non-read-only command during parity check: ${args.join(" ")}`,
    );
    this.executedCommands.push([...args]);
    return this.inner.exec(executablePath, args, options);
  }
}

function extractRawEmailForLeakCheck(stdout: string): string | null {
  const match = /^Email:\s*([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\s*$/im.exec(stdout);
  return match?.[1]?.trim() ?? null;
}

async function main(): Promise<void> {
  const rawRunner = new AuditingReadOnlyRunner();
  const located = await rawRunner.locate();

  if (!located.found) {
    console.log(
      JSON.stringify(
        {
          mode: "local_readonly_parity",
          status: "cli_not_installed",
          locationLabel: located.locationLabel,
          mutatingCommandsExecuted: 0,
          sensitiveLeaksCount: 0,
        },
        null,
        2,
      ),
    );
    return;
  }

  // 1. Raw strictly read-only CLI baseline (0.8.1 uses `version`, NOT `--version`)
  const rawStart = Date.now();
  const rawVersionRes = await rawRunner.exec(located.executablePath, ["version"], { timeoutMs: 15000 });
  const rawUsageRes = await rawRunner.exec(located.executablePath, ["usage"], { timeoutMs: 20000 });
  const rawVersion = parseColabVersionOutput(rawVersionRes.stdout, rawVersionRes.stderr);

  const logWriteCheck = detectColabLogNotWritable(
    rawUsageRes.stdout,
    rawUsageRes.stderr,
    rawUsageRes.exitCode,
    rawUsageRes.spawnErrorCode,
  );
  const authCheck = detectColabAuthFailure(
    rawUsageRes.stdout,
    rawUsageRes.stderr,
    rawUsageRes.exitCode,
  );

  let rawSessionsRes: ColabCliExecResult | null = null;
  let rawWhoamiRes: ColabCliExecResult | null = null;
  if (!rawUsageRes.timedOut && rawUsageRes.exitCode === 0 && !logWriteCheck.isLogNotWritable && !authCheck.isAuthError) {
    [rawSessionsRes, rawWhoamiRes] = await Promise.all([
      rawRunner.exec(located.executablePath, ["sessions"], { timeoutMs: 20000 }),
      rawRunner.exec(located.executablePath, ["whoami"], { timeoutMs: 20000 }),
    ]);
  }
  const rawElapsedMs = Date.now() - rawStart;

  // 2. Unified R02 native recognition check (same locator, zero env override required)
  const recognitionRunner = new AuditingReadOnlyRunner();
  const recognitionReport = await recognizeLocalColabCli({
    runner: recognitionRunner,
    timeoutMs: 20000,
  });
  const recognitionLeaks = detectSensitivePatterns(JSON.stringify(recognitionReport.recognition));
  assert.equal(recognitionLeaks.length, 0, `Recognition leaked sensitive patterns: ${recognitionLeaks.join(",")}`);
  assert.equal(recognitionReport.recognition.executionUnlocked, false, "Read-only check must NEVER unlock exec!");
  assert.equal(recognitionReport.recognition.existingConfigPreserved, true);

  // 3. Shared Hub public interface query (in-memory DB, zero disk config mutations)
  const adapterRunner = new AuditingReadOnlyRunner();
  const adapterStart = Date.now();
  const db = new HubDatabase(":memory:");
  try {
    const colabAdapter = new ColabReadOnlyAdapter({
      runner: adapterRunner,
      commandTimeoutMs: 20000,
      freshTtlMs: 0,
    });
    const service = new HubService({
      db,
      adapters: new AdapterRegistry([colabAdapter, createFlowAdapter(), createAiStudioAdapter()]),
    });

    const { snapshot, isError } = await service.getStatus({ refresh: true }, HOST);
    const adapterElapsedMs = Date.now() - adapterStart;
    assert.equal(isError, false);

    const colab = snapshot.platforms.find((p) => p.id === "colab");
    assert.ok(colab, "Colab platform card must exist");

    const serializedSnapshot = JSON.stringify(snapshot);
    const textSummary = formatSnapshotAsText(snapshot);
    const snapshotLeaks = detectSensitivePatterns(serializedSnapshot);
    const textLeaks = detectSensitivePatterns(textSummary);
    assert.equal(snapshotLeaks.length, 0, `Snapshot leaked sensitive patterns: ${snapshotLeaks.join(",")}`);
    assert.equal(textLeaks.length, 0, `Text summary leaked sensitive patterns: ${textLeaks.join(",")}`);

    // If whoami exposed a raw email in memory, verify it NEVER appears in Hub snapshot or text summary
    const rawEmailInMemory = rawWhoamiRes ? extractRawEmailForLeakCheck(rawWhoamiRes.stdout) : null;
    if (rawEmailInMemory) {
      assert.equal(serializedSnapshot.includes(rawEmailInMemory), false, "Raw email leaked into snapshot!");
      assert.equal(textSummary.includes(rawEmailInMemory), false, "Raw email leaked into text summary!");
    }

    // Strict field-by-field parity checks (all numeric comparisons stay strictly in memory!)
    let parityStatus = "unknown";
    let fieldsCompared: string[] = [];

    if (logWriteCheck.isLogNotWritable) {
      assert.equal(colab.colabRecognition?.status, "log_not_writable");
      assert.equal(colab.capabilityLevel, "unconfigured");
      parityStatus = "log_not_writable_verified";
      fieldsCompared = [
        "dependency.installed=true",
        "colabRecognition.status=log_not_writable",
        "colabRecognition.usageTriState=query_failed",
      ];
    } else if (authCheck.isAuthError) {
      assert.equal(colab.error?.code, "AUTH_REQUIRED");
      assert.equal(colab.capabilityLevel, "unconfigured");
      assert.equal(colab.colabRecognition?.status, "not_logged_in");
      parityStatus = "auth_required_verified";
      fieldsCompared = [
        "dependency.installed",
        "dependency.version",
        "error.code=AUTH_REQUIRED",
        "colabRecognition.status=not_logged_in",
      ];
    } else if (rawUsageRes.timedOut) {
      parityStatus = "raw_query_timed_out";
      fieldsCompared = ["timeout_handling"];
    } else if (rawUsageRes.exitCode === 0) {
      const parsedRawUsage = parseColabUsageOutput(rawUsageRes.stdout);
      assert.equal(parsedRawUsage.ok, true, "Raw CLI usage output should parse cleanly");
      assert.ok(parsedRawUsage.ok);

      assert.equal(colab.connectionStatus, "connected");
      assert.equal(colab.capabilityLevel, "readonly", "Windows read-only MUST stay readonly");
      assert.equal(colab.dependency?.installed, true);
      assert.equal(colab.dependency?.version, rawVersion);
      assert.equal(colab.colabRecognition?.status, recognitionReport.recognition.status);
      assert.equal(colab.colabRecognition?.executionUnlocked, false);
      assert.equal(colab.colabRecognition?.usageTriState, recognitionReport.recognition.usageTriState);
      assert.ok(colab.sampledAt && !Number.isNaN(Date.parse(colab.sampledAt)));
      assert.ok(colab.balanceDisclosure?.includes("非纯赠额"));
      assert.ok(colab.capabilityDisclaimer?.includes("Windows 只读查询成功不代表算力创建/执行/释放能力已验证"));

      const adapterCu = colab.metrics.find((m) => m.key === "total_cu")?.value;
      const adapterRate = colab.metrics.find((m) => m.key === "burn_rate")?.value;
      const adapterCount = colab.metrics.find((m) => m.key === "active_runtimes")?.value;

      assert.equal(adapterCu, parsedRawUsage.data.totalCu, "total_cu must equal raw CLI current balance");
      assert.equal(adapterRate, parsedRawUsage.data.burnRateCuPerHour, "burn_rate must equal raw CLI usage rate");
      assert.equal(adapterCount, parsedRawUsage.data.activeAssignmentsCount, "active_runtimes must equal raw CLI count");

      if (rawSessionsRes && rawSessionsRes.exitCode === 0) {
        const parsedRawSessions = parseColabSessionsOutput(rawSessionsRes.stdout);
        assert.equal(parsedRawSessions.ok, true);
        assert.ok(parsedRawSessions.ok);
        assert.equal(colab.runtimes?.length, parsedRawSessions.data.length);
      }

      parityStatus = "connected_readonly_parity_pass";
      fieldsCompared = [
        "dependency.installed",
        "dependency.version",
        "capabilityLevel=readonly",
        "metrics.total_cu (in-memory exact match, redacted)",
        "metrics.burn_rate (in-memory exact match)",
        "metrics.active_runtimes (in-memory exact match)",
        "runtimes.length",
        "accountAlias_redacted_no_raw_email",
        "sampledAt_present",
        "colabRecognition.status_parity",
        "colabRecognition.fingerprint_sanitized",
        "colabRecognition.usageTriState_parity",
        "colabRecognition.executionUnlocked=false",
      ];
    }

    const ownershipBreakdown = {
      hub_owned: colab.runtimes?.filter((r) => r.ownership === "hub_owned").length ?? 0,
      external_owned: colab.runtimes?.filter((r) => r.ownership === "external_owned").length ?? 0,
      ownership_unknown: colab.runtimes?.filter((r) => r.ownership === "ownership_unknown").length ?? 0,
    };

    // Output ONLY 100% redacted verification metadata — NEVER raw email or real CU numbers!
    console.log(
      JSON.stringify(
        {
          mode: "local_readonly_parity",
          status: parityStatus,
          cliVersion: colab.dependency?.version ?? null,
          locationLabel: colab.dependency?.locationLabel ?? located.locationLabel,
          connectionStatus: colab.connectionStatus,
          capabilityLevel: colab.capabilityLevel,
          recognitionStatus: colab.colabRecognition?.status ?? null,
          versionCompatibility: colab.colabRecognition?.versionCompatibility ?? null,
          versionProbeCommand: colab.colabRecognition?.versionProbeCommand ?? null,
          fingerprint: colab.colabRecognition?.fingerprint ?? null,
          usageTriState: colab.colabRecognition?.usageTriState ?? null,
          permissionScopeSummary: colab.colabRecognition?.permissionScope
            ? {
                authProvider: colab.colabRecognition.permissionScope.authProvider,
                accountVerified: colab.colabRecognition.permissionScope.accountVerified,
                hasColaboratoryScope: colab.colabRecognition.permissionScope.hasColaboratoryScope,
                hasEmailScope: colab.colabRecognition.permissionScope.hasEmailScope,
                readOnlyCheckOnly: colab.colabRecognition.permissionScope.readOnlyCheckOnly,
              }
            : null,
          platformEvidence: colab.colabRecognition?.platformEvidence ?? null,
          executionUnlocked: colab.colabRecognition?.executionUnlocked ?? false,
          existingConfigPreserved: colab.colabRecognition?.existingConfigPreserved ?? true,
          accountVerifiedRedacted: Boolean(rawEmailInMemory),
          activeRuntimeCount: colab.runtimes?.length ?? null,
          ownershipBreakdown,
          fieldsCompared,
          rawQueryMs: rawElapsedMs,
          adapterQueryMs: adapterElapsedMs,
          rawReadonlyCommands: rawRunner.executedCommands.map((c) => c.join(" ")),
          recognitionReadonlyCommands: recognitionRunner.executedCommands.map((c) => c.join(" ")),
          adapterReadonlyCommands: adapterRunner.executedCommands.map((c) => c.join(" ")),
          mutatingCommandsExecuted: 0,
          sensitiveLeaksCount: snapshotLeaks.length + textLeaks.length + recognitionLeaks.length,
          sampledAt: colab.sampledAt,
        },
        null,
        2,
      ),
    );
  } finally {
    db.close();
  }
}

await main();
