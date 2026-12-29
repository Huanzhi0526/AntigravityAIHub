import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  deriveAliasProjectId,
  detectSensitivePatterns,
  normalizeAndValidateWorkspacePath,
  type HubSnapshot,
} from "../../src/shared/index.js";
import type { AiStudioHandoffResult } from "../../src/server/snapshot.js";
import { HUB_MIGRATIONS, HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntry = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getIsolatedEnv(extra?: Record<string, string>): Record<string, string> {
  const emptyDir = createTempDir("ai-hub-empty-env-");
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === "PATH" ||
      upper === "USERPROFILE" ||
      upper === "HOME" ||
      upper === "LOCALAPPDATA" ||
      upper === "APPDATA" ||
      upper.startsWith("AI_HUB_COLAB_") ||
      upper.startsWith("AI_HUB_GFLOW_") ||
      upper.startsWith("AI_HUB_FLOW_") ||
      upper.startsWith("AI_HUB_TRUSTED_WORKSPACE")
    ) {
      continue;
    }
    base[key] = value;
  }
  base.PATH = path.dirname(process.execPath);
  base.HOME = emptyDir;
  base.USERPROFILE = emptyDir;
  base.LOCALAPPDATA = emptyDir;
  base.APPDATA = emptyDir;
  return { ...base, ...(extra ?? {}) };
}

async function connectPackagedServer(params: {
  dataDir: string;
  env?: Record<string, string>;
}): Promise<{ client: Client; transport: StdioClientTransport }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, "--data-dir", params.dataDir],
    cwd: params.dataDir,
    env: getIsolatedEnv(params.env),
    stderr: "pipe",
  });
  const client = new Client({ name: "v01-stdio-test-agent", version: "0.2.0" });
  await client.connect(transport);
  return { client, transport };
}

