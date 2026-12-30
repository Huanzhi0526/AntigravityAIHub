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
  type ColabDailyRuntimeOperationResult,
  type HubSnapshot,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeColabScript(dir: string): string {
  const scriptPath = path.join(dir, "fake-colab-r09.mjs");
  const statePath = path.join(dir, "fake-state-r09.json");
  fs.writeFileSync(statePath, JSON.stringify({ sessions: [] }), "utf-8");
  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
const statePath = ${JSON.stringify(statePath)};
const args = process.argv.slice(2);
const readState = () => JSON.parse(fs.readFileSync(statePath, "utf-8"));
const sub = (args[0] || "").toLowerCase();
if (sub === "version") { console.log("Version: 0.8.1"); process.exit(0); }
if (sub === "whoami") {
  const email = ["demo", "example.invalid"].join("@");
  console.log("Auth provider: oauth2\\nEmail: " + email + "\\nExpires in: 3600s\\nScopes:\\n- https://www.googleapis.com/auth/colaboratory\\n- https://www.googleapis.com/auth/userinfo.email");
  process.exit(0);
}
if (sub === "usage") {
  const s = readState();
  console.log("Current balance: 20.00 compute units\\nUsage rate: 0.00/hr\\nActive assignments: " + s.sessions.length);
  process.exit(0);
}
if (sub === "sessions") {
  const s = readState();
  if (s.sessions.length === 0) { console.log("[colab] No active sessions found on server."); }
  else { for (const r of s.sessions) console.log("[" + r.name + "] " + r.endpoint + " | Hardware: " + r.hardware + " | Shape: Standard | Variant: DEFAULT"); }
  process.exit(0);
}
console.error("unexpected command: " + args.join(" "));
process.exit(2);
`,
    "utf-8",
  );
  return scriptPath;
}

describe("R09 (#57) Colab daily runtime via bundled MCP stdio server", () => {
  it("registers panel-only hub_app_colab_daily_runtime and exposes Agent parity through hub_status", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "build/plugin/bin/ai-hub-server.mjs must exist");
    const tmpRoot = createTempDir("ai-hub-r09-stdio-");
    const dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const fakeCli = writeFakeColabScript(tmpRoot);

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.AI_HUB_COLAB_CLI_PATH = fakeCli;
    env.AI_HUB_COLAB_VERIFY_MODE = "controlled_fake_cli";

    const client = new Client({ name: "r09-stdio-agent", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpRoot,
      env,
      stderr: "pipe",
    });

    try {
      await client.connect(transport);

      const tools = await client.listTools();
      const appTool = tools.tools.find((t) => t.name === "hub_app_colab_daily_runtime");
      assert.ok(appTool, "hub_app_colab_daily_runtime must be registered");
      const meta = appTool._meta as { ui?: { visibility?: string[] } } | undefined;
      assert.deepEqual(meta?.ui?.visibility, ["app"]);

      // Agent precheck on L4 + high_mem -> auto-disabled to standard, no script, unattended disabled
      const precheckCall = await client.callTool({
        name: "hub_status",
        arguments: {
          colabDailyAction: "precheck",
          colabDailyInput: {
            hardware: "l4",
            memoryTier: "high_mem",
            durationMinutes: 30,
          },
        },
      });
      assert.equal(precheckCall.isError, false);
      const sc = precheckCall.structuredContent as HubSnapshot & {
        colabDailyResult?: ColabDailyRuntimeOperationResult;
      };
      assert.ok(sc.colabDailyResult?.precheck);
      assert.equal(sc.colabDailyResult.precheck.requiresScript, false);
      assert.equal(sc.colabDailyResult.precheck.highMemAutoDisabled, true);
      assert.equal(sc.colabDailyResult.precheck.effectiveMemoryTier, "standard");
      assert.equal(sc.colabDailyResult.precheck.unattendedLongTaskDisabled, true);
      assert.equal(sc.colabDailyResult.precheck.serverSideHardTimeoutAvailable, false);
      assert.equal(detectSensitivePatterns(JSON.stringify(sc.colabDailyResult)).length, 0);

      // Agent launch without R08 evidence -> strictly blocked (no fake launch!)
      const blockedLaunch = await client.callTool({
        name: "hub_status",
        arguments: {
          colabDailyAction: "launch",
          colabDailyInput: {
            hardware: "t4",
            durationMinutes: 20,
          },
        },
      });
      assert.equal(blockedLaunch.isError, true);
      const launchSc = blockedLaunch.structuredContent as {
        colabDailyResult?: ColabDailyRuntimeOperationResult;
      };
      assert.equal(launchSc.colabDailyResult?.ok, false);
      assert.equal(launchSc.colabDailyResult?.errorCode, "READ_ONLY_BLOCKED");

      // Agent unattended launch -> hard-blocked
      const unattended = await client.callTool({
        name: "hub_status",
        arguments: {
          colabDailyAction: "launch",
          colabDailyInput: {
            hardware: "cpu",
            durationMinutes: 20,
            allowUnattended: true,
          },
        },
      });
      assert.equal(unattended.isError, true);

      // Agent reconcile with no active runtime -> safe noop, duplicateNewPrevented=true
      const reconcile = await client.callTool({
        name: "hub_status",
        arguments: {
          colabDailyAction: "reconcile",
          colabDailyInput: { reason: "reopen" },
        },
      });
      assert.equal(reconcile.isError, false);
      const recSc = reconcile.structuredContent as {
        colabDailyResult?: ColabDailyRuntimeOperationResult;
      };
      assert.equal(recSc.colabDailyResult?.duplicateNewPrevented, true);
    } finally {
      await client.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
