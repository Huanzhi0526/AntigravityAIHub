import type {
  CapabilityMatrixEntry,
  LifecyclePackageInfo,
  MigrationLockdownState,
  PlatformId,
  PostRollbackReconcileState,
  ProtectedResourceSummaryItem,
  RuntimeOwnership,
  RemoteResourceReleaseState,
} from "../shared/index.js";
import type { Migration } from "../storage/index.js";

export interface PackageFileDigest {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
}

export interface PackageVerificationResult {
  valid: boolean;
  pluginName: string;
  pluginVersion: string;
  zipSizeBytes: number;
  zipSha256: string;
  fileCount: number;
  files: PackageFileDigest[];
  sensitiveHits: number;
  errors: string[];
}

export interface IsolatedInstallOptions {
  zipPath: string;
  pluginsDir: string;
  /**
   * Safety guard: must remain false in all automated scripts & tests.
   * Any path under the user's real ~/.gemini/config is rejected unconditionally when false.
   */
  allowRealUserConfigDir?: boolean;
  overwriteExisting?: boolean;
}

export interface IsolatedInstallResult {
  pluginName: string;
  pluginVersion: string;
  installedDir: string;
  serverEntryPath: string;
  panelHtmlPath: string;
  zipSha256: string;
  installedFiles: PackageFileDigest[];
  installedAt: string;
}

export interface BackupArtifactEntry {
  kind: "sqlite_main" | "sqlite_aistudio" | "json_state" | "compatible_zip";
  relativePath: string;
  originalFileName: string;
  sizeBytes: number;
  sha256: string;
  sqliteIntegrityCheck?: "ok";
  backupPages?: number;
}

export interface PendingJobSnapshotSummary {
  jobId: string;
  projectId: string;
  status: string;
  unsettledUnits: string[];
  attemptIds: string[];
  remoteRefs: string[];
}

export interface BackupManifest {
  manifestSchemaVersion: 1;
  backupId: string;
  createdAt: string;
  sourcePluginVersion: string;
  databaseSchemaVersion: number;
  pausedProjectIds: string[];
  pendingJobsCount: number;
  unsettledReservationJobCount: number;
  unreleasedResourceCount: number;
  waitingHandoffCount: number;
  compatiblePackageVersion: string | null;
  compatiblePackageSha256: string | null;
  artifacts: BackupArtifactEntry[];
}

export interface BackupVerificationResult {
  valid: boolean;
  backupId: string;
  manifest: BackupManifest;
  checkedFiles: number;
  errors: string[];
}

export interface PrepareUpgradeOptions {
  pluginsDir: string;
  dataDir: string;
  backupRootDir: string;
  compatibleZipPath?: string;
  reason?: string;
  nowIso?: string;
  allowRealUserConfigDir?: boolean;
}

export interface PrepareUpgradeResult {
  backupId: string;
  backupDir: string;
  manifest: BackupManifest;
  pausedProjectIds: string[];
  pendingJobs: PendingJobSnapshotSummary[];
  unreleasedResources: ProtectedResourceSummaryItem[];
  waitingHandoffCount: number;
  compatibleZipArchivedPath: string | null;
  summary: string;
}

export interface RunUpgradeOptions {
  pluginsDir: string;
  dataDir: string;
  backupDir: string;
  targetZipPath: string;
  targetVersionLabel?: string;
  extraMigrations?: readonly Migration[];
  nowIso?: string;
  allowRealUserConfigDir?: boolean;
}

export interface RunUpgradeResult {
  ok: boolean;
  upgraded: boolean;
  fromVersion: string;
  targetVersion: string;
  schemaVersionBefore: number;
  schemaVersionAfter: number;
  migrationLockdown: MigrationLockdownState | null;
  newSubmissionsDisabled: boolean;
  requiresReconcileOnRollback: boolean;
  errorCode: "MIGRATION_LOCKDOWN" | null;
  errorMessage: string | null;
  summary: string;
}

export interface RollbackAfterUpgradeOptions {
  pluginsDir: string;
  dataDir: string;
  backupDir: string;
  compatibleZipPath?: string;
  /**
   * Explicitly forbidden anti-pattern: attempting to blindly overwrite pending attempts
   * with an older backup snapshot will ALWAYS be rejected with POLICY_CONFLICT.
   */
  blindOverwritePendingTasks?: boolean;
  /**
   * For testing the worst-case recovery path where the live DB had to be reconstructed
   * from the pre-upgrade backup base while preserving/merging newer pending attempts
   * & remote references so no task is ever re-run or double-charged.
   */
  forceBackupBaseMergeForTesting?: boolean;
  nowIso?: string;
  allowRealUserConfigDir?: boolean;
}