describe("V01 (#21) Packaged stdio MCP Global Toolbox integration", () => {
  it("opens Global Toolbox with empty args, workspacePath-only, and AI_HUB_TRUSTED_WORKSPACE without auto-binding or leaking private drafts", async () => {
    const dataDir = createTempDir("ai-hub-v01-stdio-");
    let unsharedDraftId = "";
    try {
      // Seed a private manual draft directly via panel role in SQLite first
      {
        const seedDb = new HubDatabase(dataDir);
        const saved = seedDb.saveGlobalDraft({
          sessionId: "session_primary",
          callerRole: "panel",
          platform: "flow",
          toolId: "image-gen",
          title: "面板私有草稿",
          promptText: "SECRET-MANUAL-PROMPT-7731",
          sharedWithAgent: false,
        });
        unsharedDraftId = saved.draftId;
        seedDb.close();
      }

      // Connect packaged server WITH AI_HUB_TRUSTED_WORKSPACE set
      const conn1 = await connectPackagedServer({
        dataDir,
        env: { AI_HUB_TRUSTED_WORKSPACE: "D:\\TrustedSample\\MyProject" },
      });
      try {
        // 1. Empty hub_open({}) -> enters Global Toolbox directly; workspace candidate read-only, not bound
        const openEmpty = await conn1.client.callTool({ name: "hub_open", arguments: {} });
        assert.equal(openEmpty.isError, false);
        const snapEmpty = openEmpty.structuredContent as unknown as HubSnapshot;
        assert.equal(snapEmpty.projectResolution, "resolved");
        assert.equal(snapEmpty.scopeMode, "global");
        assert.equal(snapEmpty.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
        assert.equal(snapEmpty.detectedWorkspace?.available, true);
        assert.equal(snapEmpty.detectedWorkspace?.trusted, true);
        assert.equal(snapEmpty.detectedWorkspace?.boundToCurrentTask, false);
        assert.equal(snapEmpty.legacyProjects?.length, 0);
        // Agent MUST NOT see the unshared panel draft!
        assert.equal(snapEmpty.globalDrafts?.length, 0);
        assert.ok(!JSON.stringify(snapEmpty).includes("SECRET-MANUAL-PROMPT-7731"));
        assert.equal(detectSensitivePatterns(JSON.stringify(snapEmpty)).length, 0);

        // 2. Repeated open reuses session cleanly
        const openAgain = await conn1.client.callTool({ name: "hub_open", arguments: {} });
        const snapAgain = openAgain.structuredContent as unknown as HubSnapshot;
        assert.equal(snapAgain.session.reusedExistingSession, true);
        assert.equal(snapAgain.session.openCount, 2);

        // 3. Explicit workspacePath-only open -> STILL Global Toolbox, not registered
        const openWs = await conn1.client.callTool({
          name: "hub_open",
          arguments: { workspacePath: "D:\\OtherSample\\DraftFolder", sessionId: "session_ws" },
        });
        assert.equal(openWs.isError, false);
        const snapWs = openWs.structuredContent as unknown as HubSnapshot;
        assert.equal(snapWs.scopeMode, "global");
        assert.equal(snapWs.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
        assert.equal(snapWs.detectedWorkspace?.alias, "DraftFolder");
        assert.equal(snapWs.detectedWorkspace?.trusted, false);
        assert.equal(snapWs.legacyProjects?.length, 0);

        // 4. Agent attempting to read private draft via hub_handoff MUST be rejected even with spoofed source: "panel"
        const stealRes = await conn1.client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "get_global_draft",
            sessionId: "session_primary",
            draftId: unsharedDraftId,
            source: "panel",
          },
        });
        assert.equal(stealRes.isError, true);
        const stealPayload = stealRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.equal(stealPayload.error?.code, HUB_ERROR_CODES.DRAFT_NOT_FOUND);
        assert.ok(!JSON.stringify(stealPayload).includes("SECRET-MANUAL-PROMPT-7731"));

        // 5. Agent saving a shared draft succeeds and survives restart
        const saveShared = await conn1.client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "save_global_draft",
            sessionId: "session_agent",
            globalPlatform: "aistudio",
            title: "Agent 共享草稿",
            promptText: "AGENT-SHARED-9910",
            sharedWithAgent: true,
          },
        });
        assert.equal(saveShared.isError, false);
      } finally {
        await conn1.client.close();
        await conn1.transport.close();
      }

      // Restart packaged server -> shared draft persists, unshared draft STILL hidden from Agent
      const conn2 = await connectPackagedServer({ dataDir });
      try {
        const statusRes = await conn2.client.callTool({
          name: "hub_status",
          arguments: { sessionId: "session_primary" },
        });
        const snap = statusRes.structuredContent as unknown as HubSnapshot;
        assert.equal(snap.scopeMode, "global");
        assert.equal(snap.globalDrafts?.length, 1);
        assert.equal(snap.globalDrafts?.[0]?.title, "Agent 共享草稿");
        assert.ok(!JSON.stringify(snap).includes("SECRET-MANUAL-PROMPT-7731"));
      } finally {
        await conn2.client.close();
        await conn2.transport.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("upgrades a v4 DB with same-name workspace & alias 'Demo' projects cleanly via packaged server", async () => {
    const dataDir = createTempDir("ai-hub-v01-stdio-v4-");
    try {
      const dbPath = path.join(dataDir, "ai-hub.sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      for (const m of HUB_MIGRATIONS.filter((x) => x.version <= 4)) {
        raw.exec(m.sql);
        raw
          .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
          .run(m.version, m.name, "2026-12-20T00:00:00.000Z");
      }
      const wsParsed = normalizeAndValidateWorkspacePath("D:\\LegacyDemo\\Demo");
      const aliasId = deriveAliasProjectId("Demo");
      const now = "2026-12-20T09:00:00.000Z";
      raw
        .prepare(
          "INSERT INTO projects (project_id, alias, workspace_fingerprint, output_dir_label, created_at, updated_at) VALUES (?, 'Demo', ?, 'AIHub/ws/', ?, ?)",
        )
        .run(wsParsed.projectId, wsParsed.workspaceFingerprint, now, now);
      raw
        .prepare(
          "INSERT INTO projects (project_id, alias, workspace_fingerprint, output_dir_label, created_at, updated_at) VALUES (?, 'Demo', NULL, 'AIHub/alias/', ?, ?)",
        )
        .run(aliasId, now, now);
      raw.close();

      const conn = await connectPackagedServer({ dataDir });
      try {
        const openRes = await conn.client.callTool({ name: "hub_open", arguments: {} });
        assert.equal(openRes.isError, false);
        const snap = openRes.structuredContent as unknown as HubSnapshot;
        assert.equal(snap.scopeMode, "global");
        assert.equal(snap.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
        assert.equal(snap.legacyProjects?.length, 2);
        const ws = snap.legacyProjects?.find((p) => p.projectId === wsParsed.projectId);
        const al = snap.legacyProjects?.find((p) => p.projectId === aliasId);
        assert.equal(ws?.scopeKind, "workspace");
        assert.equal(al?.scopeKind, "legacy_alias");

        const wsStatus = await conn.client.callTool({
          name: "hub_status",
          arguments: { projectId: wsParsed.projectId },
        });
        assert.equal((wsStatus.structuredContent as unknown as HubSnapshot).scopeMode, "workspace_bound");

        const alStatus = await conn.client.callTool({
          name: "hub_status",
          arguments: { projectId: aliasId },
        });
        assert.equal((alStatus.structuredContent as unknown as HubSnapshot).scopeMode, "legacy_project");
      } finally {
        await conn.client.close();
        await conn.transport.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
