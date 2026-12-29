import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { unzipSync, zipSync } from "fflate";
import {
  ensureDiagnosticsSchema,
  listRemoteResourceOwnership,
  markRemoteResourceReleased,
} from "../diagnostics/schema.js";
import {
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeDisplayText,
  type MigrationLockdownState,
  type PostRollbackReconcileState,
} from "../shared/index.js";
import { HubDatabase, MigrationFailedError, runMigrations } from "../storage/index.js";
import { ensureReconcileSchema } from "../worker/reconcile.js";
import {
  computeFileSha256,
  createLedgerBackup,
  verifyBackupIntegrity,
  verifySqliteFileIntegrity,
} from "./backup.js";
import {
  COMPATIBLE_SCHEMA_CEILING,
  LIFECYCLE_PLUGIN_NAME,
  LIFECYCLE_PLUGIN_VERSION,
} from "./capabilities.js";
import {
  assertIsolatedTargetPath,
  assertSafeUninstallDeletionTarget,
  resolveSafeZipEntryPath,
} from "./isolation-guard.js";
import {
  activateMigrationLockdown,
  clearMigrationLockdownAndSetRollbackPending,
  updateLifecycleStateFile,
} from "./lockdown.js";
import type {
  ExecuteIsolatedUninstallOptions,
  ExecuteIsolatedUninstallResult,
  HandedBackResourceReceipt,
  IsolatedInstallOptions,
  IsolatedInstallResult,
  PackageFileDigest,
  PackageVerificationResult,
  PrepareUpgradeOptions,
  PrepareUpgradeResult,
  RollbackAfterUpgradeOptions,
  RollbackAfterUpgradeResult,
  RunUpgradeOptions,
  RunUpgradeResult,
} from "./types.js";
import {
  COLAB_OFFICIAL_MANAGE_URL,
  collectPendingJobsSnapshot,
  collectPendingJobsSnapshotFromConn,
  listAllScopeProjects,
  listWaitingHandoffsFromAiStudioDb,
  preflightUninstall,
  validateHandbackConfirmation,
} from "./uninstall-guard.js";

const DETERMINISTIC_ZIP_MTIME = new Date("2026-01-01T00:00:00.000Z");

const ALLOWED_TOP_LEVEL_MANIFEST_KEYS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

const REQUIRED_PACKAGE_FILES = [
  "plugin.json",
  "mcp_config.json",
  "assets/logo.svg",
  "skills/ai-hub/SKILL.md",
  "bin/ai-hub-server.mjs",
  "bin/panel.html",
];

const FORBIDDEN_PACKAGE_PATTERNS = [
  /HANDOFF\.md$/i,
  /\.sqlite/i,
  /\.db$/i,
  /\.env/i,
  /^tests\//i,
  /^src\//i,
  /^node_modules\//i,
];

function collectRelativeFilesSorted(dir: string, baseDir = dir): Array<{ rel: string; fullPath: string }> {
  const results: Array<{ rel: string; fullPath: string }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectRelativeFilesSorted(fullPath, baseDir));
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, fullPath).split(path.sep).join("/");
      results.push({ rel, fullPath });
    }
  }
  results.sort((a, b) => a.rel.localeCompare(b.rel));
  return results;
}

