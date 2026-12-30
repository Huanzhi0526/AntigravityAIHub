import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ensureColabDailyRuntimeSchema, parseColabWhoamiOutput } from "../../src/adapters/colab/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import {
  detectSensitivePatterns,
  type ColabRealFileRoundtripOperationResult,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { setDefaultSaveDir } from "../../src/workspace/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function writeFakeReal081Cli(dir: string): { scriptPath: string; storeDir: string } {
  const scriptPath = path.join(dir, "fake-colab-r10.mjs");
  const storeDir = path.join(dir, "remote-store");
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(path.join(storeDir, "existing.txt"), "hello-from-remote\n", "utf-8");

  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
import path from "node:path";
const storeDir = ${JSON.stringify(storeDir)};
const args = process.argv.slice(2);
const sub = (args[0] || "").toLowerCase();
const toStorePath = (remotePath) => path.join(storeDir, remotePath.replace(/^\\/?content\\/?/, "").replaceAll("/", "_"));
if (sub === "version") { console.log("Version: 0.8.1"); process.exit(0); }
if (sub === "whoami") {
  const email = ["stdio-r10", "example.invalid"].join("@");
  console.log("Auth provider: oauth2\\nEmail: " + email + "\\nExpires in: 3600s\\nScopes:\\n- https://www.googleapis.com/auth/colaboratory");
  process.exit(0);
}
if (sub === "usage") {
  console.log("Current balance: 30.00 compute units\\nUsage rate: 1.96/hr\\nActive assignments: 1");
  process.exit(0);
}
if (sub === "sessions") {
  console.log("[aihub-daily-s10a] m-s-hub-s10 | Hardware: T4 | Shape: Standard | Variant: GPU");
  process.exit(0);
}
if (sub === "ls") {
  console.log("outputs/");
  console.log("existing.txt");
  process.exit(0);
}
if (sub === "upload") {
  const localPath = args[3];
  const remotePath = args[4];
  fs.copyFileSync(localPath, toStorePath(remotePath));
  console.log("[colab] Uploaded '" + localPath + "' to '" + remotePath + "'");
  process.exit(0);
}
if (sub === "download") {
  const remotePath = args[3];
  const localDest = args[4];
  fs.copyFileSync(toStorePath(remotePath), localDest);
  console.log("[colab] Downloaded '" + remotePath + "' to '" + localDest + "'");
  process.exit(0);
}
console.error("unexpected command: " + args.join(" "));
process.exit(2);
`,
    "utf-8",
  );
  return { scriptPath, storeDir };
}

describe("R10 (#58) Colab real 0.8.1 file roundtrip via bundled MCP stdio server", () => {
  it("exposes hub_app_colab_files_r10 & hub_colab_files_r10 with honest unknown metadata, roundtrip SHA-256 and Drive refusal independence", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "build/plugin/bin/ai-hub-server.mjs must exist");
    const tmpRoot = createTempDir("ai-hub-r10-stdio-");
    const dataDir = path.join(tmpRoot, "data");
    const allowedDir = path.join(tmpRoot, "allowed");
    const toolboxDir = path.join(tmpRoot, "toolbox");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(toolboxDir, { recursive: true });

    const { scriptPath } = writeFakeReal081Cli(tmpRoot);
    const samplePath = path.join(allowedDir, "demo.txt");
    const sampleBytes = Buffer.from("R10 stdio roundtrip content 987654\n", "utf-8");
    fs.writeFileSync(samplePath, sampleBytes);
    const expectedHash = sha256(sampleBytes);

    // Seed authorized policy + active Hub-owned daily runtime before spawning stdio server
    const email = ["stdio-r10", "example.invalid"].join("@");
    const whoSample = `Auth provider: oauth2\nEmail: ${email}\nExpires in: 3600s\nScopes:\n- https://www.googleapis.com/auth/colaboratory`;
    const parsedWho = parseColabWhoamiOutput(whoSample);
    assert.equal(parsedWho.ok, true);
    const tag = /#([0-9a-f]{4,6})\b/i.exec(parsedWho.data.maskedAccountAlias);
    const alias = tag ? `Colab主号 #${tag[1]}` : "Colab主号";

    const db = new HubDatabase(dataDir);
    const project = db.ensureGlobalToolboxProject();
    setDefaultSaveDir(db, toolboxDir);
    ensureColabDailyRuntimeSchema(db);
    const policyEngine = new PolicyEngine({ db });
    const proposed = policyEngine.handlePolicyRequest(
      {
        action: "propose",
        projectId: project.projectId,
        reason: "R10 stdio 测试授权",
        changes: {
          accountAlias: alias,
          allowedPlatforms: ["colab"],
          addAllowedInputDirs: [{ path: allowedDir, label: "已授权输入" }],
        },
      },
      "agent",
    );
    assert.ok(proposed.proposal);
    policyEngine.confirmPolicyProposal({
      projectId: project.projectId,
      proposalId: proposed.proposal.proposalId,
      basePolicyVersion: proposed.policyVersion,
      challengeToken: proposed.proposal.challengeToken,
      decision: "approve",
    });
    const nowIso = new Date().toISOString();
    const stopIso = new Date(Date.now() + 30 * 60_000).toISOString();
    db.getConnection()
      .prepare(
        `INSERT INTO colab_daily_runtimes (
          runtime_id, project_id, request_key, session_name, server_endpoint, account_alias,
          requested_hardware, actual_hardware, requested_memory_tier, effective_memory_tier,
          ownership, status, duration_minutes, reclaim_margin_minutes, cu_rate_upper_bound,
          estimated_cu_upper_bound, pre_launch_baseline_json, started_at, scheduled_stop_at,
          next_action, updated_at
        ) VALUES ('rt_stdio_r10', ?, 'req_s10', 'aihub-daily-s10a', 'm-s-hub-s10', ?, 't4', 'T4',
          'standard', 'standard', 'hub_owned', 'active', 30, 2, 1.96, 0.98, '[]', ?, ?, '', ?)`,
      )
      .run(project.projectId, alias, nowIso, stopIso, nowIso);
    db.close();

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.AI_HUB_COLAB_CLI_PATH = scriptPath;

    const client = new Client({ name: "r10-stdio-agent", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpRoot,
      env,
      stderr: "pipe",
    });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      const appTool = listed.tools.find((t) => t.name === "hub_app_colab_files_r10");
      const agentTool = listed.tools.find((t) => t.name === "hub_colab_files_r10");
      assert.ok(appTool, "hub_app_colab_files_r10 must be registered");
      assert.ok(agentTool, "hub_colab_files_r10 must be registered");
      assert.deepEqual((appTool._meta as { ui?: { visibility?: string[] } })?.ui?.visibility, ["app"]);

      // 1. Agent plain-text `ls` reports honest unknown metadata
      const lsRes = await client.callTool({
        name: "hub_colab_files_r10",
        arguments: { action: "ls", runtimeId: "rt_stdio_r10", remoteDir: "/content" },
      });
      assert.equal(lsRes.isError, false);
      const lsSc = lsRes.structuredContent as { result: ColabRealFileRoundtripOperationResult };
      assert.equal(lsSc.result.listing?.cliCommand, "ls");
      assert.equal(lsSc.result.listing?.outputFormat, "plain_text");
      const fileEntry = lsSc.result.listing?.entries.find((e) => e.name === "existing.txt");
      assert.ok(fileEntry);
      assert.equal(fileEntry.sizeBytes, null);
      assert.equal(fileEntry.sizeStatus, "unknown");
      assert.equal(fileEntry.sha256Status, "unknown");
      assert.equal(fileEntry.symlinkStatus, "unknown");

      // 2. Agent cannot self-authorize Google Drive archive
      const driveTry = await client.callTool({
        name: "hub_colab_files_r10",
        arguments: { action: "set_drive_auth", driveArchiveAuthorized: true },
      });
      assert.equal(driveTry.isError, true);
      const driveTrySc = driveTry.structuredContent as { result: ColabRealFileRoundtripOperationResult };
      assert.equal(driveTrySc.result.errorCode, "DRIVE_AUTH_PANEL_ONLY");

      // 3. Drive archive refused, local transfer STILL marked available
      const archTry = await client.callTool({
        name: "hub_colab_files_r10",
        arguments: {
          action: "drive_archive",
          runtimeId: "rt_stdio_r10",
          remotePath: "/content/existing.txt",
        },
      });
      assert.equal(archTry.isError, true);
      const archSc = archTry.structuredContent as { result: ColabRealFileRoundtripOperationResult };
      assert.equal(archSc.result.errorCode, "DRIVE_ARCHIVE_UNAUTHORIZED");
      assert.equal(archSc.result.localTransferStillAvailable, true);

      // 4. Local roundtrip succeeds 100% independently with exact SHA-256 match
      const rtRes = await client.callTool({
        name: "hub_colab_files_r10",
        arguments: {
          action: "roundtrip",
          runtimeId: "rt_stdio_r10",
          localFilePath: samplePath,
          remotePath: "/content/demo.txt",
          targetKind: "toolbox_default",
        },
      });
      assert.equal(rtRes.isError, false);
      const rtSc = rtRes.structuredContent as { result: ColabRealFileRoundtripOperationResult };
      assert.equal(rtSc.result.roundtripVerified, true);
      assert.equal(rtSc.result.downloadRecord?.actualSha256, expectedHash);
      assert.equal(rtSc.result.downloadRecord?.driveArchiveAuthorized, false);
      assert.equal(detectSensitivePatterns(JSON.stringify(rtSc.result)).length, 0);
    } finally {
      await client.close();
      await transport.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    }
  });
});
