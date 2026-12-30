import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { registerRemoteResourceOwnership, markRemoteResourceReleased } from "../../src/diagnostics/schema.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type ComponentMaintenanceResult,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function buildIsolatedEnv(root: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  env.AI_HUB_DISABLE_REAL_CLI = "1";
  env.TMP = root;
  env.TEMP = root;
  return env;
}

describe("R30 (#78) 组件维护与守卫 stdio MCP 集成测试", () => {
  it("验证 hub_diagnostics 与 hub_app_component_maintenance 双入口一致性、Agent 禁静默删除、活动资源硬拦截与仅移除受管目录", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r30-stdio-"));
    const dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    // Seed managed AI Studio dir + user artifact + auth history + active RELEASE_PENDING runtime
    const managedAiDir = path.join(dataDir, "managed-tools", "aistudio");
    fs.mkdirSync(managedAiDir, { recursive: true });
    const managedHostFile = path.join(managedAiDir, "aistudio-nm-host.exe");
    fs.writeFileSync(managedHostFile, "MANAGED_HOST_STUB", "utf-8");

    const seedDb = new HubDatabase(dataDir);
    const nowIso = new Date().toISOString();
    seedDb.ensureGlobalToolboxProject();
    seedDb
      .getConnection()
      .prepare(
        `INSERT INTO policy_change_history (
           project_id, policy_version, change_kind, actor, proposal_id, summary, diff_json, created_at
         ) VALUES (?, 1, 'tightened', 'user', NULL, 'stdio 授权历史保留测试', '[]', ?)`,
      )
      .run(GLOBAL_TOOLBOX_PROJECT_ID, nowIso);
    registerRemoteResourceOwnership(seedDb, {
      projectId: GLOBAL_TOOLBOX_PROJECT_ID,
      resourceId: "rt_stdio_r30_01",
      jobId: "job_stdio_r30_01",
      platform: "colab",
      remoteRef: "colab-sess-stdio-01",
      sessionName: "sess-stdio",
      hardware: "T4",
      ownership: "hub_owned",
      releaseState: "release_pending",
      officialVerifyUrl: "https://colab.research.google.com/",
    });
    seedDb.close();

    const client = new Client({ name: "r30-stdio-verifier", version: "0.3.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: tmpRoot,
      env: buildIsolatedEnv(tmpRoot),
      stderr: "pipe",
    });

    try {
      await client.connect(transport);

      // 1. Verify tool registration & visibility separation
      const toolsRes = await client.listTools();
      const diagTool = toolsRes.tools.find((t) => t.name === "hub_diagnostics");
      const appTool = toolsRes.tools.find((t) => t.name === "hub_app_component_maintenance");
      assert.ok(diagTool, "hub_diagnostics 必须已注册");
      assert.ok(appTool, "hub_app_component_maintenance 必须已注册");
      assert.deepEqual(
        (diagTool._meta as { ui?: { visibility?: string[] } })?.ui?.visibility,
        ["model", "app"],
      );
      assert.deepEqual(
        (appTool._meta as { ui?: { visibility?: string[] } })?.ui?.visibility,
        ["app"],
      );

      // 2. Agent queries unified 3-platform component inventory via hub_diagnostics
      const invCall = await client.callTool({
        name: "hub_diagnostics",
        arguments: { action: "component_inventory" },
      });
      assert.equal(invCall.isError, false);
      const invStructured = invCall.structuredContent as {
        componentResult?: ComponentMaintenanceResult;
      };
      assert.ok(invStructured.componentResult);
      assert.equal(invStructured.componentResult.inventory.components.length, 3);
      assert.equal(invStructured.componentResult.inventory.guard.blocked, true);
      assert.equal(
        invStructured.componentResult.inventory.guard.blockingCode,
        HUB_ERROR_CODES.RESOURCE_OR_SETTLEMENT_IN_USE,
      );
      assert.equal(invStructured.componentResult.inventory.sensitiveHits, 0);
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(invStructured.componentResult)), []);

      // 3. Verify AI Studio R04 blocked status and non-destructive repair check
      const repairCall = await client.callTool({
        name: "hub_diagnostics",
        arguments: { action: "repair_component", platform: "aistudio" },
      });
      assert.equal(repairCall.isError, false);
      const repairStructured = repairCall.structuredContent as {
        componentResult?: ComponentMaintenanceResult;
      };
      assert.equal(repairStructured.componentResult?.errorCode, "R04_GATE_BLOCKED");
      assert.equal(repairStructured.componentResult?.executionUnlocked, false);

      // 4. Agent attempting remove_managed_component MUST be blocked with CONFIRMATION_REQUIRED
      const agentRmCall = await client.callTool({
        name: "hub_diagnostics",
        arguments: {
          action: "remove_managed_component",
          platform: "aistudio",
          userConfirmed: true,
        },
      });
      assert.equal(agentRmCall.isError, true);
      const agentRmStructured = agentRmCall.structuredContent as {
        componentResult?: ComponentMaintenanceResult;
      };
      assert.equal(agentRmStructured.componentResult?.errorCode, HUB_ERROR_CODES.CONFIRMATION_REQUIRED);
      assert.equal(fs.existsSync(managedHostFile), true);

      // 5. Panel-role remove while RELEASE_PENDING runtime exists MUST be hard-blocked!
      const panelBlockedCall = await client.callTool({
        name: "hub_app_component_maintenance",
        arguments: {
          action: "remove_managed_component",
          platform: "aistudio",
          userConfirmed: true,
        },
      });
      assert.equal(panelBlockedCall.isError, true);
      const panelBlockedStructured = panelBlockedCall.structuredContent as {
        componentResult?: ComponentMaintenanceResult;
      };
      assert.equal(
        panelBlockedStructured.componentResult?.errorCode,
        HUB_ERROR_CODES.RESOURCE_OR_SETTLEMENT_IN_USE,
      );
      assert.equal(fs.existsSync(managedHostFile), true);

      // 6. Release the runtime -> panel-role managed-only removal now succeeds & keeps auth history
      const releaseDb = new HubDatabase(dataDir);
      markRemoteResourceReleased(releaseDb, {
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        resourceId: "rt_stdio_r30_01",
        releaseState: "released_verified",
      });
      releaseDb.close();

      const panelOkCall = await client.callTool({
        name: "hub_app_component_maintenance",
        arguments: {
          action: "remove_managed_component",
          platform: "aistudio",
          userConfirmed: true,
        },
      });
      assert.equal(panelOkCall.isError, false);
      const panelOkStructured = panelOkCall.structuredContent as {
        componentResult?: ComponentMaintenanceResult;
      };
      assert.equal(panelOkStructured.componentResult?.ok, true);
      assert.equal(panelOkStructured.componentResult?.preservedAuthHistoryCount, 1);
      assert.equal(fs.existsSync(managedHostFile), false);

      // 7. lifecycle_preflight also exposes componentInventory for R32 consumers
      const preflightCall = await client.callTool({
        name: "hub_diagnostics",
        arguments: { action: "lifecycle_preflight" },
      });
      assert.equal(preflightCall.isError, false);
      const preflightStructured = preflightCall.structuredContent as {
        lifecycle?: { componentInventory?: { components?: unknown[] } };
      };
      assert.equal(preflightStructured.lifecycle?.componentInventory?.components?.length, 3);
    } finally {
      await client.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
