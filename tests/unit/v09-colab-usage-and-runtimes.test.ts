import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AdapterRegistry,
  COLAB_BALANCE_DISCLOSURE,
  COLAB_OFFICIAL_URL,
  ColabReadOnlyAdapter,
  ColabReadOnlyCacheStore,
  InMemoryOwnedRuntimeLookup,
  MAX_COLAB_USAGE_HISTORY_POINTS,
  UnconfiguredColabAdapter,
  createAiStudioAdapter,
  createFlowAdapter,
  isReadOnlyColabArgs,
  type ColabCliExecResult,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { HubService, formatSnapshotAsText } from "../../src/server/snapshot.js";
import {
  COLAB_USAGE_STATE_LABELS,
  detectSensitivePatterns,
  type HostDiagnostics,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const HEADLESS_HOST: HostDiagnostics = {
  clientName: "v09-unit-test-client",
  clientVersion: "0.2.0",
  protocolVersion: "2025-11-25",
  supportsMcpUi: false,
  supportsAntigravityAuxPane: false,
  uiRenderMode: "text_only",
  uiRenderNote: "单元测试无界面客户端。",
};

const MUTATING_VERBS = new Set([
  "new",
  "start",
  "stop",
  "rm",
  "exec",
  "run",
  "upload",
  "download",
  "login",
  "logout",
  "restart-kernel",
  "install",
  "auth",
]);

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createScriptedRunner(
  handler: (args: readonly string[]) => Partial<ColabCliExecResult>,
  found = true,
): { runner: ColabCliRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: ColabCliRunner = {
    async locate() {
      if (!found) {
        return {
          found: false,
          locationLabel: "未检测到本机 colab 可执行文件",
          checkedHints: ["PATH", "~/.local/bin/"],
        };
      }
      return {
        found: true,
        executablePath: "D:\\MockTools\\colab.exe",
        locationLabel: "PATH 中的 colab.exe",
        source: "path",
      };
    },
    async exec(_exe, args) {
      calls.push([...args]);
      assert.equal(isReadOnlyColabArgs(args), true, `Non-readonly verb invoked: ${args.join(" ")}`);
      return {
        args: [...args],
        exitCode: 0,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 8,
        ...handler(args),
      };
    },
  };
  return { runner, calls };
}

describe("V09 (#29) Colab usage honesty, real history, and three-state runtimes", () => {
  it("preserves mixed-balance disclosure and never guesses grant vs paid split", async () => {
    const { runner, calls } = createScriptedRunner((args) => {
      if (args[0] === "version") return { stdout: "Version: 0.8.1\n" };
      if (args[0] === "usage") {
        return { stdout: "Current balance: 120.75 compute units\nUsage rate: 1.50/hr\nActive assignments: 0\n" };
      }
      if (args[0] === "sessions") return { stdout: "[colab] No active sessions found on server.\n" };
      if (args[0] === "whoami") return { stdout: "Auth provider: oauth2\nEmail: sample.user@example.test\n" };
      return {};
    });

    const adapter = new ColabReadOnlyAdapter({
      runner,
      freshTtlMs: 0,
      now: () => new Date("2026-12-29T08:00:00.000Z"),
    });
    const summary = await adapter.getStatus({ projectId: "proj-v09-1", refresh: true });

    assert.equal(summary.colabUsageState, "verified");
    assert.equal(summary.balanceDisclosure, COLAB_BALANCE_DISCLOSURE);
    assert.ok(summary.balanceDisclosure?.includes("混合总余额"));
    assert.ok(summary.balanceDisclosure?.includes("非纯赠额"));
    assert.ok(!summary.balanceDisclosure?.match(/纯赠额占比|已购余额为/));
    assert.equal(summary.metrics.some((m) => m.key === "grant_cu" || m.key === "paid_cu"), false);
    assert.equal(summary.runtimeListStatus, "verified");
    assert.deepEqual(summary.runtimes, []);
    assert.equal(calls.some((c) => MUTATING_VERBS.has(c[0] ?? "")), false);
    assert.equal(detectSensitivePatterns(JSON.stringify(summary)).length, 0);
  });

  it("distinguishes verified_zero, no_data, read_error, and stale states cleanly", async () => {
    // 1. CLI missing -> no_data
    const missing = createScriptedRunner(() => ({}), false);
    const missingAdapter = new ColabReadOnlyAdapter({ runner: missing.runner, freshTtlMs: 0 });
    const noData = await missingAdapter.getStatus({ projectId: "proj-nodata", refresh: true });
    assert.equal(noData.colabUsageState, "no_data");
    assert.deepEqual(noData.usageHistory, []);
    assert.equal(noData.hasEnoughHistoryForChart, false);
    assert.equal(missing.calls.length, 0);

    // 2. Unconfigured adapter -> no_data
    const unconf = await new UnconfiguredColabAdapter().getStatus({ projectId: null, refresh: false });
    assert.equal(unconf.colabUsageState, "no_data");
    assert.deepEqual(unconf.usageHistory, []);
    assert.equal(unconf.hasEnoughHistoryForChart, false);

    // 3. CLI failure without cache -> read_error
    const broken = createScriptedRunner((args) => {
      if (args[0] === "version") return { stdout: "Version: 0.8.1\n" };
      return { exitCode: 1, stderr: "network unreachable" };
    });
    const brokenAdapter = new ColabReadOnlyAdapter({ runner: broken.runner, freshTtlMs: 0 });
    const readErr = await brokenAdapter.getStatus({ projectId: "proj-err", refresh: true });
    assert.equal(readErr.colabUsageState, "read_error");
    assert.deepEqual(readErr.usageHistory, []);
    assert.equal(readErr.hasEnoughHistoryForChart, false);

    // 4. Genuine 0.00 CU & 0.00 CU/h -> verified_zero (NOT no_data or read_error)
    let mode: "zero" | "timeout" = "zero";
    let tick = new Date("2026-12-29T08:10:00.000Z");
    const zeroScript = createScriptedRunner((args) => {
      if (args[0] === "version") return { stdout: "Version: 0.8.1\n" };
      if (mode === "timeout") return { exitCode: null, timedOut: true };
      if (args[0] === "usage") {
        return { stdout: "Current balance: 0.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n" };
      }
      if (args[0] === "sessions") return { stdout: "[colab] No active sessions found on server.\n" };
      if (args[0] === "whoami") return { stdout: "Auth provider: oauth2\nEmail: zero.user@example.test\n" };
      return {};
    });
    const zeroAdapter = new ColabReadOnlyAdapter({
      runner: zeroScript.runner,
      freshTtlMs: 0,
      now: () => tick,
    });
    const zeroRes = await zeroAdapter.getStatus({ projectId: "proj-zero", refresh: true });
    assert.equal(zeroRes.colabUsageState, "verified_zero");
    assert.equal(zeroRes.metrics.find((m) => m.key === "total_cu")?.value, 0);
    assert.equal(zeroRes.metrics.find((m) => m.key === "total_cu")?.source, "platform_verified");
    assert.equal(zeroRes.metrics.find((m) => m.key === "burn_rate")?.value, 0);
    assert.equal(zeroRes.usageHistory?.length, 1);
    assert.equal(zeroRes.hasEnoughHistoryForChart, false);

    // 5. Timeout after verified_zero -> stale, preserving exact sampledAt & 1 sample (no fake 2nd point!)
    mode = "timeout";
    tick = new Date("2026-12-29T08:15:00.000Z");
    const staleRes = await zeroAdapter.getStatus({ projectId: "proj-zero", refresh: true });
    assert.equal(staleRes.colabUsageState, "stale");
    assert.equal(staleRes.freshness, "stale");
    assert.equal(staleRes.sampledAt, "2026-12-29T08:10:00.000Z");
    assert.equal(staleRes.usageHistory?.length, 1);
    assert.equal(staleRes.hasEnoughHistoryForChart, false);
    assert.ok(staleRes.staleReason?.includes("2026-12-29T08:10:00.000Z"));
  });

  it("tracks real bounded usageHistory (max 48), deduplicates identical timestamps, and persists across restarts", async () => {
    const tmpDir = createTempDir("ai-hub-v09-cache-");
    const cacheFilePath = path.join(tmpDir, "colab-readonly-cache.json");
    try {
      let tickMs = Date.parse("2026-12-29T08:00:00.000Z");
      let balance = 100.0;
      let rate = 1.25;
      let activeCount = 1;

      const { runner } = createScriptedRunner((args) => {
        if (args[0] === "version") return { stdout: "Version: 0.8.1\n" };
        if (args[0] === "usage") {
          return {
            stdout: `Current balance: ${balance.toFixed(2)} compute units\nUsage rate: ${rate.toFixed(2)}/hr\nActive assignments: ${activeCount}\n`,
          };
        }
        if (args[0] === "sessions") {
          return {
            stdout: activeCount === 0
              ? "[colab] No active sessions found on server.\n"
              : "[manual-nb] m-s-1 | Hardware: T4 | Shape: Standard | Variant: GPU\n",
          };
        }
        if (args[0] === "status") {
          return {
            stdout: "[manual-nb] m-s-1 | Hardware: T4 | Shape: Standard | Variant: GPU | Status: IDLE\n",
          };
        }
        if (args[0] === "whoami") {
          return { stdout: "Auth provider: oauth2\nEmail: hist.user@example.test\n" };
        }
        return {};
      });

      const adapter1 = new ColabReadOnlyAdapter({
        runner,
        cacheFilePath,
        freshTtlMs: 0,
        now: () => new Date(tickMs),
      });

      // Sample #1 -> not enough for chart
      const s1 = await adapter1.getStatus({ projectId: "proj-h", refresh: true });
      assert.equal(s1.usageHistory?.length, 1);
      assert.equal(s1.hasEnoughHistoryForChart, false);

      // Re-reading at exact same timestamp must NOT duplicate sample into 2 fake points
      const s1Dup = await adapter1.getStatus({ projectId: "proj-h", refresh: true });
      assert.equal(s1Dup.usageHistory?.length, 1);
      assert.equal(s1Dup.hasEnoughHistoryForChart, false);

      // Sample #2 at new timestamp -> now enough for chart
      tickMs += 60_000;
      balance = 98.5;
      const s2 = await adapter1.getStatus({ projectId: "proj-h", refresh: true });
      assert.equal(s2.usageHistory?.length, 2);
      assert.equal(s2.hasEnoughHistoryForChart, true);

      // Restart adapter reading the same colab-readonly-cache.json -> history persisted
      const adapter2 = new ColabReadOnlyAdapter({
        runner,
        cacheFilePath,
        freshTtlMs: 0,
        now: () => new Date(tickMs + 60_000),
      });
      tickMs += 60_000;
      balance = 97.0;
      const s3 = await adapter2.getStatus({ projectId: "proj-h", refresh: true });
      assert.equal(s3.usageHistory?.length, 3);
      assert.equal(s3.usageHistory?.[0]?.totalCu, 100);
      assert.equal(s3.usageHistory?.[2]?.totalCu, 97);

      // Push past 48 points -> bounded to 48
      for (let i = 0; i < 52; i += 1) {
        tickMs += 60_000;
        balance = Math.max(0, 97 - i);
        await adapter2.getStatus({ projectId: "proj-h", refresh: true });
      }
      const cacheStore = new ColabReadOnlyCacheStore(cacheFilePath);
      const history = cacheStore.getUsageHistory("proj-h");
      assert.equal(history.length, MAX_COLAB_USAGE_HISTORY_POINTS);
      assert.equal(history[history.length - 1]?.totalCu, 97 - 51);
      assert.equal(detectSensitivePatterns(fs.readFileSync(cacheFilePath, "utf-8")).length, 0);

      // Backward compatibility: legacy 0.1.0 cache file without usageHistory
      const legacyPath = path.join(tmpDir, "legacy-cache.json");
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({
          schemaVersion: 1,
          entries: {
            "proj-legacy": {
              cachedAtMs: tickMs,
              sampledAt: "2026-12-28T00:00:00.000Z",
              summary: { ...s1, usageHistory: undefined, hasEnoughHistoryForChart: undefined },
            },
          },
        }),
        "utf-8",
      );
      const legacyStore = new ColabReadOnlyCacheStore(legacyPath);
      const legacyEntry = legacyStore.get("proj-legacy");
      assert.ok(legacyEntry);
      assert.deepEqual(legacyEntry.usageHistory, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("classifies three-state runtime ownership with official verify URL and zero mutating calls", async () => {
    const { runner, calls } = createScriptedRunner((args) => {
      if (args[0] === "version") return { stdout: "Version: 0.8.1\n" };
      if (args[0] === "usage") {
        return { stdout: "Current balance: 64.00 compute units\nUsage rate: 4.10/hr\nActive assignments: 3\n" };
      }
      if (args[0] === "sessions") {
        return {
          stdout: [
            "[aihub-v09-job] m-s-hub | Hardware: T4 | Shape: Standard | Variant: GPU",
            "[other-session] m-s-ext | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT",
            "[?] m-s-unk | Hardware: L4 | Shape: Standard | Variant: GPU",
          ].join("\n"),
        };
      }
      if (args[0] === "status") {
        return {
          stdout: [
            "[aihub-v09-job] m-s-hub | Hardware: T4 | Shape: Standard | Variant: GPU | Status: BUSY (eval.py)",
            "[other-session] m-s-ext | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT | Status: IDLE",
          ].join("\n"),
        };
      }
      if (args[0] === "whoami") {
        return { stdout: "Auth provider: oauth2\nEmail: owner.sample@example.test\n" };
      }
      return {};
    });

    const db = new HubDatabase(":memory:");
    try {
      const colabAdapter = new ColabReadOnlyAdapter({
        runner,
        ownedRuntimeLookup: new InMemoryOwnedRuntimeLookup([
          {
            endpoint: "m-s-hub",
            sessionName: "aihub-v09-job",
            projectId: "proj_000000000000",
            jobId: "job-v09-1",
            origin: "hub_owned",
          },
        ]),
        freshTtlMs: 0,
        now: () => new Date("2026-12-29T08:30:00.000Z"),
      });

      const service = new HubService({
        db,
        adapters: new AdapterRegistry([colabAdapter, createFlowAdapter({ env: {} }), createAiStudioAdapter()]),
      });

      const { snapshot, isError } = await service.getStatus({ refresh: true }, HEADLESS_HOST);
      assert.equal(isError, false);
      const colab = snapshot.platforms.find((p) => p.id === "colab");
      assert.ok(colab);
      assert.equal(colab.runtimes?.length, 3);

      const hubRt = colab.runtimes.find((r) => r.id === "m-s-hub");
      const extRt = colab.runtimes.find((r) => r.id === "m-s-ext");
      const unkRt = colab.runtimes.find((r) => r.id === "m-s-unk");
      assert.equal(hubRt?.ownership, "hub_owned");
      assert.equal(extRt?.ownership, "external_owned");
      assert.equal(unkRt?.ownership, "ownership_unknown");

      for (const rt of colab.runtimes) {
        assert.equal(rt.officialVerifyUrl, COLAB_OFFICIAL_URL);
        assert.equal(rt.stopAllowed, false);
        assert.ok(rt.hardware.length > 0);
        assert.ok(rt.machineShape.length > 0);
        assert.ok(rt.status.length > 0);
      }

      const text = formatSnapshotAsText(snapshot);
      assert.ok(text.includes(COLAB_USAGE_STATE_LABELS.verified));
      assert.ok(text.includes("历史采样点不足（1 个，不绘制曲线）"));
      assert.equal(calls.some((c) => MUTATING_VERBS.has(c[0] ?? "")), false);

      // Flow & AI Studio remain available independently
      assert.ok(snapshot.platforms.some((p) => p.id === "flow"));
      assert.ok(snapshot.platforms.some((p) => p.id === "aistudio"));
    } finally {
      db.close();
    }
  });
});