export interface RollbackAfterUpgradeResult {
  ok: boolean;
  restoredVersion: string;
  installedDir: string;
  backupId: string;
  restoreStrategy:
    | "preserve_live_ledger_no_blind_overwrite"
    | "backup_base_with_merged_pending_attempts";
  blindOverwriteAvoided: true;
  preservedPendingJobIds: string[];
  preservedAttemptIds: string[];
  preservedRemoteRefs: string[];
  mergedNewerRowsCount: number;
  dispatchRemainsPaused: boolean;
  reconcileRequiredBeforeResume: true;
  postRollbackState: PostRollbackReconcileState;
  summary: string;
}

export interface UninstallPendingJobItem {
  jobId: string;
  projectId: string;
  projectAlias: string;
  status: string;
  unsettledReservationUnits: string[];
  remoteRefs: string[];
  officialVerifyUrls: string[];
}

export interface UninstallWaitingHandoffItem {
  handoffRef: string;
  projectId: string;
  jobId: string;
  stepId: string;
  targetModel: string;
  status: string;
}

export interface UninstallUserArtifactAuditItem {
  artifactId: string;
  projectId: string;
  jobId: string;
  relativePath: string;
  sha256: string;
  diskFileExists: boolean;
}

export interface UninstallPreflightReport {
  checkedAt: string;
  pluginsDir: string;
  dataDir: string;
  pluginInstalled: boolean;
  installedVersion: string | null;
  canUninstallDirectly: boolean;
  blockingCode: "RELEASE_PENDING" | null;
  blockingReason: string | null;
  unreleasedResources: Array<
    ProtectedResourceSummaryItem & {
      projectId: string;
      sessionName: string | null;
      hardware: string | null;
      ownership: RuntimeOwnership;
      releaseState: RemoteResourceReleaseState;
    }
  >;
  pendingJobs: UninstallPendingJobItem[];
  unsettledReservationJobs: UninstallPendingJobItem[];
  waitingHandoffs: UninstallWaitingHandoffItem[];
  userArtifacts: UninstallUserArtifactAuditItem[];
  userArtifactsGuarantee: string;
  externalToolCredentialsPolicy: string;
  officialManageUrls: string[];
  packageInfo: LifecyclePackageInfo;
  capabilityMatrix: CapabilityMatrixEntry[];
}

export interface RemoteResourceHandbackConfirmation {
  confirmedByUser: true;
  acknowledgedResourceIds: string[];
  acknowledgedManualReleaseResponsibility: true;
  acknowledgedOfficialUrls?: string[];
  note?: string;
}

export interface ExecuteIsolatedUninstallOptions {
  pluginsDir: string;
  dataDir: string;
  projectWorkspacePaths?: string[];
  externalToolDirs?: string[];
  handbackConfirmation?: RemoteResourceHandbackConfirmation;
  /**
   * Default false: preserves plugin private dataDir for audit/reconciliation recovery.
   */
  removePluginPrivateData?: boolean;
  nowIso?: string;
  allowRealUserConfigDir?: boolean;
}

export interface HandedBackResourceReceipt {
  resourceId: string;
  projectId: string;
  platform: PlatformId;
  remoteRef: string;
  sessionName: string | null;
  hardware: string | null;
  officialVerifyUrl: string;
  handedBackAt: string;
}

export interface ExecuteIsolatedUninstallResult {
  uninstalled: boolean;
  removedPluginDir: string;
  pluginDataDirPreserved: boolean;
  handedBackResources: HandedBackResourceReceipt[];
  userArtifactsPreservedCount: number;
  externalCredentialsUntouched: true;
  uninstalledAt: string;
  summary: string;
}

export interface PersistedLifecycleStateFile {
  schemaVersion: 1;
  updatedAt: string;
  lastBackupId: string | null;
  lastBackupDir: string | null;
  upgradePausedProjects: string[];
  migrationLockdown: MigrationLockdownState | null;
  postRollbackReconcile: PostRollbackReconcileState | null;
}
