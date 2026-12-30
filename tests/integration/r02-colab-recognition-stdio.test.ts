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

function buildIsolatedEnv(root: string, extra: Record<string, string> = {}): Record<string, string> {
  const home = path.join(root, "home");
  const emptyBin = path.join(root, "empty-bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(emptyBin, { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      v !== undefined &&
      k.toLowerCase() !== "path" &&
      k !== "AI_HUB_COLAB_CLI_PATH" &&
      k !== "AI_HUB_COLAB_EXEC_DRIVER"
    ) {
      env[k] = v;
    }
  }
  env.USERPROFILE = home;
  env.HOME = home;
  env.LOCALAPPDATA = home;
  env.APPDATA = home;
  env.PATH = emptyBin;
  return { ...env, ...extra };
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
  assert.ok(r.structuredContent && typeof r.structuredContent === "object", "Expected structuredContent");
  return r.structuredContent as HubSnapshot;
}

describe("R02 (#50) Colab native recognition via bundled MCP stdio server", () => {
  it("reports `not_found` / `no_record` cleanly with zero env overrides when PATH has no colab binary", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "build/plugin/bin/ai-hub-server.mjs must exist");
    const tmpRoot = createTempDir("ai-hub-r02-missing-");
    const dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const client = new Client({ name: "r02-missing-agent", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpRoot,
      env: buildIsolatedEnv(tmpRoot),
      stderr: "pipe",
    });

    try {
      await client.connect(transport);
      const res = await client.callTool({ name: "hub_status", arguments: { refresh: true } });
      assert.equal(res.isError, false);
      const snap = extractSnapshot(res);
      const text = extractText(res);
      const colab = snap.platforms.find((p) => p.id === "colab");
      assert.ok(colab?.colabRecognition);
      assert.equal(colab.colabRecognition.status, "not_found");
      assert.equal(colab.colabRecognition.usageTriState, "no_record");
      assert.equal(colab.colabRecognition.executionUnlocked, false);
      assert.ok(text.includes("未找到 CLI（not_found）"));
      assert.ok(text.includes("无记录（no_record）"));
      assert.equal(detectSensitivePatterns(JSON.stringify(snap)).length, 0);
      assert.equal(detectSensitivePatterns(text).length, 0);
    } finally {
      await client.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("walks through log_not_writable, not_logged_in, version_incompatible, readonly_only (zero & present) over MCP stdio with 0 mutations", async () => {
    const tmpRoot = createTempDir("ai-hub-r02-modes-");
    const dataDir = path.join(tmpRoot, "data");
    const modeFile = path.join(tmpRoot, "mode.json");
    const invocationsFile = path.join(tmpRoot, "invocations.log");
    const fakeCli = path.join(tmpRoot, "fake-r02-colab.mjs");
    fs.mkdirSync(dataDir, { recursive: true });

    fs.writeFileSync(
      fakeCli,
      `
import fs from "node:fs";
const args = process.argv.slice(2);
const mode = JSON.parse(fs.readFileSync(process.env.R02_MODE_FILE, "utf-8")).mode;
fs.appendFileSync(process.env.R02_LOG_FILE, args.join(" ") + "\\n");

if (args[0] === "--version") {
  process.stderr.write("Usage: colab [OPTIONS] COMMAND [ARGS]...\\nNo such option: --version\\n");
  process.exit(2);
}
if (mode === "log_not_writable") {
  process.stderr.write("PermissionError: [Errno 13] Permission denied: 'colab_cli/history.log'\\n");
  process.exit(1);
}
if (mode === "version_incompatible") {
  process.stderr.write("Error: No such command 'version'.\\n");
  process.exit(2);
}
if (args[0] === "version") {
  process.stdout.write("Version: 0.8.1\\n");
  process.exit(0);
}
if (mode === "not_logged_in") {
  process.stderr.write("To authorize colab-cli, visit this URL\\nEnter the authorization code: EOFError\\n");
  process.exit(1);
}
if (args[0] === "usage") {
  if (mode === "zero") {
    process.stdout.write("Current balance: 0.00 compute units\\nUsage rate: 0.00/hr\\nActive assignments: 0\\n");
  } else {
    process.stdout.write("Current balance: 25.50 compute units\\nUsage rate: 0.00/hr\\nActive assignments: 0\\n");
  }
  process.exit(0);
}
if (args[0] === "sessions") {
  process.stdout.write("[colab] No active sessions found on server.\\n");
  process.exit(0);
}
if (args[0] === "whoami") {
  process.stdout.write([
    "Auth provider: oauth2",
    "Email: " + ["stdio.r02", "example.test"].join("@"),
    "Expires in: 58m",
    "Scopes:",
    "  - https://www.googleapis.com/auth/colaboratory",
    "  - https://www.googleapis.com/auth/userinfo.email",
  ].join("\\n") + "\\n");
  process.exit(0);
}
process.exit(1);
`,
      "utf-8",
    );

    const setMode = (mode: string) => fs.writeFileSync(modeFile, JSON.stringify({ mode }), "utf-8");
    setMode("log_not_writable");

    const client = new Client({ name: "r02-modes-agent", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpRoot,
      env: buildIsolatedEnv(tmpRoot, {
        AI_HUB_COLAB_CLI_PATH: fakeCli,
        R02_MODE_FILE: modeFile,
        R02_LOG_FILE: invocationsFile,
      }),
      stderr: "pipe",
    });

    try {
      await client.connect(transport);

      const expected: Array<{ mode: string; status: string; triState: string; cap: string }> = [
        { mode: "log_not_writable", status: "log_not_writable", triState: "query_failed", cap: "unconfigured" },
        { mode: "version_incompatible", status: "version_incompatible", triState: "query_failed", cap: "unconfigured" },
        { mode: "not_logged_in", status: "not_logged_in", triState: "query_failed", cap: "unconfigured" },
        { mode: "zero", status: "readonly_only", triState: "zero", cap: "readonly" },
        { mode: "present", status: "readonly_only", triState: "present", cap: "readonly" },
      ];

      for (const step of expected) {
        setMode(step.mode);
        const res = await client.callTool({ name: "hub_status", arguments: { refresh: true } });
        assert.equal(res.isError, false, step.mode);
        const snap = extractSnapshot(res);
        const text = extractText(res);
        const colab = snap.platforms.find((p) => p.id === "colab");
        assert.ok(colab?.colabRecognition, step.mode);
        assert.equal(colab.colabRecognition.status, step.status, step.mode);
        assert.equal(colab.colabRecognition.usageTriState, step.triState, step.mode);
        assert.equal(colab.capabilityLevel, step.cap, step.mode);
        assert.equal(colab.colabRecognition.executionUnlocked, false, step.mode);
        assert.ok(text.includes(`（${step.status}）`), `${step.mode}: text parity missing status`);
        assert.ok(text.includes(`（${step.triState}）`), `${step.mode}: text parity missing tri-state`);
        assert.ok(!text.includes(["stdio.r02", "example.test"].join("@")), `${step.mode}: raw email leaked`);
        assert.equal(detectSensitivePatterns(JSON.stringify(snap)).length, 0, step.mode);
        assert.equal(detectSensitivePatterns(text).length, 0, step.mode);
      }

      // Strictly read-only commands, NEVER `--version` or mutating verbs
      const logged = fs
        .readFileSync(invocationsFile, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean);
      const allowedVerbs = new Set(["version", "usage", "sessions", "whoami", "status", "-h", "--help"]);
      for (const line of logged) {
        const verb = line.split(/\s+/)[0] ?? "";
        assert.equal(allowedVerbs.has(verb), true, `Unexpected CLI call: ${line}`);
      }
    } finally {
      await client.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
