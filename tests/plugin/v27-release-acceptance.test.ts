import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CAPABILITY_CATALOG_DESCRIPTORS,
  evaluateCapabilityCatalog,
} from "../../src/capabilities/catalog.js";
import {
  HUB_PACKAGE_CAPABILITY_MATRIX,
  LIFECYCLE_PLUGIN_VERSION,
  buildLifecyclePackageInfo,
  executeIsolatedUninstall,
  installPluginIsolated,
  preflightUninstall,
  prepareUpgrade,
  rollbackAfterFailedUpgrade,
  runUpgrade,
  verifyBackupIntegrity,
  verifyPluginPackageZip,
} from "../../src/lifecycle/index.js";
import { HUB_VERSION } from "../../src/server/snapshot.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  type PlatformStatusSummary,
} from "../../src/shared/index.js";
import { HUB_MIGRATIONS, HubDatabase, type Migration } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const distZipPath = path.join(repoRoot, "dist", "ai-hub-0.3.0.zip");
const distManifestPath = path.join(repoRoot, "dist", "ai-hub-0.3.0.manifest.json");
const releaseDocPath = path.join(repoRoot, "docs", "RELEASE_ACCEPTANCE_0.2.md");

function makeOfflinePlatformSummary(id: "colab" | "flow" | "aistudio"): PlatformStatusSummary {
  const displayName =
    id === "colab" ? "Google Colab" : id === "flow" ? "Google Flow" : "Google AI Studio";
  const capabilityLevel = id === "aistudio" ? "handoff_required" : "readonly";
  return {
    id,
    displayName,
    connectionStatus: "disconnected",
    connectionStatusLabel: "未连接",
    capabilityLevel,
    capabilityLevelLabel: id === "aistudio" ? "需网页接手" : "仅只读",
    accountAlias: "未知",
    sampledAt: null,
    dataSourceLabel: "未采样",
    metrics: [],
    missingPreconditions: ["尚未完成连接核验"],
    nextStep: "检查设置连接状态",
    officialUrl:
      id === "colab"
        ? "https://colab.research.google.com/"
        : id === "flow"
          ? "https://labs.google/fx/tools/flow"
          : "https://aistudio.google.com/prompts/new_chat",
  };
}

