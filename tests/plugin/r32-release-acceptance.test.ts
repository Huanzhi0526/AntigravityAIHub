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
  canUnlockR20ProductionGate,
  evaluateAiStudioFeasibility,
} from "../../src/adapters/aistudio/feasibility.js";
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
const releaseDocPath = path.join(repoRoot, "docs", "RELEASE_ACCEPTANCE_0.3.md");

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

describe("R32 (#80) — 0.3.0 release acceptance, 32-ticket audit, 57-story traceability, R04 fail-closed gate & isolated upgrade/rollback drill", () => {
  it("aligns version 0.3.0 and schema v5 across package.json, plugin.json, runtime constants, and built dist artifacts", () => {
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

    assert.ok(fs.existsSync(distZipPath), "Missing dist/ai-hub-0.3.0.zip");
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

  it("verifies all 32 sanitized ticket reports (R01–R32) and 57-story / 7-group / 18-capability honest release acceptance doc", () => {
    for (let idx = 1; idx <= 32; idx += 1) {
      const rNum = String(idx).padStart(2, "0");
      const issueNum = 48 + idx;
      const reportPath = path.join(repoRoot, "docs", "tickets", `R${rNum}-issue-${issueNum}.md`);
      assert.ok(fs.existsSync(reportPath), `Missing ticket report: R${rNum}-issue-${issueNum}.md`);
      const content = fs.readFileSync(reportPath, "utf-8");
      assert.ok(content.trim().length > 200, `Ticket report R${rNum} looks empty`);
      const leaks = detectSensitivePatterns(content);
      assert.deepEqual(leaks, [], `Sensitive pattern leaked in R${rNum}-issue-${issueNum}.md`);
    }

    assert.ok(fs.existsSync(releaseDocPath), "Missing docs/RELEASE_ACCEPTANCE_0.3.md");
    const releaseDoc = fs.readFileSync(releaseDocPath, "utf-8");
    assert.deepEqual(
      detectSensitivePatterns(releaseDoc),
      [],
      "docs/RELEASE_ACCEPTANCE_0.3.md must contain zero sensitive patterns",
    );

    // All 57 user stories must be explicitly mapped in the evidence table
    for (let story = 1; story <= 57; story += 1) {
      const rowRe = new RegExp(`^\\|\\s*${story}\\s*\\|`, "m");
      assert.ok(
        rowRe.test(releaseDoc),
        `Missing User Story #${story} mapping in RELEASE_ACCEPTANCE_0.3.md`,
      );
    }

    // All 7 acceptance test groups must appear
    for (let group = 1; group <= 7; group += 1) {
      assert.ok(
        releaseDoc.includes(`第 ${group} 组`),
        `Missing test group "第 ${group} 组" in RELEASE_ACCEPTANCE_0.3.md`,
      );
    }

    // All 18 main capabilities must be listed in the dual-entry capability matrix
    const requiredCapabilityKeywords = [
      "本机识别、用量余额/速率/曲线与会话归属",
      "按需受管安装（锁定 0.8.1）",
      "真实 0.8.1 文件浏览、上传下载往返与独立 Drive 归档",
      "已核准 `.py`/`.ipynb` 运行、指定实例复用移交与长任务断点恢复",
      "真实 `0.124.0` 契约校验、按需安装登录与文字/参考图按模型生图",
      "连续改图、局部修改、放大、提层与导出 SVG",
      "文字/图片/首尾帧/角色参考四模式独立核价生视频",
      "延长修改视频、本机 0 积分抽帧、顶层 `scene` 编排与导出",
      "素材查找、角色复用与按原编号补下载",
      "R04 可行性门禁、R20 无服务器会员连接与 Gemini 连续多轮对话",
      "Nano Banana 会员网页生图与连续改图",
      "普通推理与专门决策对比",
      "单人旁白与多人对白配音",
      "录音转写、纪要与带时间点字幕导出",
      "Lyria 原创音乐创作与变体管理",
      "视频理解分镜提取与视频生成双轨能力",
      "搜索、JSON 结构化输出、函数调用与代码执行",
      "Live、Build 与 Agents 实验能力与硬安全边界",
    ];
    for (const kw of requiredCapabilityKeywords) {
      assert.ok(
        releaseDoc.includes(kw),
        `Missing main capability "${kw}" in RELEASE_ACCEPTANCE_0.3.md`,
      );
    }

    // Honest BLOCKED / NOT_RUN / R04 / 5-stranger-users verdict must be preserved
    assert.ok(releaseDoc.includes("BLOCKED"));
    assert.ok(releaseDoc.includes("NOT_RUN"));
    assert.ok(releaseDoc.includes("5 位陌生用户"));
    assert.ok(releaseDoc.includes("R04"));
  });

  it("keeps R04 AI Studio production gate strictly fail-closed and rejects prohibited substitutes", () => {
    const defaultAssessment = evaluateAiStudioFeasibility();
    assert.equal(defaultAssessment.overallVerdict, "blocked");
    assert.equal(defaultAssessment.liveMemberExecutionUnlocked, false);
    assert.equal(defaultAssessment.r20ProductionGateStatus, "blocked");
    assert.equal(defaultAssessment.minimalChecks.length, 7);
    assert.ok(
      defaultAssessment.minimalChecks.every((c) => c.liveStatus === "NOT_RUN"),
      "Default R04 minimal checks must stay NOT_RUN",
    );

    const defaultDecision = canUnlockR20ProductionGate(defaultAssessment);
    assert.equal(defaultDecision.unlocked, false);
    assert.ok(defaultDecision.blockingReasons.length > 0);

    // Substitute evidence (loopback test bridge / manual handoff / paid developer API) MUST NOT unlock R20
    const substituteAssessment = evaluateAiStudioFeasibility({
      evidenceSource: "loopback_test_bridge",
      bridgeKind: "local_mock_chromium",
      manualHandoffAvailable: true,
      suggestedApiKeyPresent: true,
      liveOnlinePlaygroundVerified: true,
      externalRealCallsVerified: 1,
      liveChecks: {
        identity: { liveStatus: "passed" },
        billing_detection: { liveStatus: "passed" },
        submit: { liveStatus: "passed" },
        current_turn_readback: { liveStatus: "passed" },
        stop: { liveStatus: "passed" },
        reopen: { liveStatus: "passed" },
        account_switch: { liveStatus: "passed" },
      },
    });
    assert.equal(substituteAssessment.overallVerdict, "blocked");
    assert.equal(substituteAssessment.liveMemberExecutionUnlocked, false);
    assert.equal(substituteAssessment.r20ProductionGateStatus, "blocked");
    assert.ok(substituteAssessment.rejectedSubstituteSignals.length >= 3);
    assert.equal(canUnlockR20ProductionGate(substituteAssessment).unlocked, false);
  });

  it("evaluates all 18 three-platform capabilities honestly offline and separates same-name models", () => {
    assert.equal(CAPABILITY_CATALOG_DESCRIPTORS.length, 18);

    const catalog = evaluateCapabilityCatalog({
      platforms: [
        makeOfflinePlatformSummary("colab"),
        makeOfflinePlatformSummary("flow"),
        makeOfflinePlatformSummary("aistudio"),
      ],
      evaluatedAt: "2026-12-30T03:00:00.000Z",
    });

    assert.equal(catalog.summary.total, 18);
    assert.equal(catalog.summary.byPlatform.colab, 4);
    assert.equal(catalog.summary.byPlatform.flow, 5);
    assert.equal(catalog.summary.byPlatform.aistudio, 9);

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

    const nanoBananaGroup = catalog.sameNameGroups.find((g) => g.alias === "Nano Banana");
    const veoGroup = catalog.sameNameGroups.find((g) => g.alias === "Veo");
    assert.ok(nanoBananaGroup);
    assert.deepEqual([...nanoBananaGroup.platforms].sort(), ["aistudio", "flow"]);
    assert.ok(veoGroup);
    assert.deepEqual([...veoGroup.platforms].sort(), ["aistudio", "flow"]);
  });

  it("drills real 0.3.0 zip isolated install, agy strict validate, v4->v5 upgrade, v6 lockdown rollback & guarded uninstall", async () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r32-release-"));
    const pluginsDir = path.join(sandbox, "plugins");
    const dataDir = path.join(sandbox, "data");
    const backupRootDir = path.join(sandbox, "backups");
    const workspaceDir = path.join(sandbox, "user-workspace");
    const externalCredDir = path.join(sandbox, "external-creds");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(externalCredDir, { recursive: true });
    const sentinelFile = path.join(externalCredDir, "colab-oauth-sentinel.json");
    fs.writeFileSync(sentinelFile, '{"keep":true}\n', "utf-8");
    const workspaceArtifact = path.join(workspaceDir, "keep-me.txt");
    fs.writeFileSync(workspaceArtifact, "user-owned-output\n", "utf-8");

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
           VALUES ('proj_323232323232', 'R32Legacy', NULL, NULL, 'AIHub/outputs/', ?, ?)`,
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

      // Upgrade v4 -> v5 succeeds losslessly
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
      assert.ok(db.getProjectById("proj_323232323232"));
      db.close();

      // Failing v6 migration triggers MIGRATION_LOCKDOWN & refuses blind overwrite of pending tasks
      const prepV5 = await prepareUpgrade({
        pluginsDir,
        dataDir,
        backupRootDir,
        compatibleZipPath: distZipPath,
      });
      const failingV6: Migration[] = [
        { version: 6, name: "006_r32_drill_fail", sql: "SELECT broken_r32_v6_fn();" },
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
      assert.equal(fs.existsSync(workspaceArtifact), true);
    } finally {
      try {
        fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Ignore transient Windows Defender handle lock on temp dir after assertions pass
      }
    }
  });
});
