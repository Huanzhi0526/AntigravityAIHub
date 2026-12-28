import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { HUB_ERROR_CODES, HubError } from "../shared/index.js";
import type { BackupArtifactEntry, BackupManifest, BackupVerificationResult } from "./types.js";

export function computeFileSha256(filePath: string): { sha256: string; sizeBytes: number } {
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return { sha256, sizeBytes: buf.byteLength };
}

export function verifySqliteFileIntegrity(sqliteFilePath: string): "ok" {
  const ro = new DatabaseSync(sqliteFilePath, { readOnly: true });
  try {
    const rows = ro.prepare("PRAGMA integrity_check;").all() as Array<{
      integrity_check?: string;
    }>;
    const ok = rows.length === 1 && rows[0]?.integrity_check === "ok";
    if (!ok) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: `SQLite 完整性校验未通过：${path.basename(sqliteFilePath)}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请勿使用损坏的数据库备份文件，优先检查原账本文件。",
      });
    }
    return "ok";
  } finally {
    ro.close();
  }
}

/**
 * Performs a transactionally consistent SQLite backup using Node 24 native `node:sqlite`
 * `backup()` after WAL TRUNCATE checkpoint, then verifies `PRAGMA integrity_check` === 'ok'
 * and computes SHA-256.
 */
export async function backupSqliteFileConsistently(params: {
  sourceSqlitePath: string;
  destSqlitePath: string;
  openSourceConnection?: DatabaseSync;
}): Promise<{ sizeBytes: number; sha256: string; backupPages: number; sqliteIntegrityCheck: "ok" }> {
  fs.mkdirSync(path.dirname(params.destSqlitePath), { recursive: true });
  const tempPath = `${params.destSqlitePath}.part`;
  if (fs.existsSync(tempPath)) {
    fs.rmSync(tempPath, { force: true });
  }

  let ownConn: DatabaseSync | null = null;
  const conn =
    params.openSourceConnection ??
    (() => {
      ownConn = new DatabaseSync(params.sourceSqlitePath);
      ownConn.exec("PRAGMA busy_timeout = 5000;");
      return ownConn;
    })();

  try {
    try {
      conn.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Best-effort checkpoint; sqlite3_backup API still produces a consistent snapshot even under WAL.
    }
    const backupPages = await backup(conn, tempPath, { rate: 100 });
    fs.renameSync(tempPath, params.destSqlitePath);
    const sqliteIntegrityCheck = verifySqliteFileIntegrity(params.destSqlitePath);
    const { sha256, sizeBytes } = computeFileSha256(params.destSqlitePath);
    return {
      sizeBytes,
      sha256,
      backupPages,
      sqliteIntegrityCheck,
    };
  } catch (error) {
    if (fs.existsSync(tempPath)) {
      fs.rmSync(tempPath, { force: true });
    }
    throw error;
  } finally {
    if (ownConn) {
      ownConn.close();
    }
  }
}

export interface CreateLedgerBackupParams {
  dataDir: string;
  backupRootDir: string;
  sourcePluginVersion: string;
  databaseSchemaVersion: number;
  pausedProjectIds: string[];
  pendingJobsCount: number;
  unsettledReservationJobCount: number;
  unreleasedResourceCount: number;
  waitingHandoffCount: number;
  compatibleZipPath?: string;
  compatiblePackageVersion?: string | null;
  nowIso: string;
  openMainDbConnection?: DatabaseSync;
}

export interface CreateLedgerBackupResult {
  backupId: string;
  backupDir: string;
  manifest: BackupManifest;
  compatibleZipArchivedPath: string | null;
}

export async function createLedgerBackup(
  params: CreateLedgerBackupParams,
): Promise<CreateLedgerBackupResult> {
  const safeStamp = params.nowIso.replace(/[:.]/g, "-");
  const backupId = `bkp_${safeStamp}_${crypto.randomBytes(4).toString("hex")}`;
  const backupDir = path.join(path.resolve(params.backupRootDir), backupId);
  const ledgerDir = path.join(backupDir, "ledger");
  const pkgDir = path.join(backupDir, "compatible-package");
  fs.mkdirSync(ledgerDir, { recursive: true });

  const artifacts: BackupArtifactEntry[] = [];

  // 1. Main ledger database: ai-hub.sqlite
  const mainSqliteSrc = path.join(params.dataDir, "ai-hub.sqlite");
  if (!fs.existsSync(mainSqliteSrc)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INTERNAL_ERROR,
      message: "未找到主账本数据库 ai-hub.sqlite，无法执行升级前安全备份。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请确认传入的 --data-dir 为已初始化的插件数据目录。",
    });
  }
  const mainSqliteDst = path.join(ledgerDir, "ai-hub.sqlite");
  const mainStats = await backupSqliteFileConsistently({
    sourceSqlitePath: mainSqliteSrc,
    destSqlitePath: mainSqliteDst,
    openSourceConnection: params.openMainDbConnection,
  });
  artifacts.push({
    kind: "sqlite_main",
    relativePath: "ledger/ai-hub.sqlite",
    originalFileName: "ai-hub.sqlite",
    sizeBytes: mainStats.sizeBytes,
    sha256: mainStats.sha256,
    sqliteIntegrityCheck: mainStats.sqliteIntegrityCheck,
    backupPages: mainStats.backupPages,
  });

  // 2. AI Studio isolated database: aistudio-state.sqlite (if present)
  const aiStudioSqliteSrc = path.join(params.dataDir, "aistudio-state.sqlite");
  if (fs.existsSync(aiStudioSqliteSrc)) {
    const aiStudioSqliteDst = path.join(ledgerDir, "aistudio-state.sqlite");
    const aiStats = await backupSqliteFileConsistently({
      sourceSqlitePath: aiStudioSqliteSrc,
      destSqlitePath: aiStudioSqliteDst,
    });
    artifacts.push({
      kind: "sqlite_aistudio",
      relativePath: "ledger/aistudio-state.sqlite",
      originalFileName: "aistudio-state.sqlite",
      sizeBytes: aiStats.sizeBytes,
      sha256: aiStats.sha256,
      sqliteIntegrityCheck: aiStats.sqliteIntegrityCheck,
      backupPages: aiStats.backupPages,
    });
  }

  // 3. Auxiliary JSON state files (if present)
  const auxFiles = ["simulated-remote-ledger.json", "colab-readonly-cache.json"];
  for (const fileName of auxFiles) {
    const src = path.join(params.dataDir, fileName);
    if (!fs.existsSync(src)) {
      continue;
    }
    const dst = path.join(ledgerDir, fileName);
    fs.copyFileSync(src, dst);
    const { sha256, sizeBytes } = computeFileSha256(dst);
    artifacts.push({
      kind: "json_state",
      relativePath: `ledger/${fileName}`,
      originalFileName: fileName,
      sizeBytes,
      sha256,
    });
  }

  // 4. Archive compatible package .zip (if provided)
  let compatibleZipArchivedPath: string | null = null;
  let compatiblePackageSha256: string | null = null;
  if (params.compatibleZipPath && fs.existsSync(params.compatibleZipPath)) {
    fs.mkdirSync(pkgDir, { recursive: true });
    const zipBaseName = path.basename(params.compatibleZipPath);
    const dstZip = path.join(pkgDir, zipBaseName);
    fs.copyFileSync(params.compatibleZipPath, dstZip);
    const digest = computeFileSha256(dstZip);
    compatibleZipArchivedPath = dstZip;
    compatiblePackageSha256 = digest.sha256;
    artifacts.push({
      kind: "compatible_zip",
      relativePath: `compatible-package/${zipBaseName}`,
      originalFileName: zipBaseName,
      sizeBytes: digest.sizeBytes,
      sha256: digest.sha256,
    });
  }

  const manifest: BackupManifest = {
    manifestSchemaVersion: 1,
    backupId,
    createdAt: params.nowIso,
    sourcePluginVersion: params.sourcePluginVersion,
    databaseSchemaVersion: params.databaseSchemaVersion,
    pausedProjectIds: [...params.pausedProjectIds],
    pendingJobsCount: params.pendingJobsCount,
    unsettledReservationJobCount: params.unsettledReservationJobCount,
    unreleasedResourceCount: params.unreleasedResourceCount,
    waitingHandoffCount: params.waitingHandoffCount,
    compatiblePackageVersion:
      params.compatiblePackageVersion ?? (compatibleZipArchivedPath ? params.sourcePluginVersion : null),
    compatiblePackageSha256,
    artifacts,
  };

  const manifestPath = path.join(backupDir, "backup-manifest.json");
  const partPath = `${manifestPath}.part`;
  fs.writeFileSync(partPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  fs.renameSync(partPath, manifestPath);

  return {
    backupId,
    backupDir,
    manifest,
    compatibleZipArchivedPath,
  };
}

export function verifyBackupIntegrity(backupDir: string): BackupVerificationResult {
  const resolvedDir = path.resolve(backupDir);
  const manifestPath = path.join(resolvedDir, "backup-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "备份目录缺少 backup-manifest.json，拒绝执行升级或回退。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先执行升级前准备（prepareUpgrade）生成完整备份清单。",
    });
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as BackupManifest;
  const errors: string[] = [];
  let checkedFiles = 0;

  for (const item of manifest.artifacts) {
    const filePath = path.resolve(resolvedDir, ...item.relativePath.split("/"));
    if (!fs.existsSync(filePath)) {
      errors.push(`缺失备份文件：${item.relativePath}`);
      continue;
    }
    const { sha256, sizeBytes } = computeFileSha256(filePath);
    checkedFiles += 1;
    if (sha256 !== item.sha256 || sizeBytes !== item.sizeBytes) {
      errors.push(`备份文件 SHA-256 或字节数不匹配：${item.relativePath}`);
      continue;
    }
    if (item.kind === "sqlite_main" || item.kind === "sqlite_aistudio") {
      try {
        verifySqliteFileIntegrity(filePath);
      } catch (err) {
        errors.push(
          `SQLite 备份完整性失败 (${item.relativePath}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return {
    valid: errors.length === 0,
    backupId: manifest.backupId,
    manifest,
    checkedFiles,
    errors,
  };
}
