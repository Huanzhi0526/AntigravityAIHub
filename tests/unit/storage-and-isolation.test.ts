import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { PolicyEngine } from "../../src/policy/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  isHubError,
  normalizeAndValidateWorkspacePath,
  sanitizeDisplayText,
} from "../../src/shared/index.js";
import { HUB_MIGRATIONS, HubDatabase } from "../../src/storage/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("HubDatabase storage, migrations, monotonic versioning, and project isolation", () => {
  it("runs SQLite migrations idempotently and advances stateVersion monotonically across reopens", () => {
    const dir = createTempDir("ai-hub-unit-db-");
    try {
      const db1 = new HubDatabase(dir);
      assert.equal(db1.schemaVersion, 5);
      const v0 = db1.getStateVersion();
      assert.equal(v0, 1);

      const alpha = db1.upsertWorkspaceProject({
        workspacePath: "D:\\Workspaces\\ProjectAlpha",
        projectAlias: "项目 Alpha",
      });
      const v1 = db1.getStateVersion();
      assert.ok(v1 > v0, "stateVersion should increase after registering project");

      const touched = db1.touchSessionOpen({
        sessionId: "sess-1",
        activeProjectId: alpha.projectId,
        incrementOpenCount: true,
        eventSummary: "Alpha 首次打开会话",
      });
      assert.equal(touched.reusedExistingSession, false);
      assert.equal(touched.session.openCount, 1);
      assert.ok(touched.stateVersion > v1);

      const touchedAgain = db1.touchSessionOpen({
        sessionId: "sess-1",
        activeProjectId: alpha.projectId,
        incrementOpenCount: true,
        eventSummary: "Alpha 第二次打开会话",
      });
      assert.equal(touchedAgain.reusedExistingSession, true);
      assert.equal(touchedAgain.session.openCount, 2);
      assert.ok(touchedAgain.stateVersion > touched.stateVersion);

      const lastVersionBeforeClose = touchedAgain.stateVersion;
      db1.close();

      // Reopen the same SQLite directory to verify idempotent migrations & state retention
      const db2 = new HubDatabase(dir);
      assert.equal(db2.schemaVersion, 5);
      assert.equal(db2.getStateVersion(), lastVersionBeforeClose);
      const restoredSession = db2.getSession("sess-1");
      assert.ok(restoredSession);
      assert.equal(restoredSession.activeProjectId, alpha.projectId);
      assert.equal(restoredSession.openCount, 2);
      db2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("strictly isolates project events and exposes only sanitized aliases in selectable list", () => {
    const dir = createTempDir("ai-hub-unit-iso-");
    try {
      const db = new HubDatabase(dir);
      const alpha = db.upsertWorkspaceProject({
        workspacePath: "C:\\Users\\AliceDemo\\Projects\\AlphaSecretDir",
        projectAlias: "项目甲",
      });
      const beta = db.upsertWorkspaceProject({
        workspacePath: "C:\\Users\\AliceDemo\\Projects\\BetaSecretDir",
        projectAlias: "项目乙",
      });

      db.appendProjectEvent(alpha.projectId, "note", "甲项目专属草稿标记 ALPHA-991");
      db.appendProjectEvent(beta.projectId, "note", "乙项目专属脚本标记 BETA-442");

      const alphaEvents = db.listProjectEvents(alpha.projectId, 20);
      const betaEvents = db.listProjectEvents(beta.projectId, 20);

      assert.ok(alphaEvents.some((e) => e.summary.includes("ALPHA-991")));
      assert.ok(!alphaEvents.some((e) => e.summary.includes("BETA-442")));
      assert.ok(betaEvents.some((e) => e.summary.includes("BETA-442")));
      assert.ok(!betaEvents.some((e) => e.summary.includes("ALPHA-991")));

      const selectable = db.listSelectableProjects();
      assert.equal(selectable.length, 2);
      const serialized = JSON.stringify(selectable);
      assert.equal(detectSensitivePatterns(serialized).length, 0);
      assert.ok(!serialized.includes("AlphaSecretDir"));
      assert.ok(!serialized.includes("BetaSecretDir"));
      assert.ok(!serialized.includes("ALPHA-991"));
      assert.ok(!serialized.includes("BETA-442"));
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("upgrades an existing v1 SQLite database cleanly through v2, v3 to v4 (004_job_control_and_supervision) preserving projects and sessions", () => {
    const dir = createTempDir("ai-hub-unit-v1-upgrade-");
    try {
      // Seed a pure v1 database using only migration 1
      const dbPath = path.join(dir, "ai-hub.sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      const m1 = HUB_MIGRATIONS[0]!;
      raw.exec(m1.sql);
      raw
        .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(m1.version, m1.name, "2026-12-28T00:00:00.000Z");
      raw
        .prepare(
          "INSERT INTO projects (project_id, alias, workspace_fingerprint, output_dir_label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          "proj_0123456789ab",
          "旧版项目",
          "fp_v1_demo",
          "AIHub/outputs/",
          "2026-12-28T00:00:00.000Z",
          "2026-12-28T00:00:00.000Z",
        );
      raw.close();

      // Open with HubDatabase -> must run migrations 2, 3, 4 & 5 cleanly without losing v1 project!
      const upgraded = new HubDatabase(dir);
      assert.equal(upgraded.schemaVersion, 5);
      const restored = upgraded.getProjectById("proj_0123456789ab");
      assert.equal(restored?.alias, "旧版项目");

      const tables = upgraded
        .getConnection()
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      const tableNames = new Set(tables.map((t) => t.name));
      for (const requiredTable of [
        "jobs",
        "job_steps",
        "step_attempts",
        "budget_ledger_entries",
        "job_artifacts",
        "project_dispatch_controls",
        "job_logs",
        "job_runtimes",
        "control_commands",
        "global_drafts",
      ]) {
        assert.ok(tableNames.has(requiredTable), `Missing migrated v5 table: ${requiredTable}`);
      }

      const engine = new PolicyEngine({ db: upgraded });
      const overview = engine.getOverview("proj_0123456789ab");
      assert.equal(overview.policyVersion, 0);
      assert.equal(overview.budgetConfigured, false);
      upgraded.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("Input validation and redaction utilities", () => {
  it("rejects URLs, traversal segments, and relative paths for workspacePath", () => {
    const badInputs = [
      "https://example.com/project",
      "http://localhost:3000",
      "D:\\Work\\..\\Secret",
      "relative/path/only",
      "   ",
    ];
    for (const bad of badInputs) {
      assert.throws(
        () => normalizeAndValidateWorkspacePath(bad),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
      );
    }
  });

  it("redacts user profile paths, emails, API keys, tokens, and cookies", () => {
    const fakeKeyPrefix = "AI" + "za";
    const fakeKey = `${fakeKeyPrefix}SyTestPlaceholder0123456789abcdef`;
    const fakeCookieKey = "__Secure-" + "1PSID";
    const raw = `Path C:\\Users\\SampleUser\\secret.txt and /home/demo/key email test.user@example.com key ${fakeKey} token Bearer abcdefghijklmnop cookie ${fakeCookieKey}=xyz123`;
    const sanitized = sanitizeDisplayText(raw, 400);
    assert.equal(detectSensitivePatterns(sanitized).length, 0);
    assert.ok(!sanitized.includes("SampleUser"));
    assert.ok(!sanitized.includes("test.user@example.com"));
    assert.ok(!sanitized.includes("TestPlaceholder"));
    assert.ok(!sanitized.includes("xyz123"));
  });
});
