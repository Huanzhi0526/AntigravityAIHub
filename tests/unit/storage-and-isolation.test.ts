import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  isHubError,
  normalizeAndValidateWorkspacePath,
  sanitizeDisplayText,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("HubDatabase storage, migrations, monotonic versioning, and project isolation", () => {
  it("runs SQLite migrations idempotently and advances stateVersion monotonically across reopens", () => {
    const dir = createTempDir("ai-hub-unit-db-");
    try {
      const db1 = new HubDatabase(dir);
      assert.equal(db1.schemaVersion, 1);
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
      assert.equal(db2.schemaVersion, 1);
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
      fs.rmSync(dir, { recursive: true, force: true });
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