describe("V27 (#47) — 0.2.0 release integration, 55-story traceability, capability honesty & package gates", () => {
  it("aligns version 0.2.0 and schema v5 across package.json, plugin.json, runtime constants, and built dist artifacts", () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf-8")) as {
      version: string;
    };
    const pluginManifest = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "plugin", "plugin.json"), "utf-8"),
    ) as { name: string; version: string };
    const distManifest = JSON.parse(fs.readFileSync(distManifestPath, "utf-8")) as {
      pluginName: string;
      pluginVersion: string;
      databaseSchemaVersion: number;
      zipFileName: string;
      zipSha256: string;
    };

    assert.equal(rootPkg.version, "0.3.0");
    assert.equal(pluginManifest.name, "ai-hub");
    assert.equal(pluginManifest.version, "0.3.0");
    assert.equal(HUB_VERSION, "0.3.0");
    assert.equal(LIFECYCLE_PLUGIN_VERSION, "0.3.0");
    assert.equal(distManifest.pluginName, "ai-hub");
    assert.equal(distManifest.pluginVersion, "0.3.0");
    assert.equal(distManifest.databaseSchemaVersion, 5);
    assert.equal(distManifest.zipFileName, "ai-hub-0.3.0.zip");

    const zipCheck = verifyPluginPackageZip(distZipPath);
    assert.equal(zipCheck.valid, true, `Package verify errors: ${zipCheck.errors.join("; ")}`);
    assert.equal(zipCheck.sensitiveHits, 0);
    assert.equal(zipCheck.pluginVersion, "0.3.0");

    const actualSha = crypto
      .createHash("sha256")
      .update(fs.readFileSync(distZipPath))
      .digest("hex");
    assert.equal(distManifest.zipSha256, actualSha);

    const pkgInfo = buildLifecyclePackageInfo(5);
    assert.equal(pkgInfo.version, "0.3.0");
    assert.equal(pkgInfo.databaseSchemaVersion, 5);
    assert.equal(pkgInfo.realDesktopHostLoadStatus, "NOT_RUN");
    assert.equal(pkgInfo.realPlatformSpendStatus, "NOT_RUN");
    assert.equal(HUB_PACKAGE_CAPABILITY_MATRIX.length, 4);
    assert.equal(detectSensitivePatterns(JSON.stringify(HUB_PACKAGE_CAPABILITY_MATRIX)).length, 0);
  });

  it("verifies all 27 sanitized ticket reports (V01–V27) and 55-story / 11-scenario honest release acceptance doc", () => {
    for (let idx = 1; idx <= 27; idx += 1) {
      const vNum = String(idx).padStart(2, "0");
      const issueNum = 20 + idx;
      const reportPath = path.join(repoRoot, "docs", "tickets", `V${vNum}-issue-${issueNum}.md`);
      assert.ok(fs.existsSync(reportPath), `Missing ticket report: V${vNum}-issue-${issueNum}.md`);
      const content = fs.readFileSync(reportPath, "utf-8");
      assert.ok(content.trim().length > 200, `Ticket report V${vNum} looks empty`);
      const leaks = detectSensitivePatterns(content);
      assert.deepEqual(leaks, [], `Sensitive pattern leaked in V${vNum}-issue-${issueNum}.md`);
    }

    assert.ok(fs.existsSync(releaseDocPath), "Missing docs/RELEASE_ACCEPTANCE_0.2.md");
    const releaseDoc = fs.readFileSync(releaseDocPath, "utf-8");
    assert.deepEqual(
      detectSensitivePatterns(releaseDoc),
      [],
      "docs/RELEASE_ACCEPTANCE_0.2.md must contain zero sensitive patterns",
    );

    // Every story 1..55 must be explicitly mapped in the evidence table
    for (let story = 1; story <= 55; story += 1) {
      const rowRe = new RegExp(`^\\|\\s*${story}\\s*\\|`, "m");
      assert.ok(rowRe.test(releaseDoc), `Missing User Story #${story} mapping in RELEASE_ACCEPTANCE_0.2.md`);
    }

    // All 11 testing scenarios from Spec #20 must appear
    const requiredScenarios = [
      "首次打开和重开",
      "真机与可读性",
      "陌生用户试用",
      "功能发现",
      "工作区与交接",
      "预算与渠道",
      "Colab",
      "Flow",
      "AI Studio",
      "三平台协作",
      "升级与回退",
    ];
    for (const scenario of requiredScenarios) {
      assert.ok(
        releaseDoc.includes(scenario),
        `Missing testing scenario "${scenario}" in RELEASE_ACCEPTANCE_0.2.md`,
      );
    }

    // Honest NOT_RUN gates must be explicitly preserved
    assert.ok(releaseDoc.includes("NOT_RUN"));
    assert.ok(releaseDoc.includes("5 位陌生用户"));
    assert.ok(releaseDoc.includes("realOnlineAutonomousVerified = false"));
  });

  it("evaluates all 18 three-platform capabilities honestly offline without claiming unverified direct execution", () => {
    assert.equal(CAPABILITY_CATALOG_DESCRIPTORS.length, 18);

    const catalog = evaluateCapabilityCatalog({
      platforms: [
        makeOfflinePlatformSummary("colab"),
        makeOfflinePlatformSummary("flow"),
        makeOfflinePlatformSummary("aistudio"),
      ],
      evaluatedAt: "2026-12-29T18:00:00.000Z",
    });

    assert.equal(catalog.summary.total, 18);
    assert.equal(catalog.summary.byPlatform.colab, 4);
    assert.equal(catalog.summary.byPlatform.flow, 5);
    assert.equal(catalog.summary.byPlatform.aistudio, 9);

    // Offline unverified state MUST NEVER claim any capability is directly runnable
    assert.equal(catalog.summary.directManualCount, 0);
    for (const entry of catalog.entries) {
      assert.equal(
        entry.canRunDirect,
        false,
        `Unverified offline capability ${entry.id} must not claim canRunDirect=true`,
      );
      assert.ok(
        entry.retestCondition && entry.retestCondition.length > 0,
        `Capability ${entry.id} must declare a concrete retestCondition`,
      );
    }

    // Same-name models across platforms must remain strictly separated
    const nanoBananaGroup = catalog.sameNameGroups.find((g) => g.alias === "Nano Banana");
    const veoGroup = catalog.sameNameGroups.find((g) => g.alias === "Veo");
    assert.ok(nanoBananaGroup);
    assert.deepEqual([...nanoBananaGroup.platforms].sort(), ["aistudio", "flow"]);
    assert.ok(veoGroup);
    assert.deepEqual([...veoGroup.platforms].sort(), ["aistudio", "flow"]);

    // Ordinary reasoning vs dedicated Gemini Decision example must remain visibly distinct
    const reasoning = catalog.entries.find((e) => e.id === "aistudio:reasoning");
    assert.ok(reasoning);
    assert.ok(reasoning.subtitle.includes("Gemini Decision"));
    assert.ok(reasoning.channelDisclaimer?.includes("不承诺所有账号可用"));
  });

  it("drills real 0.2.0 zip isolated install, agy strict validate, v4->v5 upgrade, lockdown rollback & guarded uninstall", async () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v27-release-"));
    const pluginsDir = path.join(sandbox, "plugins");
    const dataDir = path.join(sandbox, "data");
    const backupRootDir = path.join(sandbox, "backups");
    const workspaceDir = path.join(sandbox, "user-workspace");
    const externalCredDir = path.join(sandbox, "external-creds");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(externalCredDir, { recursive: true });
    const sentinelFile = path.join(externalCredDir, "colab-oauth-sentinel.json");
    fs.writeFileSync(sentinelFile, '{"keep":true}\n', "utf-8");

    try {
      const installed = installPluginIsolated({
        zipPath: distZipPath,
        pluginsDir,
        overwriteExisting: true,
      });
      assert.equal(installed.pluginVersion, "0.3.0");

      const agyOut = execFileSync(
        "agy",
        ["plugin", "validate", installed.installedDir, "--strict", "--json"],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const agyReport = JSON.parse(agyOut) as { name: string; findings: unknown[] };
      assert.equal(agyReport.name, "ai-hub");
      assert.equal(agyReport.findings.length, 0);

      // Seed genuine 0.1.0 schema v4 database
      fs.mkdirSync(dataDir, { recursive: true });
      const conn = new DatabaseSync(path.join(dataDir, "ai-hub.sqlite"));
      conn.exec("PRAGMA journal_mode = WAL;");
      conn.exec("PRAGMA foreign_keys = ON;");
      conn.exec(
        "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);",
      );
      const now = "2026-12-20T08:00:00.000Z";
      for (const mig of HUB_MIGRATIONS.filter((m) => m.version <= 4)) {
        conn.exec("BEGIN IMMEDIATE;");
        conn.exec(mig.sql);
        conn
          .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
          .run(mig.version, mig.name, now);
        conn.exec("COMMIT;");
      }
      conn
        .prepare(
          `INSERT INTO projects (project_id, alias, workspace_fingerprint, workspace_real_path, output_dir_label, created_at, updated_at)
           VALUES ('proj_272727272727', 'V27Legacy', NULL, NULL, 'AIHub/outputs/', ?, ?)`,
        )
        .run(now, now);
      conn.close();

      // Backup captures v4 before v5 migration runs
      const prep = await prepareUpgrade({
        pluginsDir,
        dataDir,
        backupRootDir,
        compatibleZipPath: distZipPath,
      });
      assert.equal(prep.manifest.databaseSchemaVersion, 4);
      assert.equal(verifyBackupIntegrity(prep.backupDir).valid, true);

      // Upgrade v4 -> v5 succeeds
      const upgOk = runUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prep.backupDir,
        targetZipPath: distZipPath,
      });
      assert.equal(upgOk.ok, true);
      assert.equal(upgOk.schemaVersionBefore, 4);
      assert.equal(upgOk.schemaVersionAfter, 5);

      const db = new HubDatabase(dataDir);
      assert.ok(db.getProjectById(GLOBAL_TOOLBOX_PROJECT_ID));
      assert.ok(db.getProjectById("proj_272727272727"));
      db.close();

      // Failing v6 upgrade enters lockdown & safe rollback restores cleanly without blind overwrite
      const prepV5 = await prepareUpgrade({
        pluginsDir,
        dataDir,
        backupRootDir,
        compatibleZipPath: distZipPath,
      });
      const failingV6: Migration[] = [
        { version: 6, name: "006_v27_drill_fail", sql: "SELECT broken_v6_fn();" },
      ];
      const upgFail = runUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prepV5.backupDir,
        targetZipPath: distZipPath,
        targetVersionLabel: "0.3.0-drill",
        extraMigrations: failingV6,
      });
      assert.equal(upgFail.ok, false);
      assert.equal(upgFail.errorCode, HUB_ERROR_CODES.MIGRATION_LOCKDOWN);

      assert.throws(
        () =>
          rollbackAfterFailedUpgrade({
            pluginsDir,
            dataDir,
            backupDir: prepV5.backupDir,
            blindOverwritePendingTasks: true,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );

      const rb = rollbackAfterFailedUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prepV5.backupDir,
      });
      assert.equal(rb.ok, true);
      assert.equal(rb.restoredVersion, "0.3.0");

      const preflight = preflightUninstall({ pluginsDir, dataDir });
      assert.equal(preflight.canUninstallDirectly, true);

      const uninstall = executeIsolatedUninstall({
        pluginsDir,
        dataDir,
        projectWorkspacePaths: [workspaceDir],
        externalToolDirs: [externalCredDir],
      });
      assert.equal(uninstall.uninstalled, true);
      assert.equal(uninstall.externalCredentialsUntouched, true);
      assert.equal(fs.existsSync(sentinelFile), true);
    } finally {
      try {
        fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Ignore transient Windows Defender handle lock on temp dir after assertions pass
      }
    }
  });
});
