import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  COLAB_REUSE_R12_ERROR_CODES,
  detectSensitivePatterns,
  type ColabLongJobOperationResultR12,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function writeFakeColabCli(dir: string): string {
  const scriptPath = path.join(dir, "fake-colab-r12.mjs");
  const counterPath = path.join(dir, "calls.json");
  fs.writeFileSync(counterPath, JSON.stringify({ newCalls: 0, stopCalls: 0 }), "utf-8");

  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
const counterPath = ${JSON.stringify(counterPath)};
const args = process.argv.slice(2);
const readCnt = () => JSON.parse(fs.readFileSync(counterPath, "utf-8"));
const writeCnt = (c) => fs.writeFileSync(counterPath, JSON.stringify(c), "utf-8");
const sub = (args[0] || "").toLowerCase();
if (sub === "version") { console.log("Version: 0.8.1"); process.exit(0); }
if (sub === "whoami") {
  const email = ["demo", "example.invalid"].join("@");
  console.log("Auth provider: oauth2\\nEmail: " + email + "\\nExpires in: 3600s\\nScopes:\\n- https://www.googleapis.com/auth/colaboratory");
  process.exit(0);
}
if (sub === "usage") {
  console.log("Current balance: 15.00 compute units\\nUsage rate: 0.00/hr\\nActive assignments: 1");
  process.exit(0);
}
if (sub === "sessions") {
  console.log("[user-r12-stdio] m-s-r12stdio | Hardware: T4 | Shape: Standard | Variant: DEFAULT");
  console.log("[aihub-r12-stdio] m-s-aihub1 | Hardware: T4 | Shape: Standard | Variant: DEFAULT");
  process.exit(0);
}
if (sub === "new") {
  const c = readCnt(); c.newCalls += 1; writeCnt(c);
  process.exit(1);
}
if (sub === "stop") {
  const c = readCnt(); c.stopCalls += 1; writeCnt(c);
  process.exit(1);
}
process.exit(2);
`,
    "utf-8",
  );
  return scriptPath;
}

describe("R12 (#60) Colab reuse & long-job supervision via bundled MCP stdio server", () => {
  it("exposes both hub_app_colab_long_r12 and hub_colab_long_r12 sharing identical state and enforcing no escalation", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "build/plugin/bin/ai-hub-server.mjs must exist");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r12-stdio-"));
    const dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const fakeCli = writeFakeColabCli(tmpRoot);
    const counterPath = path.join(tmpRoot, "calls.json");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: {
        ...process.env,
        AI_HUB_DATA_DIR: dataDir,
        AI_HUB_COLAB_CLI_PATH: fakeCli,
      },
    });
    const client = new Client({ name: "r12-stdio-test", version: "1.0.0" });

    try {
      await client.connect(transport);
      const list = await client.listTools();
      const toolNames = list.tools.map((t) => t.name);
      assert.ok(toolNames.includes("hub_app_colab_long_r12"));
      assert.ok(toolNames.includes("hub_colab_long_r12"));

      // Panel creates selective external runtime handoff
      const handoffCall = await client.callTool({
        name: "hub_app_colab_long_r12",
        arguments: {
          action: "handoff",
          runtimeId: "rt_stdio_1",
          sessionName: "user-r12-stdio",
          ownership: "external_user_owned",
          releasePolicy: "keep_for_user",
          selectedPaths: ["train.py"],
          selectedContentSummary: "仅移交训练脚本",
        },
      });
      assert.equal(handoffCall.isError, false);
      const hRes = (handoffCall.structuredContent as { result: ColabLongJobOperationResultR12 }).result;
      assert.equal(hRes.ok, true);
      assert.equal(hRes.liveVerificationStatus, "NOT_RUN");
      const handoffId = hRes.handoff!.handoffId;

      // Agent tries to escalate permission via handoff -> BLOCKED
      const agentEscalate = await client.callTool({
        name: "hub_colab_long_r12",
        arguments: {
          action: "handoff",
          runtimeId: "rt_stdio_2",
          sessionName: "aihub-r12-stdio",
          ownership: "hub_owned",
          releasePolicy: "release_after_run",
          explicitReleaseAuthorized: true,
        },
      });
      assert.equal(agentEscalate.isError, true);
      const eRes = (agentEscalate.structuredContent as { result: ColabLongJobOperationResultR12 }).result;
      assert.equal(eRes.errorCode, COLAB_REUSE_R12_ERROR_CODES.PERMISSION_ESCALATION_DENIED);

      // Agent sees same handoff and starts long job (zero new runtime)
      const startCall = await client.callTool({
        name: "hub_colab_long_r12",
        arguments: {
          action: "start",
          handoffId,
          jobName: "双入口一致性长任务",
        },
      });
      assert.equal(startCall.isError, false);
      const sRes = (startCall.structuredContent as { result: ColabLongJobOperationResultR12 }).result;
      assert.equal(sRes.job!.newRuntimeCalls, 0);
      const jobId = sRes.job!.jobId;

      // Panel runs stage 1, Agent disconnects and resumes with zero duplicates
      const stage1 = await client.callTool({
        name: "hub_app_colab_long_r12",
        arguments: { action: "run_stage", jobId },
      });
      assert.equal(stage1.isError, false);
      const disc = await client.callTool({
        name: "hub_colab_long_r12",
        arguments: { action: "simulate_disconnect", jobId },
      });
      assert.equal(disc.isError, false);
      const resumed = await client.callTool({
        name: "hub_colab_long_r12",
        arguments: { action: "resume", jobId, runRemainingStages: true },
      });
      assert.equal(resumed.isError, false);
      const rRes = (resumed.structuredContent as { result: ColabLongJobOperationResultR12 }).result;
      assert.equal(rRes.job!.status, "completed");
      assert.equal(rRes.job!.duplicateStageExecutions, 0);
      assert.equal(rRes.job!.dispositionStatus, "kept_for_user");
      assert.equal(rRes.job!.newRuntimeCalls, 0);
      assert.equal(rRes.job!.externalReleaseCalls, 0);

      // Panel sees exact same completed state
      const panelCheck = await client.callTool({
        name: "hub_app_colab_long_r12",
        arguments: { action: "get_job", jobId },
      });
      const pRes = (panelCheck.structuredContent as { result: ColabLongJobOperationResultR12 }).result;
      assert.equal(pRes.job!.status, "completed");
      assert.equal(pRes.job!.progressPercent, 100);
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(pRes)), []);

      // Underlying fake CLI saw ZERO `new` and ZERO `stop`
      const counts = JSON.parse(fs.readFileSync(counterPath, "utf-8")) as {
        newCalls: number;
        stopCalls: number;
      };
      assert.equal(counts.newCalls, 0);
      assert.equal(counts.stopCalls, 0);
    } finally {
      await client.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
