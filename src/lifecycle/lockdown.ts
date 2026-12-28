import fs from "node:fs";
import path from "node:path";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type MigrationLockdownState,
  type PostRollbackReconcileState,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import type { PersistedLifecycleStateFile } from "./types.js";

export const LIFECYCLE_STATE_FILENAME = "lifecycle-state.json";
export const META_KEY_MIGRATION_LOCKDOWN = "migration_lockdown_json";
export const META_KEY_POST_ROLLBACK_RECONCILE = "post_rollback_reconcile_json";

function safeParseJson<T>(raw: string | null | undefined): T | null {
  if (!raw || !raw.trim()) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function getLifecycleStateFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), LIFECYCLE_STATE_FILENAME);
}

export function readLifecycleStateFile(dataDir: string | null): PersistedLifecycleStateFile | null {
  if (!dataDir) {
    return null;
  }
  const filePath = getLifecycleStateFilePath(dataDir);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = safeParseJson<PersistedLifecycleStateFile>(raw);
    if (!parsed || parsed.schemaVersion !== 1) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeLifecycleStateFile(
  dataDir: string,
  state: PersistedLifecycleStateFile,
): string {
  fs.mkdirSync(dataDir, { recursive: true });
  const filePath = getLifecycleStateFilePath(dataDir);
  const partPath = `${filePath}.part`;
  fs.writeFileSync(partPath, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
  fs.renameSync(partPath, filePath);
  return filePath;
}

export function updateLifecycleStateFile(
  dataDir: string,
  updater: (current: PersistedLifecycleStateFile) => PersistedLifecycleStateFile,
): PersistedLifecycleStateFile {
  const existing = readLifecycleStateFile(dataDir) ?? {
    schemaVersion: 1 as const,
    updatedAt: new Date().toISOString(),
    lastBackupId: null,
    lastBackupDir: null,
    upgradePausedProjects: [],
    migrationLockdown: null,
    postRollbackReconcile: null,
  };
  const next = updater(existing);
  writeLifecycleStateFile(dataDir, next);
  return next;
}

/**
 * Reads active migration lockdown from either hub_meta or dataDir/lifecycle-state.json.
 * Fail-closed: if EITHER store reports active lockdown, new submissions are blocked.
 */
export function getMigrationLockdownState(db: HubDatabase): MigrationLockdownState | null {
  const fromMeta = safeParseJson<MigrationLockdownState>(
    db.getMetaValue(META_KEY_MIGRATION_LOCKDOWN),
  );
  if (fromMeta && fromMeta.active) {
    return fromMeta;
  }
  const fromFile = readLifecycleStateFile(db.getDataDir());
  if (fromFile?.migrationLockdown && fromFile.migrationLockdown.active) {
    return fromFile.migrationLockdown;
  }
  return null;
}

export function getPostRollbackReconcileState(db: HubDatabase): PostRollbackReconcileState | null {
  const fromMeta = safeParseJson<PostRollbackReconcileState>(
    db.getMetaValue(META_KEY_POST_ROLLBACK_RECONCILE),
  );
  if (fromMeta) {
    return fromMeta;
  }
  const fromFile = readLifecycleStateFile(db.getDataDir());
  return fromFile?.postRollbackReconcile ?? null;
}

/**
 * Synchronizes any persisted lifecycle-state.json lockdown / post-rollback flags into
 * SQLite hub_meta on startup so all components read a consistent view.
 */
export function syncLifecycleStateFromDiskToDb(db: HubDatabase): void {
  const fromFile = readLifecycleStateFile(db.getDataDir());
  if (!fromFile) {
    return;
  }
  if (fromFile.migrationLockdown?.active) {
    db.setMetaValue(META_KEY_MIGRATION_LOCKDOWN, JSON.stringify(fromFile.migrationLockdown));
  } else {
    const existingMeta = safeParseJson<MigrationLockdownState>(
      db.getMetaValue(META_KEY_MIGRATION_LOCKDOWN),
    );
    if (existingMeta?.active) {
      db.setMetaValue(META_KEY_MIGRATION_LOCKDOWN, null);
    }
  }

  if (fromFile.postRollbackReconcile) {
    db.setMetaValue(
      META_KEY_POST_ROLLBACK_RECONCILE,
      JSON.stringify(fromFile.postRollbackReconcile),
    );
  }
}

export function activateMigrationLockdown(params: {
  dataDir: string;
  db?: HubDatabase | null;
  state: MigrationLockdownState;
}): void {
  const sanitized: MigrationLockdownState = {
    ...params.state,
    active: true,
    errorMessage: sanitizeDisplayText(params.state.errorMessage, 240),
    newSubmissionsDisabled: true,
    requiresReconcileOnRollback: true,
  };

  if (params.db) {
    params.db.setMetaValue(META_KEY_MIGRATION_LOCKDOWN, JSON.stringify(sanitized));
    params.db.bumpStateVersion();
  }

  updateLifecycleStateFile(params.dataDir, (curr) => ({
    ...curr,
    updatedAt: sanitized.lockedAt,
    migrationLockdown: sanitized,
  }));
}

export function clearMigrationLockdownAndSetRollbackPending(params: {
  dataDir: string;
  db?: HubDatabase | null;
  postRollback: PostRollbackReconcileState;
}): void {
  if (params.db) {
    params.db.setMetaValue(META_KEY_MIGRATION_LOCKDOWN, null);
    params.db.setMetaValue(
      META_KEY_POST_ROLLBACK_RECONCILE,
      JSON.stringify(params.postRollback),
    );
    params.db.bumpStateVersion();
  }

  updateLifecycleStateFile(params.dataDir, (curr) => ({
    ...curr,
    updatedAt: params.postRollback.rolledBackAt,
    migrationLockdown: null,
    postRollbackReconcile: params.postRollback,
  }));
}

/**
 * Called right after startup reconciliation finishes on the compatible version.
 * Marks post-rollback reconciliation as completed while keeping any project-level
 * upgrade dispatch pause intact until explicitly resumed by the user.
 */
export function markPostRollbackReconcileCompleted(
  db: HubDatabase,
  completedAtIso: string,
): PostRollbackReconcileState | null {
  const current = getPostRollbackReconcileState(db);
  if (!current || !current.pending) {
    return current;
  }

  const next: PostRollbackReconcileState = {
    ...current,
    pending: false,
    reconcileCompletedAt: completedAtIso,
  };

  db.setMetaValue(META_KEY_POST_ROLLBACK_RECONCILE, JSON.stringify(next));
  const dataDir = db.getDataDir();
  if (dataDir) {
    updateLifecycleStateFile(dataDir, (curr) => ({
      ...curr,
      updatedAt: completedAtIso,
      postRollbackReconcile: next,
    }));
  }
  return next;
}

/**
 * Hard gate invoked at the entry of WorkerEngine.submitPlan():
 * While migration lockdown is active, ALL new submissions are strictly rejected.
 */
export function assertNotInMigrationLockdown(db: HubDatabase): void {
  const lockdown = getMigrationLockdownState(db);
  if (!lockdown || !lockdown.active) {
    return;
  }
  throw new HubError({
    code: HUB_ERROR_CODES.MIGRATION_LOCKDOWN,
    message: `系统处于数据库迁移失败保护态（v${lockdown.fromVersion} -> v${lockdown.targetVersion}，迁移 v${lockdown.failedMigrationVersion} ${lockdown.failedMigrationName} 失败），已禁止一切新任务提交。`,
    retryable: false,
    possibleCharge: false,
    nextAction:
      "严禁强行重提交或用旧备份盲覆盖未决任务。请先只读核查与对账在途任务，再回退到兼容版本并重启执行启动对账。",
  });
}
