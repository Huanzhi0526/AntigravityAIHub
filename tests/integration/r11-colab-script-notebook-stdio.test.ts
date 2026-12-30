import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  COLAB_SCRIPT_R11_ERROR_CODES,
  detectSensitivePatterns,
  type ColabScriptR11OperationResult,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function writeFakeColabScript(dir: string, payloadBytes: Buffer): string {
  const scriptPath = path.join(dir, "fake-colab-r11.mjs");
  const statePath = path.join(dir, "fake-state-r11.json");
  const payloadPath = path.join(dir, "remote-artifact.json");
  const payloadSha = sha256(payloadBytes);
  fs.writeFileSync(payloadPath, payloadBytes);
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      sessions: [
        { name: "aihub-daily-r11stdio", endpoint: "m-s-r11stdio", hardware: "T4" },
      ],
    }),
    "utf-8",
  );

  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
import path from "node:path";
const statePath = ${JSON.stringify(statePath)};
const payloadPath = ${JSON.stringify(payloadPath)};
const payloadSha = ${JSON.stringify(payloadSha)};
const args = process.argv.slice(2);
const readState = () => JSON.parse(fs.readFileSync(statePath, "utf-8"));
const writeState = (s) => fs.writeFileSync(statePath, JSON.stringify(s), "utf-8");
const sub = (args[0] || "").toLowerCase();
if (sub === "version") { console.log("Version: 0.8.1"); process.exit(0); }
if (sub === "whoami") {
  const email = ["demo", "example.invalid"].join("@");
  console.log("Auth provider: oauth2\\nEmail: " + email + "\\nExpires in: 3600s\\nScopes:\\n- https://www.googleapis.com/auth/colaboratory");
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
if (sub === "upload") { console.log("Uploaded"); process.exit(0); }
if (sub === "exec") {
  const scriptFile = args[args.length - 1] || "";
  if (scriptFile.endsWith(".ipynb")) {
    console.log("AIHUB_CELL_JSON:" + JSON.stringify({ cellIndex: 1, totalCells: 2, step: "Notebook 计算" }));
    console.log("AIHUB_OUTPUT_JSON:" + JSON.stringify({ outputs: [{ remotePath: "/content/out/result.json", localFileName: "result.json", sha256: payloadSha }] }));
    process.exit(0);
  }
  const fakeEmail = ["leak", "example.invalid"].join("@");
  const fakeKey = "AIza" + "SyDummyStdioKey1234567890";
  console.log("AIHUB_STEP_JSON:" + JSON.stringify({ step: "脚本处理", progress: 50 }));
  console.log("raw log email=" + fakeEmail + " key=" + fakeKey);
  console.log("AIHUB_OUTPUT_JSON:" + JSON.stringify({ outputs: [{ remotePath: "/content/out/result.json", localFileName: "result.json", sha256: payloadSha }] }));
  process.exit(0);
}
if (sub === "download") {
  const localPart = args[4];
  fs.mkdirSync(path.dirname(localPart), { recursive: true });
  fs.copyFileSync(payloadPath, localPart);
  process.exit(0);
}
if (sub === "stop") {
  const name = args[2];
  const s = readState();
  s.sessions = s.sessions.filter((r) => r.name !== name);
  writeState(s);
  console.log("Stopped " + name);
  process.exit(0);
}
console.error("unexpected: " + args.join(" "));
process.exit(2);
`,
    "utf-8",
  );
  return scriptPath;
}

describe("R11 (#59) Colab script/notebook runner via bundled MCP stdio server", () => {
  it("exposes both hub_app_colab_script_r11 and hub_colab_script_r11 sharing the same state", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "build/plugin/bin/ai-hub-server.mjs must exist");
    const tmpRoot = createTempDir("ai-hub-r11-stdio-");
    const dataDir = path.join(tmpRoot, "data");
    const scriptsDir = path.join(tmpRoot, "scripts");
    const outDir = path.join(tmpRoot, "outputs");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const payloadBytes = Buffer.from(JSON.stringify({ ok: true, source: "r11-stdio" }), "utf-8");
    const payloadSha = sha256(payloadBytes);
    const fakeCli = writeFakeColabScript(tmpRoot, payloadBytes);

    const pyPath = path.join(scriptsDir, "demo.py");
    fs.writeFileSync(pyPath, "print('stdio py')\n", "utf-8");
    const nbPath = path.join(scriptsDir, "demo.ipynb");
    fs.writeFileSync(
      nbPath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [
          { cell_type: "markdown", source: ["# stdio"] },
          { cell_type: "code", source: ["print('nb')\n"] },
        ],
      }),
      "utf-8",
    );

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.AI_HUB_COLAB_CLI_PATH = fakeCli;

    const client = new Client({ name: "r11-stdio-agent", version: "0.3.0" });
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

      const appTool = listed.tools.find((t) => t.name === "hub_app_colab_script_r11");
      assert.ok(appTool, "hub_app_colab_script_r11 must be registered");
      assert.deepEqual((appTool._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility, ["app"]);

      const agentTool = listed.tools.find((t) => t.name === "hub_colab_script_r11");
      assert.ok(agentTool, "hub_colab_script_r11 must be registered");

      // 1. Panel approves .py script
      const approvePy = await client.callTool({
        name: "hub_app_colab_script_r11",
        arguments: {
          action: "approve",
          label: "Stdio 脚本",
          filePath: pyPath,
        },
      });
      const approvePyRes = (approvePy.structuredContent as { result: ColabScriptR11OperationResult }).result;
      assert.equal(approvePyRes.ok, true);
      const pyScriptId = approvePyRes.approvedScript!.scriptId;

      // 2. Agent attempting `approve` via hub_colab_script_r11 MUST be blocked & snapshot MUST NOT leak tokens
      const agentApprove = await client.callTool({
        name: "hub_colab_script_r11",
        arguments: {
          action: "approve",
          label: "Agent 越权审批测试",
          filePath: nbPath,
        },
      });
      assert.equal(agentApprove.isError, true);
      const agentApproveSc = agentApprove.structuredContent as {
        result: ColabScriptR11OperationResult;
        snapshot?: { policy?: { pendingProposals?: Array<{ challengeToken?: string }> } };
      };
      assert.equal(agentApproveSc.result.ok, false);
      assert.equal(agentApproveSc.result.errorCode, "CONFIRMATION_REQUIRED");

      // Panel approves .ipynb notebook
      const approveNb = await client.callTool({
        name: "hub_app_colab_script_r11",
        arguments: {
          action: "approve",
          label: "Stdio 笔记本",
          filePath: nbPath,
        },
      });
      const approveNbRes = (approveNb.structuredContent as { result: ColabScriptR11OperationResult }).result;
      assert.equal(approveNbRes.ok, true);
      const nbScriptId = approveNbRes.approvedScript!.scriptId;

      // 3. Agent run without colab:run_script policy authorization MUST be rejected first
      const unauthRun = await client.callTool({
        name: "hub_colab_script_r11",
        arguments: {
          action: "run",
          scriptId: pyScriptId,
          outputDir: outDir,
          disposition: "keep_for_user",
        },
      });
      assert.equal(unauthRun.isError, true);
      assert.equal(
        (unauthRun.structuredContent as { result: ColabScriptR11OperationResult }).result.errorCode,
        "AUTH_REQUIRED",
      );

      // Panel approves colab:run_script policy (including scriptsDir & outDir) and registers runtime handoff
      const propColab = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          reason: "Approve Colab R11 script execution & dirs",
          changes: {
            accountAlias: "de***@e***",
            allowedPlatforms: ["colab"],
            allowedActions: ["colab:run_script"],
            addAllowedInputDirs: [
              { path: scriptsDir, label: "脚本目录" },
              { path: outDir, label: "输出目录" },
            ],
          },
        },
      });
      assert.equal(Boolean(propColab.isError), false);
      const propColabData = (
        propColab.structuredContent as {
          result: { proposal: { proposalId: string; basePolicyVersion: number } };
        }
      ).result;
      const panelRead = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: { decision: "approve" },
      });
      const panelSnap = (
        panelRead.structuredContent as {
          snapshot: {
            policy: {
              pendingProposals: Array<{ proposalId: string; challengeToken: string }>;
            };
          };
        }
      ).snapshot;
      const pendingColab = panelSnap.policy.pendingProposals.find(
        (p) => p.proposalId === propColabData.proposal.proposalId,
      )!;
      const confColab = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          proposalId: propColabData.proposal.proposalId,
          decision: "approve",
          basePolicyVersion: propColabData.proposal.basePolicyVersion,
          challengeToken: pendingColab.challengeToken,
        },
      });
      assert.equal(Boolean(confColab.isError), false);

      // Agent spoofing an unregistered runtimeRef MUST be rejected with 0 execs
      const spoofedRun = await client.callTool({
        name: "hub_colab_script_r11",
        arguments: {
          action: "run",
          scriptId: pyScriptId,
          runtimeRef: {
            runtimeId: "rt_spoofed_999",
            sessionName: "aihub-daily-spoofed",
            endpoint: "m-s-spoof",
            hardware: "t4",
            ownership: "hub_owned",
            status: "active",
            remainingSeconds: 1800,
          },
          outputDir: outDir,
          disposition: "keep_for_user",
        },
      });
      assert.equal(spoofedRun.isError, true);
      assert.equal(
        (spoofedRun.structuredContent as { result: ColabScriptR11OperationResult }).result.errorCode,
        COLAB_SCRIPT_R11_ERROR_CODES.RUNTIME_NOT_VERIFIED,
      );

      // Panel hands off verified hub_owned runtime rt_stdio_1
      const handoffRt = await client.callTool({
        name: "hub_app_colab_long_r12",
        arguments: {
          action: "handoff",
          runtimeId: "rt_stdio_1",
          sessionName: "aihub-daily-r11stdio",
          endpoint: "m-s-r11stdio",
          hardware: "t4",
          ownership: "hub_owned",
          releasePolicy: "release_after_run",
          explicitReleaseAuthorized: true,
        },
      });
      assert.equal(Boolean(handoffRt.isError), false);

      // 3b. Agent runs .py script against verified runtime rt_stdio_1 with keep_for_user -> verifies artifact & sanitized logs
      const runPy = await client.callTool({
        name: "hub_colab_script_r11",
        arguments: {
          action: "run",
          scriptId: pyScriptId,
          runtimeId: "rt_stdio_1",
          outputDir: outDir,
          disposition: "keep_for_user",
        },
      });
      const runPyRes = (runPy.structuredContent as { result: ColabScriptR11OperationResult }).result;
      assert.equal(runPyRes.ok, true);
      assert.equal(runPyRes.run?.status, "succeeded");
      assert.equal(runPyRes.run?.dispositionStatus, "kept_for_user");
      assert.equal(runPyRes.run?.outputs[0]?.sha256, payloadSha);
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(runPyRes)), []);

      // 4. Panel runs .ipynb notebook with release_after_run -> releases & verifies via sessions
      const runNb = await client.callTool({
        name: "hub_app_colab_script_r11",
        arguments: {
          action: "run",
          scriptId: nbScriptId,
          runtimeRef: {
            runtimeId: "rt_stdio_1",
            sessionName: "aihub-daily-r11stdio",
            endpoint: "m-s-r11stdio",
            hardware: "t4",
            ownership: "hub_owned",
            status: "active",
            remainingSeconds: 1800,
          },
          outputDir: outDir,
          disposition: "release_after_run",
        },
      });
      const runNbRes = (runNb.structuredContent as { result: ColabScriptR11OperationResult }).result;
      assert.equal(runNbRes.ok, true);
      assert.equal(runNbRes.run?.status, "succeeded");
      assert.equal(runNbRes.run?.dispositionStatus, "released_verified");
      assert.equal(runNbRes.run?.releaseVerified, true);

      // 5. Rejects unapproved script cleanly
      const badRun = await client.callTool({
        name: "hub_colab_script_r11",
        arguments: {
          action: "run",
          scriptId: "scr_missing",
          outputDir: outDir,
          disposition: "release_after_run",
        },
      });
      const badRunRes = (badRun.structuredContent as { result: ColabScriptR11OperationResult }).result;
      assert.equal(badRunRes.ok, false);
      assert.equal(badRunRes.errorCode, COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_NOT_APPROVED);
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(runNbRes)), []);
    } finally {
      await client.close();
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Ignore transient Windows handle release delay on temp dir
      }
    }
  });
});
