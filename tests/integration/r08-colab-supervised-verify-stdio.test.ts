import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { detectSensitivePatterns, type HubSnapshot } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeColabScript(dir: string): string {
  const scriptPath = path.join(dir, "fake-colab-081.mjs");
  const statePath = path.join(dir, "fake-state.json");
  fs.writeFileSync(statePath, JSON.stringify({ sessions: [] }), "utf-8");
  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
const statePath = ${JSON.stringify(statePath)};
const args = process.argv.slice(2);
const readState = () => JSON.parse(fs.readFileSync(statePath, "utf-8"));
const writeState = (s) => fs.writeFileSync(statePath, JSON.stringify(s), "utf-8");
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

function extractText(result: unknown): string {
  const r = result as { content?: Array<{ type?: string; text?: string }> };
  return (r.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text ?? "")
    .join("\n");
}

function extractSnapshot(result: unknown): HubSnapshot {
  const r = result as { structuredContent?: unknown };
  assert.ok(r.structuredContent && typeof r.structuredContent === "object");
  return r.structuredContent as HubSnapshot;
}

describe("R08 (#56) Colab supervised first-launch verification via bundled MCP stdio server", () => {
  it("registers panel-only hub_app_colab_verify, redacts challengeToken for Agent, and blocks Agent self-approval with 0 launches", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "build/plugin/bin/ai-hub-server.mjs must exist");
    const tmpRoot = createTempDir("ai-hub-r08-stdio-");
    const dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const fakeCli = writeFakeColabScript(tmpRoot);

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.AI_HUB_COLAB_CLI_PATH = fakeCli;
    env.AI_HUB_COLAB_VERIFY_MODE = "controlled_fake_cli";

    const client = new Client({ name: "r08-stdio-agent", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpRoot,
      env,
      stderr: "pipe",
    });

    try {
      await client.connect(transport);

      // 1. Verify hub_app_colab_verify is registered strictly as panel-only
      const tools = await client.listTools();
      const appTool = tools.tools.find((t) => t.name === "hub_app_colab_verify");
      assert.ok(appTool, "hub_app_colab_verify must be registered");
      const meta = appTool._meta as { ui?: { visibility?: string[] } } | undefined;
      assert.deepEqual(meta?.ui?.visibility, ["app"]);

      // 2. Agent proposes first verification via hub_status (zero launch, redacted challengeToken!)
      const proposeCall = await client.callTool({
        name: "hub_status",
        arguments: {
          colabVerifyAction: "propose",
          colabVerifyInput: {
            hardware: "cpu",
            maxDurationMinutes: 5,
            cuCap: 0.2,
          },
        },
      });
      assert.equal(proposeCall.isError, false);
      const snap = extractSnapshot(proposeCall);
      const text = extractText(proposeCall);
      const colab = snap.platforms.find((p) => p.id === "colab");
      const sv = colab?.colabSupervisedVerify;
      assert.ok(sv, "colabSupervisedVerify must be present on colab summary");
      assert.equal(sv.status, "proposed");
      assert.equal(sv.hasVerifiedEvidence, false);
      assert.equal(sv.normalExecutionUnlocked, false);
      assert.equal(sv.activeVerification?.challengeToken, "[REDACTED_PANEL_ONLY]");
      assert.ok(text.includes("Colab 首次受监督开停"));
      assert.equal(detectSensitivePatterns(text).length, 0);

      // 3. Agent attempts to self-approve -> MUST be rejected cleanly with zero launches!
      const approveAttempt = await client.callTool({
        name: "hub_status",
        arguments: {
          colabVerifyAction: "approve_and_run",
          colabVerifyInput: {
            verificationId: sv.activeVerification!.verificationId,
            userConfirmed: true,
            challengeToken: "fake-token",
          },
        },
      });
      assert.equal(approveAttempt.isError, true);
      const deniedText = extractText(approveAttempt);
      assert.ok(deniedText.includes("Agent 严禁代为批准"));
      const deniedSnap = extractSnapshot(approveAttempt);
      const deniedColab = deniedSnap.platforms.find((p) => p.id === "colab");
      assert.equal(deniedColab?.colabSupervisedVerify?.normalExecutionUnlocked, false);
      assert.equal(deniedColab?.colabSupervisedVerify?.hasVerifiedEvidence, false);

      // 4. Agent cancels unapproved proposal cleanly
      const cancelCall = await client.callTool({
        name: "hub_status",
        arguments: {
          colabVerifyAction: "cancel",
          colabVerifyInput: {
            verificationId: sv.activeVerification!.verificationId,
          },
        },
      });
      assert.equal(cancelCall.isError, false);
      const cancelSnap = extractSnapshot(cancelCall);
      const cancelColab = cancelSnap.platforms.find((p) => p.id === "colab");
      assert.equal(cancelColab?.colabSupervisedVerify?.status, "cancelled");
      assert.equal(cancelColab?.colabSupervisedVerify?.normalExecutionUnlocked, false);
    } finally {
      await client.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
