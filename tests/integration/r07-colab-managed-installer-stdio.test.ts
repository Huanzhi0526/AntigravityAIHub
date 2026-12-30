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

function buildIsolatedEnv(root: string): Record<string, string> {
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
  return env;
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

describe("R07 (#55) Colab managed installer parity via bundled MCP stdio server", () => {
  it("exposes disclosure plan & NOT_RUN clean-machine evidence via hub_status while redacting panel token and blocking Agent confirm/remove", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "build/plugin/bin/ai-hub-server.mjs must exist");
    const tmpRoot = createTempDir("ai-hub-r07-stdio-");
    const dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const client = new Client({ name: "r07-stdio-agent", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpRoot,
      env: buildIsolatedEnv(tmpRoot),
      stderr: "pipe",
    });

    try {
      await client.connect(transport);

      // 1. Verify hub_app_colab_setup is registered as app-only tool
      const tools = await client.listTools();
      const appTool = tools.tools.find((t) => t.name === "hub_app_colab_setup");
      assert.ok(appTool, "hub_app_colab_setup must be registered");
      const meta = appTool._meta as { ui?: { visibility?: string[] } } | undefined;
      assert.deepEqual(meta?.ui?.visibility, ["app"]);

      // 2. Agent requests setup plan through hub_status (NO silent auto-install!)
      const planCall = await client.callTool({
        name: "hub_status",
        arguments: {
          colabSetupAction: "plan_install",
          colabDraft: {
            hardware: "t4",
            durationMinutes: "20",
            highMem: false,
            prompt: "保留 stdio 草稿",
          },
        },
      });
      assert.equal(planCall.isError, false);
      const snap = extractSnapshot(planCall);
      const text = extractText(planCall);
      const colab = snap.platforms.find((p) => p.id === "colab");
      const mi = colab?.colabManagedInstall;
      assert.ok(mi, "colabManagedInstall must be present on colab summary");
      assert.equal(mi.status, "planned");
      assert.equal(mi.strategy, "install_managed_fresh");
      assert.equal(mi.pinnedRelease.version, "0.8.1");
      assert.equal(
        mi.pinnedRelease.wheelSha256,
        "ea7cb8a6a2ec33ac02394dc7be8acd11ca1f31444e1fa529813e8298a1d0b29e",
      );
      assert.equal(mi.dryRunResolvedPackageCount, 68);
      assert.equal(mi.cleanMachineInstallEvidence, "NOT_RUN");
      assert.equal(mi.executionUnlocked, false);
      assert.equal(mi.pendingPlan?.confirmationToken, "[REDACTED_PANEL_ONLY]");
      assert.equal(mi.preservedDraft?.durationMinutes, "20");
      assert.ok(text.includes("Colab 受管安装"));
      assert.ok(text.includes("NOT_RUN"));
      assert.equal(detectSensitivePatterns(JSON.stringify(snap)).length, 0);
      assert.equal(detectSensitivePatterns(text).length, 0);

      // 3. Agent recheck without CLI stays safely not_found and preserves draft
      const recheckCall = await client.callTool({
        name: "hub_status",
        arguments: {
          colabSetupAction: "recheck_after_login",
        },
      });
      const recheckSnap = extractSnapshot(recheckCall);
      const recheckColab = recheckSnap.platforms.find((p) => p.id === "colab");
      assert.equal(recheckColab?.colabManagedInstall?.executionUnlocked, false);
      assert.equal(recheckColab?.colabManagedInstall?.preservedDraft?.durationMinutes, "20");
      assert.equal(recheckColab?.colabManagedInstall?.postLoginRecheckStatus, "not_found");
    } finally {
      await client.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