function readInstalledManifest(installedPluginDir: string): { name: string; version: string } | null {
  const manifestPath = path.join(installedPluginDir, "plugin.json");
  if (!fs.existsSync(manifestPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as {
      name?: string;
      version?: string;
    };
    return {
      name: parsed.name || LIFECYCLE_PLUGIN_NAME,
      version: parsed.version || LIFECYCLE_PLUGIN_VERSION,
    };
  } catch {
    return null;
  }
}

function tableExists(conn: DatabaseSync, tableName: string): boolean {
  const row = conn
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { ok: number } | undefined;
  return Boolean(row);
}

function getSchemaVersionFromConn(conn: DatabaseSync): number {
  if (!tableExists(conn, "schema_migrations")) {
    return 0;
  }
  const row = conn
    .prepare("SELECT MAX(version) AS max_ver FROM schema_migrations")
    .get() as { max_ver: number | null } | undefined;
  return row && row.max_ver !== null ? Number(row.max_ver) : 0;
}

/**
 * Verifies a versioned plugin `.zip` package: allowlisted entries, manifest schema,
 * self-contained panel HTML, zero sensitive leaks, and per-file SHA-256 digests.
 */
export function verifyPluginPackageZip(zipPath: string): PackageVerificationResult {
  const resolvedZip = path.resolve(zipPath);
  if (!fs.existsSync(resolvedZip)) {
    return {
      valid: false,
      pluginName: LIFECYCLE_PLUGIN_NAME,
      pluginVersion: "unknown",
      zipSizeBytes: 0,
      zipSha256: "",
      fileCount: 0,
      files: [],
      sensitiveHits: 0,
      errors: [`未找到插件安装包：${path.basename(resolvedZip)}`],
    };
  }

  const rawZip = fs.readFileSync(resolvedZip);
  const zipSha256 = crypto.createHash("sha256").update(rawZip).digest("hex");
  const errors: string[] = [];
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(rawZip));
  } catch (err) {
    return {
      valid: false,
      pluginName: LIFECYCLE_PLUGIN_NAME,
      pluginVersion: "unknown",
      zipSizeBytes: rawZip.byteLength,
      zipSha256,
      fileCount: 0,
      files: [],
      sensitiveHits: 0,
      errors: [`无法解压插件压缩包：${err instanceof Error ? err.message : String(err)}`],
    };
  }

  const entryNames = Object.keys(entries).sort();
  for (const required of REQUIRED_PACKAGE_FILES) {
    if (!entries[required]) {
      errors.push(`压缩包缺少必需文件：${required}`);
    }
  }

  let pluginName = LIFECYCLE_PLUGIN_NAME;
  let pluginVersion = "unknown";
  let sensitiveHits = 0;
  const files: PackageFileDigest[] = [];

  for (const name of entryNames) {
    if (name.endsWith("/")) {
      continue;
    }
    try {
      resolveSafeZipEntryPath(path.resolve("."), name);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    for (const forbidden of FORBIDDEN_PACKAGE_PATTERNS) {
      if (forbidden.test(name)) {
        errors.push(`压缩包包含禁止打包的文件：${name}`);
      }
    }

    const bytes = entries[name]!;
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    files.push({
      relativePath: name,
      sizeBytes: bytes.byteLength,
      sha256,
    });

    const text = Buffer.from(bytes).toString("utf-8");
    const leaks = detectSensitivePatterns(text);
    if (leaks.length > 0) {
      sensitiveHits += leaks.length;
      errors.push(`文件 ${name} 检出敏感信息模式：${leaks.join(", ")}`);
    }
  }

  if (entries["plugin.json"]) {
    try {
      const manifest = JSON.parse(
        Buffer.from(entries["plugin.json"]).toString("utf-8"),
      ) as Record<string, unknown>;
      for (const key of Object.keys(manifest)) {
        if (!ALLOWED_TOP_LEVEL_MANIFEST_KEYS.has(key)) {
          errors.push(`plugin.json 包含未知顶层字段：${key}`);
        }
      }
      if (typeof manifest.name === "string" && manifest.name.trim()) {
        pluginName = manifest.name.trim();
      } else {
        errors.push("plugin.json 缺少有效的 name 字段");
      }
      if (typeof manifest.version === "string" && manifest.version.trim()) {
        pluginVersion = manifest.version.trim();
      } else {
        errors.push("plugin.json 缺少有效的 version 字段");
      }
    } catch (err) {
      errors.push(`plugin.json JSON 解析失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (entries["mcp_config.json"]) {
    const mcpRaw = Buffer.from(entries["mcp_config.json"]).toString("utf-8");
    if (!mcpRaw.includes("${PLUGIN_ROOT}") || !mcpRaw.includes("${PLUGIN_DATA}")) {
      errors.push("mcp_config.json 必须使用 ${PLUGIN_ROOT} 与 ${PLUGIN_DATA} 模板变量");
    }
  }

  if (entries["bin/panel.html"]) {
    const panelHtml = Buffer.from(entries["bin/panel.html"]).toString("utf-8");
    if (entries["bin/panel.html"].byteLength >= 10 * 1024 * 1024) {
      errors.push("bin/panel.html 超过 10 MiB 宿主资源限制");
    }
    if (/<script[^>]+src=/i.test(panelHtml)) {
      errors.push("bin/panel.html 禁止外链 <script src>");
    }
    if (/<link[^>]+rel=["']stylesheet["']/i.test(panelHtml)) {
      errors.push("bin/panel.html 禁止外链样式表");
    }
  }

  return {
    valid: errors.length === 0,
    pluginName,
    pluginVersion,
    zipSizeBytes: rawZip.byteLength,
    zipSha256,
    fileCount: files.length,
    files,
    sensitiveHits,
    errors,
  };
}

/**
 * Extracts a verified versioned `.zip` into an isolated `<pluginsDir>/<pluginName>` directory
 * using staging + atomic swap, leaving zero extra non-allowlisted files inside the plugin dir
 * so `agy plugin validate <installedDir> --strict --json` passes with 0 errors and 0 warnings.
 */
export function installPluginIsolated(options: IsolatedInstallOptions): IsolatedInstallResult {
  const safePluginsDir = assertIsolatedTargetPath(options.pluginsDir, "隔离插件安装目录", {
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });

  const verification = verifyPluginPackageZip(options.zipPath);
  if (!verification.valid) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `插件安装包校验未通过，已拒绝安装：${verification.errors.join("；")}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请先重新构建并核验插件包（npm run build && npm run validate:plugin）。",
    });
  }

  fs.mkdirSync(safePluginsDir, { recursive: true });
  const installedDir = path.join(safePluginsDir, verification.pluginName);
  if (fs.existsSync(installedDir) && options.overwriteExisting === false) {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: `隔离插件目录中已存在 ${verification.pluginName}，请显式执行升级流程而非直接覆盖。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请按“暂停派发 → 备份账本 → 升级”流程执行。",
    });
  }

  const stageDir = path.join(
    safePluginsDir,
    `.staging-${verification.pluginName}-${crypto.randomBytes(4).toString("hex")}`,
  );
  const previousSwapDir = path.join(
    safePluginsDir,
    `.prev-${verification.pluginName}-${crypto.randomBytes(4).toString("hex")}`,
  );

  try {
    fs.mkdirSync(stageDir, { recursive: true });
    const entries = unzipSync(new Uint8Array(fs.readFileSync(path.resolve(options.zipPath))));
    for (const [entryName, bytes] of Object.entries(entries)) {
      if (entryName.endsWith("/")) {
        continue;
      }
      const targetFile = resolveSafeZipEntryPath(stageDir, entryName);
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.writeFileSync(targetFile, bytes);
    }

    if (fs.existsSync(installedDir)) {
      fs.renameSync(installedDir, previousSwapDir);
    }
    fs.renameSync(stageDir, installedDir);
    if (fs.existsSync(previousSwapDir)) {
      fs.rmSync(previousSwapDir, { recursive: true, force: true });
    }
  } catch (error) {
    if (!fs.existsSync(installedDir) && fs.existsSync(previousSwapDir)) {
      try {
        fs.renameSync(previousSwapDir, installedDir);
      } catch {
        // Best-effort restore
      }
    }
    if (fs.existsSync(stageDir)) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    throw error;
  }

  return {
    pluginName: verification.pluginName,
    pluginVersion: verification.pluginVersion,
    installedDir,
    serverEntryPath: path.join(installedDir, "bin", "ai-hub-server.mjs"),
    panelHtmlPath: path.join(installedDir, "bin", "panel.html"),
    zipSha256: verification.zipSha256,
    installedFiles: verification.files,
    installedAt: new Date().toISOString(),
  };
}

function archiveInstalledDirAsCompatibleZip(
  installedPluginDir: string,
  tempZipOutPath: string,
): string | null {
  if (!fs.existsSync(installedPluginDir)) {
    return null;
  }
  const zipEntries: Record<string, Uint8Array> = {};
  for (const { rel, fullPath } of collectRelativeFilesSorted(installedPluginDir)) {
    zipEntries[rel] = new Uint8Array(fs.readFileSync(fullPath));
  }
  if (Object.keys(zipEntries).length === 0) {
    return null;
  }
  const bytes = zipSync(zipEntries, { level: 6, mtime: DETERMINISTIC_ZIP_MTIME });
  fs.mkdirSync(path.dirname(tempZipOutPath), { recursive: true });
  fs.writeFileSync(tempZipOutPath, bytes);
  return tempZipOutPath;
}

/**
 * Step 1 of safe upgrade:
 * 1. Pauses new dispatch across ALL registered projects persistently.
 * 2. Audits pending jobs, unsettled reservations, waiting handoffs & unreleased resources.
 * 3. Creates a transactionally consistent SQLite backup (`node:sqlite` `backup()` + WAL TRUNCATE +
 *    `PRAGMA integrity_check` + SHA-256) and archives the last compatible `.zip` package.
 */
export async function prepareUpgrade(
  options: PrepareUpgradeOptions,
): Promise<PrepareUpgradeResult> {
  const safePluginsDir = assertIsolatedTargetPath(options.pluginsDir, "隔离插件目录", {
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });
  const safeDataDir = assertIsolatedTargetPath(options.dataDir, "隔离数据目录", {
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });
  const safeBackupRoot = assertIsolatedTargetPath(options.backupRootDir, "隔离备份目录", {
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });

  const nowIso = options.nowIso ?? new Date().toISOString();
  const pauseReason = sanitizeDisplayText(
    options.reason ?? "升级前自动暂停新任务派发，待升级核验或安全回退对账后再由用户恢复。",
    220,
  );

  const installedPluginDir = path.join(safePluginsDir, LIFECYCLE_PLUGIN_NAME);
  const installedManifest = readInstalledManifest(installedPluginDir);
  const sourcePluginVersion = installedManifest?.version ?? LIFECYCLE_PLUGIN_VERSION;

  const mainSqlitePath = path.join(safeDataDir, "ai-hub.sqlite");
  let preMigrationSchemaVersion: number | null = null;
  if (fs.existsSync(mainSqlitePath)) {
    const roCheck = new DatabaseSync(mainSqlitePath, { readOnly: true });
    try {
      preMigrationSchemaVersion = getSchemaVersionFromConn(roCheck);
    } finally {
      roCheck.close();
    }
  }

  let tempAutoCompatibleZip: string | null = null;

  // V25 (#45): Preserve a genuine pre-migration SQLite backup when upgrading from an older
  // schema (e.g. 0.1.0 schema v4 -> 0.2 schema v5 Global Toolbox). Opening `HubDatabase` first
  // would eagerly run migrations before the backup exists.
  if (
    preMigrationSchemaVersion !== null &&
    preMigrationSchemaVersion > 0 &&
    preMigrationSchemaVersion < COMPATIBLE_SCHEMA_CEILING
  ) {
    const rawConn = new DatabaseSync(mainSqlitePath);
    rawConn.exec("PRAGMA journal_mode = WAL;");
    rawConn.exec("PRAGMA foreign_keys = ON;");
    rawConn.exec("PRAGMA busy_timeout = 5000;");
    try {
      const pausedProjectIds: string[] = [];
      if (tableExists(rawConn, "projects") && tableExists(rawConn, "project_dispatch_controls")) {
        const projRows = rawConn
          .prepare("SELECT project_id FROM projects ORDER BY updated_at DESC, project_id ASC")
          .all() as Array<{ project_id: string }>;
        rawConn.exec("BEGIN IMMEDIATE;");
        try {
          for (const row of projRows) {
            const existing = rawConn
              .prepare(
                "SELECT control_version FROM project_dispatch_controls WHERE project_id = ?",
              )
              .get(row.project_id) as { control_version: number } | undefined;
            if (existing) {
              rawConn
                .prepare(
                  `UPDATE project_dispatch_controls
                   SET control_version = control_version + 1,
                       dispatch_paused = 1,
                       pause_reason = ?,
                       paused_by = 'upgrade_guard',
                       paused_at = ?,
                       updated_at = ?
                   WHERE project_id = ?`,
                )
                .run(pauseReason, nowIso, nowIso, row.project_id);
            } else {
              rawConn
                .prepare(
                  `INSERT INTO project_dispatch_controls (
                     project_id, control_version, dispatch_paused, pause_reason, paused_by, paused_at, resumed_at, updated_at
                   ) VALUES (?, 2, 1, ?, 'upgrade_guard', ?, NULL, ?)`,
                )
                .run(row.project_id, pauseReason, nowIso, nowIso);
            }
            if (tableExists(rawConn, "project_events")) {
              rawConn
                .prepare(
                  "INSERT INTO project_events (project_id, event_type, summary, created_at) VALUES (?, ?, ?, ?)",
                )
                .run(
                  row.project_id,
                  "upgrade_dispatch_paused",
                  `升级前准备（v${sourcePluginVersion} · schema v${preMigrationSchemaVersion}）：已自动暂停本项目新任务派发并进入迁移前账本备份。`,
                  nowIso,
                );
            }
            pausedProjectIds.push(row.project_id);
          }
          if (pausedProjectIds.length > 0 && tableExists(rawConn, "hub_meta")) {
            const svRow = rawConn
              .prepare("SELECT value FROM hub_meta WHERE key = 'state_version'")
              .get() as { value: string } | undefined;
            const nextVer = (svRow ? Number(svRow.value) || 1 : 1) + 1;
            rawConn
              .prepare(
                "INSERT INTO hub_meta (key, value) VALUES ('state_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
              )
              .run(String(nextVer));
          }
          rawConn.exec("COMMIT;");
        } catch (err) {
          try {
            rawConn.exec("ROLLBACK;");
          } catch {
            // ignore rollback error
          }
          throw err;
        }
      }

      const pendingJobs = collectPendingJobsSnapshotFromConn(rawConn);
      const unsettledReservationJobCount = pendingJobs.filter(
        (j) => j.unsettledUnits.length > 0,
      ).length;

      const unreleasedResources = tableExists(rawConn, "remote_resource_ownership")
        ? pausedProjectIds.flatMap((pid) =>
            listRemoteResourceOwnership(rawConn, pid, { onlyUnreleased: true }).map((rec) => ({
              resourceId: rec.resourceId,
              jobId: rec.jobId,
              platform: rec.platform,
              remoteRef: rec.remoteRef,
              releaseState: rec.releaseState,
              ownership: rec.ownership,
              officialVerifyUrl: rec.officialVerifyUrl ?? COLAB_OFFICIAL_MANAGE_URL,
              reason:
                rec.note ??
                "升级前检测到未证实释放的远端算力实例，已写入备份清单并在回退/卸载时持续保护。",
            })),
          )
        : [];

      const waitingHandoffCount = listWaitingHandoffsFromAiStudioDb(safeDataDir).length;

      let compatibleZipPath = options.compatibleZipPath
        ? path.resolve(options.compatibleZipPath)
        : undefined;
      if (!compatibleZipPath || !fs.existsSync(compatibleZipPath)) {
        tempAutoCompatibleZip = path.join(
          safeBackupRoot,
          `.tmp-compat-${LIFECYCLE_PLUGIN_NAME}-${sourcePluginVersion}-${crypto.randomBytes(4).toString("hex")}.zip`,
        );
        compatibleZipPath =
          archiveInstalledDirAsCompatibleZip(installedPluginDir, tempAutoCompatibleZip) ?? undefined;
      }

      const backupResult = await createLedgerBackup({
        dataDir: safeDataDir,
        backupRootDir: safeBackupRoot,
        sourcePluginVersion,
        databaseSchemaVersion: preMigrationSchemaVersion,
        pausedProjectIds,
        pendingJobsCount: pendingJobs.length,
        unsettledReservationJobCount,
        unreleasedResourceCount: unreleasedResources.length,
        waitingHandoffCount,
        compatibleZipPath,
        compatiblePackageVersion: sourcePluginVersion,
        nowIso,
        openMainDbConnection: rawConn,
      });

      updateLifecycleStateFile(safeDataDir, (curr) => ({
        ...curr,
        updatedAt: nowIso,
        lastBackupId: backupResult.backupId,
        lastBackupDir: path.basename(backupResult.backupDir),
        upgradePausedProjects: pausedProjectIds,
      }));

      return {
        backupId: backupResult.backupId,
        backupDir: backupResult.backupDir,
        manifest: backupResult.manifest,
        pausedProjectIds,
        pendingJobs,
        unreleasedResources,
        waitingHandoffCount,
        compatibleZipArchivedPath: backupResult.compatibleZipArchivedPath,
        summary: `升级前准备完成（备份 ${backupResult.backupId} · 保留原 schema v${preMigrationSchemaVersion}）：已暂停 ${pausedProjectIds.length} 个项目的新派发，盘点未决任务 ${pendingJobs.length} 项、未结算预留 ${unsettledReservationJobCount} 项、未释放远端实例 ${unreleasedResources.length} 个，并完成迁移前 SQLite 一致性备份与兼容包（v${sourcePluginVersion}）归档。`,
      };
    } finally {
      rawConn.close();
      if (tempAutoCompatibleZip && fs.existsSync(tempAutoCompatibleZip)) {
        fs.rmSync(tempAutoCompatibleZip, { force: true });
      }
    }
  }

  const db = new HubDatabase(safeDataDir);
  try {
    ensureDiagnosticsSchema(db);
    ensureReconcileSchema(db);

    const projects = listAllScopeProjects(db);
    const pausedProjectIds: string[] = [];

    // 1. Pause dispatch on ALL registered projects atomically
    db.runInTransaction((conn) => {
      for (const proj of projects) {
        const existing = conn
          .prepare(
            "SELECT control_version FROM project_dispatch_controls WHERE project_id = ?",
          )
          .get(proj.projectId) as { control_version: number } | undefined;
        if (existing) {
          conn
            .prepare(
              `UPDATE project_dispatch_controls
               SET control_version = control_version + 1,
                   dispatch_paused = 1,
                   pause_reason = ?,
                   paused_by = 'upgrade_guard',
                   paused_at = ?,
                   updated_at = ?
               WHERE project_id = ?`,
            )
            .run(pauseReason, nowIso, nowIso, proj.projectId);
        } else {
          conn
            .prepare(
              `INSERT INTO project_dispatch_controls (
                 project_id, control_version, dispatch_paused, pause_reason, paused_by, paused_at, resumed_at, updated_at
               ) VALUES (?, 2, 1, ?, 'upgrade_guard', ?, NULL, ?)`,
            )
            .run(proj.projectId, pauseReason, nowIso, nowIso);
        }
        db.appendProjectEventInTx(
          proj.projectId,
          "upgrade_dispatch_paused",
          `升级前准备（v${sourcePluginVersion}）：已自动暂停本项目新任务派发并进入账本备份。`,
          nowIso,
        );
        pausedProjectIds.push(proj.projectId);
      }
      if (pausedProjectIds.length > 0) {
        db.bumpStateVersionInTx();
      }
    });

    // 2. Inventory pending jobs, unsettled reservations, waiting handoffs, and unreleased instances
    const pendingJobs = collectPendingJobsSnapshot(db);
    const unsettledReservationJobCount = pendingJobs.filter(
      (j) => j.unsettledUnits.length > 0,
    ).length;

    const conn = db.getConnection();
    const unreleasedResources = projects.flatMap((proj) =>
      listRemoteResourceOwnership(conn, proj.projectId, { onlyUnreleased: true }).map((rec) => ({
        resourceId: rec.resourceId,
        jobId: rec.jobId,
        platform: rec.platform,
        remoteRef: rec.remoteRef,
        releaseState: rec.releaseState,
        ownership: rec.ownership,
        officialVerifyUrl: rec.officialVerifyUrl ?? COLAB_OFFICIAL_MANAGE_URL,
        reason:
          rec.note ??
          "升级前检测到未证实释放的远端算力实例，已写入备份清单并在回退/卸载时持续保护。",
      })),
    );

    const preflightReport = preflightUninstall({
      pluginsDir: safePluginsDir,
      dataDir: safeDataDir,
      nowIso,
    });
    const waitingHandoffCount = preflightReport.waitingHandoffs.length;

    // 3. Determine compatible zip to archive alongside ledger backup
    let compatibleZipPath = options.compatibleZipPath
      ? path.resolve(options.compatibleZipPath)
      : undefined;
    if (!compatibleZipPath || !fs.existsSync(compatibleZipPath)) {
      tempAutoCompatibleZip = path.join(
        safeBackupRoot,
        `.tmp-compat-${LIFECYCLE_PLUGIN_NAME}-${sourcePluginVersion}-${crypto.randomBytes(4).toString("hex")}.zip`,
      );
      compatibleZipPath =
        archiveInstalledDirAsCompatibleZip(installedPluginDir, tempAutoCompatibleZip) ?? undefined;
    }

    const backupResult = await createLedgerBackup({
      dataDir: safeDataDir,
      backupRootDir: safeBackupRoot,
      sourcePluginVersion,
      databaseSchemaVersion: db.schemaVersion,
      pausedProjectIds,
      pendingJobsCount: pendingJobs.length,
      unsettledReservationJobCount,
      unreleasedResourceCount: unreleasedResources.length,
      waitingHandoffCount,
      compatibleZipPath,
      compatiblePackageVersion: sourcePluginVersion,
      nowIso,
      openMainDbConnection: conn,
    });

    updateLifecycleStateFile(safeDataDir, (curr) => ({
      ...curr,
      updatedAt: nowIso,
      lastBackupId: backupResult.backupId,
      lastBackupDir: path.basename(backupResult.backupDir),
      upgradePausedProjects: pausedProjectIds,
    }));

    return {
      backupId: backupResult.backupId,
      backupDir: backupResult.backupDir,
      manifest: backupResult.manifest,
      pausedProjectIds,
      pendingJobs,
      unreleasedResources,
      waitingHandoffCount,
      compatibleZipArchivedPath: backupResult.compatibleZipArchivedPath,
      summary: `升级前准备完成（备份 ${backupResult.backupId}）：已暂停 ${pausedProjectIds.length} 个项目的新派发，盘点未决任务 ${pendingJobs.length} 项、未结算预留 ${unsettledReservationJobCount} 项、未释放远端实例 ${unreleasedResources.length} 个，并完成 SQLite 一致性备份与兼容包（v${sourcePluginVersion}）归档。`,
    };
  } finally {
    db.close();
    if (tempAutoCompatibleZip && fs.existsSync(tempAutoCompatibleZip)) {
      fs.rmSync(tempAutoCompatibleZip, { force: true });
    }
  }
}

/**
 * Step 2 of safe upgrade:
 * Verifies the pre-upgrade backup, executes database migrations (supporting injected test
 * `extraMigrations` to realistically simulate v5 migration failure), and on failure immediately
 * enters `MIGRATION_LOCKDOWN` disabling all new `hub_submit` calls while leaving the DB safely
 * rolled back by SQLite transaction semantics.
 */
export function runUpgrade(options: RunUpgradeOptions): RunUpgradeResult {
  const safePluginsDir = assertIsolatedTargetPath(options.pluginsDir, "隔离插件目录", {
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });
  const safeDataDir = assertIsolatedTargetPath(options.dataDir, "隔离数据目录", {
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });

  const nowIso = options.nowIso ?? new Date().toISOString();

  // Require valid pre-upgrade backup before attempting migration!
  const backupCheck = verifyBackupIntegrity(options.backupDir);
  if (!backupCheck.valid) {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: `升级前备份校验失败，已拒绝继续升级：${backupCheck.errors.join("；")}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请重新执行 prepareUpgrade 生成完整且通过 SHA-256 校验的账本备份。",
    });
  }

  const pkgCheck = verifyPluginPackageZip(options.targetZipPath);
  if (!pkgCheck.valid) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `目标升级包校验未通过：${pkgCheck.errors.join("；")}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请确认目标版本包通过严格校验与脱敏扫描。",
    });
  }

  const installedDir = path.join(safePluginsDir, LIFECYCLE_PLUGIN_NAME);
  const fromVersion = readInstalledManifest(installedDir)?.version ?? backupCheck.manifest.sourcePluginVersion;
  const targetVersion = options.targetVersionLabel?.trim() || pkgCheck.pluginVersion;

  const mainSqlitePath = path.join(safeDataDir, "ai-hub.sqlite");
  if (!fs.existsSync(mainSqlitePath)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INTERNAL_ERROR,
      message: "数据目录缺少 ai-hub.sqlite，无法执行升级迁移。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请核对隔离数据目录路径。",
    });
  }

  let schemaVersionBefore = 0;
  let schemaVersionAfter = 0;

  const rawConn = new DatabaseSync(mainSqlitePath);
  rawConn.exec("PRAGMA journal_mode = WAL;");
  rawConn.exec("PRAGMA foreign_keys = ON;");
  rawConn.exec("PRAGMA busy_timeout = 5000;");

  try {
    schemaVersionBefore = getSchemaVersionFromConn(rawConn);
    schemaVersionAfter = runMigrations(rawConn, {
      extraMigrations: options.extraMigrations,
    });
  } catch (error) {
    schemaVersionAfter = getSchemaVersionFromConn(rawConn);
    const failedVer =
      error instanceof MigrationFailedError ? error.migrationVersion : schemaVersionBefore + 1;
    const failedName =
      error instanceof MigrationFailedError ? error.migrationName : "unknown_migration";
    const causeMsg = error instanceof Error ? error.message : String(error);

    rawConn.close();

    // Reopen safely at compatible schema to record MIGRATION_LOCKDOWN & audit events
    const lockdownState: MigrationLockdownState = {
      active: true,
      fromVersion,
      targetVersion,
      failedMigrationVersion: failedVer,
      failedMigrationName: failedName,
      errorMessage: sanitizeDisplayText(causeMsg, 220),
      backupId: backupCheck.backupId,
      lockedAt: nowIso,
      newSubmissionsDisabled: true,
      requiresReconcileOnRollback: true,
    };

    const db = new HubDatabase(safeDataDir);
    try {
      activateMigrationLockdown({
        dataDir: safeDataDir,
        db,
        state: lockdownState,
      });
      for (const proj of listAllScopeProjects(db)) {
        db.appendProjectEvent(
          proj.projectId,
          "migration_failed_lockdown",
          `升级至 v${targetVersion} 时迁移 v${failedVer}（${failedName}）失败并已回滚事务，系统已进入保护态（禁用新提交），请先对账再回退兼容版本 v${fromVersion}。`,
        );
      }
    } finally {
      db.close();
    }

    return {
      ok: false,
      upgraded: false,
      fromVersion,
      targetVersion,
      schemaVersionBefore,
      schemaVersionAfter,
      migrationLockdown: lockdownState,
      newSubmissionsDisabled: true,
      requiresReconcileOnRollback: true,
      errorCode: "MIGRATION_LOCKDOWN",
      errorMessage: lockdownState.errorMessage,
      summary: `升级至 v${targetVersion} 迁移失败（v${failedVer} ${failedName}），SQLite 已事务回滚并停留在 schema v${schemaVersionAfter}；系统已激活迁移失败保护态（MIGRATION_LOCKDOWN），禁止全部新提交，请先核查对账后回退兼容版本 v${fromVersion}。`,
    };
  }

  rawConn.close();

  // Migration succeeded: atomically replace isolated plugin directory
  installPluginIsolated({
    zipPath: options.targetZipPath,
    pluginsDir: safePluginsDir,
    overwriteExisting: true,
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });

  return {
    ok: true,
    upgraded: true,
    fromVersion,
    targetVersion,
    schemaVersionBefore,
    schemaVersionAfter,
    migrationLockdown: null,
    newSubmissionsDisabled: false,
    requiresReconcileOnRollback: false,
    errorCode: null,
    errorMessage: null,
    summary: `已成功将隔离插件由 v${fromVersion} 升级至 v${targetVersion}（DB schema v${schemaVersionBefore} -> v${schemaVersionAfter}）；项目仍保持升级前暂停状态，核验无误后可按需恢复。`,
  };
}

/**
 * Merges pending / newer rows from `liveDbPath` into a cloned backup base DB (`targetDbPath`)
 * so that even when rolling back onto an older backup base, NO in-flight attempt, remote ref,
 * unsettled reservation, reconcile record, or unreleased runtime is EVER lost or blindly overwritten.
 */
function mergePendingLedgerRecordsIntoBackupBase(params: {
  liveMainSqlitePath: string;
  backupMainSqlitePath: string;
  destMainSqlitePath: string;
}): number {
  const tempDest = `${params.destMainSqlitePath}.rollback-merge`;
  if (fs.existsSync(tempDest)) {
    fs.rmSync(tempDest, { force: true });
  }
  fs.copyFileSync(params.backupMainSqlitePath, tempDest);

  const liveConn = new DatabaseSync(params.liveMainSqlitePath, { readOnly: true });
  const destConn = new DatabaseSync(tempDest);
  destConn.exec("PRAGMA journal_mode = WAL;");
  destConn.exec("PRAGMA foreign_keys = OFF;");
  destConn.exec("PRAGMA busy_timeout = 5000;");

  let mergedCount = 0;

  // Ordered parent -> child; immutable tables strictly use INSERT OR IGNORE (never UPDATE!)
  const mergePlan: Array<{ table: string; mode: "replace" | "ignore" }> = [
    { table: "projects", mode: "replace" },
    { table: "sessions", mode: "replace" },
    { table: "global_drafts", mode: "replace" },
    { table: "project_policies", mode: "replace" },
    { table: "account_cycle_budgets", mode: "replace" },
    { table: "project_budget_usage", mode: "replace" },
    { table: "project_allowed_dirs", mode: "replace" },
    { table: "project_approved_scripts", mode: "replace" },
    { table: "policy_proposals", mode: "replace" },
    { table: "policy_change_history", mode: "ignore" },
    { table: "task_plans", mode: "replace" },
    { table: "jobs", mode: "replace" },
    { table: "job_steps", mode: "replace" },
    { table: "step_attempts", mode: "replace" },
    { table: "budget_ledger_entries", mode: "ignore" },
    { table: "job_artifacts", mode: "replace" },
    { table: "project_dispatch_controls", mode: "replace" },
    { table: "job_logs", mode: "ignore" },
    { table: "job_runtimes", mode: "replace" },
    { table: "control_commands", mode: "ignore" },
    { table: "project_events", mode: "ignore" },
    { table: "reconcile_attempt_records", mode: "replace" },
    { table: "reconcile_remote_artifacts", mode: "replace" },
    { table: "reconcile_audit_log", mode: "ignore" },
    { table: "colab_owned_runtimes", mode: "replace" },
    { table: "colab_short_job_phases", mode: "replace" },
    { table: "flow_image_items", mode: "replace" },
    { table: "diagnostics_request_key_tombstones", mode: "replace" },
    { table: "diagnostics_preserved_artifacts", mode: "replace" },
    { table: "remote_resource_ownership", mode: "replace" },
  ];

  try {
    destConn.exec("BEGIN IMMEDIATE;");
    for (const { table, mode } of mergePlan) {
      if (!tableExists(liveConn, table) || !tableExists(destConn, table)) {
        continue;
      }
      const liveCols = (
        liveConn.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      const destColsSet = new Set(
        (
          destConn.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
        ).map((c) => c.name),
      );
      const commonCols = liveCols.filter((c) => destColsSet.has(c));
      if (commonCols.length === 0) {
        continue;
      }

      const colList = commonCols.map((c) => `"${c}"`).join(", ");
      const placeholders = commonCols.map(() => "?").join(", ");
      const verb = mode === "ignore" ? "INSERT OR IGNORE" : "INSERT OR REPLACE";
      const insertStmt = destConn.prepare(
        `${verb} INTO "${table}" (${colList}) VALUES (${placeholders})`,
      );
      const rows = liveConn.prepare(`SELECT ${colList} FROM "${table}"`).all() as Array<
        Record<string, unknown>
      >;
      for (const row of rows) {
        const values = commonCols.map((c) => (row[c] ?? null) as null | number | string | Uint8Array);
        const res = insertStmt.run(...values);
        if (Number(res.changes) > 0) {
          mergedCount += 1;
        }
      }
    }
    destConn.exec("COMMIT;");
    destConn.exec("PRAGMA foreign_keys = ON;");
    destConn.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch (error) {
    try {
      destConn.exec("ROLLBACK;");
    } catch {
      // Ignore secondary rollback error
    }
    destConn.close();
    liveConn.close();
    if (fs.existsSync(tempDest)) {
      fs.rmSync(tempDest, { force: true });
    }
    throw error;
  }

  destConn.close();
  liveConn.close();

  verifySqliteFileIntegrity(tempDest);

  // Atomically replace main sqlite & clean stale WAL/SHM files so the merged DB starts cleanly
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${params.destMainSqlitePath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      fs.rmSync(sidecar, { force: true });
    }
  }
  fs.renameSync(tempDest, params.destMainSqlitePath);
  return mergedCount;
}

/**
 * Step 3 (on upgrade failure): Safe rollback to compatible package.
 *
 * CRITICAL ANTI-REPLAY IRON LAW:
 * NEVER blindly overwrite live pending attempts/remote references with an older backup snapshot
 * and re-run them. Either preserve the rolled-back live SQLite ledger directly, or when
 * reconstructing from the backup base, merge-preserve every pending attempt, remote reference,
 * reservation, and runtime ownership record so startup reconciliation recovers the original
 * remote job with 0 re-executions and 0 double-charges.
 */
export function rollbackAfterFailedUpgrade(
  options: RollbackAfterUpgradeOptions,
): RollbackAfterUpgradeResult {
  if (options.blindOverwritePendingTasks) {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message:
        "安全红线硬拒绝：严禁使用旧备份盲覆盖未决任务记录后直接重跑，以免导致已提交的远端生成或云端开机重复执行与重复扣费！",
      retryable: false,
      possibleCharge: true,
      nextAction:
        "请使用安全回退（保留或合并未决尝试记录与远端引用），回退启动兼容版后先执行启动对账找回原远端任务。",
    });
  }

  const safePluginsDir = assertIsolatedTargetPath(options.pluginsDir, "隔离插件目录", {
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });
  const safeDataDir = assertIsolatedTargetPath(options.dataDir, "隔离数据目录", {
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });
  const nowIso = options.nowIso ?? new Date().toISOString();

  const backupCheck = verifyBackupIntegrity(options.backupDir);
  if (!backupCheck.valid) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `备份包完整性校验失败，无法安全回退：${backupCheck.errors.join("；")}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请先核验备份目录与兼容安装包完整性。",
    });
  }

  const archivedZipArtifact = backupCheck.manifest.artifacts.find(
    (a) => a.kind === "compatible_zip",
  );
  const compatibleZipPath = options.compatibleZipPath
    ? path.resolve(options.compatibleZipPath)
    : archivedZipArtifact
      ? path.resolve(options.backupDir, ...archivedZipArtifact.relativePath.split("/"))
      : null;

  if (!compatibleZipPath || !fs.existsSync(compatibleZipPath)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "未找到上一个兼容版本的 .zip 安装包，无法执行版本回退。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请传入 compatibleZipPath 或确认 backupDir/compatible-package 下存在归档兼容包。",
    });
  }

  const liveMainSqlitePath = path.join(safeDataDir, "ai-hub.sqlite");
  const backupMainArtifact = backupCheck.manifest.artifacts.find((a) => a.kind === "sqlite_main");
  const backupMainSqlitePath = backupMainArtifact
    ? path.resolve(options.backupDir, ...backupMainArtifact.relativePath.split("/"))
    : null;

  // Capture ALL current live pending jobs, attempt IDs, and remote refs BEFORE any rollback step
  let liveIntegrityOk = false;
  let liveSchemaVersion = 0;
  let preRollbackPendingJobs: ReturnType<typeof collectPendingJobsSnapshot> = [];
  let rolledBackFromVersion = "unknown";

  if (fs.existsSync(liveMainSqlitePath)) {
    try {
      verifySqliteFileIntegrity(liveMainSqlitePath);
      liveIntegrityOk = true;
      const ro = new DatabaseSync(liveMainSqlitePath, { readOnly: true });
      try {
        liveSchemaVersion = getSchemaVersionFromConn(ro);
      } finally {
        ro.close();
      }
    } catch {
      liveIntegrityOk = false;
    }

    if (liveIntegrityOk && liveSchemaVersion <= COMPATIBLE_SCHEMA_CEILING) {
      const inspectDb = new HubDatabase(safeDataDir);
      try {
        ensureDiagnosticsSchema(inspectDb);
        ensureReconcileSchema(inspectDb);
        preRollbackPendingJobs = collectPendingJobsSnapshot(inspectDb);
        const lockJson = inspectDb.getMetaValue("migration_lockdown_json");
        if (lockJson) {
          try {
            const parsed = JSON.parse(lockJson) as MigrationLockdownState;
            rolledBackFromVersion = parsed.targetVersion || rolledBackFromVersion;
          } catch {
            // Ignore malformed json
          }
        }
      } finally {
        inspectDb.close();
      }
    }
  }

  // 1. Restore compatible plugin binary package into isolated pluginsDir
  const restoredInstall = installPluginIsolated({
    zipPath: compatibleZipPath,
    pluginsDir: safePluginsDir,
    overwriteExisting: true,
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });

  // 2. Apply non-replaying ledger recovery strategy
  let restoreStrategy: RollbackAfterUpgradeResult["restoreStrategy"] =
    "preserve_live_ledger_no_blind_overwrite";
  let mergedNewerRowsCount = 0;

  const mustRebuildFromBackupBase =
    Boolean(options.forceBackupBaseMergeForTesting) ||
    !liveIntegrityOk ||
    liveSchemaVersion > COMPATIBLE_SCHEMA_CEILING;

  if (mustRebuildFromBackupBase) {
    if (!backupMainSqlitePath || !fs.existsSync(backupMainSqlitePath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: "备份目录缺少主账本备份 ledger/ai-hub.sqlite，无法重建兼容数据库。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请保留当前数据目录并导出脱敏诊断进行人工核查。",
      });
    }

    if (fs.existsSync(liveMainSqlitePath) && liveIntegrityOk) {
      mergedNewerRowsCount = mergePendingLedgerRecordsIntoBackupBase({
        liveMainSqlitePath,
        backupMainSqlitePath,
        destMainSqlitePath: liveMainSqlitePath,
      });
    } else {
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${liveMainSqlitePath}${suffix}`;
        if (fs.existsSync(sidecar)) {
          fs.rmSync(sidecar, { force: true });
        }
      }
      fs.copyFileSync(backupMainSqlitePath, liveMainSqlitePath);
    }
    restoreStrategy = "backup_base_with_merged_pending_attempts";
  }

  // 3. Reopen compatible database, verify EVERY pre-rollback pending attempt & remoteRef survived,
  //    clear migration lockdown, set postRollbackReconcilePending=true, and keep dispatch paused!
  const postDb = new HubDatabase(safeDataDir);
  try {
    ensureDiagnosticsSchema(postDb);
    ensureReconcileSchema(postDb);

    const postPendingJobs = collectPendingJobsSnapshot(postDb);
    const preservedPendingJobIds = postPendingJobs.map((j) => j.jobId);
    const preservedAttemptIds = [...new Set(postPendingJobs.flatMap((j) => j.attemptIds))];
    const preservedRemoteRefs = [...new Set(postPendingJobs.flatMap((j) => j.remoteRefs))];

    // Invariant check: NO pre-rollback attempt or remoteRef may be lost by rollback!
    const expectedAttempts = new Set(preRollbackPendingJobs.flatMap((j) => j.attemptIds));
    for (const attemptId of expectedAttempts) {
      if (!preservedAttemptIds.includes(attemptId)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INTERNAL_ERROR,
          message: `回退完整性自检失败：未决尝试记录 ${attemptId} 丢失，已中止操作以防止重复提交！`,
          retryable: false,
          possibleCharge: true,
          nextAction: "请立即保留原数据目录并手动核对账本。",
        });
      }
    }

    const postRollbackState: PostRollbackReconcileState = {
      pending: true,
      rolledBackFromVersion,
      restoredVersion: restoredInstall.pluginVersion,
      backupId: backupCheck.backupId,
      rolledBackAt: nowIso,
      reconcileCompletedAt: null,
      blindOverwriteAvoided: true,
      preservedPendingJobIds,
    };

    clearMigrationLockdownAndSetRollbackPending({
      dataDir: safeDataDir,
      db: postDb,
      postRollback: postRollbackState,
    });

    // Ensure every registered project stays dispatch-paused until startup reconcile completes & user resumes
    let dispatchRemainsPaused = true;
    const allScopeProjects = listAllScopeProjects(postDb);
    postDb.runInTransaction((conn) => {
      for (const proj of allScopeProjects) {
        const row = conn
          .prepare(
            "SELECT dispatch_paused FROM project_dispatch_controls WHERE project_id = ?",
          )
          .get(proj.projectId) as { dispatch_paused: number } | undefined;
        if (!row || Number(row.dispatch_paused) !== 1) {
          conn
            .prepare(
              `INSERT INTO project_dispatch_controls (
                 project_id, control_version, dispatch_paused, pause_reason, paused_by, paused_at, resumed_at, updated_at
               ) VALUES (?, 2, 1, '回退兼容版本后维持暂停，待启动对账核清原远端任务后由用户恢复', 'rollback_guard', ?, NULL, ?)
               ON CONFLICT(project_id) DO UPDATE SET
                 control_version = project_dispatch_controls.control_version + 1,
                 dispatch_paused = 1,
                 pause_reason = excluded.pause_reason,
                 paused_by = 'rollback_guard',
                 paused_at = excluded.paused_at,
                 updated_at = excluded.updated_at`,
            )
            .run(proj.projectId, nowIso, nowIso);
        }
        postDb.appendProjectEventInTx(
          proj.projectId,
          "rollback_safe_completed",
          `已安全回退至兼容版本 v${restoredInstall.pluginVersion}（策略：${restoreStrategy}；未盲覆盖旧备份；保留未决任务 ${preservedPendingJobIds.length} 项、尝试 ${preservedAttemptIds.length} 条；启动后先执行对账）。`,
          nowIso,
        );
      }
      postDb.bumpStateVersionInTx();
    });

    for (const proj of allScopeProjects) {
      const ctrl = postDb
        .getConnection()
        .prepare("SELECT dispatch_paused FROM project_dispatch_controls WHERE project_id = ?")
        .get(proj.projectId) as { dispatch_paused: number } | undefined;
      if (!ctrl || Number(ctrl.dispatch_paused) !== 1) {
        dispatchRemainsPaused = false;
      }
    }

    return {
      ok: true,
      restoredVersion: restoredInstall.pluginVersion,
      installedDir: restoredInstall.installedDir,
      backupId: backupCheck.backupId,
      restoreStrategy,
      blindOverwriteAvoided: true,
      preservedPendingJobIds,
      preservedAttemptIds,
      preservedRemoteRefs,
      mergedNewerRowsCount,
      dispatchRemainsPaused,
      reconcileRequiredBeforeResume: true,
      postRollbackState,
      summary: `已安全回退至兼容版本 v${restoredInstall.pluginVersion}（严禁旧备份盲覆盖：已采用 ${restoreStrategy} 保留 ${preservedPendingJobIds.length} 个未决任务、${preservedAttemptIds.length} 条尝试记录与 ${preservedRemoteRefs.length} 个远端引用）；重启兼容版后第一步将先执行启动对账，重复执行次数为 0。`,
    };
  } finally {
    postDb.close();
  }
}

/**
 * Guarded isolated uninstall:
 * 1. Hard-refuses touching user's real ~/.gemini/config, config.json, user project workspace outputs,
 *    or external tool credential directories (colab CLI / gflow-cli / browser profiles).
 * 2. Audits all pending tasks and unreleased remote resources across projects.
 * 3. Blocks silent uninstall with `RELEASE_PENDING` if any hub-owned remote instance has not been
 *    verified released — unless the user explicitly signs `handbackConfirmation` covering EVERY
 *    unreleased resource ID and official management URL (`https://colab.research.google.com/`).
 * 4. Removes ONLY the isolated plugin directory (default preserves plugin private dataDir),
 *    guaranteeing 0 deleted user artifacts and 0 touched external tool credentials.
 */
export function executeIsolatedUninstall(
  options: ExecuteIsolatedUninstallOptions,
): ExecuteIsolatedUninstallResult {
  const safePluginsDir = assertIsolatedTargetPath(options.pluginsDir, "隔离插件目录", {
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });
  const safeDataDir = assertIsolatedTargetPath(options.dataDir, "隔离数据目录", {
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });
  const installedPluginDir = path.join(safePluginsDir, LIFECYCLE_PLUGIN_NAME);

  assertSafeUninstallDeletionTarget({
    deletionPath: installedPluginDir,
    label: "待卸载隔离插件目录",
    projectWorkspacePaths: options.projectWorkspacePaths,
    externalToolDirs: options.externalToolDirs,
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });

  if (options.removePluginPrivateData) {
    assertSafeUninstallDeletionTarget({
      deletionPath: safeDataDir,
      label: "插件私有数据目录",
      projectWorkspacePaths: options.projectWorkspacePaths,
      externalToolDirs: options.externalToolDirs,
      allowRealUserConfigDir: options.allowRealUserConfigDir,
    });
  }

  const nowIso = options.nowIso ?? new Date().toISOString();
  const report = preflightUninstall({
    pluginsDir: safePluginsDir,
    dataDir: safeDataDir,
    nowIso,
  });

  // Enforce RELEASE_PENDING guard for all unreleased remote instances
  validateHandbackConfirmation(report.unreleasedResources, options.handbackConfirmation);

  const handedBackResources: HandedBackResourceReceipt[] = [];
  const mainSqlitePath = path.join(safeDataDir, "ai-hub.sqlite");

  // Record explicit user handback audit in SQLite before removing plugin directory
  if (report.unreleasedResources.length > 0 && fs.existsSync(mainSqlitePath)) {
    const db = new HubDatabase(safeDataDir);
    try {
      ensureDiagnosticsSchema(db);
      const handbackNote = sanitizeDisplayText(
        options.handbackConfirmation?.note ??
          "用户在卸载前已显式签署远端资源交还接管清单，知悉需前往官方管理页核查并手动释放。",
        220,
      );

      for (const res of report.unreleasedResources) {
        markRemoteResourceReleased(db, {
          projectId: res.projectId,
          resourceId: res.resourceId,
          releaseState: "handed_back_to_user",
          note: handbackNote,
          nowIso,
        });

        // Also update colab_owned_runtimes / colab_long_job_monitors / job_runtimes notes when present
        const conn = db.getConnection();
        if (tableExists(conn, "colab_owned_runtimes")) {
          conn
            .prepare(
              `UPDATE colab_owned_runtimes
               SET status = 'released_verified',
                   last_error = ?,
                   updated_at = ?
               WHERE runtime_id = ? AND project_id = ?`,
            )
            .run(`已由用户显式签署交还接管（卸载前确认）：${handbackNote}`, nowIso, res.resourceId, res.projectId);
        }
        if (tableExists(conn, "colab_long_job_monitors")) {
          conn
            .prepare(
              `UPDATE colab_long_job_monitors
               SET supervision_state = 'handed_back_to_user',
                   latest_log_summary = ?,
                   updated_at = ?
               WHERE runtime_id = ? AND project_id = ?`,
            )
            .run(`已由用户显式签署交还接管（卸载前确认）：${handbackNote}`, nowIso, res.resourceId, res.projectId);
        }
        if (tableExists(conn, "job_runtimes")) {
          conn
            .prepare(
              `UPDATE job_runtimes
               SET status = 'stopped',
                   stop_reason = ?,
                   stopped_at = COALESCE(stopped_at, ?),
                   updated_at = ?
               WHERE runtime_id = ? AND project_id = ?`,
            )
            .run(`已由用户显式签署交还接管（卸载前确认）：${handbackNote}`, nowIso, nowIso, res.resourceId, res.projectId);
        }

        db.appendProjectEvent(
          res.projectId,
          "uninstall_resource_handed_back",
          `卸载前远端资源交还确认：资源 ${res.resourceId}（${res.remoteRef}）已正式交还用户，官方核查入口 ${res.officialVerifyUrl ?? COLAB_OFFICIAL_MANAGE_URL}。`,
        );

        handedBackResources.push({
          resourceId: res.resourceId,
          projectId: res.projectId,
          platform: res.platform,
          remoteRef: res.remoteRef,
          sessionName: res.sessionName,
          hardware: res.hardware,
          officialVerifyUrl: res.officialVerifyUrl ?? COLAB_OFFICIAL_MANAGE_URL,
          handedBackAt: nowIso,
        });
      }
    } finally {
      db.close();
    }
  }

  // Remove ONLY the isolated plugin install directory
  if (fs.existsSync(installedPluginDir)) {
    fs.rmSync(installedPluginDir, { recursive: true, force: true });
  }

  // Preserve plugin private dataDir by default (and ALWAYS preserve if pending/reconciling tasks exist)
  let pluginDataDirPreserved = true;
  if (
    options.removePluginPrivateData &&
    report.pendingJobs.length === 0 &&
    report.unsettledReservationJobs.length === 0 &&
    report.waitingHandoffs.length === 0
  ) {
    if (fs.existsSync(safeDataDir)) {
      fs.rmSync(safeDataDir, { recursive: true, force: true });
    }
    pluginDataDirPreserved = false;
  }

  return {
    uninstalled: true,
    removedPluginDir: installedPluginDir,
    pluginDataDirPreserved,
    handedBackResources,
    userArtifactsPreservedCount: report.userArtifacts.length,
    externalCredentialsUntouched: true,
    uninstalledAt: nowIso,
    summary: `已完成隔离插件卸载（已移除 ${LIFECYCLE_PLUGIN_NAME} 安装目录；插件私有账本目录：${
      pluginDataDirPreserved ? "已保留以支持后续对账与审计" : "无未决任务，已按要求清理"
    }；交还用户接管的远端资源 ${handedBackResources.length} 个；完整保留用户项目产物 ${
      report.userArtifacts.length
    } 份；外部工具授权与浏览器资料零触碰）。`,
  };
}
