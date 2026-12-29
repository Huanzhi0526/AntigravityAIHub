import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  detectSensitivePatterns,
  type HubSnapshot,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const fakeCliScriptPath = path.join(repoRoot, "tests", "fixtures", "fake-colab-cli.mjs");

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

function buildIsolatedEnv(root: string, extra: Record<string, string>): Record<string, string> {
  const home = path.join(root, "home");
  const emptyBin = path.join(root, "empty-bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(emptyBin, { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k.toLowerCase() !== "path") {
      env[k] = v;
    }
  }
  env.USERPROFILE = home;
  env.HOME = home;
  env.LOCALAPPDATA = home;
  env.APPDATA = home;
  // Isolate PATH so missing-CLI tests never discover any host-installed colab executable
  env.PATH = emptyBin;
  return { ...env, ...extra };
}

describe("V09 (#29) Colab read-only stdio MCP integration", () => {
  it("queries real read-only usage/sessions via bundled server, persists history, handles verified_zero & missing CLI without mutating calls", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "build/plugin/bin/ai-hub-server.mjs must exist");

    const tmpRoot = createTempDir("ai-hub-v09-stdio-");
    const dataDir = path.join(tmpRoot, "data");
    const stateFile = path.join(tmpRoot, "fake-colab-state.json");
    fs.mkdirSync(dataDir, { recursive: true });

    const writeState = (state: Record<string, unknown>) => {
      fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf-8");
    };

    writeState({
      version: "0.8.1",
      email: "stdio.v09@example.test",
      authProvider: "oauth2",
      balanceCu: 72.5,
      burnRatePerActive: 1.8,
      sessions: [
        {
          sessionName: "manual-analysis",
          endpoint: "m-s-v09-ext",
          hardware: "CPU",
          machineShape: "Standard",
          variant: "DEFAULT",
          hasLocalRecord: true,
          statusText: "IDLE",
        },
        {
          sessionName: "?",
          endpoint: "m-s-v09-unk",
          hardware: "T4",
          machineShape: "Standard",
          variant: "GPU",
          hasLocalRecord: false,
        },
      ],
      remoteFiles: {},
      invocations: [],
      unrelatedSessionsStopped: 0,
      behaviors: {},
    });

    const client = new Client({ name: "v09-stdio-agent", version: "0.2.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpRoot,
      env: buildIsolatedEnv(tmpRoot, {
        AI_HUB_COLAB_CLI_PATH: fakeCliScriptPath,
        FAKE_COLAB_STATE_FILE: stateFile,
      }),
      stderr: "pipe",
    });

    try {
      await client.connect(transport);

      // First verified read -> 1 real sample (no chart yet)
      const r1 = await client.callTool({ name: "hub_status", arguments: { refresh: true } });
      assert.equal(r1.isError, false);
      const snap1 = r1.structuredContent as unknown as HubSnapshot;
      const colab1 = snap1.platforms.find((p) => p.id === "colab");
      assert.ok(colab1);
      assert.equal(colab1.colabUsageState, "verified");
      assert.equal(colab1.usageHistory?.length, 1);
      assert.equal(colab1.hasEnoughHistoryForChart, false);
      assert.ok(colab1.balanceDisclosure?.includes("非纯赠额"));
      assert.equal(colab1.runtimes?.length, 2);
      assert.equal(colab1.runtimes?.find((r) => r.id === "m-s-v09-ext")?.ownership, "external_owned");
      assert.equal(colab1.runtimes?.find((r) => r.id === "m-s-v09-unk")?.ownership, "ownership_unknown");
      assert.ok(colab1.runtimes?.every((r) => r.officialVerifyUrl === "https://colab.research.google.com/"));

      // Second verified read with changed balance -> 2 real samples (chart unlocked)
      await new Promise((r) => setTimeout(r, 25));
      const curState = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
        balanceCu: number;
        invocations: Array<{ sub: string }>;
      };
      curState.balanceCu = 70.25;
      writeState(curState);

      const r2 = await client.callTool({ name: "hub_status", arguments: { refresh: true } });
      assert.equal(r2.isError, false);
      const snap2 = r2.structuredContent as unknown as HubSnapshot;
      const colab2 = snap2.platforms.find((p) => p.id === "colab");
      assert.ok(colab2);
      assert.equal(colab2.usageHistory?.length, 2);
      assert.equal(colab2.hasEnoughHistoryForChart, true);

      // Third verified read with genuine 0.00 CU & empty sessions -> verified_zero
      await new Promise((r) => setTimeout(r, 25));
      const zeroState = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as Record<string, unknown>;
      zeroState.balanceCu = 0;
      zeroState.sessions = [];
      writeState(zeroState);

      const r3 = await client.callTool({ name: "hub_status", arguments: { refresh: true } });
      assert.equal(r3.isError, false);
      const snap3 = r3.structuredContent as unknown as HubSnapshot;
      const colab3 = snap3.platforms.find((p) => p.id === "colab");
      assert.ok(colab3);
      assert.equal(colab3.colabUsageState, "verified_zero");
      assert.equal(colab3.usageHistory?.length, 3);
      assert.deepEqual(colab3.runtimes, []);

      // Verify zero mutating CLI verbs were executed across all 3 refreshes
      const finalState = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
        invocations: Array<{ sub: string; args: string[] }>;
      };
      assert.ok(finalState.invocations.length > 0);
      assert.equal(
        finalState.invocations.some((inv) => MUTATING_VERBS.has(inv.sub)),
        false,
        `Unexpected mutating invocation: ${JSON.stringify(finalState.invocations)}`,
      );

      // Verify cache file exists and is sanitized
      const cachePath = path.join(dataDir, "colab-readonly-cache.json");
      assert.ok(fs.existsSync(cachePath));
      const cacheContent = fs.readFileSync(cachePath, "utf-8");
      assert.equal(detectSensitivePatterns(cacheContent).length, 0);
      assert.ok(!cacheContent.includes("stdio.v09@example.test"));

      // Flow & AI Studio remain intact in the same snapshot
      assert.ok(snap3.platforms.some((p) => p.id === "flow"));
      assert.ok(snap3.platforms.some((p) => p.id === "aistudio"));
    } finally {
      await client.close();
      await transport.close();
    }

    // Separate server instance with missing CLI -> no_data, Flow & AI Studio unaffected
    const missingDataDir = path.join(tmpRoot, "missing-data");
    fs.mkdirSync(missingDataDir, { recursive: true });
    const missingClient = new Client({ name: "v09-stdio-missing", version: "0.2.0" });
    const missingTransport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${missingDataDir}`],
      cwd: tmpRoot,
      env: buildIsolatedEnv(tmpRoot, {
        AI_HUB_COLAB_CLI_PATH: path.join(tmpRoot, "does-not-exist-colab.exe"),
      }),
      stderr: "pipe",
    });

    try {
      await missingClient.connect(missingTransport);
      const res = await missingClient.callTool({ name: "hub_status", arguments: { refresh: true } });
      assert.equal(res.isError, false);
      const snap = res.structuredContent as unknown as HubSnapshot;
      const colab = snap.platforms.find((p) => p.id === "colab");
      assert.ok(colab);
      assert.equal(colab.colabUsageState, "no_data");
      assert.equal(colab.hasEnoughHistoryForChart, false);
      assert.deepEqual(colab.usageHistory, []);
      assert.ok(snap.platforms.some((p) => p.id === "flow"));
      assert.ok(snap.platforms.some((p) => p.id === "aistudio"));
    } finally {
      await missingClient.close();
      await missingTransport.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
