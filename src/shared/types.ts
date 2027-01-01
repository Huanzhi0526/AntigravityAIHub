import type { HubErrorCode, HubErrorPayload } from "./errors.js";

export type PlatformId = "colab" | "flow" | "aistudio";

export type CapabilityLevel =
  | "unconfigured"
  | "readonly"
  | "handoff_required"
  | "supervised_exec"
  | "autonomous_ready";

export const CAPABILITY_LEVEL_LABELS: Record<CapabilityLevel, string> = {
  unconfigured: "未连接",
  readonly: "仅只读",
  handoff_required: "需网页接手",
  supervised_exec: "受监督执行",
  autonomous_ready: "预算内自主",
};

export type ConnectionStatus =
  | "unconfigured"
  | "disconnected"
  | "degraded"
  | "connected";

export const CONNECTION_STATUS_LABELS: Record<ConnectionStatus, string> = {
  unconfigured: "未连接",
  disconnected: "已断开",
  degraded: "部分受限",
  connected: "已连接",
};

export type MetricSource =
  | "platform_verified"
  | "local_counter"
  | "estimated"
  | "unknown";

export const METRIC_SOURCE_LABELS: Record<MetricSource, string> = {
  platform_verified: "平台实测",
  local_counter: "本机计数",
  estimated: "保守估算",
  unknown: "未核实",
};

export type MetricFreshness = "verified" | "stale" | "unverified";

export const METRIC_FRESHNESS_LABELS: Record<MetricFreshness, string> = {
  verified: "已核实",
  stale: "陈旧数据",
  unverified: "未核实",
};

export type RuntimeOwnership = "hub_owned" | "external_owned" | "ownership_unknown";

export const RUNTIME_OWNERSHIP_LABELS: Record<RuntimeOwnership, string> = {
  hub_owned: "本任务自建",
  external_owned: "其他来源",
  ownership_unknown: "归属未知（禁停）",
};

export interface PlatformRuntimeSummary {
  id: string;
  sessionName: string;
  hardware: string;
  machineShape: string;
  variant: string;
  status: string;
  ownership: RuntimeOwnership;
  ownershipLabel: string;
  ownershipReason: string;
  hasLocalRecord: boolean;
  stopAllowed: boolean;
  lastExecution?: string;
  // V09 (#29)
  officialVerifyUrl?: string;
}

export interface PlatformMetric {
  key: string;
  label: string;
  value: number | null;
  displayValue: string;
  unit: string;
  source: MetricSource;
  freshness: MetricFreshness;
  resetAt?: string | null;
  resetDisplay?: string;
  note?: string;
  autoFallbackAllowed?: boolean;
  // R02 (#50): Explicit tri-state distinction (no_record / zero / query_failed / present)
  triState?: ColabMetricTriState;
}

export type PlatformDependencyVersionStatus =
  | "pinned_match"
  | "version_mismatch"
  | "version_unknown"
  | "not_installed"
  | "disabled";

export interface PlatformDependencyInfo {
  name?: string;
  toolName?: string;
  installed: boolean;
  version?: string | null;
  expectedVersion?: string;
  detectedVersion?: string | null;
  versionStatus?: PlatformDependencyVersionStatus;
  locationLabel: string;
  installGuide?: string;
  installHint?: string;
}

export interface PlatformVerificationBoundary {
  cliVerifiedItems: string[];
  officialWebOnlyItems: string[];
  note: string;
}

export type PlatformGuardState =
  | "normal"
  | "stale_snapshot"
  | "rate_limited"
  | "verification_halted"
  | "disabled";

export type ColabShortJobPhaseName =
  | "prepare"
  | "provision"
  | "upload"
  | "exec"
  | "download"
  | "release_verify";

export const COLAB_SHORT_JOB_PHASE_LABELS: Record<ColabShortJobPhaseName, string> = {
  prepare: "准备",
  provision: "创建",
  upload: "上传",
  exec: "运行",
  download: "取回",
  release_verify: "回收核验",
};

export interface ColabShortJobPhaseEventView {
  phase: ColabShortJobPhaseName;
  phaseLabel: string;
  status: "pending" | "running" | "completed" | "failed" | "warning";
  summary: string;
  updatedAt: string;
}

export interface ColabReleaseEvidenceView {
  verified: boolean;
  status: "released_verified" | "release_pending" | "not_created" | "active";
  verifiedAt: string | null;
  runtimeId: string;
  sessionName: string;
  endpoint: string | null;
  hardware: string;
  stopExitCode: number | null;
  stopTimedOut: boolean;
  remainingBackendSessionsCount: number | null;
  unrelatedSessionsPreservedCount: number | null;
  usageBeforeCu: number | null;
  usageAfterCu: number | null;
  usageAfterBurnRateCuPerHour: number | null;
  summary: string;
  officialManageUrl: string;
  manualVerifySteps: string[];
}

export interface ColabShortJobStepSummary {
  runtimeId: string;
  sessionName: string;
  endpoint: string | null;
  hardware: string;
  status:
    | "creating"
    | "active"
    | "stopping"
    | "released_verified"
    | "release_pending"
    | "not_created";
  reservedCuDisplay: string;
  settledCuDisplay: string | null;
  execCount: number;
  phases: ColabShortJobPhaseEventView[];
  releaseEvidence: ColabReleaseEvidenceView | null;
}

export interface ColabCalibrationEntrySummary {
  windowsExecutionVerified: boolean;
  statusLabel: string;
  guidance: string;
  officialManageUrl: string;
  recommendedSteps: string[];
  // R08 (#56): Truthful supervised verification evidence vs manual boolean flag separation
  hasSupervisedEvidence?: boolean;
  manualBooleanBypassDetected?: boolean;
}

export interface ColabReleasePendingAlertView {
  runtimeId: string;
  jobId: string;
  stepId: string;
  sessionName: string;
  endpoint: string | null;
  hardware: string;
  message: string;
  officialManageUrl: string;
  manualVerifySteps: string[];
  detectedAt: string;
}

// V10 (#30): Standalone script-less Colab runtime view & hardware availability types
export type ColabStandaloneRuntimeStatus =
  | "creating"
  | "active"
  | "stopping"
  | "released_verified"
  | "release_pending"
  | "not_created";

export const COLAB_STANDALONE_STATUS_LABELS: Record<ColabStandaloneRuntimeStatus, string> = {
  creating: "创建中",
  active: "运行中",
  stopping: "停机核验中",
  released_verified: "已核实释放",
  release_pending: "待释放核实",
  not_created: "未创建",
};

export interface ColabHardwareAvailabilityOption {
  hardware: ColabHardware;
  label: string;
  cliSupported: boolean;
  highMemSupported: boolean;
  defaultCuRateUpperBound: number | null;
  highMemCuRateUpperBound: number | null;
  available: boolean;
  reason: string;
}

export interface ColabStandaloneRuntimeView {
  runtimeId: string;
  sessionName: string;
  endpoint: string | null;
  projectId: string;
  jobId: string | null;
  stepId: string | null;
  attemptId: string | null;
  accountAlias: string;
  hardware: ColabHardware;
  highMem: boolean;
  ownership: "hub_owned";
  status: ColabStandaloneRuntimeStatus;
  statusLabel: string;
  maxDurationMinutes: number;
  reclaimMarginMinutes: number;
  cuRateUpperBound: number;
  estimatedCuDisplay: string;
  startedAt: string;
  scheduledStopAt: string;
  remainingSeconds: number;
  linkedJobIds: string[];
  controlVersion: number;
  releaseEvidence: ColabReleaseEvidenceView | null;
  lastError: string | null;
  updatedAt: string;
}

export type ColabJobMode = "short" | "long_smoke_trial" | "long_full_training";

export type ColabTemplateKind = "python_script" | "notebook_ipynb";

export type ColabTrainingReportKind =
  | "smoke_trial_passed"
  | "full_training_completed"
  | "interrupted_checkpoint_recovered";

export const COLAB_TRAINING_REPORT_KIND_LABELS: Record<ColabTrainingReportKind, string> = {
  smoke_trial_passed: "训练试跑通过",
  full_training_completed: "完整训练完成",
  interrupted_checkpoint_recovered: "中断检查点恢复",
};

export type ColabLongJobSupervisionState =
  | "preparing"
  | "running"
  | "saving_checkpoint"
  | "stopping"
  | "completed"
  | "interrupted_recovered"
  | "release_pending"
  | "failed";

export const COLAB_LONG_JOB_STATE_LABELS: Record<ColabLongJobSupervisionState, string> = {
  preparing: "准备与门禁核验",
  running: "长任务监管运行中",
  saving_checkpoint: "正在主动保存检查点",
  stopping: "停机回收核验中",
  completed: "已完成并核实释放",
  interrupted_recovered: "中断检查点已恢复并释放",
  release_pending: "待释放核实（RELEASE_PENDING）",
  failed: "异常终止",
};

export type ColabLongJobStopReason =
  | "completed_smoke_trial"
  | "completed_full_training"
  | "time_threshold_proactive_save"
  | "cu_threshold_proactive_save"
  | "manual_early_stop"
  | "job_cancelled"
  | "host_exiting"
  | "heartbeat_lost"
  | "sleep_clock_jump"
  | "download_bounded_teardown"
  | "script_failed";

export type ColabCheckpointArchiveStatus =
  | "archived_verified"
  | "download_failed"
  | "disk_full"
  | "corrupted";

export interface ColabCheckpointView {
  checkpointId: string;
  runtimeId: string;
  jobId: string;
  stepId: string;
  fileName: string;
  remotePath: string;
  relativePath: string | null;
  epoch: number | null;
  trainStep: number | null;
  sizeBytes: number;
  remoteSha256: string | null;
  localSha256: string | null;
  shortSha256: string;
  digestMatched: boolean;
  archiveStatus: ColabCheckpointArchiveStatus;
  note: string;
  savedAt: string;
}

export interface ColabLongJobMonitorView {
  runtimeId: string;
  sessionName: string;
  endpoint: string | null;
  jobId: string;
  stepId: string;
  hardware: string;
  templateKind: ColabTemplateKind;
  templateLabel: string;
  jobMode: "long_smoke_trial" | "long_full_training";
  supervisionState: ColabLongJobSupervisionState;
  supervisionStateLabel: string;
  progressPercent: number;
  currentStage: string;
  currentEpoch: number;
  totalEpochs: number | null;
  currentTrainStep: number;
  latestLogSummary: string;
  recentLogs: string[];
  startedAt: string;
  elapsedSeconds: number;
  elapsedDisplay: string;
  stopDeadlineAt: string;
  proactiveStopAt: string;
  provisionMarginMinutes: number;
  downloadMarginMinutes: number;
  reclaimMarginMinutes: number;
  reservedCuDisplay: string;
  estimatedRemainingCuDisplay: string;
  lastHeartbeatAt: string | null;
  heartbeatMissedCount: number;
  clockJumpDetected: boolean;
  downloadFailureBoundedTeardown: boolean;
  pausePreservesSupervisionNote: string | null;
  latestCheckpoint: ColabCheckpointView | null;
  checkpoints: ColabCheckpointView[];
  unsavedProgressSummary: string;
  trainingReportKind: ColabTrainingReportKind | null;
  trainingReportKindLabel: string | null;
  trainingReportDisclaimer: string | null;
  stopTriggerReason: ColabLongJobStopReason | null;
  releaseEvidence: ColabReleaseEvidenceView | null;
  updatedAt: string;
}

export interface PlatformStatusSummary {
  id: PlatformId;
  displayName: string;
  connectionStatus: ConnectionStatus;
  connectionStatusLabel: string;
  capabilityLevel: CapabilityLevel;
  capabilityLevelLabel: string;
  accountAlias: string;
  sampledAt: string | null;
  dataSourceLabel: string;
  freshness?: MetricFreshness;
  staleReason?: string;
  dependency?: PlatformDependencyInfo;
  balanceDisclosure?: string;
  capabilityDisclaimer?: string;
  runtimes?: PlatformRuntimeSummary[];
  runtimeListStatus?: "verified" | "stale" | "unknown";
  metrics: PlatformMetric[];
  missingPreconditions: string[];
  nextStep: string;
  officialUrl: string;
  error?: HubErrorPayload;
  riskNotice?: string;
  verificationBoundary?: PlatformVerificationBoundary;
  disabled?: boolean;
  guardState?: PlatformGuardState;
  colabCalibration?: ColabCalibrationEntrySummary;
  colabReleasePendingAlerts?: ColabReleasePendingAlertView[];
  colabRecentShortJob?: ColabShortJobStepSummary | null;
  colabActiveLongJob?: ColabLongJobMonitorView | null;
  flowImageItems?: FlowImageItemView[];
  flowVideoItems?: FlowVideoItemView[];
  flowVideoDisabled?: boolean;
  flowVideoDisabledReason?: string;
  // V09 (#29)
  colabUsageState?: ColabUsageDataState;
  usageHistory?: ColabUsageSample[];
  hasEnoughHistoryForChart?: boolean;
  // V10 (#30)
  colabStandaloneRuntimes?: ColabStandaloneRuntimeView[];
  colabHardwareOptions?: ColabHardwareAvailabilityOption[];
  // V11 (#31)
  colabFileTransfers?: ColabFileTransferView[];
  colabDriveArchiveAuthorized?: boolean;
  // V14 (#34)
  flowImageVersions?: FlowImageVersionView[];
  // R03 (#51): Flow real gflow-cli command contract inspection summary
  flowCommandContract?: FlowCommandContractSummary;
  // R13 (#61): Flow managed isolated setup, dedicated login & account-switch state
  flowManagedSetup?: FlowManagedSetupSummary;
  // R16 (#64): Verified gflow-cli 0.124.0 5-dim text-to-video contract & pool-isolation guard
  flowVideoContractSummary?: FlowVideoContractSummary;
  // R17 (#65): Real gflow-cli 0.124.0 multi-asset video (i2v / first_last_frame / r2v) contract & preview
  flowMultiAssetVideoSummary?: FlowMultiAssetVideoSummary;
  // R14 (#62): Flow official 0-credit per-model rolling 24h quota & retained queue summary
  flowImageQuota?: FlowImageQuotaSummary;
  // R18 (#66): Real gflow-cli 0.124.0 Flow video edit/extend/scene checkpoint pipeline summary
  flowVideoEditPipelineSummary?: FlowVideoEditPipelineSummary;
  // R15 (#63): Verified gflow-cli 0.124.0 Flow image edit support matrix, locality & lineage
  flowImageEditMatrix?: FlowImageEditMatrixSummary;
  // R19 (#67): Flow account-scoped asset catalog, reusable characters & zero-regeneration recovery
  flowAssetsRecoverySummary?: FlowAssetsRecoverySummary;
  // V12 (#32)
  colabApprovedScripts?: ColabApprovedScriptSummary[];
  colabRuntimeHandoffs?: ColabRuntimeHandoffView[];
  colabControlCapabilities?: ColabRuntimeControlCapability[];
  // R02 (#50): Unified trusted Colab native CLI recognition diagnostics
  colabRecognition?: ColabNativeRecognitionSummary;
  // R07 (#55): Managed Colab CLI (google-colab-cli==0.8.1) staged installer state & disclosure
  colabManagedInstall?: ColabManagedInstallSummary;
  // R08 (#56): One-time supervised first-launch verification & separate evidence ledger
  colabSupervisedVerify?: ColabSupervisedVerifySummary;
  // Issue #81 Stage 02: Unified Colab normal start eligibility (shared by standalone, daily, jobs, UI & Agent)
  colabStartEligibility?: {
    canLaunchNormal: boolean;
    canReconcileOrReleaseOwned: boolean;
    cliAvailable: boolean;
    loggedIn: boolean;
    readonlyReady: boolean;
    evidenceValid: boolean;
    evidenceApplicability: string;
    verificationMode: ColabVerificationEvidenceMode | null;
    manualBooleanBypassDetected: boolean;
    releasePendingBlocked: boolean;
    releasePendingCount: number;
    authorizationValid: boolean;
    policyRevoked: boolean;
    blockingCode: HubErrorCode | null;
    blockingReason: string | null;
    nextAction: string;
  };
  // R09 (#57): Daily Colab runtime launch, recovery & verified release management
  colabDailyRuntime?: ColabDailyRuntimeSummary;
  // R11 (#59): Approved Python script & Notebook execution with live logs and post-run disposition
  colabScriptR11?: ColabScriptNotebookSummaryR11;
  // R12 (#60): Selective runtime reuse handoff & supervised long-job checkpoint recovery
  colabLongJobR12?: ColabLongJobSummaryR12;
  // R10 (#58): Real 0.8.1 Colab plain-text file listing, safe roundtrip & independent Drive auth
  colabFileRoundtrip?: ColabRealFileRoundtripSummary;
}

// V11 (#31): Verified Colab runtime file browser & transfer types
export type ColabFileTransferDirection = "upload" | "download";

export type ColabFileTransferTargetKind = "runtime" | "toolbox_default" | "workspace_bound";

export type ColabFileTransferStatus = "verified" | "failed" | "corrupted" | "blocked";

export const COLAB_FILE_TRANSFER_STATUS_LABELS: Record<ColabFileTransferStatus, string> = {
  verified: "已校验",
  failed: "传输失败",
  corrupted: "校验异常",
  blocked: "已拦截",
};

export interface ColabRemoteFileEntry {
  path: string;
  name: string;
  isDir: boolean;
  sizeBytes: number;
  sha256: string | null;
  modifiedAt: string | null;
  isSymlink: boolean;
  sensitiveBlocked: boolean;
  sensitiveReason: string | null;
}

export interface ColabRemoteDirListingResult {
  runtimeId: string;
  sessionName: string;
  accountAlias: string;
  remoteDir: string;
  entries: ColabRemoteFileEntry[];
  driveArchiveAuthorized: false;
  listedAt: string;
}

export interface ColabFileTransferView {
  transferId: string;
  projectId: string;
  runtimeId: string;
  sessionName: string;
  accountAlias: string;
  direction: ColabFileTransferDirection;
  targetKind: ColabFileTransferTargetKind;
  remotePath: string;
  localLabel: string;
  fileName: string;
  sizeBytes: number;
  expectedSha256: string | null;
  actualSha256: string | null;
  shortSha256: string;
  digestMatched: boolean;
  status: ColabFileTransferStatus;
  statusLabel: string;
  renamedOnConflict: boolean;
  driveArchiveAuthorized: false;
  errorCode: string | null;
  errorMessage: string | null;
  execCountDelta: number;
  actor: "agent" | "panel";
  createdAt: string;
}

// V12 (#32): Manual runtime reuse handoff & 3-verb control capability types
export type ColabPostRunPolicy = "keep_for_user" | "release_after_run";

export const COLAB_POST_RUN_POLICY_LABELS: Record<ColabPostRunPolicy, string> = {
  keep_for_user: "留给我继续用（仍受原回收期限约束）",
  release_after_run: "用完释放",
};

export type ColabRuntimeControlAction =
  | "interrupt_job"
  | "restart_kernel"
  | "early_stop_runtime";

export interface ColabRuntimeControlCapability {
  action: ColabRuntimeControlAction;
  label: string;
  supported: boolean;
  impactSummary: string;
  fallbackSuggestion: string | null;
  reason: string;
}

export type ColabRuntimeHandoffStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "blocked";

export const COLAB_RUNTIME_HANDOFF_STATUS_LABELS: Record<ColabRuntimeHandoffStatus, string> = {
  queued: "等待执行",
  running: "复用运行中",
  completed: "脚本已完成",
  failed: "脚本失败",
  interrupted: "已中断作业",
  cancelled: "已取消",
  blocked: "已拦截",
};

export type ColabRuntimeReleaseStatus =
  | "kept_active"
  | "released_verified"
  | "release_pending"
  | "not_applicable";

export const COLAB_RUNTIME_RELEASE_STATUS_LABELS: Record<ColabRuntimeReleaseStatus, string> = {
  kept_active: "已保留运行（受原回收期限约束）",
  released_verified: "已核实释放",
  release_pending: "待释放核实（RELEASE_PENDING）",
  not_applicable: "未变更实例状态",
};

export interface ColabApprovedScriptSummary {
  scriptId: string;
  label: string;
  platform: PlatformId;
  fileName: string;
  templateKind: ColabTemplateKind;
  shortSha256: string;
  approvedAt: string;
}

export interface ColabRuntimeHandoffView {
  handoffId: string;
  projectId: string;
  runtimeId: string;
  sessionName: string;
  endpoint: string | null;
  scriptId: string;
  scriptLabel: string;
  scriptSha256: string;
  templateKind: ColabTemplateKind;
  postRunPolicy: ColabPostRunPolicy;
  postRunPolicyLabel: string;
  originalScheduledStopAt: string;
  jobId: string | null;
  stepId: string | null;
  attemptId: string | null;
  status: ColabRuntimeHandoffStatus;
  statusLabel: string;
  taskResultStatus: string;
  releaseStatus: ColabRuntimeReleaseStatus;
  releaseStatusLabel: string;
  checkpointCount: number;
  latestCheckpointNote: string | null;
  logSummary: string;
  pausePreservesSupervisionNote: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

// V09 (#29): Explicit Colab usage data state & real read-only history samples
export type ColabUsageDataState =
  | "verified"
  | "verified_zero"
  | "stale"
  | "no_data"
  | "read_error";

export const COLAB_USAGE_STATE_LABELS: Record<ColabUsageDataState, string> = {
  verified: "已核实",
  verified_zero: "已核实为零",
  stale: "陈旧数据",
  no_data: "未获取",
  read_error: "读取失败",
};

export interface ColabUsageSample {
  sampledAt: string;
  totalCu: number;
  burnRateCuPerHour: number;
  activeRuntimeCount: number;
}

// R02 (#50): Unified local Colab CLI recognition, 5-way diagnostic classification & tri-state usage semantics
export type ColabRecognitionStatus =
  | "not_found"
  | "log_not_writable"
  | "not_logged_in"
  | "version_incompatible"
  | "readonly_only"
  | "verified_executable";

export const COLAB_RECOGNITION_STATUS_LABELS: Record<ColabRecognitionStatus, string> = {
  not_found: "未找到 CLI",
  log_not_writable: "日志目录不可写",
  not_logged_in: "未登录 / 授权失效",
  version_incompatible: "版本或参数不兼容",
  readonly_only: "仅只读（待执行核验）",
  verified_executable: "已核验可执行",
};

export type ColabMetricTriState =
  | "present"
  | "zero"
  | "no_record"
  | "query_failed";

export const COLAB_METRIC_TRI_STATE_LABELS: Record<ColabMetricTriState, string> = {
  present: "已核实",
  zero: "真实为零",
  no_record: "无记录",
  query_failed: "查询失败",
};

export type ColabVersionCompatibility =
  | "exact_match"
  | "patch_compatible"
  | "incompatible"
  | "unknown";

export interface ColabCliFingerprint {
  /** Short SHA-256 hex prefix (12 chars) of the executable binary bytes when readable. */
  binarySha256Prefix: string | null;
  /** Short SHA-256 hex prefix (12 chars) of the normalized executable path (never leaks raw path). */
  pathFingerprint: string;
  /** Discovery source: injected / path / user_local / managed. */
  source: "injected" | "path" | "user_local" | "managed";
  /** Sanitized human-readable location label (never contains usernames or personal dirs). */
  locationLabel: string;
  /** Executable file size in bytes when readable, otherwise null. */
  fileSizeBytes: number | null;
}

export interface ColabPermissionScopeInfo {
  authProvider: string | null;
  maskedAccountAlias: string;
  accountVerified: boolean;
  expiresIn: string | null;
  hasColaboratoryScope: boolean;
  hasEmailScope: boolean;
  readOnlyCheckOnly: true;
}

export interface ColabPlatformEvidenceInfo {
  platform: string;
  upstreamOfficialSupport: boolean;
  evidenceBasedAccepted: boolean;
  executionUnlocked: boolean;
  note: string;
}

export interface ColabNativeRecognitionSummary {
  status: ColabRecognitionStatus;
  statusLabel: string;
  usageTriState: ColabMetricTriState;
  usageTriStateLabel: string;
  expectedVersion: string;
  detectedVersion: string | null;
  versionCompatibility: ColabVersionCompatibility;
  versionProbeCommand: "version";
  fingerprint: ColabCliFingerprint | null;
  permissionScope: ColabPermissionScopeInfo | null;
  platformEvidence: ColabPlatformEvidenceInfo;
  existingConfigPreserved: boolean;
  executionUnlocked: boolean;
  diagnosticReason: string;
  nextAction: string;
  checkedAt: string;
  commandsExecuted: string[];
}

// R07 (#55): Managed Colab CLI (google-colab-cli==0.8.1) staged install, verification & rollback types
export type ColabInstallStrategy =
  | "skip_reuse_compatible"
  | "install_managed_fresh"
  | "install_managed_parallel_keep_user";

export const COLAB_INSTALL_STRATEGY_LABELS: Record<ColabInstallStrategy, string> = {
  skip_reuse_compatible: "复用本机兼容版本（跳过安装）",
  install_managed_fresh: "受管独立目录全新安装",
  install_managed_parallel_keep_user: "并行准备受管版本（保留原 CLI）",
};

export type ColabInstallFailureKind =
  | "cancelled"
  | "network_error"
  | "capability_unavailable"
  | "hash_mismatch"
  | "post_check_failed"
  | "unsupported_platform"
  | "user_confirmation_required"
  | "internal_error";

export type ColabManagedInstallStatus =
  | "idle"
  | "planned"
  | "skipped_existing_compatible"
  | "staging"
  | "verifying"
  | "installed_awaiting_login"
  | "installed_readonly_ready"
  | "rolled_back"
  | "removed";

export const COLAB_MANAGED_INSTALL_STATUS_LABELS: Record<ColabManagedInstallStatus, string> = {
  idle: "未发起受管安装",
  planned: "待本人确认安装方案",
  skipped_existing_compatible: "已跳过安装（复用本机 0.8.1）",
  staging: "临时暂存目录准备中",
  verifying: "校验完整性与只读自检中",
  installed_awaiting_login: "已受管安装（待本人登录）",
  installed_readonly_ready: "已受管安装（只读就绪，未解锁执行）",
  rolled_back: "已回滚清理（原工具与草稿已保留）",
  removed: "已移除受管安装（未触碰原工具）",
};

export interface ColabPinnedReleaseManifest {
  packageName: string;
  version: string;
  wheelFileName: string;
  wheelSha256: string;
  sourceUrl: string;
  pythonMinVersion: string;
  targetPlatform: "win32-x64";
  dryRunResolvedPackageCount: number;
  estimatedDownloadSizeLabel: string;
  dryRunEvidenceNote: string;
  cleanMachineInstallEvidence: "NOT_RUN";
  upstreamPlatformSupportNote: string;
}

export interface ColabInstallDisclosure {
  sourceLabel: string;
  sourceUrl: string;
  wheelSha256: string;
  resolvedPackageCount: number;
  estimatedDownloadLabel: string;
  managedInstallLabel: string;
  permissionScope: string[];
  noPreinstalledPythonRequired: true;
  doesNotTouchMainConfig: true;
  uninstallInstructions: string;
  risks: string[];
  dryRunEvidence: string;
  cleanMachineEvidence: "NOT_RUN";
}

export interface ColabPreservedTaskDraft {
  taskId?: string;
  capabilityId?: string;
  prompt?: string;
  hardware?: string;
  durationMinutes?: string;
  highMem?: boolean;
  savedAt: string;
}

export interface ColabManagedInstallPlan {
  planId: string;
  strategy: ColabInstallStrategy;
  strategyLabel: string;
  requiresUserConfirmation: boolean;
  targetVersion: string;
  existingCliDetected: boolean;
  existingCliVersion: string | null;
  existingCliLocationLabel: string | null;
  existingCliCompatibility: ColabVersionCompatibility;
  willPreserveExistingCli: boolean;
  willPreserveLoginState: boolean;
  disclosure: ColabInstallDisclosure;
  /** One-time panel confirmation token; redacted from model/Agent snapshots! */
  confirmationToken: string;
  stagingCommandsPreview: string[];
  createdAt: string;
}

export interface ColabManagedInstallReceipt {
  installId: string;
  packageName: string;
  version: string;
  wheelSha256: string;
  wheelSha256Verified: boolean;
  dependencyLockVerified: boolean;
  resolvedPackageCount: number;
  strategy: ColabInstallStrategy;
  managedOnly: true;
  managedDirLabel: string;
  executableFingerprint: string | null;
  pathFingerprint: string | null;
  installedAt: string;
  removedAt: string | null;
  status: "active" | "removed";
  preservesUserCli: boolean;
  touchesMainConfig: false;
  cleanMachineInstallEvidence: "NOT_RUN";
}

export interface ColabManagedInstallSummary {
  status: ColabManagedInstallStatus;
  statusLabel: string;
  pinnedRelease: ColabPinnedReleaseManifest;
  strategy: ColabInstallStrategy | null;
  strategyLabel: string | null;
  activeReceipt: ColabManagedInstallReceipt | null;
  pendingPlan: ColabManagedInstallPlan | null;
  preservedDraft: ColabPreservedTaskDraft | null;
  userCliPreserved: boolean;
  existingConfigPreserved: boolean;
  /** R07 invariant: installation or post-login recheck NEVER unlocks start/stop/exec! */
  executionUnlocked: false;
  lastFailureKind: ColabInstallFailureKind | null;
  lastFailureMessage: string | null;
  lastRollbackCleanedStaging: boolean;
  postLoginRecheckStatus: ColabRecognitionStatus | null;
  postLoginAccountVerified: boolean;
  postLoginReturnedToDraft: boolean;
  dryRunResolvedPackageCount: number;
  cleanMachineInstallEvidence: "NOT_RUN";
  /** Issue #81 Stage 04: Explicit transport capability flags (never conflate missing downloader with network_error). */
  transportCapabilities?: {
    downloadAvailable: boolean;
    managedInstallAvailable: boolean;
    reason?: string;
  };
  updatedAt: string;
  nextAction: string;
}

export type ColabSetupAction =
  | "status"
  | "plan_install"
  | "confirm_install"
  | "cancel"
  | "retry"
  | "recheck_after_login"
  | "remove_managed";

export interface ColabSetupOperationResult {
  action: ColabSetupAction;
  ok: boolean;
  summary: ColabManagedInstallSummary;
  message: string;
  recognition?: ColabNativeRecognitionSummary;
  restoredDraft?: ColabPreservedTaskDraft | null;
  rollbackPerformed?: boolean;
  stagingCleaned?: boolean;
  executionUnlocked: false;
  errorCode?: string;
}

// ============================================================================
// R08 (#56): One-time supervised Colab first-launch verification & evidence
// ============================================================================

export type ColabSupervisedVerifyStatus =
  | "idle"
  | "proposed"
  | "running"
  | "reconciling"
  | "verifying_release"
  | "verified_released"
  | "failed_mismatch"
  | "failed_not_created"
  | "release_pending"
  | "cancelled";

export const COLAB_SUPERVISED_VERIFY_STATUS_LABELS: Record<ColabSupervisedVerifyStatus, string> = {
  idle: "尚未发起首次开停验证",
  proposed: "待本人右栏批准（授权前绝不开机）",
  running: "受监督开停验证执行中",
  reconciling: "创建超时，正在对账服务端 sessions",
  verifying_release: "正在复查服务端确认释放",
  verified_released: "已核实释放并产出验证证据",
  failed_mismatch: "规格或费率不符，已停机回收（未解锁）",
  failed_not_created: "未创建实例，已安全退出（未解锁）",
  release_pending: "待释放核实（RELEASE_PENDING · 执行持续锁定）",
  cancelled: "已取消（零开机）",
};

export type ColabVerificationEvidenceMode = "controlled_fake_cli" | "real_live_verified";

export const COLAB_VERIFICATION_EVIDENCE_MODE_LABELS: Record<
  ColabVerificationEvidenceMode,
  string
> = {
  controlled_fake_cli: "受控模拟 CLI 核验（非真实云端开停）",
  real_live_verified: "真实在线开停并经后端核实释放",
};

export interface ColabSupervisedVerifyDisclosure {
  accountAlias: string;
  hardware: ColabHardware;
  highMem: boolean;
  maxDurationMinutes: number;
  cuRateUpperBound: number;
  cuCap: number;
  reclaimPlan: string;
  failureDisposition: string;
  cliCommandPreview: string;
  upstreamPlatformNote: string;
  zeroLaunchBeforeApproval: true;
  banStopAll: true;
  externalSessionsProtected: true;
}

export interface ColabSupervisedVerifySessionBaselineEntry {
  sessionName: string;
  endpoint: string;
  hardware: string;
  ownership: "external_owned";
}

export interface ColabSupervisedVerifyProposalView {
  verificationId: string;
  projectId: string;
  sessionName: string;
  status: ColabSupervisedVerifyStatus;
  statusLabel: string;
  disclosure: ColabSupervisedVerifyDisclosure;
  /** Redacted to `[REDACTED_PANEL_ONLY]` for model/Agent responses. */
  challengeToken: string;
  createdAt: string;
  expiresAt: string;
  approvedAt: string | null;
  approvedByRole: "panel" | null;
  preLaunchBaseline: ColabSupervisedVerifySessionBaselineEntry[];
  serverEndpoint: string | null;
  actualHardware: string | null;
  actualBurnRateCuPerHour: number | null;
  usageBeforeCu: number | null;
  usageAfterCu: number | null;
  hardwareMatched: boolean | null;
  rateWithinCap: boolean | null;
  ownershipVerified: boolean | null;
  releaseConfirmed: boolean;
  reconciledAfterTimeout: boolean;
  newCommandCount: number;
  stopCommandCount: number;
  stopAllBlockedCount: number;
  evidenceId: string | null;
  lastError: string | null;
  nextAction: string;
  updatedAt: string;
}

/**
 * Separately persisted verification success evidence (`colab_verification_evidence`).
 * Only created when server-side hardware/rate/ownership checks AND release confirmation all pass.
 */
export interface ColabVerificationEvidenceView {
  evidenceId: string;
  verificationId: string;
  projectId: string;
  accountAlias: string;
  sessionName: string;
  endpoint: string | null;
  requestedHardware: ColabHardware;
  actualHardware: string;
  requestedHighMem: boolean;
  cuCap: number;
  cuRateUpperBound: number;
  actualBurnRateCuPerHour: number | null;
  usageBeforeCu: number | null;
  usageAfterCu: number | null;
  hardwareMatched: boolean;
  rateWithinCap: boolean;
  ownershipVerified: boolean;
  releaseConfirmed: boolean;
  externalSessionsCountBefore: number;
  externalSessionsPreservedCount: number;
  verificationMode: ColabVerificationEvidenceMode;
  verificationModeLabel: string;
  cliVersion: string | null;
  cliPathFingerprint: string | null;
  verifiedAt: string;
  summary: string;
}

export interface ColabSupervisedVerifySummary {
  status: ColabSupervisedVerifyStatus;
  statusLabel: string;
  hasVerifiedEvidence: boolean;
  evidenceSatisfiedForExecution: boolean;
  manualBooleanBypassRejected: boolean;
  releasePendingLocked: boolean;
  activeVerification: ColabSupervisedVerifyProposalView | null;
  latestEvidence: ColabVerificationEvidenceView | null;
  normalExecutionUnlocked: boolean;
  nextAction: string;
  updatedAt: string;
}

export type ColabVerifyAction =
  | "status"
  | "propose"
  | "approve_and_run"
  | "reconcile_and_stop"
  | "cancel";

export interface ColabVerifyOperationResult {
  action: ColabVerifyAction;
  ok: boolean;
  summary: ColabSupervisedVerifySummary;
  verification?: ColabSupervisedVerifyProposalView | null;
  evidence?: ColabVerificationEvidenceView | null;
  executionUnlocked: boolean;
  message: string;
  errorCode?: string;
}

// ============================================================================
// R09 (#57): Colab Daily Runtime Launch, Recovery & Verified Release
// ============================================================================

export type ColabMemoryTier = "standard" | "high_mem";

export const COLAB_MEMORY_TIER_LABELS: Record<ColabMemoryTier, string> = {
  standard: "标准内存",
  high_mem: "高内存",
};

export type ColabDailyRuntimeStatus =
  | "creating"
  | "active"
  | "reconciling"
  | "due_for_release"
  | "stopping"
  | "released_verified"
  | "release_pending"
  | "failed_mismatch_stopped"
  | "not_created";

export const COLAB_DAILY_RUNTIME_STATUS_LABELS: Record<ColabDailyRuntimeStatus, string> = {
  creating: "正在创建",
  active: "运行中",
  reconciling: "正在核对会话",
  due_for_release: "已到期，待回收核实",
  stopping: "正在释放",
  released_verified: "已确认释放",
  release_pending: "待确认释放（可能仍在计费）",
  failed_mismatch_stopped: "规格或费率不符，已安全停止",
  not_created: "未创建实例",
};

export type ColabDailyRecoveryReason =
  | "timeout"
  | "host_exit"
  | "sleep_jump"
  | "disconnect"
  | "reopen"
  | "manual_reconcile";

export interface ColabDailyHardwareOption {
  hardware: ColabHardware;
  label: string;
  cliSupported: boolean;
  accountEligible: boolean;
  highMemSupported: boolean;
  standardCuRateUpperBound: number | null;
  highMemCuRateUpperBound: number | null;
  available: boolean;
  reason: string;
}

export interface ColabDailyLaunchPrecheckView {
  allowed: boolean;
  requiresScript: false;
  evidenceReady: boolean;
  manualBooleanBypassRejected: boolean;
  releasePendingLocked: boolean;
  accountAlias: string;
  hardware: ColabHardware;
  requestedMemoryTier: ColabMemoryTier;
  effectiveMemoryTier: ColabMemoryTier;
  highMemAutoDisabled: boolean;
  highMemNotice: string | null;
  durationMinutes: number;
  maxAllowedDurationMinutes: number;
  reclaimMarginMinutes: number;
  cuRateUpperBound: number | null;
  estimatedCuUpperBound: number | null;
  usageBeforeCu: number | null;
  allowedHardwareRange: ColabHardware[];
  serverSideHardTimeoutAvailable: false;
  unattendedLongTaskDisabled: true;
  unattendedDisabledReason: string;
  cliCommandPreview: string | null;
  blockReason: string | null;
  nextAction: string;
  hardwareOptions: ColabDailyHardwareOption[];
}

export interface ColabDailyRuntimeView {
  runtimeId: string;
  projectId: string;
  requestKey: string;
  sessionName: string;
  serverEndpoint: string | null;
  accountAlias: string;
  requestedHardware: ColabHardware;
  actualHardware: string | null;
  requestedMemoryTier: ColabMemoryTier;
  effectiveMemoryTier: ColabMemoryTier;
  ownership: "hub_owned";
  status: ColabDailyRuntimeStatus;
  statusLabel: string;
  durationMinutes: number;
  reclaimMarginMinutes: number;
  cuRateUpperBound: number;
  actualBurnRateCuPerHour: number | null;
  estimatedCuUpperBound: number;
  usageBeforeCu: number | null;
  usageAfterCu: number | null;
  hardwareMatched: boolean | null;
  rateWithinCap: boolean | null;
  ownershipVerified: boolean | null;
  releaseConfirmed: boolean;
  unattendedLongTaskDisabled: true;
  unattendedDisabledReason: string;
  recoveredFromReason: ColabDailyRecoveryReason | null;
  reconciledCount: number;
  newCommandCount: number;
  stopCommandCount: number;
  externalSessionsProtectedCount: number;
  startedAt: string;
  scheduledStopAt: string;
  remainingSeconds: number;
  releasedAt: string | null;
  lastError: string | null;
  nextAction: string;
  updatedAt: string;
}

export interface ColabDailyRuntimeSummary {
  evidenceReady: boolean;
  manualBooleanBypassRejected: boolean;
  releasePendingLocked: boolean;
  requiresScript: false;
  serverSideHardTimeoutAvailable: false;
  unattendedLongTaskDisabled: true;
  unattendedDisabledReason: string;
  reclaimMarginMinutes: number;
  maxAllowedDurationMinutes: number;
  allowedHardwareRange: ColabHardware[];
  hardwareOptions: ColabDailyHardwareOption[];
  activeRuntimes: ColabDailyRuntimeView[];
  recentRuntimes: ColabDailyRuntimeView[];
  pendingReleaseCount: number;
  nextAction: string;
  updatedAt: string;
}

export type ColabDailyRuntimeAction =
  | "status"
  | "precheck"
  | "launch"
  | "reconcile"
  | "release"
  | "tick_due";

export interface ColabDailyRuntimeOperationResult {
  action: ColabDailyRuntimeAction;
  ok: boolean;
  summary: ColabDailyRuntimeSummary;
  precheck?: ColabDailyLaunchPrecheckView | null;
  runtime?: ColabDailyRuntimeView | null;
  reconciledRuntimes?: ColabDailyRuntimeView[];
  releasedRuntimes?: ColabDailyRuntimeView[];
  requiresUnsavedAck?: boolean;
  duplicateNewPrevented?: boolean;
  message: string;
  errorCode?: string;
}

// R10 (#58): Real google-colab-cli 0.8.1 plain-text ls, safe roundtrip & independent Drive auth types
export type ColabRealMetadataStatus = "unknown" | "verified_local" | "verified_roundtrip";

export interface ColabRealRemoteFileEntry {
  path: string;
  name: string;
  isDir: boolean;
  sizeBytes: number | null;
  sizeStatus: "unknown";
  sha256: string | null;
  sha256Status: "unknown";
  isSymlink: boolean | null;
  symlinkStatus: "unknown";
  modifiedAt: string | null;
  mtimeStatus: "unknown";
  sensitiveBlocked: boolean;
  sensitiveReason: string | null;
  metadataHonestyNote: string;
}

export interface ColabRealLsListingResult {
  runtimeId: string;
  sessionName: string;
  accountAlias: string;
  remoteDir: string;
  cliCommand: "ls";
  outputFormat: "plain_text";
  entries: ColabRealRemoteFileEntry[];
  metadataHonestyNote: string;
  driveArchiveAuthorized: boolean;
  listedAt: string;
}

export type ColabRealRoundtripDirection = "upload" | "download" | "roundtrip" | "drive_archive";

export type ColabRealRoundtripStatus =
  | "verified"
  | "failed"
  | "interrupted"
  | "corrupted"
  | "blocked"
  | "drive_denied";

export const COLAB_REAL_ROUNDTRIP_STATUS_LABELS: Record<ColabRealRoundtripStatus, string> = {
  verified: "已校验完成",
  failed: "传输失败",
  interrupted: "中断已保护原文件",
  corrupted: "校验不通过已丢弃",
  blocked: "安全规则已拦截",
  drive_denied: "云盘归档未授权",
};

export type ColabRealIntegrityBasis =
  | "local_roundtrip_sha256"
  | "expected_sha256"
  | "size_only"
  | "unverified_remote_metadata"
  | "none";

export interface ColabRealTransferRecord {
  recordId: string;
  projectId: string;
  runtimeId: string;
  sessionName: string;
  accountAlias: string;
  direction: ColabRealRoundtripDirection;
  remotePath: string;
  localLabel: string;
  fileName: string;
  sizeBytes: number | null;
  expectedSha256: string | null;
  actualSha256: string | null;
  shortSha256: string;
  digestMatched: boolean;
  integrityBasis: ColabRealIntegrityBasis;
  status: ColabRealRoundtripStatus;
  statusLabel: string;
  conflictStrategy: "fail" | "rename";
  renamedOnConflict: boolean;
  partCleanedUp: boolean;
  existingFilePreserved: boolean;
  driveArchiveAuthorized: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  actor: "agent" | "panel";
  createdAt: string;
}

export interface ColabRealDriveAuthState {
  authorized: boolean;
  updatedAt: string | null;
  updatedBy: "panel" | "agent" | "default";
  note: string;
}

export interface ColabRealRuntimeOption {
  runtimeId: string;
  sessionName: string;
  hardware: string;
  status: string;
  source: "daily" | "standalone";
}

export interface ColabRealFileRoundtripSummary {
  cliCommandContract: string;
  metadataHonestyNote: string;
  driveAuth: ColabRealDriveAuthState;
  availableRuntimes: ColabRealRuntimeOption[];
  recentRecords: ColabRealTransferRecord[];
  localTransferAvailableWithoutDrive: true;
  nextAction: string;
  updatedAt: string;
}

export type ColabRealFileRoundtripAction =
  | "status"
  | "ls"
  | "upload"
  | "download"
  | "roundtrip"
  | "set_drive_auth"
  | "drive_archive";

export interface ColabRealFileRoundtripOperationResult {
  action: ColabRealFileRoundtripAction;
  ok: boolean;
  message: string;
  errorCode?: string;
  summary: ColabRealFileRoundtripSummary;
  listing?: ColabRealLsListingResult | null;
  record?: ColabRealTransferRecord | null;
  uploadRecord?: ColabRealTransferRecord | null;
  downloadRecord?: ColabRealTransferRecord | null;
  roundtripVerified?: boolean;
  localFilePath?: string | null;
  driveArchiveBlocked?: boolean;
  localTransferStillAvailable?: boolean;
}

// ============================================================================
// R11 (#59): Colab Approved Script (.py) & Notebook (.ipynb) Runner Types
// ============================================================================

export type ColabScriptKindR11 = "python_script" | "notebook_ipynb";

export const COLAB_SCRIPT_KIND_LABELS_R11: Record<ColabScriptKindR11, string> = {
  python_script: "Python 脚本 (.py)",
  notebook_ipynb: "Notebook (.ipynb)",
};

export type ColabScriptDispositionR11 = "release_after_run" | "keep_for_user";

export const COLAB_SCRIPT_DISPOSITION_LABELS_R11: Record<ColabScriptDispositionR11, string> = {
  release_after_run: "运行后安全释放",
  keep_for_user: "保留实例供继续使用",
};

export type ColabScriptRunStatusR11 =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "download_failed"
  | "blocked_precheck";

export const COLAB_SCRIPT_RUN_STATUS_LABELS_R11: Record<ColabScriptRunStatusR11, string> = {
  pending: "准备中",
  running: "运行中",
  succeeded: "已完成",
  failed: "执行失败",
  cancelled: "已停止",
  download_failed: "结果取回失败",
  blocked_precheck: "预检已拦截",
};

export type ColabScriptDispositionStatusR11 =
  | "not_started"
  | "released_verified"
  | "release_pending"
  | "kept_for_user"
  | "skipped_blocked"
  | "blocked_external";

export const COLAB_SCRIPT_DISPOSITION_STATUS_LABELS_R11: Record<
  ColabScriptDispositionStatusR11,
  string
> = {
  not_started: "待处置",
  released_verified: "已释放并核实",
  release_pending: "待确认释放",
  kept_for_user: "已按约定保留实例",
  skipped_blocked: "未开机或未进入处置",
  blocked_external: "已保护外部实例未触碰",
};

export const COLAB_SCRIPT_R11_ERROR_CODES = {
  SCRIPT_NOT_APPROVED: "SCRIPT_NOT_APPROVED",
  SCRIPT_HASH_MISMATCH: "SCRIPT_HASH_MISMATCH",
  INVALID_NOTEBOOK: "INVALID_NOTEBOOK",
  INPUT_PATH_FORBIDDEN: "INPUT_PATH_FORBIDDEN",
  OUTPUT_DIR_FORBIDDEN: "OUTPUT_DIR_FORBIDDEN",
  RUNTIME_NOT_VERIFIED: "RUNTIME_NOT_VERIFIED",
  RUNTIME_OWNERSHIP_FORBIDDEN: "RUNTIME_OWNERSHIP_FORBIDDEN",
  RUNTIME_DURATION_INSUFFICIENT: "RUNTIME_DURATION_INSUFFICIENT",
  RUNTIME_HARDWARE_MISMATCH: "RUNTIME_HARDWARE_MISMATCH",
  CLI_UNAVAILABLE: "CLI_UNAVAILABLE",
  EXECUTION_FAILED: "EXECUTION_FAILED",
  EXECUTION_CANCELLED: "EXECUTION_CANCELLED",
  DOWNLOAD_FAILED: "DOWNLOAD_FAILED",
  RELEASE_PENDING: "RELEASE_PENDING",
} as const;

export type ColabScriptR11ErrorCode =
  (typeof COLAB_SCRIPT_R11_ERROR_CODES)[keyof typeof COLAB_SCRIPT_R11_ERROR_CODES];

export interface ColabApprovedScriptEntryR11 {
  scriptId: string;
  projectId: string;
  label: string;
  kind: ColabScriptKindR11;
  kindLabel: string;
  fileName: string;
  sha256: string;
  shortSha256: string;
  cellCount: number | null;
  approvedAt: string;
  approvedBy: string;
  status: "approved" | "revoked";
}

export interface ColabScriptLogLineR11 {
  seq: number;
  timestamp: string;
  stream: "stdout" | "stderr" | "system";
  stepLabel: string | null;
  cellIndex: number | null;
  text: string;
}

export interface ColabScriptOutputArtifactR11 {
  fileName: string;
  remotePath: string;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  shortSha256: string;
  remoteSha256: string | null;
  digestMatched: boolean;
  mimeType: string;
  formatVerified: boolean;
  savedAt: string;
  note: string;
}

export interface ColabScriptRunViewR11 {
  runId: string;
  projectId: string;
  runtimeId: string;
  sessionName: string;
  endpoint: string | null;
  hardware: string;
  scriptId: string;
  scriptLabel: string;
  scriptKind: ColabScriptKindR11;
  scriptKindLabel: string;
  scriptSha256: string;
  scriptShortSha256: string;
  disposition: ColabScriptDispositionR11;
  dispositionLabel: string;
  status: ColabScriptRunStatusR11;
  statusLabel: string;
  dispositionStatus: ColabScriptDispositionStatusR11;
  dispositionStatusLabel: string;
  currentStep: string;
  progressPercent: number;
  totalCells: number | null;
  failedStep: string | null;
  failedCellIndex: number | null;
  errorExcerpt: string | null;
  logs: ColabScriptLogLineR11[];
  logCount: number;
  outputs: ColabScriptOutputArtifactR11[];
  uploadedInputCount: number;
  blockedExtraUploadCount: number;
  stopCommandCount: number;
  releaseVerified: boolean;
  externalSessionsProtectedCount: number;
  outputDirLabel: string;
  errorCode: string | null;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
  summary: string;
}

export interface ColabScriptNotebookSummaryR11 {
  approvedScripts: ColabApprovedScriptEntryR11[];
  recentRuns: ColabScriptRunViewR11[];
  activeRunId: string | null;
  pendingReleaseCount: number;
  nextAction: string;
  updatedAt: string;
}

export type ColabScriptR11Action =
  | "status"
  | "approve"
  | "revoke"
  | "run"
  | "stop"
  | "get_run"
  | "verify_release";

export interface ColabScriptR11OperationResult {
  action: ColabScriptR11Action;
  ok: boolean;
  summary: ColabScriptNotebookSummaryR11;
  approvedScript?: ColabApprovedScriptEntryR11 | null;
  run?: ColabScriptRunViewR11 | null;
  errorCode?: string;
  message: string;
}

// =============================================================================
// R12 (#60): Selective Colab runtime reuse handoff & supervised long-job recovery
// =============================================================================

export type ColabReuseOwnershipR12 = "hub_owned" | "external_user_owned";

export const COLAB_REUSE_OWNERSHIP_LABELS_R12: Record<ColabReuseOwnershipR12, string> = {
  hub_owned: "Hub 自建实例",
  external_user_owned: "用户外部实例",
};

export type ColabReuseReleasePolicyR12 =
  | "read_only_reuse"
  | "keep_for_user"
  | "release_after_run";

export const COLAB_REUSE_RELEASE_POLICY_LABELS_R12: Record<ColabReuseReleasePolicyR12, string> = {
  read_only_reuse: "只读复用（禁止释放）",
  keep_for_user: "保留实例供本人继续使用",
  release_after_run: "完成后释放（仅限自建且已授权）",
};

export type ColabReuseHealthStateR12 =
  | "healthy"
  | "released"
  | "destroyed"
  | "expired"
  | "reclaimed"
  | "unknown_zombie";

export const COLAB_REUSE_HEALTH_LABELS_R12: Record<ColabReuseHealthStateR12, string> = {
  healthy: "健康可复用",
  released: "已释放",
  destroyed: "已销毁",
  expired: "已过期",
  reclaimed: "已被回收",
  unknown_zombie: "状态异常（疑似失联）",
};

export type ColabLongJobStatusR12 =
  | "handed_off"
  | "running"
  | "suspended_sleep"
  | "paused_revoked"
  | "interrupted_disconnected"
  | "interrupted_no_checkpoint"
  | "runtime_lost"
  | "completed"
  | "stopped"
  | "failed";

export const COLAB_LONG_JOB_STATUS_LABELS_R12: Record<ColabLongJobStatusR12, string> = {
  handed_off: "已移交待启动",
  running: "运行监督中",
  suspended_sleep: "睡眠唤醒待核验",
  paused_revoked: "权限已撤销（已暂停）",
  interrupted_disconnected: "已断线可断点恢复",
  interrupted_no_checkpoint: "中断且无检查点",
  runtime_lost: "原实例已失活",
  completed: "已完成",
  stopped: "已主动停止",
  failed: "执行失败",
};

export type ColabReclaimWarningLevelR12 = "safe" | "caution" | "critical" | "expired";

export const COLAB_RECLAIM_WARNING_LABELS_R12: Record<ColabReclaimWarningLevelR12, string> = {
  safe: "回收余量充足",
  caution: "回收余量偏紧",
  critical: "接近回收告警",
  expired: "已超运行上限",
};

export type ColabLongJobDispositionStatusR12 =
  | "pending"
  | "kept_for_user"
  | "released_verified"
  | "release_pending"
  | "blocked_external"
  | "not_applicable";

export const COLAB_LONG_JOB_DISPOSITION_LABELS_R12: Record<
  ColabLongJobDispositionStatusR12,
  string
> = {
  pending: "待运行结束处置",
  kept_for_user: "已保留实例供本人使用",
  released_verified: "已停止并复查确认释放",
  release_pending: "待确认释放（可能仍计费）",
  blocked_external: "已保护外部实例未触碰",
  not_applicable: "未发生释放操作",
};

export type ColabLongJobRecoveryModeR12 =
  | "resume_from_checkpoint"
  | "no_checkpoint_recoverable_only_from_start"
  | "runtime_lost"
  | "revoked"
  | "completed";

export const COLAB_REUSE_R12_ERROR_CODES = {
  ACCOUNT_MISMATCH: "ACCOUNT_MISMATCH",
  RUNTIME_UNAVAILABLE: "RUNTIME_UNAVAILABLE",
  RUNTIME_NOT_REUSABLE: "RUNTIME_NOT_REUSABLE",
  PERMISSION_ESCALATION_DENIED: "PERMISSION_ESCALATION_DENIED",
  PERMISSION_REVOKED: "PERMISSION_REVOKED",
  NO_CHECKPOINT_CONFIRM_REQUIRED: "NO_CHECKPOINT_CONFIRM_REQUIRED",
  RUNTIME_LOST_AFTER_DISCONNECT: "RUNTIME_LOST_AFTER_DISCONNECT",
  JOB_NOT_FOUND: "JOB_NOT_FOUND",
  HANDOFF_NOT_FOUND: "HANDOFF_NOT_FOUND",
  RELEASE_PENDING: "RELEASE_PENDING",
  EXTERNAL_RELEASE_FORBIDDEN: "EXTERNAL_RELEASE_FORBIDDEN",
  NEW_RUNTIME_FORBIDDEN: "NEW_RUNTIME_FORBIDDEN",
  INVALID_STAGE_SPEC: "INVALID_STAGE_SPEC",
} as const;

export type ColabReuseR12ErrorCode =
  (typeof COLAB_REUSE_R12_ERROR_CODES)[keyof typeof COLAB_REUSE_R12_ERROR_CODES];

export interface ColabReuseHandoffViewR12 {
  handoffId: string;
  projectId: string;
  accountAlias: string;
  runtimeId: string;
  sessionName: string;
  endpoint: string | null;
  hardware: string;
  ownership: ColabReuseOwnershipR12;
  ownershipLabel: string;
  releasePolicy: ColabReuseReleasePolicyR12;
  releasePolicyLabel: string;
  selectedContentSummary: string;
  selectedPaths: string[];
  healthState: ColabReuseHealthStateR12;
  healthLabel: string;
  status: "active" | "revoked";
  createdAt: string;
  revokedAt: string | null;
  updatedAt: string;
}

export interface ColabLongJobStageSpecR12 {
  stageId: string;
  label: string;
  estimatedSeconds: number;
  producesCheckpoint: boolean;
}

export interface ColabLongJobCheckpointR12 {
  checkpointId: string;
  jobId: string;
  runtimeId: string;
  stageId: string;
  stageIndex: number;
  artifactName: string;
  artifactSha256: string;
  shortSha256: string;
  sizeBytes: number;
  savedAt: string;
  note: string;
}

export interface ColabLongJobViewR12 {
  jobId: string;
  handoffId: string;
  projectId: string;
  jobName: string;
  accountAlias: string;
  runtimeId: string;
  sessionName: string;
  endpoint: string | null;
  hardware: string;
  ownership: ColabReuseOwnershipR12;
  ownershipLabel: string;
  releasePolicy: ColabReuseReleasePolicyR12;
  releasePolicyLabel: string;
  status: ColabLongJobStatusR12;
  statusLabel: string;
  stages: ColabLongJobStageSpecR12[];
  completedStages: string[];
  currentStage: string | null;
  stageExecutionCounts: Record<string, number>;
  duplicateStageExecutions: number;
  progressPercent: number;
  lastHeartbeatAt: string | null;
  heartbeatLeaseSeconds: number;
  heartbeatSequence: number;
  heartbeatStale: boolean;
  latestCheckpoint: ColabLongJobCheckpointR12 | null;
  checkpoints: ColabLongJobCheckpointR12[];
  hasValidCheckpoint: boolean;
  recoveryMode: ColabLongJobRecoveryModeR12;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  maxDurationSeconds: number;
  elapsedSeconds: number;
  remainingSeconds: number;
  reclaimMarginSeconds: number;
  reclaimWarningLevel: ColabReclaimWarningLevelR12;
  reclaimWarningLabel: string;
  dispositionStatus: ColabLongJobDispositionStatusR12;
  dispositionStatusLabel: string;
  dispositionNotice: string;
  releaseEvidence: ColabReleaseEvidenceView | null;
  newRuntimeCalls: number;
  externalReleaseCalls: number;
  sleepDetected: boolean;
  restartRecovered: boolean;
  revocationBlocked: boolean;
  lastEventSummary: string;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface ColabLongJobSummaryR12 {
  handoffs: ColabReuseHandoffViewR12[];
  jobs: ColabLongJobViewR12[];
  activeJobId: string | null;
  pendingReleaseCount: number;
  newRuntimeCallsTotal: number;
  externalReleaseCallsTotal: number;
  nextAction: string;
  updatedAt: string;
}

export type ColabLongJobActionR12 =
  | "status"
  | "handoff"
  | "revoke_handoff"
  | "start"
  | "run_stage"
  | "heartbeat"
  | "simulate_sleep"
  | "simulate_disconnect"
  | "resume"
  | "stop"
  | "verify_release"
  | "get_job";

export interface ColabLongJobOperationResultR12 {
  action: ColabLongJobActionR12;
  ok: boolean;
  summary: ColabLongJobSummaryR12;
  handoff?: ColabReuseHandoffViewR12 | null;
  job?: ColabLongJobViewR12 | null;
  errorCode?: string;
  message: string;
  /** Structured JSON verification status; never rendered verbatim inside daily panel views. */
  liveVerificationStatus: "NOT_RUN";
}

export type ProjectResolution = "resolved" | "selection_required";

/**
 * Stable internal project ownership ID for AI Hub 0.2 Global Toolbox.
 * Defined in browser-safe types.ts so both Node server and panel bundle can import it.
 */
export const GLOBAL_TOOLBOX_PROJECT_ID = "proj_000000000000";
export const GLOBAL_TOOLBOX_ALIAS = "全局工具箱";

export function isGlobalToolboxId(projectId: string | null | undefined): boolean {
  return projectId === GLOBAL_TOOLBOX_PROJECT_ID;
}

export type ProjectScopeKind = "global" | "workspace" | "legacy_alias";

export const PROJECT_SCOPE_KIND_LABELS: Record<ProjectScopeKind, string> = {
  global: "全局工具箱",
  workspace: "工作区项目",
  legacy_alias: "别名项目",
};

export type HubScopeMode = "global" | "workspace_bound" | "legacy_project";

export interface DetectedWorkspaceCandidate {
  available: boolean;
  alias: string | null;
  fingerprint: string | null;
  trusted: boolean;
  boundToCurrentTask: false;
  note: string;
}

export type GlobalDraftStatus = "open" | "closed";

export interface GlobalDraftSummary {
  draftId: string;
  scopeId: string;
  sessionId: string;
  /** R01 (#49): Optional account alias scoping for account-isolated draft recovery. */
  accountAlias?: string;
  platform: PlatformId | "general";
  toolId: string;
  title: string;
  promptPreview: string;
  attachmentCount: number;
  sharedWithAgent: boolean;
  status: GlobalDraftStatus;
  createdAt: string;
  updatedAt: string;
}

export interface GlobalDraftDetail extends GlobalDraftSummary {
  promptText: string;
  params: Record<string, unknown>;
  attachments: string[];
}

export type HubTabId =
  | "overview"
  | "colab"
  | "flow"
  | "aistudio"
  | "tasks"
  | "settings";

export const HUB_MAIN_TAB_IDS = ["overview", "colab", "flow", "aistudio"] as const;

export type HubMainTabId = (typeof HUB_MAIN_TAB_IDS)[number];

export type PanelBridgeMode =
  | "interactive_panel"
  | "aux_pane_capable"
  | "mcp_ui_only"
  | "text_only";

export interface PanelBridgeStatus {
  handshakeUiCapable: boolean;
  handshakeAuxPaneCapable: boolean;
  liveConnected: boolean;
  lastAppToolCallAt: string | null;
  effectiveMode: PanelBridgeMode;
}

export interface SelectableProject {
  projectId: string;
  alias: string;
  updatedAt: string;
  scopeKind?: ProjectScopeKind;
}

export interface ActiveProjectSummary {
  projectId: string;
  alias: string;
  outputDirLabel: string;
  createdAt: string;
  updatedAt: string;
  scopeKind?: ProjectScopeKind;
}

export interface ProjectAuditEvent {
  id: number;
  eventType: string;
  summary: string;
  createdAt: string;
}

export type UiRenderMode = "aux_pane_capable" | "mcp_ui_only" | "text_only";

export interface HostDiagnostics {
  clientName: string;
  clientVersion: string;
  protocolVersion: string;
  supportsMcpUi: boolean;
  supportsAntigravityAuxPane: boolean;
  uiRenderMode: UiRenderMode;
  uiRenderNote: string;
}

export type PlanAction =
  | "colab:inspect"
  | "colab:run_script"
  // V10 (#30)
  | "colab:provision_runtime"
  | "flow:generate_image"
  | "flow:generate_video"
  | "aistudio:analyze";

export const PLAN_ACTION_LABELS: Record<PlanAction, string> = {
  "colab:inspect": "Colab 检查资源",
  "colab:run_script": "Colab 运行已核准脚本",
  // V10 (#30)
  "colab:provision_runtime": "Colab 独立启动运行时",
  "flow:generate_image": "Flow 生成图片",
  "flow:generate_video": "Flow 生成视频",
  "aistudio:analyze": "AI Studio 普通网页分析",
};

export type BudgetCycleType = "daily" | "monthly";

export type FlowCreditPool = "daily_flow_credits" | "monthly_flow_credits" | "ai_credits";

export const FLOW_CREDIT_POOL_LABELS: Record<FlowCreditPool, string> = {
  daily_flow_credits: "每日 Flow 积分",
  monthly_flow_credits: "月度 Flow 积分",
  ai_credits: "未授权 AI credits",
};

export type ColabHardware = "cpu" | "t4" | "l4" | "a100" | "v100" | "tpu" | "unknown";

export type AiStudioBillingStatus = "free_playground_verified" | "paid_key" | "unknown";

export interface PolicyBudgetSlot {
  platform: PlatformId;
  platformLabel: string;
  unitSummary: string;
  configured: boolean;
  limitDisplay: string;
  usedDisplay: string;
  reservedDisplay: string;
  availableDisplay: string;
}

export interface PolicyUnitBudgetView {
  platform: PlatformId;
  platformLabel: string;
  unitKey: string;
  unitLabel: string;
  scale: number;
  minorUnitLabel: string;
  configured: boolean;
  accountCycleLimitMinor: number | null;
  accountCycleLimitDisplay: string;
  projectLimitMinor: number | null;
  projectLimitDisplay: string;
  taskLimitMinor: number | null;
  taskLimitDisplay: string;
  safetyMarginMinor: number;
  safetyMarginDisplay: string;
  accountUsedMinor: number;
  accountUsedDisplay: string;
  accountReservedMinor: number;
  accountReservedDisplay: string;
  projectUsedMinor: number;
  projectUsedDisplay: string;
  projectReservedMinor: number;
  projectReservedDisplay: string;
  allocatableMinor: number;
  allocatableDisplay: string;
  poolNote?: string;
  // V06 (#26): per-cycle, bottleneck & cross-day unsettled reservation visibility
  cycleKey?: string;
  cycleType?: BudgetCycleType;
  accountCycleRemainingMinor?: number | null;
  accountCycleRemainingDisplay?: string;
  effectiveBottleneck?: BudgetBottleneckSource;
  effectiveBottleneckLabel?: string;
  crossDayUnsettledReservedMinor?: number;
  crossDayUnsettledWarning?: string;
}

// V06 (#26): Unified dual-entry budget bottleneck classification
export type BudgetBottleneckSource =
  | "account_cycle"
  | "workspace_project"
  | "single_task"
  | "safety_margin"
  | "platform_verified"
  | "unconfigured";

export const BUDGET_BOTTLENECK_LABELS: Record<BudgetBottleneckSource, string> = {
  account_cycle: "账号周期上限",
  workspace_project: "工作区/项目上限",
  single_task: "单任务上限",
  safety_margin: "安全余量",
  platform_verified: "平台实测可用",
  unconfigured: "未设定上限",
};

export interface SanitizedAllowedDir {
  dirId: string;
  label: string;
  pathFingerprint: string;
  createdAt: string;
}

export type ApprovedScriptStatus = "verified" | "changed" | "missing";

export interface SanitizedApprovedScript {
  scriptId: string;
  label: string;
  platform: PlatformId;
  sha256: string;
  status: ApprovedScriptStatus;
  statusNote: string;
  approvedAt: string;
}

export interface PolicyDiffItem {
  field: string;
  label: string;
  before: string;
  after: string;
  riskLevel: "widening" | "tightening";
}

export type PolicyProposalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "superseded"
  | "expired";

export interface PendingPolicyProposalView {
  proposalId: string;
  projectId: string;
  basePolicyVersion: number;
  challengeToken: string;
  diffHash: string;
  classification: "widening" | "tightening";
  reason: string;
  createdBy: "agent" | "panel";
  status: PolicyProposalStatus;
  diffs: PolicyDiffItem[];
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  // V06 (#26): scope, effective cycle & current in-flight reservation context
  scopeLabel?: string;
  cycleKey?: string;
  cycleType?: BudgetCycleType;
  inFlightReservedSummary?: string;
}

export interface PolicyChangeHistoryEntry {
  id: number;
  policyVersion: number;
  changeKind: "proposal_approved" | "proposal_rejected" | "tightened" | "revoked";
  actor: "human_panel" | "agent" | "panel";
  proposalId: string | null;
  summary: string;
  diffs: PolicyDiffItem[];
  createdAt: string;
}

export interface PlanBlocker {
  code: HubErrorCode;
  stepId?: string;
  message: string;
  nextAction: string;
}

export interface PlanStepCostEstimate {
  platform: PlatformId;
  unitKey: string;
  unitLabel: string;
  scale: number;
  minorUnits: number | null;
  displayValue: string;
  source: "quote_verified" | "caller_upper_bound" | "unknown";
  formula: string;
}

export interface PlanStepInputCheck {
  label: string;
  allowed: boolean;
  reason: string;
}

export interface PlanStepScriptCheck {
  scriptId: string;
  label: string;
  status: ApprovedScriptStatus | "unapproved";
  expectedSha256?: string;
  actualSha256?: string;
  reason: string;
}

export type ExecutionChannelKind =
  | "simulated"
  | "readonly"
  | "draft_only"
  | "web_handoff"
  | "real_exec";

export const EXECUTION_CHANNEL_KIND_LABELS: Record<ExecutionChannelKind, string> = {
  simulated: "模拟演示",
  readonly: "只读检查",
  draft_only: "仅本地草稿",
  web_handoff: "网页人工接手",
  real_exec: "真实执行",
};

export type PlanExecutionOverallMode =
  | "simulated_only"
  | "readonly_only"
  | "draft_only"
  | "web_handoff"
  | "real_exec"
  | "mixed"
  | "blocked";

export const PLAN_EXECUTION_OVERALL_MODE_LABELS: Record<PlanExecutionOverallMode, string> = {
  simulated_only: "纯模拟演示",
  readonly_only: "纯只读检查",
  draft_only: "仅本地草稿",
  web_handoff: "网页人工接手",
  real_exec: "真实执行",
  mixed: "混合渠道",
  blocked: "渠道阻塞",
};

export type JobExecutionMode = "simulated" | "real" | "mixed" | "handoff";

export const JOB_EXECUTION_MODE_LABELS: Record<JobExecutionMode, string> = {
  simulated: "模拟演示",
  real: "真实执行",
  mixed: "混合渠道",
  handoff: "网页人工接手",
};

export interface StepExecutionChannelInfo {
  stepId: string;
  platform: PlatformId;
  action: PlanAction;
  channelKind: ExecutionChannelKind;
  channelLabel: string;
  driverId: string;
  possibleCharge: boolean;
  chargeSummary: string;
  channelVerified: boolean;
  identityVerified: boolean;
  billingVerified: boolean;
  blockingCode?: HubErrorCode;
  blockingReason?: string;
  checkedAt: string;
}

export interface PlanExecutionTruthSummary {
  overallMode: PlanExecutionOverallMode;
  overallLabel: string;
  mayIncurRealCharge: boolean;
  realExecStepCount: number;
  handoffStepCount: number;
  simulatedStepCount: number;
  readonlyStepCount: number;
  draftOnlyStepCount: number;
  blockedStepCount: number;
  stepChannels: Record<string, StepExecutionChannelInfo>;
  warnings: string[];
}

export interface PlanStepPreview {
  stepId: string;
  title: string;
  platform: PlatformId;
  action: PlanAction;
  actionLabel: string;
  dependsOn: string[];
  estimatedCosts: PlanStepCostEstimate[];
  inputChecks: PlanStepInputCheck[];
  scriptCheck?: PlanStepScriptCheck;
  executionChannelInfo?: StepExecutionChannelInfo;
  blockers: PlanBlocker[];
}

export interface PlanUnitBudgetCheck {
  platform: PlatformId;
  platformLabel: string;
  unitKey: string;
  unitLabel: string;
  scale: number;
  estimatedUpperBoundMinor: number | null;
  estimatedUpperBoundDisplay: string;
  unknownCost: boolean;
  accountCycleRemainingMinor: number | null;
  projectRemainingMinor: number | null;
  taskLimitMinor: number | null;
  platformVerifiedAvailableMinor: number | null;
  safetyMarginMinor: number;
  effectiveAllocatableMinor: number;
  effectiveAllocatableDisplay: string;
  withinBudget: boolean;
  shortfallMinor: number;
  shortfallDisplay: string;
  // V06 (#26): bottleneck attribution & actionable shortfall hints
  effectiveBottleneck?: BudgetBottleneckSource;
  effectiveBottleneckLabel?: string;
  shortfallHintDisplay?: string;
  shortfallSuggestions?: string[];
  crossDayUnsettledReservedMinor?: number;
}

export interface ZeroSpendAudit {
  jobCreated: false;
  reservedDelta: 0;
  externalGenerateCalls: 0;
  externalUploadCalls: 0;
  externalRuntimeCreateCalls: 0;
  uploads?: 0;
  reservations?: 0;
  realSubmissions?: 0;
  jobsCreated?: 0;
  externalCalls?: 0;
}

export interface PlanPreviewResult {
  planId: string;
  projectId: string;
  projectAlias: string;
  policyVersion: number;
  goal: string;
  outputDir: string;
  createdAt: string;
  canDispatch: boolean;
  topologicalOrder: string[];
  edges: Array<{ from: string; to: string }>;
  steps: PlanStepPreview[];
  costSummaryByUnit: PlanUnitBudgetCheck[];
  unknownItems: string[];
  stopConditions: string[];
  blockers: PlanBlocker[];
  zeroSpendAudit: ZeroSpendAudit;
  executionTruth?: PlanExecutionTruthSummary;
  workflowSummary?: ThreePlatformWorkflowPreviewSummary;
  // V05 (#25)
  taskWorkspaceBinding?: TaskWorkspaceBindingView | null;
  // R05 (#53) Quote-only barrier & workspace binding fingerprint
  quoteOnly?: boolean;
  awaitingSetup?: boolean;
  setupCompletedAt?: string | null;
  workspaceFingerprint?: string | null;
}

// R05 (#53): Once / standing authorization grants & pre-submit re-check codes
export type GrantMode = "once" | "standing";

export type GrantStatus =
  | "pending_confirmation"
  | "active"
  | "exhausted"
  | "revoked"
  | "expired"
  | "rejected";

export type GrantBlockReasonCode =
  | "ACCOUNT_MISMATCH"
  | "WORKSPACE_MISMATCH"
  | "GRANT_EXPIRED"
  | "GRANT_EXHAUSTED"
  | "GRANT_REVOKED"
  | "QUOTE_INCREASED"
  | "CHANNEL_CHANGED"
  | "FILE_SCOPE_VIOLATION"
  | "PAID_CHANNEL_FORBIDDEN"
  | "GRANT_NOT_ACTIVE"
  | "GRANT_NOT_FOUND"
  | "QUOTE_ONLY_PLAN_LOCKED"
  | "GRANT_ACTION_DENIED";

export interface AuthorizationGrantView {
  grantId: string;
  projectId: string;
  grantMode: GrantMode;
  grantModeLabel: string;
  status: GrantStatus;
  statusLabel: string;
  accountAlias: string;
  workspaceFingerprint: string | null;
  platform: PlatformId;
  allowedActions: PlanAction[];
  allowedChannels: string[];
  allowedFileLabels: string[];
  allowedFileCount: number;
  maxUses: number;
  usedCount: number;
  remainingUses: number;
  maxDurationMinutes: number | null;
  usedDurationMinutes: number;
  maxSingleCostMinor: number;
  maxCumulativeCostMinor: number;
  usedCostMinor: number;
  remainingCostMinor: number;
  costUnitKey: string;
  costScale: number;
  costUnitLabel: string;
  quotedBaselineMinor: number | null;
  boundPlanId: string | null;
  expiresAt: string;
  createdBy: "agent" | "panel";
  confirmedBy: "human_panel" | null;
  challengeToken: string;
  reason: string;
  revokedReason: string | null;
  createdAt: string;
  updatedAt: string;
  confirmedAt: string | null;
  revokedAt: string | null;
}

export interface AuthorizationGrantSummary {
  totalGrants: number;
  activeCount: number;
  pendingCount: number;
  exhaustedCount: number;
  revokedCount: number;
  expiredCount: number;
  grants: AuthorizationGrantView[];
  paidChannelAutoFallbackBlocked: true;
  handoffEscalationBlocked: true;
  grantsNewSpendAuth: 0;
  notice: string;
}

export interface PolicyOverviewSummary {
  policyVersion: number;
  budgetConfigured: boolean;
  autonomousModeLabel: string;
  extraBillingDisabled: boolean;
  paidApiFallbackBlocked: boolean;
  unauthorizedAiCreditsBlocked: boolean;
  notice: string;
  slots: PolicyBudgetSlot[];
  accountAlias: string | null;
  timeZone: string;
  cycleType: BudgetCycleType;
  cycleKey: string;
  outputDirScope: string;
  allowedPlatforms: PlatformId[];
  allowedActions: PlanAction[];
  colabMaxConcurrentRuntimes: number | null;
  colabAllowMixedBalancePool: boolean;
  colabAllowedHardware?: ColabHardware[];
  colabWindowsExecutionVerified?: boolean;
  colabMinReclaimMarginMinutes?: number;
  flowAllowedCreditPools: Array<"daily_flow_credits" | "monthly_flow_credits">;
  revoked: boolean;
  budgets: PolicyUnitBudgetView[];
  allowedInputDirs: SanitizedAllowedDir[];
  approvedScripts: SanitizedApprovedScript[];
  pendingProposals: PendingPolicyProposalView[];
  changeHistory: PolicyChangeHistoryEntry[];
  recentPlans: PlanPreviewResult[];
  // R05 (#53)
  grantSummary?: AuthorizationGrantSummary;
}

export type JobStatus =
  | "queued"
  | "running"
  | "completed"
  | "blocked"
  | "failed"
  | "paused"
  | "cancelled"
  | "reconciling"
  | "waiting_handoff";

export const JOB_STATUS_LABELS: Record<JobStatus, string> = {
  queued: "已排队",
  running: "执行中",
  completed: "已完成",
  blocked: "已拦截",
  failed: "执行失败",
  paused: "已暂停",
  cancelled: "已取消",
  reconciling: "待对账",
  waiting_handoff: "等待网页接手",
};

export type JobStepStatus =
  | "queued"
  | "reserved"
  | "submitting"
  | "running"
  | "verifying"
  | "completed"
  | "blocked"
  | "failed"
  | "skipped_upstream"
  | "paused"
  | "cancelled"
  | "reconciling"
  | "waiting_handoff";

export const JOB_STEP_STATUS_LABELS: Record<JobStepStatus, string> = {
  queued: "待派发",
  reserved: "已预留",
  submitting: "提交中",
  running: "运行中",
  verifying: "核验中",
  completed: "已完成",
  blocked: "派发前拦截",
  failed: "失败",
  skipped_upstream: "上游未通过已跳过",
  paused: "已暂停",
  cancelled: "已取消",
  reconciling: "待对账",
  waiting_handoff: "等待网页接手",
};

export type StepAttemptStatus =
  | "reserved"
  | "pre_submission_blocked"
  | "submitting"
  | "running"
  | "waiting_handoff"
  | "succeeded"
  | "failed_before_submit"
  | "failed_after_submit"
  | "unknown_submission";

export type ExecutionOrigin = "automated" | "manual_handoff";

export const EXECUTION_ORIGIN_LABELS: Record<ExecutionOrigin, string> = {
  automated: "自动执行",
  manual_handoff: "人工网页接手导入",
};

export type AiStudioVerificationSource =
  | "playground_auto_verified"
  | "playground_auto_reconciled"
  | "manual_handoff";

export const AI_STUDIO_VERIFICATION_SOURCE_LABELS: Record<AiStudioVerificationSource, string> = {
  playground_auto_verified: "Playground 自动回读校验",
  playground_auto_reconciled: "Playground 失联对账找回",
  manual_handoff: "人工网页接手导入",
};

export type AiStudioStepPermitStatus =
  | "issued"
  | "pre_upload_verified"
  | "pre_submit_verified"
  | "submitting"
  | "completed_verified"
  | "reconciling"
  | "fallback_handoff"
  | "revoked"
  | "expired";

export const AI_STUDIO_PERMIT_STATUS_LABELS: Record<AiStudioStepPermitStatus, string> = {
  issued: "已签发一次性许可",
  pre_upload_verified: "上传前复查通过",
  pre_submit_verified: "提交前复查通过",
  submitting: "已锁防重并提交中",
  completed_verified: "自动回读校验完成",
  reconciling: "已提交失联待对账",
  fallback_handoff: "提交前中止并转人工交接",
  revoked: "许可已作废",
  expired: "许可已过期",
};

export type SubmissionState = "not_submitted" | "submitted" | "unknown";

export type BudgetLedgerEntryType = "reserve" | "release" | "settle";

export type BudgetLedgerBasis =
  | "upper_bound_reserve"
  | "pre_submission_release"
  | "actual_simulated"
  | "actual_verified"
  | "estimated_conservative_settle"
  | "manual_handoff_local_counter"
  | "playground_auto_local_counter"
  | "excess_release_on_settle"
  | "conservative_hold";

export type SettlementSource =
  | "platform_verified"
  | "estimated"
  | "local_counter"
  | "not_settled"
  | "unknown";

export const SETTLEMENT_SOURCE_LABELS: Record<SettlementSource, string> = {
  platform_verified: "平台实测凭证",
  estimated: "保守估计（无精确账单）",
  local_counter: "本机计数",
  not_settled: "未结算（未提交/已退回）",
  unknown: "待核实（预留冻结）",
};

export type ReconcileOutcome =
  | "found_succeeded"
  | "found_running"
  | "confirmed_not_submitted"
  | "still_unknown"
  | "artifact_recovered";

export type ArtifactDownloadStatus = "pending" | "failed" | "corrupted" | "verified";

export interface ReconcileAuditLogView {
  logId: string;
  jobId: string;
  stepId: string | null;
  attemptId: string | null;
  action: "startup_reconcile" | "manual_reconcile" | "retry_unsubmitted" | "redownload_artifact";
  outcome: string;
  resubmitCount: number;
  regenerateCount: number;
  settlementSource: SettlementSource | null;
  note: string;
  createdAt: string;
}

export interface JobReconcileSummary {
  hasPendingReconcile: boolean;
  hasArtifactRecoveryPending: boolean;
  hasSafeRetryableStep: boolean;
  reconcileAttempts: number;
  resubmitCount: number;
  regenerateCount: number;
  settlementSources: SettlementSource[];
  externalBalanceNotes: string[];
  lastReconciledAt: string | null;
  recentLogs: ReconcileAuditLogView[];
}

export interface StepUnitCostView {
  platform: PlatformId;
  unitKey: string;
  unitLabel: string;
  scale: number;
  minorUnits: number | null;
  displayValue: string;
  basis?: string;
  settlementSource?: SettlementSource;
}

export interface StepAttemptView {
  attemptId: string;
  attemptNo: number;
  status: StepAttemptStatus;
  submissionState: SubmissionState;
  remoteRef: string | null;
  quotedCosts: StepUnitCostView[];
  actualCosts: StepUnitCostView[];
  errorCode: HubErrorCode | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
  idempotencyToken?: string;
  requestFingerprint?: string;
  expectedRemoteRef?: string | null;
  submittedAt?: string | null;
  settlementSource?: SettlementSource;
  settlementSourceLabel?: string;
  reconcileOutcome?: ReconcileOutcome | null;
  reconcileNote?: string | null;
  lastReconciledAt?: string | null;
  reconcileCount?: number;
  officialVerifyUrl?: string;
  reserveCycleKey?: string;
  externalBalanceNote?: string | null;
  executionOrigin?: ExecutionOrigin;
  executionOriginLabel?: string;
  verificationSource?: AiStudioVerificationSource;
  verificationSourceLabel?: string;
  countSource?: MetricSource;
  countSourceLabel?: string;
  completedAt?: string | null;
}

export interface BudgetLedgerEntryView {
  entryId: string;
  jobId: string;
  stepId: string;
  attemptId: string;
  accountAlias: string;
  platform: PlatformId;
  unitKey: string;
  unitLabel: string;
  scale: number;
  cycleKey: string;
  entryType: BudgetLedgerEntryType;
  amountMinor: number;
  amountDisplay: string;
  reservedDeltaMinor: number;
  usedDeltaMinor: number;
  basis: BudgetLedgerBasis;
  note: string;
  createdAt: string;
}

export type JobArtifactKind =
  | "analysis_report"
  | "image"
  | "video"
  | "training_report"
  | "checkpoint"
  | "manifest";

export interface JobArtifactView {
  artifactId: string;
  jobId: string;
  stepId: string;
  projectId: string;
  platform: PlatformId;
  kind: JobArtifactKind;
  title: string;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  verificationStatus: "verified" | "simulated_verified" | "failed";
  verificationNote: string;
  remoteRef: string | null;
  isSimulated: boolean;
  createdAt: string;
  remoteArtifactRef?: string | null;
  downloadStatus?: ArtifactDownloadStatus;
  redownloadCount?: number;
  lastDownloadError?: string | null;
  width?: number | null;
  height?: number | null;
  duplicateDetected?: boolean;
  containerFormat?: "mp4" | "webm" | "unknown" | null;
  durationSeconds?: number | null;
  resolution?: string | null;
  executionOrigin?: ExecutionOrigin;
  executionOriginLabel?: string;
  verificationSource?: AiStudioVerificationSource;
  verificationSourceLabel?: string;
  countSource?: MetricSource;
  countSourceLabel?: string;
  completedAt?: string | null;
}

export type FlowImageItemStatus =
  | "waiting_upstream"
  | "queued"
  | "generating"
  | "completed"
  | "reconciling"
  | "redownload_needed"
  | "duplicate_alert"
  | "blocked"
  | "failed";

export const FLOW_IMAGE_ITEM_STATUS_LABELS: Record<FlowImageItemStatus, string> = {
  waiting_upstream: "等待前序",
  queued: "待派发",
  generating: "生成中",
  completed: "已完成",
  reconciling: "待对账",
  redownload_needed: "待补下载",
  duplicate_alert: "重复文件告警",
  blocked: "已拦截",
  failed: "失败",
};

export type FlowImageChargeBasis =
  | "actual_verified"
  | "zero_credit_counted"
  | "estimated_conservative"
  | "unsettled_unknown"
  | "not_charged";

export const FLOW_IMAGE_CHARGE_BASIS_LABELS: Record<FlowImageChargeBasis, string> = {
  actual_verified: "平台实测积分",
  zero_credit_counted: "0 积分（计图片张数）",
  estimated_conservative: "保守估计（无精确账单）",
  unsettled_unknown: "待核对（预留冻结）",
  not_charged: "未扣费",
};

export interface FlowImageItemView {
  itemId: string;
  jobId: string;
  stepId: string;
  projectId: string;
  itemIndex: number;
  totalItems: number;
  modelId: string;
  aspectRatio: string;
  expectedWidth: number | null;
  expectedHeight: number | null;
  referenceImageLabels: string[];
  creditPool: string | null;
  creditCapPassed: number | null;
  quotedCredits: number | null;
  actualCredits: number | null;
  imageCountCharged: number;
  chargeBasis: FlowImageChargeBasis;
  chargeBasisLabel: string;
  chargeEvidence: string;
  remoteId: string | null;
  remoteArtifactRef: string | null;
  relativePath: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  shortSha256: string | null;
  width: number | null;
  height: number | null;
  dimensionsDisplay: string;
  decodable: boolean | null;
  dimensionsOk: boolean | null;
  digestOk: boolean | null;
  duplicateDetected: boolean;
  duplicateOfStepId: string | null;
  inspectionSummary: string | null;
  status: FlowImageItemStatus;
  statusLabel: string;
  blockedCode: HubErrorCode | null;
  blockedReason: string | null;
  redownloadCount: number;
  resubmitCount: number;
  batchRerunBlockedCount: number;
  officialVerifyUrl: string;
  updatedAt: string;
}

export type FlowVideoItemStatus =
  | "waiting_upstream"
  | "queued"
  | "remote_queued"
  | "rendering"
  | "completed"
  | "reconciling"
  | "redownload_needed"
  | "blocked"
  | "failed"
  | "cancelled_unverified"
  | "cancelled_not_charged";

export const FLOW_VIDEO_ITEM_STATUS_LABELS: Record<FlowVideoItemStatus, string> = {
  waiting_upstream: "等待前序",
  queued: "待派发",
  remote_queued: "远端排队等待",
  rendering: "远端渲染中",
  completed: "已完成",
  reconciling: "待对账",
  redownload_needed: "待补下载",
  blocked: "已拦截",
  failed: "远端渲染失败",
  cancelled_unverified: "已取消（待核实扣费）",
  cancelled_not_charged: "已取消（证实未扣费）",
};

export type FlowVideoChargeBasis =
  | "actual_verified"
  | "estimated_conservative"
  | "unsettled_unknown"
  | "not_charged";

export const FLOW_VIDEO_CHARGE_BASIS_LABELS: Record<FlowVideoChargeBasis, string> = {
  actual_verified: "平台实测积分",
  estimated_conservative: "保守估计（无精确账单）",
  unsettled_unknown: "待核对（预留冻结）",
  not_charged: "未扣费",
};

export type FlowVideoRemoteStage =
  | "not_submitted"
  | "queued"
  | "generating"
  | "rendering"
  | "ready"
  | "failed"
  | "cancelled_not_charged"
  | "unknown";

export const FLOW_VIDEO_REMOTE_STAGE_LABELS: Record<FlowVideoRemoteStage, string> = {
  not_submitted: "尚未提交",
  queued: "远端排队等待",
  generating: "远端生成中",
  rendering: "远端渲染中",
  ready: "远端已就绪",
  failed: "远端渲染失败",
  cancelled_not_charged: "远端证实未扣费取消",
  unknown: "远端状态未明（预留冻结）",
};

export interface FlowVideoItemView {
  itemId: string;
  jobId: string;
  stepId: string;
  projectId: string;
  itemIndex: number;
  totalItems: number;
  modelId: string;
  durationSeconds: number;
  resolution: string;
  aspectRatio: string;
  referenceImageLabels: string[];
  quoteSignature: string;
  creditPool: string | null;
  creditCapPassed: number | null;
  quotedCredits: number | null;
  actualCredits: number | null;
  videoCountCharged: number;
  chargeBasis: FlowVideoChargeBasis;
  chargeBasisLabel: string;
  chargeEvidence: string;
  remoteId: string | null;
  remoteArtifactRef: string | null;
  remoteStage: FlowVideoRemoteStage;
  remoteStageLabel: string;
  remoteProgressPercent: number | null;
  inFlightRiskNote: string;
  pollCount: number;
  relativePath: string | null;
  containerFormat: "mp4" | "webm" | "unknown" | null;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  shortSha256: string | null;
  openable: boolean | null;
  lengthOk: boolean | null;
  digestOk: boolean | null;
  containerSummary: string | null;
  status: FlowVideoItemStatus;
  statusLabel: string;
  blockedCode: HubErrorCode | null;
  blockedReason: string | null;
  redownloadCount: number;
  reconcileCount: number;
  officialVerifyUrl: string;
  updatedAt: string;
  // V15 (#35): Spec-bound video input mode & preserved remote ref metadata
  videoInputMode?: "text_to_video" | "image_to_video" | "first_last_frame" | "reference_assets";
  videoInputModeLabel?: string;
  specKey?: string;
  quoteExpiresAt?: string | null;
  remoteRefPreserved?: boolean;
}

export interface JobStepView {
  stepId: string;
  stepOrder: number;
  title: string;
  platform: PlatformId;
  action: PlanAction;
  actionLabel: string;
  dependsOn: string[];
  status: JobStepStatus;
  statusLabel: string;
  attemptCount: number;
  plannedCosts: StepUnitCostView[];
  latestQuotedCosts: StepUnitCostView[];
  actualCosts: StepUnitCostView[];
  remoteRef: string | null;
  blockedCode: HubErrorCode | null;
  blockedReason: string | null;
  nextAction: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  attempts: StepAttemptView[];
  settlementSource?: SettlementSource;
  settlementSourceLabel?: string;
  officialVerifyUrl?: string;
  canSafeRetry?: boolean;
  needsArtifactRedownload?: boolean;
  reconcileNote?: string | null;
  externalBalanceNote?: string | null;
  colabShortJob?: ColabShortJobStepSummary;
  colabLongJob?: ColabLongJobMonitorView;
  executionOrigin?: ExecutionOrigin;
  executionOriginLabel?: string;
  verificationSource?: AiStudioVerificationSource;
  verificationSourceLabel?: string;
  countSource?: MetricSource;
  countSourceLabel?: string;
  completedAt?: string | null;
  handoff?: AiStudioHandoffStepView | null;
  autoPermit?: AiStudioStepPermitView | null;
  executionChannelInfo?: StepExecutionChannelInfo;
  // R06 (#54): Durable pre-submit lifecycle & recovery invariants
  submissionPhase?: SubmissionPhase;
  submissionPhaseLabel?: string;
  resourceState?: SubmissionResourceState;
  resourceStateLabel?: string;
  cancelDoesNotImplyRefund?: boolean;
  fetchOnlyZeroRegeneration?: boolean;
}

export interface JobSafetyAudit {
  executionMode: JobExecutionMode;
  externalRealCalls: number;
  paidApiFallbacks: number;
  autoTopups: number;
  unauthorizedPoolCharges: number;
}

export type JobLogLevel = "info" | "warn" | "error";

export type JobLogCategory = "lifecycle" | "step" | "control" | "runtime" | "supervision" | "handoff";

export interface JobLogEntryView {
  id: number;
  jobId: string;
  stepId: string | null;
  level: JobLogLevel;
  category: JobLogCategory;
  message: string;
  createdAt: string;
}

export type JobRuntimeStatus =
  | "running"
  | "stopping"
  | "stopped_scheduled"
  | "stopped_early"
  | "release_pending";

export const JOB_RUNTIME_STATUS_LABELS: Record<JobRuntimeStatus, string> = {
  running: "运行中",
  stopping: "停止中",
  stopped_scheduled: "已按计划自动回收",
  stopped_early: "已手动提前停止",
  release_pending: "待释放核实",
};

export interface JobRuntimeView {
  runtimeId: string;
  jobId: string;
  stepId: string;
  attemptId: string;
  platform: PlatformId;
  sessionName: string;
  hardware: string;
  ownership: RuntimeOwnership;
  ownershipLabel: string;
  ownershipReason: string;
  status: JobRuntimeStatus;
  statusLabel: string;
  controlVersion: number;
  canManualEarlyStop: boolean;
  unsavedFiles: string[];
  checkpointNote: string;
  scheduledStopAt: string | null;
  stoppedAt: string | null;
  stopReason: string | null;
  stopConfirmed: boolean;
  endpoint?: string | null;
  releaseEvidence?: ColabReleaseEvidenceView | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectDispatchControlView {
  projectId: string | null;
  controlVersion: number;
  dispatchPaused: boolean;
  pauseReason: string | null;
  pausedBy: string | null;
  pausedAt: string | null;
  resumedAt: string | null;
  updatedAt: string | null;
}

export interface SupervisionStatusSummary {
  reliableSupervisionAvailable: boolean;
  supervisionReason: string;
  hostExiting: boolean;
  longTaskDurationThresholdMinutes: number;
}

export const HUB_CONTROL_ACTIONS = [
  "pause_project",
  "resume_project",
  "pause_job",
  "resume_job",
  "cancel_job",
  "early_stop_runtime",
  // V10 (#30): Explicitly re-query backend `sessions` to verify runtime release
  "verify_release",
  // V12 (#32): Distinct runtime control verbs separated from early_stop_runtime
  "interrupt_job",
  "restart_kernel",
  // Reserved for T08 (#9) reconciliation & recovery integration
  "reconcile",
  "retry_unsubmitted",
  "redownload_artifact",
] as const;

export type HubControlAction = (typeof HUB_CONTROL_ACTIONS)[number];

export interface EarlyStopConfirmationDetails {
  runtimeId: string;
  jobId: string;
  stepId: string;
  sessionName: string;
  hardware: string;
  ownership: RuntimeOwnership;
  unsavedFiles: string[];
  checkpointNote: string;
  estimatedImpact: string;
  confirmationPrompt: string;
}

export interface InFlightControlNotice {
  hasInFlightSteps: boolean;
  inFlightStepIds: string[];
  possibleCharge: boolean;
  nonCancellableStepIds: string[];
  unconfirmedCancelStepIds: string[];
  warningMessage: string;
}

// V07 (#27) Global Task Center & dual-entry control types
export type JobTriggerSource = "manual" | "agent";

export const JOB_TRIGGER_SOURCE_LABELS: Record<JobTriggerSource, string> = {
  manual: "手动",
  agent: "Agent",
};

export const HUB_SCOPE_MODE_LABELS: Record<HubScopeMode, string> = {
  global: "全局",
  workspace_bound: "工作区",
  legacy_project: "旧项目",
};

export type TaskListState = "empty" | "loaded" | "no_matches" | "error";

export interface JobUsageSummaryItem {
  platform: PlatformId;
  unitKey: string;
  unitLabel: string;
  reservedMinor: number;
  releasedMinor: number;
  settledMinor: number;
  outstandingMinor: number;
  reservedDisplay: string;
  releasedDisplay: string;
  settledDisplay: string;
  outstandingDisplay: string;
  scale: number;
  basis: string;
}

export interface JobDetailView {
  jobId: string;
  projectId: string;
  projectAlias: string;
  planId: string;
  requestKey: string;
  accountAlias: string;
  submittedPolicyVersion: number;
  effectivePolicyVersion: number;
  controlVersion: number;
  goal: string;
  outputDir: string;
  status: JobStatus;
  statusLabel: string;
  pauseRequested: boolean;
  pauseSource: "job" | "project" | "host_exiting" | null;
  pauseReason: string | null;
  cancelRequested: boolean;
  cancelReason: string | null;
  unattendedLongTask: boolean;
  inFlightStepCount: number;
  inFlightWarning: string | null;
  blockedCode: HubErrorCode | null;
  blockedReason: string | null;
  blockedStepId: string | null;
  nextAction: string | null;
  totalSteps: number;
  completedSteps: number;
  blockedSteps: number;
  failedSteps: number;
  safetyAudit: JobSafetyAudit;
  // V06 (#26): explicit one-shot manual run flag (never widens Agent authorization)
  manualSingleRun?: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  steps: JobStepView[];
  logs: JobLogEntryView[];
  runtimes: JobRuntimeView[];
  ledgerEntries: BudgetLedgerEntryView[];
  artifacts: JobArtifactView[];
  officialVerifyUrls?: Array<{ platform: PlatformId; url: string }>;
  reconcileSummary?: JobReconcileSummary;
  flowImageItems?: FlowImageItemView[];
  flowVideoItems?: FlowVideoItemView[];
  waitingHandoffSteps?: AiStudioHandoffStepView[];
  workflowContext?: WorkflowStageContextView | null;
  deliveryManifest?: WorkflowDeliveryManifest | null;
  executionTruth?: PlanExecutionTruthSummary;
  // V17 (#37): Unified Flow disconnected item reconciliation & redownload-only recovery summary
  flowRecoverySummary?: FlowRecoverySummary;
  // V07 (#27)
  triggerSource?: JobTriggerSource;
  triggerSourceLabel?: string;
  scopeMode?: HubScopeMode;
  scopeModeLabel?: string;
  platforms?: PlatformId[];
  usageSummary?: JobUsageSummaryItem[];
  ongoingChargeWarning?: string | null;
  preservedArtifactsCount?: number;
  // V05 (#25)
  taskWorkspaceBinding?: TaskWorkspaceBindingView | null;
  // R06 (#54): Durable pre-submit lifecycle & recovery invariants
  submissionPhase?: SubmissionPhase;
  submissionPhaseLabel?: string;
  resourceState?: SubmissionResourceState;
  resourceStateLabel?: string;
  cancelDoesNotImplyRefund?: boolean;
  fetchOnlyZeroRegeneration?: boolean;
}

export interface HubControlResult {
  action: HubControlAction;
  targetType: "project" | "job" | "runtime";
  targetId: string;
  projectId: string;
  projectAlias: string;
  applied: boolean;
  idempotent: boolean;
  previousVersion: number;
  currentVersion: number;
  message: string;
  possibleCharge: boolean;
  inFlightNotice?: InFlightControlNotice;
  earlyStopConfirmation?: EarlyStopConfirmationDetails;
  projectControl: ProjectDispatchControlView;
  job?: JobDetailView;
  runtime?: JobRuntimeView;
  resumedJobIds?: string[];
  blockedOnResumeJobIds?: string[];
  // T08 reconciliation & recovery fields
  jobs?: JobDetailView[];
  reconciledCount?: number;
  resubmitCount?: number;
  regenerateCount?: number;
  settlementSources?: SettlementSource[];
  recoveredArtifacts?: JobArtifactView[];
  officialVerifyUrls?: Array<{ platform: PlatformId; url: string }>;
  externalBalanceNotes?: string[];
  budgetSummary?: PolicyUnitBudgetView[];
  // V12 (#32): Runtime control capability & distinct impact feedback
  supported?: boolean;
  impactSummary?: string;
  fallbackSuggestion?: string | null;
  runtimePreserved?: boolean;
  handoff?: ColabRuntimeHandoffView;
  // V17 (#37): Unified Flow recovery summary returned identically to Agent & Task Center
  flowRecoverySummary?: FlowRecoverySummary;
}

export interface TaskOverviewSummary {
  activeCount: number;
  pausedCount: number;
  cancelledCount: number;
  completedCount: number;
  blockedCount: number;
  waitingHandoffCount: number;
  reconcilingCount: number;
  inFlightStepCount: number;
  externalSubmissionCount: number;
  simulatedStepExecutionCount: number;
  projectControl: ProjectDispatchControlView;
  supervision: SupervisionStatusSummary;
  notice: string;
  recentJobs: JobDetailView[];
  recentEvents: ProjectAuditEvent[];
  preservedArtifactsCount?: number;
  preservedArtifacts?: JobArtifactView[];
  unreleasedResourceCount?: number;
  idempotencyTombstoneCount?: number;
  // V07 (#27)
  listState?: TaskListState;
  unfilteredTotalCount?: number;
  allScopesCount?: number;
}

export interface HubSessionSummary {
  sessionId: string;
  openCount: number;
  reusedExistingSession: boolean;
  activeTab: HubTabId;
  targetJobId?: string | null;
  targetToolId?: string | null;
}

export type AiStudioBillingState =
  | "free_tier_verified"
  | "paid_key_detected"
  | "billing_unknown";

export const AI_STUDIO_BILLING_LABELS: Record<AiStudioBillingState, string> = {
  free_tier_verified: "普通非付费网页",
  paid_key_detected: "付费风险已拦截",
  billing_unknown: "未知（计费未核实）",
};

export type AiStudioPageMode =
  | "playground_normal"
  // V18 (#38): Specialized AI Studio tool pages (e.g., generate-speech, image, lyria)
  | "specialized_tool"
  | "api_key_page"
  | "agents_mode"
  | "login_challenge"
  | "dom_changed"
  | "unknown";

export const AI_STUDIO_PAGE_MODE_LABELS: Record<AiStudioPageMode, string> = {
  playground_normal: "普通 Playground 对话页",
  specialized_tool: "AI Studio 专用工具页",
  api_key_page: "API Key / 付费结算页（禁止）",
  agents_mode: "AI Studio Agents 未核实计费页（禁止）",
  login_challenge: "登录 / 二次验证挑战页",
  dom_changed: "页面结构变化（无法可靠识别）",
  unknown: "尚未核实页面模式",
};

// V18 (#38): Explicit 4-state AI Studio page & billing surface verification classification
export type AiStudioSurfaceVerificationState =
  | "playground_free_verified"
  | "specialized_tool_verified"
  | "paid_risk_blocked"
  | "billing_or_identity_unknown";

export const AI_STUDIO_SURFACE_STATE_LABELS: Record<AiStudioSurfaceVerificationState, string> = {
  playground_free_verified: "普通 Playground（已核实非付费）",
  specialized_tool_verified: "专用工具页（已核实非付费）",
  paid_risk_blocked: "付费风险已拦截",
  billing_or_identity_unknown: "计费或身份待核实",
};

export type AiStudioRiskCategory =
  | "paid_key_detected"
  | "page_structure_changed"
  | "account_mismatch"
  | "login_challenge"
  | "billing_unknown";

export interface AiStudioRiskBlock {
  category: AiStudioRiskCategory;
  code: HubErrorCode;
  title: string;
  reason: string;
  possibleCharge: boolean;
  nextAction: string;
}

export interface AiStudioWebVisibleLimit {
  available: boolean;
  dailyLimit: number | null;
  remaining: number | null;
  unit: string;
  displayText: string;
  source: "platform_verified" | "unknown";
  note: string;
}

export interface AiStudioLocalModelCounter {
  dateKey: string;
  model: string;
  count: number;
  source: "local_counter";
  note: string;
}

export interface AiStudioActionCounters {
  externalUploadCount: number;
  webRunCount: number;
  paidApiFallbackCount: number;
}

export interface AiStudioAttachmentManifestItem {
  attachmentId: string;
  fileName: string;
  extension: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  pathFingerprint: string;
  displayLocation: string;
  uploadState: "local_only_not_uploaded";
  verifiedAt: string;
}

export type AiStudioDraftViewState = "open" | "closed";

export interface AiStudioDraftSummary {
  draftId: string;
  projectId: string;
  /** V18 (#38): Optional purpose entry toolId binding (chat, image, reasoning, speech, etc.). */
  toolId?: string | null;
  /** R01 (#49): Optional account alias scoping for account-isolated draft recovery. */
  accountAlias?: string;
  title: string;
  targetModel: string;
  promptPreview: string;
  promptCharCount: number;
  promptSha256: string;
  attachmentCount: number;
  attachments: AiStudioAttachmentManifestItem[];
  viewState: AiStudioDraftViewState;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioDraftDetail extends AiStudioDraftSummary {
  promptText: string;
}

export type AiStudioHandoffStepStatus = "waiting_handoff" | "imported" | "cancelled";

export interface AiStudioAnalysisVariation {
  index: number;
  title: string;
  compositionPrompt: string;
  cameraOrFraming?: string;
  lightingOrMood?: string;
}

export interface AiStudioValidatedAnalysisResult {
  schemaVersion: 1;
  pureDataOnly: true;
  characterFeatures: {
    summary: string;
    outfit: string;
    palette: string[];
    distinctiveTraits?: string[];
  };
  basePrompt: string;
  variations: AiStudioAnalysisVariation[];
  sanitizedWarnings: string[];
  rejectedPrivilegePatterns: string[];
  resultSha256: string;
}

export interface AiStudioHandoffStepView {
  handoffRef: string;
  projectId: string;
  jobId: string;
  stepId: string;
  attemptId: string;
  status: AiStudioHandoffStepStatus;
  draftId: string;
  draftTitle: string;
  expectedAccountAlias: string;
  observedAccountAlias: string;
  targetModel: string;
  billingState: AiStudioBillingState;
  billingStateLabel: string;
  handoffReason: string;
  riskBlockSummaries: string[];
  promptText: string;
  promptPreview: string;
  promptSha256: string;
  attachments: AiStudioAttachmentManifestItem[];
  purePlaygroundUrl: string;
  expectedVariationCount: number;
  requiredFields: string[];
  externalUploadCount: 0;
  autoWebSubmitCount: 0;
  paidApiFallbackCount: 0;
  importedAt: string | null;
  importedArtifactId: string | null;
  importedResultSummary: string | null;
  importedResultSha256: string | null;
  importAttemptCount: number;
  lastValidationError: string | null;
  downstreamTriggerCount: number;
  localCounterDateKey: string | null;
  localCounterValueAfterImport: number | null;
  executionOrigin: "manual_handoff";
  executionOriginLabel: string;
  verificationSource?: AiStudioVerificationSource;
  verificationSourceLabel?: string;
  countSource: "local_counter";
  countSourceLabel: string;
  fallbackFromAutoPermitId?: string | null;
  fallbackReasonCode?: HubErrorCode | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioBoundAttachmentSpec {
  attachmentId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  pathFingerprint: string;
}

export interface AiStudioStepPermitView {
  permitId: string;
  projectId: string;
  jobId: string;
  stepId: string;
  attemptId: string;
  draftId: string;
  policyVersion: number;
  expectedAccountAlias: string;
  expectedAccountFingerprint: string;
  targetModel: string;
  boundAttachments: AiStudioBoundAttachmentSpec[];
  attachmentsDigestSha256: string;
  maxSubmissions: number;
  consumedSubmissions: number;
  status: AiStudioStepPermitStatus;
  statusLabel: string;
  preUploadCheckedAt: string | null;
  preSubmitCheckedAt: string | null;
  submittedAt: string | null;
  completedAt: string | null;
  remoteSessionRef: string | null;
  fallbackHandoffRef: string | null;
  fallbackReasonCode: HubErrorCode | null;
  fallbackReason: string | null;
  verificationSource: AiStudioVerificationSource | null;
  verificationSourceLabel: string | null;
  executionOrigin: ExecutionOrigin;
  executionOriginLabel: string;
  resultArtifactId: string | null;
  resultSha256: string | null;
  resultSummary: string | null;
  localCounterDateKey: string | null;
  localCounterValueAfter: number | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioAutomationCapabilitySummary {
  autoRunEnabled: boolean;
  bridgeConnected: boolean;
  bridgeKind: "none" | "local_mock_chromium" | "host_browser_adapter" | "test_double";
  permitBindingReliable: boolean;
  antiDuplicateGuardAvailable: boolean;
  /** Strictly false unless explicitly verified against live online aistudio.google.com with user authorization. */
  liveOnlinePlaygroundVerified: false;
  capabilityStatusLabel: string;
  disabledReason: string | null;
  activePermitsCount: number;
  reconcilingPermitsCount: number;
  fallbackToHandoffCount: number;
  completedAutoCount: number;
  recentPermits: AiStudioStepPermitView[];
}

// ============================================================
// R04 (#52): AI Studio Member Web Access Feasibility & Gate
// ============================================================

export type AiStudioFeasibilityVerdict = "adoptable" | "blocked";

export type AiStudioFeasibilityRouteId =
  | "antigravity_builtin_browser"
  | "chrome_native_messaging_ipc"
  | "playwright_persistent_context"
  | "developer_api_substitute"
  | "loopback_test_bridge";

export type AiStudioFeasibilityRouteStatus =
  | "rejected_extra_agent_cost_and_no_direct_api"
  | "technically_designed_but_blocked_by_tos_distribution_and_live_verification"
  | "offline_test_only_google_login_rejection_risk"
  | "explicitly_prohibited_as_substitute"
  | "isolated_test_only";

export type AiStudioMinimalCheckId =
  | "identity"
  | "billing_detection"
  | "submit"
  | "current_turn_readback"
  | "stop"
  | "reopen"
  | "account_switch";

export type AiStudioCheckLiveStatus = "NOT_RUN" | "blocked" | "passed";

export type AiStudioOfflineContractStatus =
  | "offline_contract_verified"
  | "not_applicable"
  | "NOT_RUN";

export type AiStudioFeasibilityEvidenceSource =
  | "none"
  | "loopback_test_bridge"
  | "manual_web_handoff"
  | "developer_api"
  | "live_member_session_verified";

export interface AiStudioFeasibilityCheckItem {
  id: AiStudioMinimalCheckId;
  label: string;
  requiredForUnlock: true;
  liveStatus: AiStudioCheckLiveStatus;
  offlineContractStatus: AiStudioOfflineContractStatus;
  reason: string;
  primaryEvidenceRef: string | null;
}

export interface AiStudioFeasibilityRouteEvaluation {
  id: AiStudioFeasibilityRouteId;
  title: string;
  status: AiStudioFeasibilityRouteStatus;
  statusLabel: string;
  viableAsProductionMemberBackend: boolean;
  extraAgentQuotaCost: boolean;
  requiresUserDeployServer: boolean;
  openTcpPort: boolean;
  summary: string;
  blockers: string[];
  primarySources: string[];
}

export interface AiStudioComplianceAssessment {
  memberQuotaScope: "web_ui_only";
  memberQuotaWebOnlyConfirmed: true;
  termsPermitAutomatedMemberDom: boolean;
  officialThirdPartyMemberApiExists: boolean;
  chromeWebStoreDistributionRequired: true;
  storeDistributionVerified: boolean;
  fixedExtensionIdRequired: true;
  fixedExtensionIdVerified: boolean;
  explicitUserInstallConfirmRequired: true;
  userInstallConfirmed: boolean;
  hostPermissionScope: "https://aistudio.google.com/*";
  activeTabSufficientForAutonomousRun: false;
  nativeMessagingStdioIsolated: true;
  developerApiBillingSeparate: true;
  cloudCreditGuaranteesZeroCashSpend: false;
  summary: string;
  blockingReasons: string[];
  primarySources: string[];
}

export interface AiStudioFeasibilityEvidenceTiers {
  offlineContract: "verified" | "partial" | "NOT_RUN";
  localReadOnly: "verified" | "NOT_RUN";
  liveOnlineExecution: "NOT_RUN" | "passed";
  blockedGateSummary: string;
}

export interface AiStudioFeasibilityAssessment {
  ticketId: "R04-issue-52";
  evaluatedAt: string;
  overallVerdict: AiStudioFeasibilityVerdict;
  verdictLabel: string;
  liveMemberExecutionUnlocked: boolean;
  r20ProductionGateStatus: "blocked" | "unlocked";
  qualifyingEvidenceSource: AiStudioFeasibilityEvidenceSource;
  rejectedSubstituteSignals: string[];
  blockingReasons: string[];
  recommendedRouteId: "chrome_native_messaging_ipc";
  routeEvaluations: AiStudioFeasibilityRouteEvaluation[];
  complianceAssessment: AiStudioComplianceAssessment;
  minimalChecks: AiStudioFeasibilityCheckItem[];
  evidenceTiers: AiStudioFeasibilityEvidenceTiers;
  nonSubstitutabilityRules: string[];
  retestConditions: string[];
}

export interface AiStudioOverviewDetail {
  projectBound: boolean;
  hasObservation: boolean;
  expectedAccountAlias: string | null;
  accountAlias: string;
  selectedModel: string | null;
  selectedModelDisplay: string;
  billingState: AiStudioBillingState;
  billingStateLabel: string;
  pageMode: AiStudioPageMode;
  pageModeLabel: string;
  // V18 (#38): 4-state page & billing surface verification + sanitized entry URL
  surfaceVerificationState?: AiStudioSurfaceVerificationState;
  surfaceVerificationLabel?: string;
  sanitizedEntryUrl?: string;
  dataSourceLabel: string;
  sampledAt: string | null;
  webVisibleLimit: AiStudioWebVisibleLimit;
  localDailyCountForModel: AiStudioLocalModelCounter;
  localDailyCountsByModel: AiStudioLocalModelCounter[];
  riskBlocks: AiStudioRiskBlock[];
  canProceedToWebSubmit: boolean;
  purePlaygroundUrl: string;
  draftCount: number;
  activeDraftId: string | null;
  drafts: AiStudioDraftSummary[];
  pendingHandoffs?: AiStudioHandoffStepView[];
  completedHandoffCount?: number;
  automationCapability?: AiStudioAutomationCapabilitySummary;
  // R04 (#52): Authoritative AI Studio member web access feasibility & R20 production gate
  feasibility?: AiStudioFeasibilityAssessment;
  // R20 (#68): Zero-server Native Messaging + per-user IPC member connection status
  memberConnection?: AiStudioMemberConnectionStatus;
  // R22 (#70): AI Studio Nano Banana image member channel & lineage status
  imageMemberChannel?: AiStudioImageMemberChannelStatus;
  counters: AiStudioActionCounters;
}

// ============================================================
// R20 (#68): AI Studio Member Connection (Zero-Server Native Messaging + Per-User IPC)
// ============================================================

export type AiStudioMemberConnectorKind = "native_messaging_ipc";

export type AiStudioMemberConnectionState =
  | "r04_blocked"
  | "not_prepared"
  | "awaiting_login"
  | "verifying"
  | "verified_bound"
  | "paused_account_switched"
  | "paused_paid_project"
  | "paused_billing_unknown"
  | "paused_session_expired"
  | "paused_escalation_rejected"
  | "paused_cross_tab_rejected";

export type AiStudioMemberBillingConfirmation =
  | "member_web_free_verified"
  | "paid_project_detected"
  | "unknown";

export interface AiStudioMemberConnectionDisclosureSummary {
  nativeHostName: string;
  transportType: "stdio";
  ipcTransportKind: "windows_named_pipe" | "posix_domain_socket";
  pipePattern: string;
  allowedHostPattern: "https://aistudio.google.com/*";
  requestedPermissions: string[];
  forbiddenPermissions: string[];
  storeDistributionRequired: true;
  developerModeAllowedForProduction: false;
  silentInstallPromised: false;
  fixedExtensionIdVerified: boolean;
  registryKeyPath: string;
  managedInstallScope: string;
  managedUninstallSummary: string;
  sourceLabel: string;
}

export interface AiStudioMemberConnectionStatus {
  ticketId: "R20-issue-68";
  projectId: string | null;
  connectorKind: AiStudioMemberConnectorKind;
  executionMode: "production" | "isolated_protocol_harness";
  state: AiStudioMemberConnectionState;
  stateLabel: string;
  productionUnlocked: boolean;
  r04Verdict: AiStudioFeasibilityVerdict;
  r04BlockingReasons: string[];
  requiresUserDeployServer: false;
  openTcpPort: false;
  isolatedFromLoopbackBridge: true;
  zeroServerArchitectureSummary: string;
  boundTabId: string | null;
  remoteSessionRef: string | null;
  accountAlias: string | null;
  expectedAccountAlias: string | null;
  membershipConfirmed: boolean;
  billingConfirmed: AiStudioMemberBillingConfirmation;
  activeModel: string | null;
  verifiedPageUrl: string | null;
  lastVerifiedAt: string | null;
  pauseReason: string | null;
  pauseCode: string | null;
  reopenRecoverable: boolean;
  failClosedGuards: string[];
  disclosure: AiStudioMemberConnectionDisclosureSummary;
  updatedAt: string;
}

export interface HubSnapshot {
  schemaVersion: 1;
  hubVersion: string;
  generatedAt: string;
  stateVersion: number;
  session: HubSessionSummary;
  projectResolution: ProjectResolution;
  projectResolutionReason: string;
  scopeMode?: HubScopeMode;
  detectedWorkspace?: DetectedWorkspaceCandidate | null;
  legacyProjects?: SelectableProject[];
  globalDrafts?: GlobalDraftSummary[];
  activeProject: ActiveProjectSummary | null;
  availableProjects: SelectableProject[];
  platforms: PlatformStatusSummary[];
  aistudio?: AiStudioOverviewDetail;
  tasks: TaskOverviewSummary;
  policy: PolicyOverviewSummary;
  host: HostDiagnostics;
  panelBridge?: PanelBridgeStatus;
  lifecycle?: LifecycleSnapshotSummary;
  autonomyVerdict?: AutonomyVerificationVerdict;
  // V04 (#24) Unified capability catalog & search results
  capabilityCatalog?: CapabilityCatalogView;
  capabilitySearchResults?: CapabilityEntryView[];
  // V05 (#25)
  workspaceStorage?: WorkspaceStorageSnapshotSummary;
  // V08 (#28)
  agentShares?: AgentShareSnapshotSummary;
  // V14 (#34)
  flowImageVersions?: FlowImageVersionView[];
  // V19 (#39) Multi-turn Gemini chat sessions summary
  aistudioChatSessions?: AiStudioChatSessionSummary[];
  // R21 (#69): Member-channel continuous chat status (R04/R20 gate + dual-stage prechecks)
  aistudioMemberChatStatus?: AiStudioChatMemberOverviewStatus;
  // V22 (#42) Audio transcription & timestamped summaries
  aistudioAudioTranscripts?: AiStudioAudioTranscriptView[];
  // V21 (#41) AI Studio speech synthesis runs summary
  aistudioSpeechRuns?: AiStudioSpeechRunView[];
  // R24 (#72) AI Studio speech member-channel gate & two-dimension acceptance status
  aistudioSpeechMemberStatus?: AiStudioSpeechMemberStatusView;
  // R26 (#74) AI Studio original music member-channel status, lineage & model usage
  aistudioMusicMemberStatus?: AiStudioMusicMemberStatusView;
  // V20 (#40) Compact AI Studio Nano Banana image versions summary
  aistudioImageVersions?: AiStudioImageVersionView[];
  // V23 (#43) Model-based reasoning, scoring & developer tools runs summary
  aistudioReasoningRuns?: AiStudioReasoningRunSummary[];
  // R23 (#71) Member-channel multi-option reasoning & dedicated decision runs
  aistudioReasoningMemberRuns?: AiStudioReasoningMemberRunRecord[];
  // R28 (#76) Member-channel 4-tool verification matrix & recent runs
  aistudioToolsMemberMatrix?: AiStudioToolsMemberMatrixView;
  aistudioToolsMemberRuns?: AiStudioToolsMemberRunRecord[];
  // V16 (#36)
  flowVideoScenes?: FlowVideoScenesSnapshotSummary;
  // V24 (#44) AI Studio music, video, live & experimental availability matrix
  aistudioExperiments?: AiStudioExperimentsSummary;
  // R27 (#75) AI Studio dual video capability status (understanding vs creation, strictly isolated from Flow)
  aistudioVideoMemberStatus?: AiStudioVideoDualStatus;
  // R29 (#77) Live, Build & Agents independent subitem eligibility & safety gates
  aistudioExperimentsMember?: AiStudioExperimentsMemberOverview;
  // R06 (#54) High-priority risk alerts shared between Overview panel & Agent hub_status/hub_open
  overviewPriorityAlerts?: OverviewPriorityAlertsView;
  // R31 (#79) Cross-platform controlled video assembly pipeline summary
  crossPlatformVideoR31?: CrossPlatformVideoR31Summary;
  // 0.4 Stage 02 (#82): Unified durable scoped tasks (6-state: draft/queued/running/reconciling/succeeded/failed)
  scopedTasks?: ScopedTaskSnapshotView[];
  warnings: string[];
  error?: HubErrorPayload;
}

export type ScopedTaskSnapshotStatus =
  | "draft"
  | "queued"
  | "running"
  | "reconciling"
  | "succeeded"
  | "failed";

export interface ScopedTaskSelectedFileSnapshotView {
  fileId: string;
  fileName: string;
  sizeBytes: number;
  mediaKind: "image" | "video" | "audio" | "document" | "script" | "other";
  sha256: string;
  sourceLabel: string;
  authorizedPath?: string;
}

export interface ScopedTaskSnapshotView {
  taskId: string;
  projectId: string;
  workspaceFingerprint: string | null;
  accountAlias: string;
  sessionId: string;
  platform: PlatformId;
  toolId: string;
  action: PlanAction;
  channel: string;
  modelId: string;
  draftVersion: number;
  attemptSeq: number;
  requestKey: string | null;
  status: ScopedTaskSnapshotStatus;
  statusLabel: string;
  sharedWithAgent: boolean;
  promptText: string;
  params: Record<string, unknown>;
  selectedFiles: ScopedTaskSelectedFileSnapshotView[];
  grantId: string | null;
  policyVersion: number | null;
  budgetReservationId: string | null;
  budgetUnitKey: string | null;
  reservedMinor: number;
  settledMinor: number;
  hostModelCallsUsed: number;
  externalRequestRef: string | null;
  resultText: string | null;
  resultArtifactPath: string | null;
  resultSha256: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  expiresAt: string | null;
  callerRole: "panel" | "agent";
  createdAt: string;
  updatedAt: string;
}

export type HubDiagnosticsAction =
  | "export_diagnostics"
  | "preview_cleanup"
  | "execute_cleanup"
  | "lifecycle_preflight"
  | "component_inventory"
  | "repair_component"
  | "account_switch_recheck"
  | "remove_managed_component";

// R06 (#54): Six-state durable submission lifecycle & priority alert types
export type SubmissionPhase =
  | "unsubmitted"
  | "outcome_unknown"
  | "accepted"
  | "saved"
  | "pending_settlement";

export const SUBMISSION_PHASE_LABELS: Record<SubmissionPhase, string> = {
  unsubmitted: "明确未提交",
  outcome_unknown: "结果未明（已发未确认）",
  accepted: "远端已接收",
  saved: "产物已校验保存",
  pending_settlement: "待结算",
};

export type SubmissionResourceState =
  | "none"
  | "active"
  | "release_pending"
  | "released_verified";

export const SUBMISSION_RESOURCE_STATE_LABELS: Record<SubmissionResourceState, string> = {
  none: "无活跃资源",
  active: "资源活跃运行中",
  release_pending: "待释放核实",
  released_verified: "已核实释放",
};

export interface SubmissionLifecycleRecordView {
  jobId: string;
  stepId: string;
  attemptId: string | null;
  projectId: string;
  requestKey: string;
  platform: PlatformId;
  submissionPhase: SubmissionPhase;
  submissionPhaseLabel: string;
  resourceState: SubmissionResourceState;
  resourceStateLabel: string;
  remoteRef: string | null;
  cancelDoesNotImplyRefund: true;
  fetchOnlyZeroRegeneration: true;
  evidenceSummary: string;
  updatedAt: string;
}

export type OverviewPriorityAlertCategory =
  | "unreleased_resource"
  | "possible_charge_pending"
  | "waiting_human";

export interface OverviewPriorityAlertItem {
  id: string;
  category: OverviewPriorityAlertCategory;
  severity: "danger" | "warn" | "info";
  priorityRank: 1 | 2 | 3;
  title: string;
  detail: string;
  actionLabel: string;
  actionTarget: "colab" | "tasks" | "reconcile" | "handoff" | "policy";
  jobId?: string;
  stepId?: string;
  runtimeId?: string;
  handoffRef?: string;
  submissionPhase?: SubmissionPhase;
  resourceState?: SubmissionResourceState;
  cancelDoesNotImplyRefund: true;
  fetchOnlyZeroRegeneration: true;
}

export interface OverviewPriorityAlertsView {
  generatedAt: string;
  projectId: string | null;
  hasCriticalRisk: boolean;
  highestSeverity: "danger" | "warn" | "info" | "none";
  totalAlertCount: number;
  unreleasedResourceCount: number;
  possibleChargeCount: number;
  waitingHumanCount: number;
  cancelDoesNotImplyRefund: true;
  fetchOnlyZeroRegeneration: true;
  invariantsSummary: string;
  items: OverviewPriorityAlertItem[];
}

export type RemoteResourceReleaseState =
  | "running"
  | "release_pending"
  | "released_verified"
  | "handed_back_to_user";

export interface RemoteResourceOwnershipRecord {
  resourceId: string;
  projectId: string;
  jobId: string | null;
  stepId: string | null;
  platform: PlatformId;
  resourceType: string;
  remoteRef: string;
  sessionName: string | null;
  hardware: string | null;
  ownership: RuntimeOwnership;
  releaseState: RemoteResourceReleaseState;
  officialVerifyUrl: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DiagnosticsExportedFile {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}

export interface DiagnosticsPlatformSummary {
  id: PlatformId;
  displayName: string;
  connectionStatus: ConnectionStatus;
  connectionStatusLabel: string;
  capabilityLevel: CapabilityLevel;
  capabilityLevelLabel: string;
  accountAlias: string;
  sampledAt: string | null;
  dataSourceLabel: string;
  freshness?: MetricFreshness;
  staleReason?: string;
  guardState?: PlatformGuardState;
  dependency?: PlatformDependencyInfo;
  metrics: PlatformMetric[];
  missingPreconditions: string[];
  nextStep: string;
  officialUrl: string;
  error?: HubErrorPayload;
  runtimes: Array<{
    id: string;
    sessionName: string;
    hardware: string;
    status: string;
    ownership: RuntimeOwnership;
    ownershipLabel: string;
  }>;
}

export interface DiagnosticsAiStudioDraftFingerprint {
  draftId: string;
  targetModel: string;
  viewState: AiStudioDraftViewState;
  promptCharCount: number;
  promptSha256: string;
  attachmentCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface DiagnosticsAiStudioSummary {
  hasObservation: boolean;
  accountAlias: string;
  selectedModelDisplay: string;
  billingState: AiStudioBillingState;
  billingStateLabel: string;
  pageMode: AiStudioPageMode;
  pageModeLabel: string;
  // V18 (#38): 4-state page & billing surface verification + sanitized entry URL
  surfaceVerificationState?: AiStudioSurfaceVerificationState;
  surfaceVerificationLabel?: string;
  sanitizedEntryUrl?: string;
  dataSourceLabel: string;
  sampledAt: string | null;
  webVisibleLimit: AiStudioWebVisibleLimit;
  localDailyCountsByModel: AiStudioLocalModelCounter[];
  riskBlocks: AiStudioRiskBlock[];
  purePlaygroundUrl: string;
  draftCount: number;
  drafts: DiagnosticsAiStudioDraftFingerprint[];
  counters: AiStudioActionCounters;
}

export interface DiagnosticsUsageUnitEntry {
  platform: PlatformId;
  platformLabel: string;
  unitKey: string;
  unitLabel: string;
  cycleKey: string;
  configured: boolean;
  accountCycleLimitDisplay: string;
  projectLimitDisplay: string;
  taskLimitDisplay: string;
  accountUsedDisplay: string;
  accountReservedDisplay: string;
  projectUsedDisplay: string;
  projectReservedDisplay: string;
  allocatableDisplay: string;
  usageSources: MetricSource[];
  usageSourceLabels: string[];
}

export interface DiagnosticsFailureEntry {
  jobId: string;
  stepId: string | null;
  platform: PlatformId | "hub";
  status: string;
  errorCode: HubErrorCode | string;
  reason: string;
  possibleCharge: boolean;
  nextAction: string;
  officialVerifyUrl: string | null;
  updatedAt: string;
}

export interface DiagnosticsStepEntry {
  stepId: string;
  stepOrder: number;
  platform: PlatformId;
  action: PlanAction;
  actionLabel: string;
  status: JobStepStatus;
  statusLabel: string;
  titleCharCount: number;
  titleSha256: string;
  attemptCount: number;
  remoteRef: string | null;
  settlementSource: SettlementSource;
  settlementSourceLabel: string;
  blockedCode: HubErrorCode | null;
  blockedReason: string | null;
  possibleCharge: boolean;
  nextAction: string | null;
  actualCosts: StepUnitCostView[];
  latestQuotedCosts: StepUnitCostView[];
}

export interface DiagnosticsJobEntry {
  jobId: string;
  planId: string;
  status: JobStatus;
  statusLabel: string;
  executionMode: JobExecutionMode;
  submittedPolicyVersion: number;
  effectivePolicyVersion: number;
  goalCharCount: number;
  goalSha256: string;
  totalSteps: number;
  completedSteps: number;
  blockedSteps: number;
  failedSteps: number;
  blockedCode: HubErrorCode | null;
  blockedReason: string | null;
  blockedStepId: string | null;
  possibleCharge: boolean;
  nextAction: string | null;
  settlementSources: SettlementSource[];
  safetyAudit: JobSafetyAudit;
  // V06 (#26): explicit one-shot manual run flag (never widens Agent authorization)
  manualSingleRun?: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  steps: DiagnosticsStepEntry[];
}

export interface DiagnosticsProtectionSummary {
  activeJobCount: number;
  reconcilingJobCount: number;
  unsettledReservationJobCount: number;
  unreleasedResourceCount: number;
  preservedArtifactsCount: number;
  idempotencyTombstoneCount: number;
}

export interface DiagnosticsRedactionAudit {
  sensitiveLeakCount: 0;
  rawPromptLeakCount: 0;
  crossProjectLeakCount: 0;
  forbiddenColumnsExcluded: string[];
  verifiedAt: string;
}

export interface DiagnosticsBundle {
  diagnosticsSchemaVersion: 1;
  hubVersion: string;
  snapshotSchemaVersion: 1;
  databaseSchemaVersion: number;
  stateVersion: number;
  generatedAt: string;
  project: ActiveProjectSummary;
  host: HostDiagnostics;
  platforms: DiagnosticsPlatformSummary[];
  aistudio: DiagnosticsAiStudioSummary;
  usageByUnit: DiagnosticsUsageUnitEntry[];
  usageSourceCounts: Record<MetricSource, number>;
  recentFailuresAndBlocks: DiagnosticsFailureEntry[];
  recentJobs: DiagnosticsJobEntry[];
  projectEvents: ProjectAuditEvent[];
  reconcileEvents: ReconcileAuditLogView[];
  policyChangeHistory: PolicyChangeHistoryEntry[];
  unreleasedResources: RemoteResourceOwnershipRecord[];
  protectionSummary: DiagnosticsProtectionSummary;
  redactionAudit: DiagnosticsRedactionAudit;
}

export interface DiagnosticsExportResult {
  action: "export_diagnostics";
  projectId: string;
  projectAlias: string;
  diagnostics: DiagnosticsBundle;
  exportedFile: DiagnosticsExportedFile | null;
  summary: string;
}

export interface CleanableJobItem {
  jobId: string;
  status: JobStatus;
  statusLabel: string;
  finishedAt: string | null;
  artifactCount: number;
  requestKeyPreserved: true;
}

export interface PreservedUserArtifactItem {
  artifactId: string;
  jobId: string;
  stepId: string;
  platform: PlatformId;
  title: string;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  diskFileExists: boolean;
  source: "active_job_artifact" | "preserved_archive";
}

export interface ProtectedJobSummaryItem {
  jobId: string;
  status: JobStatus;
  statusLabel: string;
  reason: string;
  remoteRefs?: string[];
  pendingUnits?: string[];
}

export interface ProtectedResourceSummaryItem {
  resourceId: string;
  jobId: string | null;
  platform: PlatformId;
  remoteRef: string;
  releaseState: RemoteResourceReleaseState;
  ownership: RuntimeOwnership;
  officialVerifyUrl: string | null;
  reason: string;
}

export interface ProtectedOpenDraftItem {
  draftId: string;
  targetModel: string;
  viewState: AiStudioDraftViewState;
  reason: string;
}

export interface PreservedBudgetCounterItem {
  platform: PlatformId;
  unitKey: string;
  cycleKey: string;
  usedMinor: number;
  reservedMinor: number;
  scope: "account_cycle" | "project_cycle" | "aistudio_local_counter";
}

export interface CleanupPreviewResult {
  action: "preview_cleanup";
  projectId: string;
  projectAlias: string;
  previewToken: string;
  baseStateVersion: number;
  createdAt: string;
  expiresAt: string;
  hasCleanableItems: boolean;
  cleanable: {
    completedJobs: CleanableJobItem[];
    cleanableJobCount: number;
    cleanableStepCount: number;
    cleanableAttemptCount: number;
    cleanableLedgerEntryCount: number;
    cleanableEventCount: number;
    cleanableClosedDraftCount: number;
    closedDraftIds: string[];
    cleanableResolvedProposalCount: number;
    cleanablePlanCount: number;
    cleanablePlanIds: string[];
  };
  preservedUserArtifacts: PreservedUserArtifactItem[];
  protectedItems: {
    activeJobs: ProtectedJobSummaryItem[];
    unsettledReservationJobs: ProtectedJobSummaryItem[];
    reconcilingJobs: ProtectedJobSummaryItem[];
    unreleasedResources: ProtectedResourceSummaryItem[];
    openDrafts: ProtectedOpenDraftItem[];
    pendingProposalsCount: number;
    preservedBudgetCounters: PreservedBudgetCounterItem[];
    existingIdempotencyTombstonesCount: number;
    newIdempotencyTombstonesCount: number;
    preservedIdempotencyKeyCount: number;
  };
  safetyGuarantees: string[];
  summary: string;
}

export interface CleanupExecuteResult {
  action: "execute_cleanup";
  projectId: string;
  projectAlias: string;
  previewToken: string;
  executedAt: string;
  stateVersion: number;
  deleted: {
    jobs: number;
    steps: number;
    attempts: number;
    ledgerEntries: number;
    events: number;
    closedDrafts: number;
    resolvedProposals: number;
    unreferencedPlans: number;
  };
  preserved: {
    diskFilesDeleted: 0;
    userArtifactsCount: number;
    userArtifacts: PreservedUserArtifactItem[];
    activeJobsCount: number;
    unsettledReservationJobsCount: number;
    reconcilingJobsCount: number;
    unreleasedResourcesCount: number;
    openDraftsCount: number;
    pendingProposalsCount: number;
    budgetCountersIntact: true;
    budgetCountersCount: number;
    idempotencyTombstonesCount: number;
  };
  summary: string;
}

export interface MigrationLockdownState {
  active: boolean;
  fromVersion: string;
  targetVersion: string;
  failedMigrationVersion: number;
  failedMigrationName: string;
  errorMessage: string;
  backupId: string | null;
  lockedAt: string;
  newSubmissionsDisabled: true;
  requiresReconcileOnRollback: true;
}

export interface PostRollbackReconcileState {
  pending: boolean;
  rolledBackFromVersion: string;
  restoredVersion: string;
  backupId: string | null;
  rolledBackAt: string;
  reconcileCompletedAt: string | null;
  blindOverwriteAvoided: boolean;
  preservedPendingJobIds: string[];
}

export interface CapabilityMatrixEntry {
  target: PlatformId | "desktop_host";
  displayName: string;
  currentStageLabel: string;
  verifiedCapabilities: string[];
  notEnabledOrNotRun: string[];
  externalToolBoundary: string;
}

export interface LifecyclePackageInfo {
  pluginName: string;
  version: string;
  databaseSchemaVersion: number;
  packageFormat: string;
  compatibleSchemaCeiling: number;
  realDesktopHostLoadStatus: "NOT_RUN";
  realPlatformSpendStatus: "NOT_RUN";
}

export interface LifecycleUpgradeReadiness {
  readyForUpgradeAfterBackup: boolean;
  dispatchPaused: boolean;
  activeJobCount: number;
  reconcilingJobCount: number;
  waitingHandoffCount: number;
  unsettledReservationCount: number;
  unreleasedResourceCount: number;
  otherProjectsHavePendingWork: boolean;
  recommendation: string;
}

export interface LifecycleUninstallReadiness {
  status: "ready" | "blocked_release_pending" | "warning_pending_tasks";
  statusLabel: string;
  canUninstallDirectly: boolean;
  blockingCode: "RELEASE_PENDING" | null;
  unreleasedResources: ProtectedResourceSummaryItem[];
  pendingJobsCount: number;
  reconcilingJobsCount: number;
  waitingHandoffCount: number;
  unsettledReservationCount: number;
  otherProjectsUnreleasedResourceCount: number;
  otherProjectsPendingJobCount: number;
  userArtifactsPreservedCount: number;
  userArtifactsGuarantee: string;
  externalCredentialsUntouchedNote: string;
  officialManageUrls: string[];
}

export interface LifecycleSnapshotSummary {
  packageInfo: LifecyclePackageInfo;
  migrationLockdown: MigrationLockdownState | null;
  postRollbackReconcile: PostRollbackReconcileState | null;
  capabilityMatrix: CapabilityMatrixEntry[];
  autonomyVerdict: AutonomyVerificationVerdict;
  upgradeReadiness: LifecycleUpgradeReadiness;
  uninstallReadiness: LifecycleUninstallReadiness;
  componentInventory?: UnifiedComponentInventorySummary;
  checkedAt: string;
}

export interface LifecyclePreflightResult {
  action: "lifecycle_preflight";
  projectId: string | null;
  projectAlias: string | null;
  lifecycle: LifecycleSnapshotSummary;
  summary: string;
}

export type WorkflowIntegrationLevel =
  | "zero_handoff_autonomous_three_platform"
  | "handoff_assisted_three_platform"
  | "single_or_partial_workflow";

export const WORKFLOW_INTEGRATION_LEVEL_LABELS: Record<WorkflowIntegrationLevel, string> = {
  zero_handoff_autonomous_three_platform: "全程零人工接手三平台工作流",
  handoff_assisted_three_platform: "允许人工接手的三平台集成验收",
  single_or_partial_workflow: "单平台或部分阶段工作流",
};

export type AutonomyPlatformEvidenceTier =
  | "not_run"
  | "controlled_offline_mock"
  | "real_online_verified";

export interface RealAutonomyPrerequisiteItem {
  id:
    | "independent_test_budget"
    | "aistudio_real_online_loop"
    | "flow_real_online_loop"
    | "colab_real_online_loop";
  label: string;
  satisfied: boolean;
  evidenceTier: AutonomyPlatformEvidenceTier;
  statusLabel: string;
  blockerReason: string | null;
}

export interface AutonomyVerificationVerdict {
  integrationLevel: WorkflowIntegrationLevel;
  integrationLevelLabel: string;
  zeroHandoffCompleted: boolean;
  downgradedToManagementEdition: boolean;
  downgradeLabel: string | null;
  downgradeReasons: string[];
  manualHandoffStepCount: number;
  automatedStepCount: number;
  paidApiFallbacks: number;
  controlledAutomatedSuitePassed: boolean;
  controlledAutomatedStatusLabel: string;
  realOnlineAutonomousVerified: boolean;
  realOnlineAutonomousStatusLabel: string;
  dualLayerSummaryBanner: string;
  prerequisites: RealAutonomyPrerequisiteItem[];
  realAutonomyBlockers: string[];
  forgedRealClaimRejected: boolean;
  evaluatedAt: string;
  // V26 (#46): Honest 4-tier cross-platform verification summary
  crossPlatformVerification?: CrossPlatformVerificationSummary;
}

export type WorkflowTrialConclusionStatus =
  | "smoke_trial_passed"
  | "not_started_gated"
  | "stopped_budget_or_cancelled"
  | "failed"
  | "release_pending_unverified";

export const WORKFLOW_TRIAL_CONCLUSION_LABELS: Record<WorkflowTrialConclusionStatus, string> = {
  smoke_trial_passed: "训练试跑通过",
  not_started_gated: "未启动 Colab 试跑（上游素材未齐或门禁拦截）",
  stopped_budget_or_cancelled: "中途预算不足或取消已止损（试跑未完成）",
  failed: "训练试跑未通过（已核实回收）",
  release_pending_unverified: "待释放核实（严禁记为成功）",
};

export interface ThreePlatformWorkflowPreviewSummary {
  isThreePlatformPipeline: boolean;
  integrationLevel: WorkflowIntegrationLevel;
  integrationLevelLabel: string;
  stageChainSummary: string;
  aiStudioStepIds: string[];
  flowImageStepIds: string[];
  colabStepIds: string[];
  requiredReferenceImageCount: number;
  colabGatedOnUniqueImages: boolean;
  manualHandoffAllowed: boolean;
  requestedZeroHandoff?: boolean;
}

export interface WorkflowStageContextView {
  isThreePlatformPipeline: boolean;
  integrationLevel: WorkflowIntegrationLevel;
  integrationLevelLabel: string;
  requiredReferenceImages: number;
  analysisImported: boolean;
  analysisExecutionOrigin?: ExecutionOrigin | null;
  downgradedToManagementEdition?: boolean;
  downgradeReason?: string | null;
  analysisSourceStepId: string | null;
  analysisArtifactRelativePath: string | null;
  analysisVariationCount: number;
  flowPromptsInjectedCount: number;
  verifiedUniqueReferenceImages: number;
  duplicateReferenceImagesDetected: boolean;
  colabGatePassed: boolean;
  colabGateStatusLabel: string;
  colabGateReason: string;
  colabInstanceCreateCount: number;
  datasetManifestRelativePath: string | null;
  updatedAt: string;
}

export interface WorkflowDeliveryInputEntry {
  stepId: string;
  platform: PlatformId;
  label: string;
  source: "authorized_input" | "upstream_stage_artifact";
}

export interface WorkflowDeliveryArtifactEntry {
  artifactId: string;
  stepId: string;
  platform: PlatformId;
  kind: JobArtifactKind;
  title: string;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  diskReadable: boolean;
  verificationStatus: "verified" | "simulated_verified" | "failed";
  verificationNote: string;
  executionOrigin: ExecutionOrigin;
  executionOriginLabel: string;
  remoteRef: string | null;
}

export interface WorkflowDeliveryUsageEntry {
  platform: PlatformId;
  platformLabel: string;
  unitKey: string;
  unitLabel: string;
  scale: number;
  estimatedMinor: number | null;
  estimatedDisplay: string;
  settledMinor: number;
  settledDisplay: string;
  reservedPendingMinor: number;
  reservedPendingDisplay: string;
  estimationDeltaMinor: number | null;
  estimationDeltaDisplay: string;
  settlementSources: SettlementSource[];
  settlementSourceLabels: string[];
  chargeEvidenceNotes: string[];
}

export interface WorkflowDeliveryStepEntry {
  stepId: string;
  stepOrder: number;
  title: string;
  platform: PlatformId;
  platformLabel: string;
  action: PlanAction;
  actionLabel: string;
  status: JobStepStatus;
  statusLabel: string;
  executionOrigin: ExecutionOrigin;
  executionOriginLabel: string;
  countSource: MetricSource | null;
  countSourceLabel: string | null;
  remoteRef: string | null;
  blockedCode: HubErrorCode | null;
  blockedReason: string | null;
}

export interface WorkflowDeliveryPendingItem {
  scope: "step" | "reservation" | "artifact" | "runtime";
  platform: PlatformId;
  targetId: string;
  code: HubErrorCode | string;
  reason: string;
  officialVerifyUrl: string;
  nextAction: string;
}

export interface WorkflowDeliveryReleaseEntry {
  runtimeId: string;
  stepId: string;
  sessionName: string;
  endpoint: string | null;
  hardware: string;
  ownership: RuntimeOwnership;
  ownershipLabel: string;
  verified: boolean;
  status: string;
  verifiedAt: string | null;
  stopExitCode: number | null;
  remainingBackendSessionsCount: number | null;
  unrelatedSessionsPreservedCount: number | null;
  summary: string;
  officialManageUrl: string;
}

export interface WorkflowDeliveryManifest {
  manifestSchemaVersion: 1;
  jobId: string;
  projectId: string;
  projectAlias: string;
  planId: string;
  requestKey: string;
  accountAlias: string;
  goal: string;
  outputDir: string;
  manifestRelativePath: string;
  manifestSha256: string;
  jobStatus: JobStatus;
  jobStatusLabel: string;
  generatedAt: string;
  integrationLevel: WorkflowIntegrationLevel;
  integrationLevelLabel: string;
  integrationLevelNote: string;
  autonomyVerdict: AutonomyVerificationVerdict;
  gateAudit: {
    requiredReferenceImages: number;
    verifiedUniqueReferenceImages: number;
    referenceImageSha256s: string[];
    colabGatePassed: boolean;
    colabGateReason: string;
    colabInstanceCreateCount: number;
    flowResubmitCount: number;
    flowRegenerateCount: number;
    paidApiFallbacks: number;
    autoTopups: number;
    unauthorizedPoolCharges: number;
  };
  inputs: WorkflowDeliveryInputEntry[];
  artifacts: WorkflowDeliveryArtifactEntry[];
  usageByPlatformUnit: WorkflowDeliveryUsageEntry[];
  pendingVerificationItems: WorkflowDeliveryPendingItem[];
  stepExecutionBreakdown: {
    totalSteps: number;
    completedSteps: number;
    manualStepsCount: number;
    automatedStepsCount: number;
    steps: WorkflowDeliveryStepEntry[];
  };
  trialConclusion: {
    status: WorkflowTrialConclusionStatus;
    label: string;
    honestBoundaryDisclaimer: string;
    basisSummary: string;
  };
  resourceReleaseEvidence: {
    colabInstancesCreatedCount: number;
    allOwnedRuntimesReleasedVerified: boolean;
    hasReleasePending: boolean;
    summary: string;
    entries: WorkflowDeliveryReleaseEntry[];
  };
  anomaliesAndInterventions: string[];
  redactionAudit: {
    sensitiveLeakCount: 0;
    verifiedAt: string;
  };
  // V26 (#46): Additive cross-platform delivery & 4-tier honest verification fields
  crossPlatformVerification?: CrossPlatformVerificationSummary;
  executionOriginsPresent?: CrossPlatformExecutionOrigin[];
  humanInterventions?: CrossPlatformHumanInterventionEntry[];
  runtimeReuseEvidence?: CrossPlatformRuntimeReuseEvidence | null;
  selectiveHandoffEvidence?: CrossPlatformSelectiveHandoffEvidence | null;
}

// ============================================================================
// V04 (#24) Unified Three-Platform Capability Registry & Purpose Search Types
// ============================================================================

export type CapabilityAvailabilityStatus = "yes" | "no" | "unknown";

export type CapabilityExecutionStatus =
  | "direct"
  | "web_handoff"
  | "draft_only"
  | "repair_required"
  | "unavailable";

export const CAPABILITY_EXECUTION_STATUS_LABELS: Record<CapabilityExecutionStatus, string> = {
  direct: "可直接执行",
  web_handoff: "需网页接手",
  draft_only: "仅本地草稿",
  repair_required: "需先修复",
  unavailable: "当前不可用",
};

export type CapabilityActionKind =
  | "run_direct"
  | "open_tool"
  | "web_handoff"
  | "save_draft"
  | "repair_connection"
  | "view_only";

export const CAPABILITY_ACTION_KIND_LABELS: Record<CapabilityActionKind, string> = {
  run_direct: "打开操作",
  open_tool: "进入工具",
  web_handoff: "去网页完成",
  save_draft: "准备草稿",
  repair_connection: "修复连接",
  view_only: "查看状态",
};

export interface CapabilityPanelRoute {
  tab: HubTabId;
  toolId?: string;
  flowMode?: "image" | "video" | "edit";
  settingsSection?: "budget" | "diagnostics" | "maintenance" | "project";
}

export interface CapabilityDescriptor {
  id: string;
  platform: PlatformId;
  title: string;
  subtitle: string;
  purposeTags: string[];
  modelAliases: string[];
  models: string[];
  inputs: string[];
  outputs: string[];
  accountRequirement: string;
  unitKey: string;
  unitLabel: string;
  verifiedAt: string | null;
  platformOffers: boolean;
  channelDisclaimer?: string;
  panelRoute: CapabilityPanelRoute;
  defaultBlockedReason: string | null;
  defaultRetestCondition: string;
  defaultNextAction: string;
  icon?: string;
}

// ============================================================
// R01 (#49) Five-state readiness & single valid next-step router
// ============================================================

export type CapabilityReadinessState =
  | "not_installed"
  | "login_required"
  | "readonly_only"
  | "ready"
  | "blocked";

export const CAPABILITY_READINESS_LABELS: Record<CapabilityReadinessState, string> = {
  not_installed: "未装",
  login_required: "需登录",
  readonly_only: "只读",
  ready: "可执行",
  blocked: "明确受阻",
};

export type CapabilityNextStepKind =
  | "install_and_connect"
  | "login"
  | "verify_first_launch"
  | "recheck"
  | "repair"
  | "run_direct"
  | "open_tool"
  | "blocked_explain";

export interface NextStepAction {
  kind: CapabilityNextStepKind;
  label: string;
  reason: string;
  inPlaceSupported: boolean;
  targetPlatform: PlatformId;
  capabilityId: string;
}

/** Issue #81 Stage 04: Single authoritative readiness assessment per platform. */
export interface PlatformReadinessAssessment {
  platform: PlatformId;
  readinessState: CapabilityReadinessState;
  readinessLabel: string;
  downloadAvailable: boolean;
  interactiveLoginAvailable: boolean;
  capabilityUnavailable: boolean;
  transientNetworkError: boolean;
  recommendedActionKind: CapabilityNextStepKind;
  recommendedActionLabel: string;
  reason: string;
  nextStepHint: string;
}

export interface CapabilityEntryView {
  id: string;
  platform: PlatformId;
  platformLabel: string;
  title: string;
  subtitle: string;
  purposeTags: string[];
  modelAliases: string[];
  models: string[];
  inputs: string[];
  outputs: string[];
  accountRequirement: string;
  unitKey: string;
  unitLabel: string;
  verifiedAt: string | null;
  platformOffers: boolean;
  accountAvailable: CapabilityAvailabilityStatus;
  manualExecutable: CapabilityExecutionStatus;
  manualExecutableLabel: string;
  agentExecutable: CapabilityExecutionStatus;
  agentExecutableLabel: string;
  actionKind: CapabilityActionKind;
  actionLabel: string;
  canRunDirect: boolean;
  blockedReason: string | null;
  retestCondition: string | null;
  nextAction: string;
  /** R01 (#49): Unified 0.3 five-state readiness & single valid in-place next step. */
  readinessState?: CapabilityReadinessState;
  readinessLabel?: string;
  primaryNextStep?: NextStepAction;
  channelDisclaimer?: string;
  panelRoute: CapabilityPanelRoute;
  degraded: boolean;
  degradationReason?: string | null;
  icon?: string;
}

export interface CapabilitySearchFilter {
  platform?: PlatformId;
  actionKind?: CapabilityActionKind;
  onlyDirect?: boolean;
  readinessState?: CapabilityReadinessState;
}

export interface CapabilitySearchMatch {
  entry: CapabilityEntryView;
  score: number;
  matchedFields: string[];
}

export interface CapabilityCatalogSummary {
  total: number;
  byPlatform: Record<PlatformId, number>;
  directManualCount: number;
  webHandoffCount: number;
  draftOnlyCount: number;
  repairRequiredCount: number;
  unavailableCount: number;
  /** R01 (#49): Count of entries grouped by the five-state readiness model. */
  byReadiness?: Record<CapabilityReadinessState, number>;
}

export interface CapabilitySameNameGroup {
  alias: string;
  entryIds: string[];
  platforms: PlatformId[];
  note: string;
}

export interface CapabilityCatalogView {
  schemaVersion: 1;
  evaluatedAt: string;
  query?: string | null;
  platformFilter?: PlatformId | null;
  entries: CapabilityEntryView[];
  summary: CapabilityCatalogSummary;
  sameNameGroups: CapabilitySameNameGroup[];
}

// ============================================================
// V05 (#25) Global save, one-time copy & per-task workspace binding
// ============================================================

export type ArtifactCopyKind = "save_as" | "copy_to_workspace";

export type ArtifactCopyConflictStrategy = "rename" | "fail";

export type TaskWorkspaceBindingStatus = "active" | "revoked";

export interface ToolboxStorageConfigView {
  defaultSaveDirLabel: string;
  configuredCustomDir: boolean;
  defaultDirFingerprint: string | null;
  recentCopiesCount: number;
  recentBindingsCount: number;
}

export interface WorkspaceStorageSnapshotSummary {
  defaultSaveDirLabel: string;
  configuredCustomDir: boolean;
  recentBindingsCount: number;
  recentCopiesCount: number;
}

export interface ArtifactCopyRecordView {
  copyId: string;
  artifactId: string;
  jobId: string;
  copyKind: ArtifactCopyKind;
  targetScope: string;
  targetDirFingerprint: string;
  targetFileName: string;
  relativeLabel: string;
  sha256: string;
  sizeBytes: number;
  renamedOnConflict: boolean;
  createdAt: string;
}

export interface ArtifactCopyResultView {
  copyRecord: ArtifactCopyRecordView;
  originalPreserved: true;
  globalDefaultDirUnchanged: true;
  defaultSaveDirLabel: string;
  storageConfig: ToolboxStorageConfigView;
  message: string;
}

export interface TaskWorkspaceBindingInput {
  workspacePath: string;
  allowedInputPaths?: string[];
  outputSubdir?: string;
  targetAccountAlias?: string;
  targetPlatform?: PlatformId | "multi";
}

export interface TaskWorkspaceBindingInputScopeItem {
  label: string;
  kind: "file" | "dir";
  fingerprint: string;
}

export interface TaskWorkspaceBindingView {
  bindingId: string;
  projectId: string;
  planId: string | null;
  jobId: string | null;
  workspaceAlias: string;
  workspaceFingerprint: string;
  allowedInputs: TaskWorkspaceBindingInputScopeItem[];
  outputSubdir: string;
  targetAccountAlias: string | null;
  targetPlatform: PlatformId | "multi" | null;
  status: TaskWorkspaceBindingStatus;
  revokedAt: string | null;
  scopeSummary: string;
  createdAt: string;
  updatedAt: string;
}

// ============================================================
// V08 (#28) Selective Object Handoff (artifacts/messages -> Agent)
// ============================================================

export type AgentShareStatus =
  | "active"
  | "received"
  | "reclaimed"
  | "revoked"
  | "expired";

export const AGENT_SHARE_STATUS_LABELS: Record<AgentShareStatus, string> = {
  active: "待接收",
  received: "已接收",
  reclaimed: "已收回",
  revoked: "已撤销",
  expired: "已过期",
};

export const AGENT_SHARE_AUTH_BOUNDARY_NOTICE =
  "仅共享所选对象，不隐含任何新的消费、上传或运行授权";

export type AgentShareItemKind = "artifact" | "message";

export interface AgentShareItemView {
  itemId: string;
  itemKind: AgentShareItemKind;
  artifactId: string | null;
  messageId: string | null;
  title: string;
  relativePath: string | null;
  contentExcerpt: string | null;
  sha256: string;
  originLabel: string;
}

export interface AgentShareBundleView {
  shareId: string;
  shareRef: string;
  projectId: string;
  sourceJobId: string | null;
  workspaceFingerprint: string | null;
  purpose: string;
  targetSummary: string;
  grantsNewSpendAuth: false;
  authBoundaryNotice: string;
  status: AgentShareStatus;
  statusLabel: string;
  expiresAt: string;
  receiveCount: number;
  items: AgentShareItemView[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentShareMessageInput {
  messageId: string;
  title?: string;
  contentText: string;
  originLabel?: string;
}

export interface AgentShareReceiveResult {
  bundle: AgentShareBundleView;
  idempotentReplay: boolean;
  verifiedFilesCount: number;
  verifiedMessagesCount: number;
  sourceJobId: string | null;
  verifiedAt: string;
}

export interface AgentShareSnapshotSummary {
  activeCount: number;
  receivedCount: number;
  reclaimedCount: number;
  bundles: AgentShareBundleView[];
}

// V14 (#34): Flow Image Edit, Upscale & Asset Extraction lineage types
export const FLOW_IMAGE_EDIT_OPERATIONS = [
  "reference_edit",
  "inpaint_local",
  "upscale",
  "extract_asset",
  "svg_edit",
] as const;

export type FlowImageEditOperation = (typeof FLOW_IMAGE_EDIT_OPERATIONS)[number];

export const FLOW_IMAGE_EDIT_OPERATION_LABELS: Record<FlowImageEditOperation, string> = {
  reference_edit: "参考改图",
  inpaint_local: "局部修改",
  upscale: "放大",
  extract_asset: "提取素材",
  svg_edit: "SVG 编辑",
};

export type FlowImageEditChannel = "direct" | "web_handoff" | "blocked";

export const FLOW_IMAGE_EDIT_CHANNEL_LABELS: Record<FlowImageEditChannel, string> = {
  direct: "直接执行",
  web_handoff: "网页接手",
  blocked: "受限",
};

export type FlowImageVersionOrigin = "original" | "direct_exec" | "web_handoff_import";

export const FLOW_IMAGE_VERSION_ORIGIN_LABELS: Record<FlowImageVersionOrigin, string> = {
  original: "原图",
  direct_exec: "直接执行",
  web_handoff_import: "网页导入",
};

export type FlowImageVersionStatus =
  | "completed"
  | "waiting_web_handoff"
  | "failed"
  | "blocked";

export const FLOW_IMAGE_VERSION_STATUS_LABELS: Record<FlowImageVersionStatus, string> = {
  completed: "已完成",
  waiting_web_handoff: "待网页导入",
  failed: "失败",
  blocked: "受限",
};

export interface FlowImageEditCapabilityView {
  operation: FlowImageEditOperation;
  operationLabel: string;
  supported: boolean;
  channel: FlowImageEditChannel;
  channelLabel: string;
  accountAlias: string;
  providerLocked: "flow";
  dailyCountLimit: number;
  dailyCountUsed: number;
  dailyCountRemaining: number;
  estimatedCredits: number;
  creditPool: "daily_flow_credits" | "monthly_flow_credits";
  requiresWebMaskEditor: boolean;
  supportsExtraReferences: boolean;
  sourceArtifactId: string | null;
  sourceSha256: string | null;
  sourceFormat: string | null;
  sourceDimensions: string | null;
  reason: string;
  nextAction: string;
  checkedAt: string;
}

export interface FlowImageVersionView {
  versionId: string;
  versionNumber: number;
  projectId: string;
  jobId: string | null;
  sourceArtifactId: string;
  sourceImageId: string;
  parentVersionId: string | null;
  sourceSha256: string;
  operation: FlowImageEditOperation | "original";
  operationLabel: string;
  origin: FlowImageVersionOrigin;
  originLabel: string;
  instruction: string;
  extraRefLabels: string[];
  provider: "flow";
  accountAlias: string;
  creditPool: string | null;
  creditsCharged: number;
  relativePath: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  shortSha256: string | null;
  width: number | null;
  height: number | null;
  dimensionsDisplay: string;
  status: FlowImageVersionStatus;
  statusLabel: string;
  decodable: boolean | null;
  errorReason: string | null;
  handoffRef: string | null;
  officialUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface FlowImageEditExecuteResult {
  ok: boolean;
  operation: FlowImageEditOperation;
  channel: FlowImageEditChannel;
  channelLabel: string;
  reason: string;
  nextAction: string;
  capability: FlowImageEditCapabilityView;
  version?: FlowImageVersionView;
  handoffRef?: string;
  originalPreserved: true;
  originalSha256: string;
  provider: "flow";
  officialUrl: string;
}

export interface FlowImageEditImportResult {
  ok: boolean;
  version: FlowImageVersionView;
  originalPreserved: true;
  originalSha256: string;
  origin: "web_handoff_import";
  format: string;
  dimensionsDisplay: string;
  sha256: string;
  summary: string;
}

// V19 (#39): Multi-Turn Gemini Chat with Authorized Attachments
export type AiStudioChatExecutionOrigin =
  | "direct_sidebar_chat"
  | "web_handoff_import"
  | "local_draft";

export const AI_STUDIO_CHAT_ORIGIN_LABELS: Record<AiStudioChatExecutionOrigin, string> = {
  direct_sidebar_chat: "侧栏对话",
  web_handoff_import: "网页接手导入",
  local_draft: "本地草稿",
};

export type AiStudioChatChannelMode = "direct_controlled" | "web_handoff" | "local_draft";

export const AI_STUDIO_CHAT_CHANNEL_LABELS: Record<AiStudioChatChannelMode, string> = {
  direct_controlled: "受控侧栏对话",
  web_handoff: "网页接手",
  local_draft: "本地草稿",
};

export type AiStudioChatTurnStatus =
  | "draft"
  | "submitting"
  | "waiting_handoff"
  | "completed"
  | "reconciling";

export const AI_STUDIO_CHAT_TURN_STATUS_LABELS: Record<AiStudioChatTurnStatus, string> = {
  draft: "本地草稿",
  submitting: "提交中",
  waiting_handoff: "待网页接手导入",
  completed: "已完成",
  reconciling: "待对账（请勿重复提交）",
};

export interface AiStudioChatModelSpec {
  modelId: string;
  displayName: string;
  allowedExtensions: string[];
  allowedMimeTypes: string[];
  maxAttachmentsPerTurn: number;
  maxAttachmentBytes: number;
  maxContextTokens: number;
  maxOutputTokens: number;
  supportsImages: boolean;
  supportsDocuments: boolean;
  description: string;
}

export interface AiStudioChatTurnView {
  turnId: string;
  chatSessionId: string;
  turnIndex: number;
  requestKey: string;
  role: "user" | "assistant";
  content: string;
  attachments: AiStudioAttachmentManifestItem[];
  executionOrigin: AiStudioChatExecutionOrigin;
  executionOriginLabel: string;
  status: AiStudioChatTurnStatus;
  statusLabel: string;
  modelId: string;
  accountAlias: string;
  channelMode: AiStudioChatChannelMode;
  contextTurnCount: number;
  contextAttachmentCount: number;
  estimatedInputTokens: number;
  referencedTurnIds: string[];
  remoteMessageRef: string | null;
  savedFileName: string | null;
  savedSha256: string | null;
  sharedRef: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioChatSessionSummary {
  chatSessionId: string;
  projectId: string;
  title: string;
  modelId: string;
  accountAlias: string;
  systemInstruction: string;
  channelMode: AiStudioChatChannelMode;
  parentSessionId: string | null;
  forkedAtTurnCount: number;
  turnCount: number;
  lastMessagePreview: string;
  reconcilingTurnCount: number;
  waitingHandoffTurnCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioChatSessionDetail extends AiStudioChatSessionSummary {
  turns: AiStudioChatTurnView[];
  // R21 (#69): Optional member-channel binding & dual-stage execution metadata
  remoteSessionRef?: string | null;
  memberTurns?: AiStudioChatMemberTurnRecord[];
  memberChatStatus?: AiStudioChatMemberOverviewStatus;
}

// ============================================================
// R21 (#69): AI Studio Gemini Continuous Chat (Member Channel)
// ============================================================

export type AiStudioChatGateStage = "pre_upload" | "pre_submit";

export interface AiStudioChatGateCheckView {
  stage: AiStudioChatGateStage;
  passed: boolean;
  checkedAt: string;
  code: string | null;
  reason: string;
  accountAlias: string | null;
  modelId: string | null;
  billingConfirmed: AiStudioMemberBillingConfirmation | "unknown";
  attachmentCount: number;
  attachmentDigests: string[];
  remoteSessionRef: string | null;
}

export type AiStudioChatMemberTurnState =
  | "unsubmitted"
  | "pre_upload_verified"
  | "uploading"
  | "pre_submit_verified"
  | "submitting"
  | "outcome_unknown"
  | "completed"
  | "stopped"
  | "reconciled_completed"
  | "reconciled_unsubmitted"
  | "failed_before_submit";

export const AI_STUDIO_CHAT_MEMBER_STATE_LABELS: Readonly<
  Record<AiStudioChatMemberTurnState, string>
> = {
  unsubmitted: "未提交（已固化请求）",
  pre_upload_verified: "上传前复查通过",
  uploading: "附件分块传输中",
  pre_submit_verified: "提交前复查通过",
  submitting: "已提交等待本轮新回复",
  outcome_unknown: "结果未明（禁止重投，请先回查）",
  completed: "已完成（本轮新回复已核验）",
  stopped: "已停止（需核对可能消耗）",
  reconciled_completed: "回查确认已完成",
  reconciled_unsubmitted: "回查确认未提交（可安全重试）",
  failed_before_submit: "提交前拦截（零外部发送）",
};

export interface AiStudioChatMemberTurnRecord {
  turnId: string;
  chatSessionId: string;
  projectId: string;
  requestKey: string;
  remoteSessionRef: string | null;
  remoteMessageRef: string | null;
  boundTabId: string | null;
  priorTurnSeq: number;
  turnSeq: number | null;
  modelId: string;
  accountAlias: string;
  systemInstruction: string;
  promptText: string;
  state: AiStudioChatMemberTurnState;
  stateLabel: string;
  submissionPhase: SubmissionPhase;
  preUploadCheck: AiStudioChatGateCheckView | null;
  preSubmitCheck: AiStudioChatGateCheckView | null;
  attachmentManifest: AiStudioAttachmentManifestItem[];
  uploadedAttachmentDigests: string[];
  replyText: string | null;
  partialReplyText: string | null;
  staleReplyRejectedCount: number;
  possibleConsumption: boolean;
  stopRequestedAt: string | null;
  stopReason: string | null;
  consumptionCheckRequired: boolean;
  consumptionCheckNote: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  evidenceSummary: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioChatMemberOverviewStatus {
  ticketId: "R21-issue-69";
  projectId: string | null;
  chatSessionId: string | null;
  executionMode: "production" | "isolated_protocol_harness";
  productionUnlocked: boolean;
  r04Verdict: "adoptable" | "blocked";
  r20State: AiStudioMemberConnectionState;
  r20StateLabel: string;
  canExecuteLive: boolean;
  remoteSessionRef: string | null;
  boundTabId: string | null;
  lastTurnSeq: number;
  preUploadGateReady: boolean;
  preSubmitGateReady: boolean;
  activeUnsettledCount: number;
  stoppedPendingCheckCount: number;
  blockingReasons: string[];
  paidApiFallbackCount: 0;
  loopbackBridgeFallbackCount: 0;
  memberTurns: AiStudioChatMemberTurnRecord[];
}

export interface AiStudioChatMemberExecuteResult {
  ok: boolean;
  idempotent: boolean;
  sentToRemote: boolean;
  blockedByGate: boolean;
  code: string | null;
  reason: string;
  state: AiStudioChatMemberTurnState;
  submissionPhase: SubmissionPhase;
  turn: AiStudioChatMemberTurnRecord | null;
  session: AiStudioChatSessionDetail | null;
  userTurn: AiStudioChatTurnView | null;
  assistantTurn: AiStudioChatTurnView | null;
  forkedFromSessionId: string | null;
  externalUploadCount: number;
  staleReplyRejectedCount: number;
  paidApiFallbackCount: 0;
  loopbackBridgeFallbackCount: 0;
}

export interface AiStudioChatMemberStopResult {
  ok: boolean;
  turnId: string;
  chatSessionId: string;
  state: AiStudioChatMemberTurnState;
  submissionPhase: SubmissionPhase;
  possibleConsumption: true;
  consumptionCheckRequired: true;
  consumptionCheckNote: string;
  remoteStopConfirmed: boolean;
  turn: AiStudioChatMemberTurnRecord;
  paidApiFallbackCount: 0;
}

export interface AiStudioChatMemberReconcileResult {
  ok: boolean;
  turnId: string;
  chatSessionId: string;
  remoteSessionRef: string | null;
  outcome: "completed" | "unsubmitted" | "unknown" | "stopped";
  state: AiStudioChatMemberTurnState;
  submissionPhase: SubmissionPhase;
  canRetrySafely: boolean;
  possibleConsumption: boolean;
  staleReplyRejectedCount: number;
  duplicateResendBlocked: boolean;
  reason: string;
  turn: AiStudioChatMemberTurnRecord;
  session: AiStudioChatSessionDetail | null;
  assistantTurn: AiStudioChatTurnView | null;
  paidApiFallbackCount: 0;
}

export interface AiStudioChatPreSendDisclosure {
  chatSessionId: string | null;
  accountAlias: string;
  modelId: string;
  systemInstruction: string;
  channelMode: AiStudioChatChannelMode;
  channelModeLabel: string;
  billingStateLabel: string;
  attachedFiles: AiStudioAttachmentManifestItem[];
  excludedUnselectedNotice: string;
  otherSessionsExcluded: true;
  priorTurnsIncludedCount: number;
  estimatedInputTokens: number;
  maxContextTokens: number;
  withinContextLimit: boolean;
  localCounterCurrent: number;
  localCounterProjected: number;
  paidApiFallbackCount: 0;
  externalUploadCount: number;
  canSendDirectly: boolean;
  contextChangeRequiresFork: boolean;
  contextChangeReason: string | null;
  blockingReasons: string[];
}

export interface AiStudioChatSaveReplyResult {
  turnId: string;
  chatSessionId: string;
  fileName: string;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  savedAt: string;
}

export interface AiStudioChatShareReplyResult {
  turnId: string;
  chatSessionId: string;
  share: AgentShareBundleView;
}

// ============================================================
// V21 (#41) AI Studio Single & Multi-Speaker Speech Synthesis
// ============================================================

export type AiStudioSpeechMode = "single" | "multi_speaker";

export type AiStudioSpeechAudioFormat = "wav" | "mp3" | "ogg";

export type AiStudioSpeechExecutionOrigin =
  | "controlled_local"
  | "web_handoff"
  | "local_draft";

export type AiStudioSpeechRunStatus = "succeeded" | "failed" | "waiting_handoff";

export const AI_STUDIO_SPEECH_MODE_LABELS: Readonly<Record<AiStudioSpeechMode, string>> = {
  single: "单人旁白",
  multi_speaker: "多人对白",
};

export const AI_STUDIO_SPEECH_ORIGIN_LABELS: Readonly<
  Record<AiStudioSpeechExecutionOrigin, string>
> = {
  controlled_local: "受控本地合成",
  web_handoff: "网页接手导入",
  local_draft: "本地待导入草稿",
};

export const AI_STUDIO_SPEECH_STATUS_LABELS: Readonly<Record<AiStudioSpeechRunStatus, string>> = {
  succeeded: "已校验可播放",
  failed: "失败（已保留脚本）",
  waiting_handoff: "等待网页接手导入",
};

export interface AiStudioSpeechVoiceQualityAudit {
  status: "NOT_RUN";
  note: string;
}

export interface AiStudioSpeechVoiceOption {
  voiceId: string;
  displayName: string;
  styleTags: string[];
  supportedModes: AiStudioSpeechMode[];
  languageHint: string;
}

export interface AiStudioSpeechModelSpec {
  modelId: string;
  displayName: string;
  supportedModes: AiStudioSpeechMode[];
  maxSpeakers: number;
  maxCharsPerRun: number;
  maxDurationSeconds: number;
  supportedFormats: AiStudioSpeechAudioFormat[];
  billingCondition: string;
  accountRequirement: string;
  availableVoices: AiStudioSpeechVoiceOption[];
  channelDisclaimer: string;
}

export interface AiStudioSpeechSpeakerInput {
  roleId?: string;
  roleName: string;
  voiceId: string;
  /** R24 (#72): Optional per-role tone / reading style prompt */
  readingStyle?: string;
}

export interface AiStudioSpeechSpeakerAssignment {
  roleId: string;
  roleName: string;
  voiceId: string;
  voiceDisplayName: string;
  readingStyle?: string;
  lineCount: number;
  charCount: number;
  sampleLine: string;
}

export interface AiStudioSpeechPreservedInput {
  mode: AiStudioSpeechMode;
  modelId: string;
  speakers: AiStudioSpeechSpeakerAssignment[];
  scriptText: string;
  stylePrompt: string;
}

export interface AiStudioSpeechCatalogView {
  accountAlias: string;
  billingState: AiStudioBillingState;
  billingStateLabel: string;
  canSynthesizeDirectly: boolean;
  paidApiFallbackCount: 0;
  thirdPartyVendorCalls: 0;
  sanitizedEntryUrl: string;
  blockedReason: string | null;
  models: AiStudioSpeechModelSpec[];
}

export interface AiStudioSpeechPlanPreview {
  planHash: string;
  jobId: string | null;
  mode: AiStudioSpeechMode;
  modeLabel: string;
  modelId: string;
  modelDisplayName: string;
  accountAlias: string;
  billingState: AiStudioBillingState;
  billingStateLabel: string;
  billingCondition: string;
  maxCharsPerRun: number;
  maxDurationSeconds: number;
  maxSpeakers: number;
  charCount: number;
  estimatedDurationMs: number;
  withinLimits: boolean;
  stylePrompt: string;
  scriptText: string;
  speakers: AiStudioSpeechSpeakerAssignment[];
  sanitizedEntryUrl: string;
  canRunControlled: boolean;
  paidApiFallbackCount: 0;
  thirdPartyVendorCalls: 0;
  blockingReasons: string[];
  voiceQualityAudit: AiStudioSpeechVoiceQualityAudit;
}

export interface AiStudioSpeechRunView {
  runId: string;
  projectId: string;
  jobId: string;
  mode: AiStudioSpeechMode;
  modeLabel: string;
  modelId: string;
  speakers: AiStudioSpeechSpeakerAssignment[];
  scriptText: string;
  stylePrompt: string;
  billingState: AiStudioBillingState;
  executionOrigin: AiStudioSpeechExecutionOrigin;
  executionOriginLabel: string;
  audioPath: string | null;
  fileName: string | null;
  format: AiStudioSpeechAudioFormat | null;
  durationMs: number | null;
  sizeBytes: number | null;
  playableVerified: boolean;
  playableReason: string;
  sha256: string | null;
  status: AiStudioSpeechRunStatus;
  statusLabel: string;
  errorCode: string | null;
  errorReason: string | null;
  paidApiFallbackCount: 0;
  thirdPartyVendorCalls: 0;
  voiceQualityAudit: AiStudioSpeechVoiceQualityAudit;
  // R24 (#72): Optional honest two-dimension acceptance & ordering metadata
  platformOrigin?: AiStudioSpeechPlatformOrigin;
  fileValidityStatus?: AiStudioSpeechFileValidityStatus;
  humanListeningEvaluation?: AiStudioSpeechHumanListeningEvaluation;
  lineOrderPreserved?: boolean;
  speakerMappingIntegrity?: boolean;
  createdAt: string;
}

// ============================================================
// R24 (#72) AI Studio Single Narrator & Multi-Speaker Member Channel
// ============================================================

export type AiStudioSpeechMemberMode = "single_narrator" | "multi_speaker";

export type AiStudioSpeechPlatformOrigin = "aistudio_web";

export type AiStudioSpeechFileValidityStatus = "valid" | "invalid" | "not_generated";

export const AI_STUDIO_SPEECH_MEMBER_MODE_LABELS: Readonly<
  Record<AiStudioSpeechMemberMode, string>
> = {
  single_narrator: "单人旁白（single_narrator）",
  multi_speaker: "多人对白（multi_speaker）",
};

export const AI_STUDIO_SPEECH_FILE_VALIDITY_LABELS: Readonly<
  Record<AiStudioSpeechFileValidityStatus, string>
> = {
  valid: "文件有效性：通过（容器/时长/SHA-256 已核验）",
  invalid: "文件有效性：失败（容器损坏或截断，未覆盖旧文件）",
  not_generated: "文件有效性：未生成",
};

export interface AiStudioSpeechHumanListeningEvaluation {
  naturalness: "NOT_RUN";
  speakerDistinction: "NOT_RUN";
  humanAudited: false;
  note: string;
}

export interface AiStudioSpeechRoleConfig {
  roleId: string;
  roleName: string;
  voiceId: string;
  readingStyle: string;
}

export interface AiStudioSpeechScriptLine {
  lineIndex: number;
  roleId: string;
  roleName: string;
  voiceId: string;
  readingStyle: string;
  text: string;
  charCount: number;
}

export interface AiStudioSpeechMemberRunView {
  runId: string;
  version: number;
  projectId: string;
  jobId: string;
  stepId: string;
  requestKey: string;
  mode: AiStudioSpeechMemberMode;
  modeLabel: string;
  modelId: string;
  platformOrigin: AiStudioSpeechPlatformOrigin;
  accountAlias: string | null;
  roles: AiStudioSpeechRoleConfig[];
  scriptLines: AiStudioSpeechScriptLine[];
  scriptText: string;
  stylePrompt: string;
  lineOrderPreserved: boolean;
  speakerMappingIntegrity: boolean;
  status:
    | "succeeded"
    | "failed"
    | "cancelled"
    | "account_switched"
    | "outcome_unknown"
    | "blocked_r04";
  submissionPhase: SubmissionPhase;
  resourceState: SubmissionResourceState;
  remoteRef: string | null;
  reconcileRequired: boolean;
  previousRunId: string | null;
  previousAudioSha256: string | null;
  preservedPreviousAudio: boolean;
  preservedInput: boolean;
  audioPath: string | null;
  fileName: string | null;
  format: AiStudioSpeechAudioFormat | null;
  durationMs: number | null;
  sizeBytes: number | null;
  sha256: string | null;
  fileValidityStatus: AiStudioSpeechFileValidityStatus;
  fileValidityReason: string;
  humanListeningEvaluation: AiStudioSpeechHumanListeningEvaluation;
  errorCode: string | null;
  errorReason: string | null;
  paidApiFallbackCount: 0;
  thirdPartyVendorCalls: 0;
  loopbackBridgeFallbackCount: 0;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioSpeechMemberStatusView {
  ticketId: "R24-issue-72";
  projectId: string | null;
  platformOrigin: AiStudioSpeechPlatformOrigin;
  supportedModes: AiStudioSpeechMemberMode[];
  memberGateState: AiStudioMemberConnectionState;
  memberGateStateLabel: string;
  productionUnlocked: boolean;
  r04Verdict: "adoptable" | "blocked";
  blockingReasons: string[];
  nonDestructiveVersionedSaving: true;
  reconcileOnlyOnUnknownOutcome: true;
  paidApiFallbackCount: 0;
  thirdPartyVendorCalls: 0;
  loopbackBridgeFallbackCount: 0;
  defaultFileValidityStatus: AiStudioSpeechFileValidityStatus;
  humanListeningEvaluation: AiStudioSpeechHumanListeningEvaluation;
  latestRun: AiStudioSpeechMemberRunView | null;
  recentRuns: AiStudioSpeechMemberRunView[];
  updatedAt: string;
}

// ============================================================
// R26 (#74) AI Studio Original Music (Lyria) Member Channel Types
// ============================================================

export type AiStudioMusicOperationMode = "generate" | "variation";

export type AiStudioMusicAudioFormat = "wav" | "mp3" | "ogg";

export type AiStudioMusicPlatformOrigin = "aistudio_web";

export type AiStudioMusicEligibilityStatus =
  | "eligible"
  | "r04_blocked"
  | "member_gate_blocked"
  | "model_unavailable"
  | "region_unavailable"
  | "quota_exhausted"
  | "paid_project_required";

export const AI_STUDIO_MUSIC_ELIGIBILITY_LABELS: Record<AiStudioMusicEligibilityStatus, string> = {
  eligible: "当前可用（已核验会员资格）",
  r04_blocked: "暂未开放（需先完成接入准入核验）",
  member_gate_blocked: "待完成账号与计费核验",
  model_unavailable: "当前账号暂不可用该音乐模型",
  region_unavailable: "当前地区暂不支持该音乐模型",
  quota_exhausted: "当日可用额度已用完",
  paid_project_required: "该模型要求付费项目（已停留在原任务）",
};

export interface AiStudioMusicStyleSpec {
  genre: string;
  mood: string;
  tempoBpm?: number | null;
  instruments?: string[];
  description: string;
}

export interface AiStudioMusicEligibilityResult {
  eligible: boolean;
  status: AiStudioMusicEligibilityStatus;
  statusLabel: string;
  modelId: string;
  accountAlias: string | null;
  regionCode: string | null;
  modelAvailable: boolean;
  regionSupported: boolean;
  nonPaidEligible: boolean;
  requiresPaidProject: boolean;
  quotaRemaining: number | null;
  quotaDailyLimit: number | null;
  memberGateState: AiStudioMemberConnectionState;
  productionUnlocked: boolean;
  r04Verdict: "adoptable" | "blocked";
  blockingReasons: string[];
  channelSwitched: false;
  paidApiFallback: false;
  paidApiFallbackCount: 0;
  flowCreditsUsed: 0;
  loopbackBridgeFallbackCount: 0;
  checkedAt: string;
}

export interface AiStudioMusicDraftRecordView {
  draftId: string;
  projectId: string;
  jobId: string;
  stepId: string;
  operation: AiStudioMusicOperationMode;
  modelId: string;
  style: AiStudioMusicStyleSpec;
  parentVersionId: string | null;
  rootVersionId: string | null;
  status: "active" | "completed" | "retained_on_block" | "reconciling";
  retainedReason: string | null;
  updatedAt: string;
  createdAt: string;
}

export interface AiStudioMusicModelUsageView {
  projectId: string;
  accountAlias: string;
  modelId: string;
  dateKey: string;
  generateCount: number;
  variationCount: number;
  totalDurationMs: number;
  totalRuns: number;
  lastRunAt: string | null;
}

export interface AiStudioMusicVersionView {
  versionId: string;
  projectId: string;
  jobId: string;
  stepId: string;
  requestKey: string;
  operation: AiStudioMusicOperationMode;
  versionLabel: string;
  variationIndex: number;
  parentVersionId: string | null;
  rootVersionId: string;
  modelId: string;
  accountAlias: string;
  regionCode: string | null;
  platformOrigin: AiStudioMusicPlatformOrigin;
  style: AiStudioMusicStyleSpec;
  audioPath: string;
  fileName: string;
  format: AiStudioMusicAudioFormat;
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
  sha256: string;
  nonSilentVerified: true;
  blankPlaceholderRejected: false;
  remoteArtifactRef: string | null;
  submissionPhase: SubmissionPhase;
  resourceState: SubmissionResourceState;
  humanListeningStatus: "NOT_RUN";
  channelSwitched: false;
  paidApiFallback: false;
  paidApiFallbackCount: 0;
  flowCreditsUsed: 0;
  loopbackBridgeFallbackCount: 0;
  createdAt: string;
}

export interface AiStudioMusicMemberStatusView {
  ticketId: "R26-issue-74";
  projectId: string | null;
  platformOrigin: AiStudioMusicPlatformOrigin;
  defaultModelId: string;
  supportedOperations: AiStudioMusicOperationMode[];
  supportedFormats: AiStudioMusicAudioFormat[];
  memberGateState: AiStudioMemberConnectionState;
  memberGateStateLabel: string;
  eligibilityStatus: AiStudioMusicEligibilityStatus;
  eligibilityLabel: string;
  productionUnlocked: boolean;
  r04Verdict: "adoptable" | "blocked";
  blockingReasons: string[];
  blankPlaceholderAudioAllowed: false;
  nonDestructiveVersionedSaving: true;
  reconcileOnlyOnUnknownOutcome: true;
  channelSwitched: false;
  paidApiFallback: false;
  paidApiFallbackCount: 0;
  flowCreditsUsed: 0;
  loopbackBridgeFallbackCount: 0;
  liveOnlineVerificationStatus: "NOT_RUN";
  humanListeningStatus: "NOT_RUN";
  latestDraft: AiStudioMusicDraftRecordView | null;
  recentDrafts: AiStudioMusicDraftRecordView[];
  recentVersions: AiStudioMusicVersionView[];
  modelUsage: AiStudioMusicModelUsageView[];
  updatedAt: string;
}

// ============================================================
// V16 (#36) Flow Video Editing & Scene Delivery Types
// ============================================================

export type FlowVideoEditOperation =
  | "extend_clip"
  | "edit_video"
  | "extract_frame"
  | "arrange_scenes"
  | "export_scene_deliverable";

export type FlowVideoEditBoundaryKind =
  | "local_processing"
  | "web_handoff"
  | "cloud_regeneration";

export const FLOW_VIDEO_EDIT_BOUNDARY_LABELS: Record<FlowVideoEditBoundaryKind, string> = {
  local_processing: "本机处理·0 积分",
  web_handoff: "网页编辑器接手",
  cloud_regeneration: "云端重新生成·需核价",
};

export const FLOW_VIDEO_EDIT_OPERATION_LABELS: Record<FlowVideoEditOperation, string> = {
  extend_clip: "延长片段",
  edit_video: "修改视频",
  extract_frame: "提取帧",
  arrange_scenes: "排列场景",
  export_scene_deliverable: "预览并导出场景",
};

export type FlowVideoFramePosition = "first" | "keyframe" | "last";

export type FlowVideoSceneStatus = "draft" | "missing_clips" | "exported";

export const FLOW_VIDEO_SCENE_STATUS_LABELS: Record<FlowVideoSceneStatus, string> = {
  draft: "编排中",
  missing_clips: "存在缺失或损坏片段",
  exported: "已导出交付清单",
};

export interface FlowVideoEditCapabilityView {
  operation: FlowVideoEditOperation;
  label: string;
  defaultBoundary: FlowVideoEditBoundaryKind;
  boundaryLabel: string;
  supportedBoundaries: FlowVideoEditBoundaryKind[];
  billable: boolean;
  requiresQuote: boolean;
  providerLocked: "flow" | "local";
  thirdPartyAllowed: false;
  cloudCreditsExpected: "quote_required" | "zero";
  description: string;
  availableInOfflineMode: boolean;
  blockedReason: string | null;
}

export interface FlowVideoVersionView {
  versionId: string;
  projectId: string;
  jobId: string | null;
  stepId: string | null;
  parentClipId: string | null;
  rootClipId: string;
  operation: "original" | FlowVideoEditOperation;
  operationLabel: string;
  boundaryKind: FlowVideoEditBoundaryKind;
  boundaryLabel: string;
  origin: string;
  provider: "flow" | "local";
  modelId: string;
  durationSeconds: number | null;
  resolution: string | null;
  aspectRatio: string | null;
  creditPool: string | null;
  quotedCredits: number | null;
  actualCredits: number | null;
  cloudCreditsUsed: number;
  quoteSpecKey: string | null;
  quoteExpiresAt: string | null;
  remoteId: string | null;
  remoteArtifactRef: string | null;
  handoffRef: string | null;
  title: string;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  shortSha256: string;
  openable: boolean;
  isOriginal: boolean;
  framePosition: FlowVideoFramePosition | null;
  frameTimestampMs: number | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FlowSceneClipView {
  clipEntryId: string;
  sceneId: string;
  clipOrder: number;
  versionId: string;
  sourceClipId: string;
  parentClipId: string | null;
  operation: "original" | FlowVideoEditOperation;
  origin: string;
  boundaryKind: FlowVideoEditBoundaryKind;
  boundaryLabel: string;
  title: string;
  relativePath: string;
  mimeType: string;
  expectedSha256: string;
  shortSha256: string;
  durationSeconds: number | null;
  remoteId: string | null;
  remoteArtifactRef: string | null;
  filePresent: boolean | null;
  sha256Matched: boolean | null;
  createdAt: string;
}

export interface FlowSceneMissingClipView {
  clipOrder: number;
  clipEntryId: string;
  versionId: string;
  sourceClipId: string;
  title: string;
  relativePath: string;
  expectedSha256: string;
  actualSha256: string | null;
  remoteId: string | null;
  remoteArtifactRef: string | null;
  issue: "missing_on_disk" | "sha256_mismatch" | "corrupted_container" | "path_forbidden";
  reason: string;
  recommendedAction: "redownload_only";
  regenerateCalls: 0;
}

export interface FlowVideoSceneView {
  sceneId: string;
  projectId: string;
  title: string;
  description: string | null;
  clips: FlowSceneClipView[];
  clipCount: number;
  totalDurationSeconds: number;
  parityHash: string;
  status: FlowVideoSceneStatus;
  statusLabel: string;
  missingClips: FlowSceneMissingClipView[];
  lastExportPath: string | null;
  lastExportSha256: string | null;
  lastExportedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FlowSceneExportManifestClip {
  clipOrder: number;
  versionId: string;
  sourceClipId: string;
  parentClipId: string | null;
  operation: "original" | FlowVideoEditOperation;
  origin: string;
  boundaryKind: FlowVideoEditBoundaryKind;
  title: string;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  durationSeconds: number | null;
  remoteId: string | null;
  remoteArtifactRef: string | null;
}

export interface FlowSceneExportManifest {
  manifestSchemaVersion: 1;
  sceneId: string;
  sceneTitle: string;
  projectId: string;
  exportedAt: string;
  operation: "export_scene_deliverable";
  boundaryKind: "local_processing";
  cloudCreditsUsed: 0;
  regenerateCalls: 0;
  thirdPartyEndpointsUsed: 0;
  parityHash: string;
  previewMatchesExport: true;
  totalClips: number;
  totalDurationSeconds: number;
  clips: FlowSceneExportManifestClip[];
}

export interface FlowVideoScenesSnapshotSummary {
  capabilities: FlowVideoEditCapabilityView[];
  versions: FlowVideoVersionView[];
  scenes: FlowVideoSceneView[];
  missingClipCount: number;
  exportedSceneCount: number;
}

// V17 (#37): Unified Flow Disconnected Item Reconcile & Redownload-Only Recovery Types
export type FlowRemoteEvidenceState =
  | "remote_unknown"
  | "remote_still_running"
  | "remote_succeeded"
  | "remote_confirmed_not_submitted";

export type FlowRecoveryDecision =
  | "waiting"
  | "redownload_only"
  | "retry_unsubmitted"
  | "completed"
  | "blocked"
  | "queued";

export interface FlowContinuationGuardView {
  allowed: boolean;
  checkedPause: boolean;
  checkedPolicy: boolean;
  checkedQuote: boolean;
  pausedByUser: boolean;
  policyBlocked: boolean;
  quoteBlocked: boolean;
  blockedCode: HubErrorCode | null;
  blockedReason: string | null;
  summary: string;
}

export interface FlowRecoveryItemDecisionView {
  itemKind: "image" | "video";
  stepId: string;
  itemIndex: number;
  totalItems: number;
  status: string;
  statusLabel: string;
  remoteEvidence: FlowRemoteEvidenceState | null;
  decision: FlowRecoveryDecision;
  decisionLabel: string;
  remoteId: string | null;
  remoteArtifactRef: string | null;
  openable: boolean;
  holdReservation: boolean;
  heldReservationCreditsMinor: number;
  possibleChargeWarning: string | null;
  canReconcile: boolean;
  canRedownloadOnly: boolean;
  canRetryUnsubmitted: boolean;
  blindRetryBlocked: boolean;
  regenerations: number;
  settlementEntriesCount: number;
  officialVerifyUrl: string;
  nextCheckHint: string | null;
}

export interface FlowRecoverySummary {
  jobId: string;
  itemKind: "image" | "video" | "mixed";
  totalItems: number;
  completedCount: number;
  preservedOpenableCount: number;
  reconcilingCount: number;
  redownloadNeededCount: number;
  pausedOrQueuedCount: number;
  confirmedUnsubmittedCount: number;
  heldReservationCount: number;
  heldReservationCreditsMinor: number;
  heldReservationDisplay: string;
  possibleChargeWarning: string | null;
  blindRetryBlocked: boolean;
  regenerationCount: number;
  settlementCountByAttempt: Record<string, number>;
  maxSettlementEntriesForAnyAttempt: number;
  exactlyOnceSettled: boolean;
  officialVerifyUrl: string;
  continuationGuard: FlowContinuationGuardView;
  items: FlowRecoveryItemDecisionView[];
}

// V22 (#42): Audio Transcription & Timestamped Summary
export type AiStudioAudioFormat = "wav" | "mp3" | "m4a" | "ogg" | "flac";

export type AiStudioAudioDurationSource = "container_header" | "unknown";

export type AiStudioAudioExecutionOrigin =
  | "controlled_transcribe"
  | "web_handoff_import"
  | "local_draft";

export const AI_STUDIO_AUDIO_ORIGIN_LABELS: Record<AiStudioAudioExecutionOrigin, string> = {
  controlled_transcribe: "受控转写（离线/驱动）",
  web_handoff_import: "网页接手导入",
  local_draft: "本地草稿",
};

export type AiStudioAudioTranscriptStatus =
  | "draft"
  | "waiting_handoff"
  | "completed"
  | "failed";

export const AI_STUDIO_AUDIO_STATUS_LABELS: Record<AiStudioAudioTranscriptStatus, string> = {
  draft: "本地草稿",
  waiting_handoff: "待网页接手",
  completed: "已完成",
  failed: "失败已保留",
};

export type AiStudioAudioTimestampStatus = "verified" | "unknown";

export type AiStudioAudioExportFormat = "md" | "json" | "srt" | "vtt" | "minutes_md";

export interface AiStudioAudioSegmentInput {
  label?: string | null;
  text: string;
  startMs?: number | string | null;
  endMs?: number | string | null;
  startTime?: string | number | null;
  endTime?: string | number | null;
  timestampText?: string | null;
  /** R25 (#73): 显式标记不可辨识片段（亦自动识别 [不可辨识] / [听不清] / [inaudible]） */
  unintelligible?: boolean | null;
}

export interface AiStudioAudioReviewRange {
  startMs: number;
  endMs: number;
  durationMs: number;
}

export interface AiStudioAudioSegmentView {
  segmentIndex: number;
  label: string | null;
  text: string;
  startMs: number | null;
  endMs: number | null;
  timestampDisplay: string;
  timestampStatus: AiStudioAudioTimestampStatus;
  reviewRangeMs: AiStudioAudioReviewRange | null;
  validationNote: string | null;
  /** R25 (#73): 是否属于不可辨识片段 */
  unintelligible?: boolean;
}

export interface AiStudioAudioActionItemInput {
  text: string;
  owner?: string | null;
  startMs?: number | string | null;
  endMs?: number | string | null;
  timestampText?: string | null;
  unintelligible?: boolean | null;
}

export interface AiStudioAudioActionItemView {
  index: number;
  text: string;
  owner: string | null;
  startMs: number | null;
  endMs: number | null;
  timestampDisplay: string;
  timestampStatus: AiStudioAudioTimestampStatus;
  unintelligible: boolean;
  validationNote: string | null;
}

export interface AiStudioAudioMinutesView {
  summary: string;
  keyPoints: string[];
  actionItems: AiStudioAudioActionItemView[];
  verifiedActionItemCount: number;
  unknownActionItemCount: number;
}

export interface AiStudioAudioUnintelligibleItem {
  segmentIndex: number;
  text: string;
  timestampDisplay: string;
  timestampStatus: AiStudioAudioTimestampStatus;
  startMs: number | null;
  endMs: number | null;
}

export interface AiStudioAudioUploadDisclosure {
  uploadAllowed: boolean;
  uploadCalls: 0;
  paidApiFallbackCount: 0;
  fileName: string | null;
  displayLocation: string | null;
  format: AiStudioAudioFormat | null;
  mimeType: string | null;
  sizeBytes: number | null;
  audioSha256: string | null;
  durationMs: number | null;
  durationSource: AiStudioAudioDurationSource;
  durationDisplay: string;
  uploadScopeSummary: string;
  authorized: boolean;
  destinationOrigin: string;
  accountAlias: string;
  billingState: AiStudioMemberBillingConfirmation | "paid_project_detected" | "billing_unknown";
  billingStateLabel: string;
  userConsentGranted: boolean;
  consentState: "granted" | "refused" | "pending";
  memberGateState: AiStudioMemberConnectionState;
  memberGateReason: string;
  blockers: string[];
  errorCode: string | null;
}

export type AiStudioAudioPreservationState =
  | "none"
  | "preserved_cancelled"
  | "preserved_limit_exceeded"
  | "preserved_account_switched"
  | "preserved_session_changed"
  | "outcome_unknown_query_only";

export interface AiStudioAudioSeekResult {
  allowed: boolean;
  targetMs: number | null;
  displayTime: string;
  durationMs: number | null;
  matchedSegmentIndex: number | null;
  matchedSegmentText: string | null;
  reason: string | null;
}

export interface AiStudioAudioSubtitleExportResult {
  format: AiStudioAudioExportFormat;
  fileName: string;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  cueCount: number;
  skippedUnknownCount: number;
  unintelligibleCount: number;
  savedAt: string;
}

export interface AiStudioAudioMemberRunResult {
  ok: boolean;
  status:
    | "completed"
    | "r04_blocked"
    | "upload_blocked"
    | "outcome_unknown"
    | "cancelled"
    | "limit_exceeded"
    | "account_switched"
    | "session_changed"
    | "failed";
  executionChannel: "member_native_messaging_ipc" | "none";
  productionUnlocked: boolean;
  uploadCalls: number;
  paidApiFallbackCount: 0;
  resubmitted: false;
  queryOnly: boolean;
  preservationState: AiStudioAudioPreservationState;
  preservedPriorTranscript: boolean;
  disclosure: AiStudioAudioUploadDisclosure;
  transcript: AiStudioAudioTranscriptView | null;
  minutes: AiStudioAudioMinutesView | null;
  unintelligibleSegments: AiStudioAudioUnintelligibleItem[];
  remoteSessionRef: string | null;
  requestKey: string | null;
  submissionPhase: SubmissionPhase | null;
  message: string;
  errorCode: string | null;
}

export interface AiStudioAudioInspectionResult {
  ok: boolean;
  authorized: boolean;
  blockers: string[];
  errorCode: string | null;
  fileName: string | null;
  displayLocation: string | null;
  pathFingerprint: string | null;
  format: AiStudioAudioFormat | null;
  mimeType: string | null;
  sizeBytes: number | null;
  audioSha256: string | null;
  durationMs: number | null;
  durationSource: AiStudioAudioDurationSource;
  durationDisplay: string;
  accountAlias: string;
  destinationOrigin: string;
  maxSizeBytes: number;
  maxDurationMs: number;
  externalUploadCount: 0;
  paidApiFallbackCount: 0;
}

export interface AiStudioAudioTranscriptView {
  transcriptId: string;
  projectId: string;
  jobId: string | null;
  fileName: string;
  audioDisplayLocation: string;
  audioFormat: AiStudioAudioFormat;
  mimeType: string;
  audioSha256: string;
  durationMs: number | null;
  durationSource: AiStudioAudioDurationSource;
  durationDisplay: string;
  sizeBytes: number;
  accountAlias: string;
  destinationOrigin: string;
  executionOrigin: AiStudioAudioExecutionOrigin;
  executionOriginLabel: string;
  status: AiStudioAudioTranscriptStatus;
  statusLabel: string;
  transcriptText: string;
  summaryText: string;
  segments: AiStudioAudioSegmentView[];
  verifiedTimestampCount: number;
  unknownTimestampCount: number;
  receiptHash: string | null;
  requestKey: string | null;
  remoteRef: string | null;
  savedFileName: string | null;
  savedFormat: AiStudioAudioExportFormat | null;
  savedSha256: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  externalUploadCount: number;
  paidApiFallbackCount: 0;
  createdAt: string;
  updatedAt: string;
  /** R25 (#73): 结构化会议/内容纪要 */
  minutes?: AiStudioAudioMinutesView | null;
  /** R25 (#73): 不可辨识片段索引 */
  unintelligibleSegments?: AiStudioAudioUnintelligibleItem[];
  unintelligibleCount?: number;
  /** R25 (#73): 取消/超限/换号/会话变更时保留已有结果的状态 */
  preservationState?: AiStudioAudioPreservationState;
}

export interface AiStudioAudioSaveResult {
  transcriptId: string;
  fileName: string;
  format: AiStudioAudioExportFormat;
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  savedAt: string;
  cueCount?: number;
  skippedUnknownCount?: number;
  unintelligibleCount?: number;
}

export interface AiStudioAudioReviewClipView {
  transcriptId: string;
  segmentIndex: number;
  available: boolean;
  timestampStatus: AiStudioAudioTimestampStatus;
  timestampDisplay: string;
  reviewRangeMs: AiStudioAudioReviewRange | null;
  audioDisplayLocation: string;
  audioSha256: string;
  durationMs: number | null;
  excerpt: string;
  reason: string | null;
}

// ============================================================
// V24 (#44) AI Studio Music (Lyria), Video, Live & Experiments
// ============================================================

export type AiStudioExperimentEntryId =
  | "lyria_music"
  | "aistudio_video_gen_understand"
  | "aistudio_live"
  | "aistudio_build"
  | "aistudio_agents";

export type AiStudioExperimentToolTab = "music" | "video" | "experiments";

export type AiStudioBillingBoundary =
  | "ai_studio_web_membership"
  | "developer_paid_api"
  | "flow_credits";

export const AI_STUDIO_BILLING_BOUNDARY_LABELS: Record<AiStudioBillingBoundary, string> = {
  ai_studio_web_membership: "AI Studio 网页会员权益（非付费核验）",
  developer_paid_api: "开发者付费 API（严禁自动回退）",
  flow_credits: "Flow 独立积分池（不自动跨渠道切换）",
};

export type AiStudioExperimentAvailability =
  | "direct"
  | "web_handoff"
  | "draft_only"
  | "blocked";

export const AI_STUDIO_EXPERIMENT_AVAILABILITY_LABELS: Record<
  AiStudioExperimentAvailability,
  string
> = {
  direct: "受控直连可用",
  web_handoff: "需网页接手",
  draft_only: "仅本地草稿",
  blocked: "默认安全阻断",
};

export interface AiStudioDevicePermissionState {
  microphone: boolean;
  camera: boolean;
  screenShare: boolean;
  defaultState: "denied";
}

export interface AiStudioExperimentSafetyGates {
  autoDeviceEnabled: false;
  autoPaidEnabled: false;
  autoDeployOrPublish: false;
  linkOnlyIsDirectVerified: false;
  paidApiFallbackCount: 0;
}

export interface AiStudioExperimentEntryMatrixItem {
  entryId: AiStudioExperimentEntryId;
  toolId: AiStudioExperimentToolTab;
  title: string;
  subtitle: string;
  officialUrl: string;
  accountCondition: string;
  devicePermissions: AiStudioDevicePermissionState;
  requiresDevicePermission: boolean;
  requiresDeployOrPublishAuth: boolean;
  billingBoundary: AiStudioBillingBoundary;
  billingBoundaryLabel: string;
  billingComparisonNote: string;
  separatedFromPlatforms: string[];
  inputs: string[];
  outputs: string[];
  manualAvailability: AiStudioExperimentAvailability;
  manualAvailabilityLabel: string;
  agentAvailability: AiStudioExperimentAvailability;
  agentAvailabilityLabel: string;
  blockedReason: string | null;
  handoffPath: string;
  retestCondition: string;
  autoDeviceEnabled: false;
  autoPaidEnabled: false;
  autoDeployOrPublish: false;
  linkOnlyIsDirectVerified: false;
  paidApiFallbackCount: 0;
  verifiedAt: string | null;
  verificationOrigin: "controlled_verification" | "web_handoff_only" | "not_run_online";
}

export type AiStudioExperimentMediaKind =
  | "audio_wav"
  | "audio_mp3"
  | "video_mp4"
  | "video_webm"
  | "video_analysis"
  | "web_handoff_draft"
  | "none";

export type AiStudioExperimentChannelKind =
  | "ai_studio_web_membership"
  | "web_handoff"
  | "local_draft";

export type AiStudioExperimentExecutionOrigin =
  | "controlled_direct"
  | "web_handoff"
  | "manual_import"
  | "local_draft";

export interface AiStudioVideoAnalysisPayload {
  summary: string;
  segments?: Array<{
    startMs: number | null;
    endMs: number | null;
    timestampStatus: "verified" | "unknown";
    label: string;
  }>;
  tags?: string[];
  sourceModel?: string;
}

export interface AiStudioExperimentRecordView {
  recordId: string;
  projectId: string;
  entryId: AiStudioExperimentEntryId;
  toolId: AiStudioExperimentToolTab;
  jobId: string | null;
  handoffRef: string | null;
  channelKind: AiStudioExperimentChannelKind;
  executionOrigin: AiStudioExperimentExecutionOrigin;
  draftId: string | null;
  promptText: string;
  sanitizedUrl: string;
  mediaPath: string | null;
  mediaKind: AiStudioExperimentMediaKind;
  mimeType: string | null;
  sizeBytes: number;
  sha256: string | null;
  playableVerified: boolean;
  verificationSummary: string;
  analysis: AiStudioVideoAnalysisPayload | null;
  autoDeviceEnabled: false;
  autoPaidEnabled: false;
  autoDeployOrPublish: false;
  linkOnlyIsDirectVerified: false;
  paidApiFallbackCount: 0;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioExperimentsSummary {
  entries: AiStudioExperimentEntryMatrixItem[];
  recentRecords: AiStudioExperimentRecordView[];
  recordCount: number;
  safetyGates: AiStudioExperimentSafetyGates;
  billingBoundaryLabels: Record<AiStudioBillingBoundary, string>;
  evaluatedAt: string;
}

// ============================================================
// R27 (#75) AI Studio Dual Video Capability Types
// (Video Understanding vs Video Creation — strictly separated & Flow-isolated)
// ============================================================

export type AiStudioVideoCapabilityId = "understand_video" | "create_video";

export type AiStudioVideoChannelLocked = "aistudio_web";

export type AiStudioVideoAvailabilityStatus =
  | "r04_blocked"
  | "paused_gate"
  | "verified_isolated"
  | "unavailable";

export type AiStudioVideoExecutionState =
  | "not_run"
  | "r04_blocked"
  | "disclosure_pending"
  | "cancelled_zero_upload"
  | "outcome_unknown"
  | "completed_verified"
  | "failed_verified"
  | "reconciled_completed"
  | "reconciled_not_submitted";

export interface AiStudioVideoStoryboardShot {
  shotIndex: number;
  startMs: number | null;
  endMs: number | null;
  timestampStatus: "verified" | "unknown";
  description: string;
  contentCheckSummary: string | null;
  validationNote: string | null;
}

export interface AiStudioVideoSpec {
  format: "mp4" | "webm";
  mimeType: "video/mp4" | "video/webm";
  sizeBytes: number;
  sha256: string;
  durationMs: number;
  width: number;
  height: number;
  fps: number | null;
  majorBrand: string | null;
  boxes: string[];
}

export interface AiStudioVideoUploadDisclosure {
  fileName: string;
  format: "mp4" | "webm";
  sizeBytes: number;
  durationMs: number;
  sourceArtifactSha256: string;
  destinationOrigin: "https://aistudio.google.com";
  accountAlias: string;
  summary: string;
}

export interface AiStudioVideoCreationEligibility {
  eligible: boolean;
  nonPaidConfirmed: boolean;
  billingChannel: "aistudio_web_membership";
  quotaSummary: string;
  quotaRemaining: number | null;
  reason: string | null;
  checkedAt: string;
}

export interface AiStudioVideoUnderstandingStatus {
  capabilityId: "understand_video";
  memberGateState: AiStudioMemberConnectionState;
  memberGateLabel: string;
  productionUnlocked: boolean;
  availabilityStatus: AiStudioVideoAvailabilityStatus;
  liveOnlineStatus: "NOT_RUN";
  channelLocked: AiStudioVideoChannelLocked;
  disclosureRequiredBeforeUpload: true;
  lastRunId: string | null;
  lastRunState: AiStudioVideoExecutionState;
  lastSourceSha256: string | null;
  lastDurationMs: number | null;
  verifiedShotCount: number;
  unknownShotCount: number;
  uploadCount: number;
  blockedReason: string | null;
  updatedAt: string;
}

export interface AiStudioVideoCreationStatus {
  capabilityId: "create_video";
  memberGateState: AiStudioMemberConnectionState;
  memberGateLabel: string;
  productionUnlocked: boolean;
  availabilityStatus: AiStudioVideoAvailabilityStatus;
  liveOnlineStatus: "NOT_RUN";
  channelLocked: AiStudioVideoChannelLocked;
  billingEligible: boolean;
  nonPaidConfirmed: boolean;
  quotaSummary: string;
  flowCrossChargeCount: 0;
  paidApiFallbackCount: 0;
  lastRunId: string | null;
  lastRunState: AiStudioVideoExecutionState;
  lastOutputSha256: string | null;
  lastDurationMs: number | null;
  lastResolution: string | null;
  pendingOutcomeUnknownCount: number;
  blockedReason: string | null;
  updatedAt: string;
}

export interface AiStudioVideoDualStatus {
  ticketId: "R27-issue-75";
  projectId: string | null;
  platform: "aistudio";
  channelLocked: AiStudioVideoChannelLocked;
  r04Verdict: AiStudioFeasibilityVerdict;
  r04BlockingReasons: string[];
  productionUnlocked: boolean;
  understanding: AiStudioVideoUnderstandingStatus;
  creation: AiStudioVideoCreationStatus;
  understandingDoesNotSubstituteCreation: true;
  flowCrossChannelBlocked: true;
  flowCrossChargeCount: 0;
  paidApiFallbackCount: 0;
  loopbackFallbackCount: 0;
  requiresUserDeployServer: false;
  openTcpPort: false;
  summaryZh: string;
  updatedAt: string;
}

export interface AiStudioVideoMemberRunRecord {
  runId: string;
  projectId: string;
  capabilityId: AiStudioVideoCapabilityId;
  requestKey: string;
  state: AiStudioVideoExecutionState;
  submissionPhase: SubmissionPhase;
  channelLocked: AiStudioVideoChannelLocked;
  accountAlias: string;
  modelName: string | null;
  promptText: string;
  sourceArtifactSha256: string | null;
  sourceDurationMs: number | null;
  sourceFormat: "mp4" | "webm" | null;
  sourceDisplayName: string | null;
  uploadCalls: number;
  storyboardShots: AiStudioVideoStoryboardShot[];
  summaryText: string | null;
  outputSpec: AiStudioVideoSpec | null;
  outputFileName: string | null;
  outputSha256: string | null;
  remoteSessionRef: string | null;
  remoteTaskRef: string | null;
  flowCrossChargeCount: 0;
  paidApiFallbackCount: 0;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

// ============================================================
// R29 (#77): AI Studio Live, Build & Agents Member Channel Types
// ============================================================

export type AiStudioExperimentSubitemId = "live" | "build" | "agents";

export type AiStudioSubitemGateStatus = "verified_ready" | "blocked";

export type AiStudioLiveSessionState =
  | "idle"
  | "consent_denied"
  | "active"
  | "stopped"
  | "disconnected";

export interface AiStudioSubitemEvidenceRecord {
  membershipVerified: boolean;
  permissionVerified: boolean;
  independentUsageRecorded: boolean;
  realReceiptRecorded: boolean;
  membershipEvidence: string | null;
  permissionEvidence: string | null;
  usageEvidence: string | null;
  receiptRef: string | null;
  updatedAt: string | null;
}

export interface AiStudioSubitemEligibilityView {
  subitemId: AiStudioExperimentSubitemId;
  entryId: "aistudio_live" | "aistudio_build" | "aistudio_agents";
  toolId: "experiments";
  title: string;
  subtitle: string;
  status: AiStudioSubitemGateStatus;
  statusLabel: string;
  r04Verdict: "adoptable" | "blocked";
  r20State: string;
  productionUnlocked: boolean;
  inferredFromChatForbidden: true;
  chatReadyIgnored: boolean;
  evidence: AiStudioSubitemEvidenceRecord;
  missingEvidence: string[];
  blockingReasons: string[];
  liveOnlineStatus: "NOT_RUN" | "verified";
  panelStatusText: string;
  safetySummary: string;
  requiresDeviceConsent: boolean;
  autoPublishBlocked: true;
  autoDeployBlocked: true;
  extraServiceProvisioned: false;
}

export interface AiStudioLiveSessionSnapshot {
  sessionId: string;
  projectId: string;
  state: AiStudioLiveSessionState;
  microphoneGranted: boolean;
  cameraGranted: boolean;
  captureStarted: boolean;
  captureActive: boolean;
  captureCalls: number;
  disconnectReason: string | null;
  receiptRef: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioVideoReconcileResult {
  ok: boolean;
  runId: string | null;
  capabilityId: AiStudioVideoCapabilityId | null;
  requestKey: string | null;
  remoteSessionRef: string | null;
  remoteTaskRef: string | null;
  previousPhase: SubmissionPhase | null;
  resolvedPhase: SubmissionPhase | null;
  resolvedState: AiStudioVideoExecutionState;
  reconcileOnlyZeroRegeneration: true;
  resubmitBlocked: true;
  flowCrossChargeCount: 0;
  paidApiFallbackCount: 0;
  outputSpec: AiStudioVideoSpec | null;
  outputFileName: string | null;
  summary: string;
  updatedAt: string;
}

export interface AiStudioBuildPrototypeFileInfo {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
  securityCheckPassed: boolean;
  securityIssues: string[];
}

export interface AiStudioBuildPrototypeResult {
  bundleId: string;
  projectId: string;
  title: string;
  entryFile: string;
  files: AiStudioBuildPrototypeFileInfo[];
  manifestSha256: string;
  outputDir: string | null;
  runnableLocally: boolean;
  staticSecurityPassed: boolean;
  autoPublishBlocked: true;
  autoDeployBlocked: true;
  extraServiceProvisioned: false;
  autoPublishCalls: 0;
  autoDeployCalls: 0;
  blockedActions: string[];
  receiptRef: string;
  createdAt: string;
}

export interface AiStudioAgentTraceStep {
  stepIndex: number;
  stepId: string;
  action: string;
  status: "passed" | "blocked" | "unknown" | "failed";
  submissionPhase: SubmissionPhase;
  summary: string;
  timestamp: string;
}

export interface AiStudioAgentTaskRunResult {
  runId: string;
  projectId: string;
  requestKey: string;
  taskTitle: string;
  status: "completed" | "blocked" | "outcome_unknown" | "unsubmitted";
  submissionPhase: SubmissionPhase;
  trace: AiStudioAgentTraceStep[];
  finalReceipt: {
    receiptRef: string;
    terminalState: string;
    summary: string;
    recordedAt: string;
  } | null;
  autoPublishBlocked: true;
  autoDeployBlocked: true;
  privilegeEscalationBlocked: true;
  extraServiceProvisioned: false;
  unauthorizedExternalActions: 0;
  blockedActions: string[];
  canRetrySafely: boolean;
  duplicateResubmitBlocked: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioExperimentsMemberOverview {
  ticketId: "R29-issue-77";
  projectId: string | null;
  productionUnlocked: boolean;
  r04Verdict: "adoptable" | "blocked";
  r20State: string;
  inferredFromChatForbidden: true;
  autoPublishBlocked: true;
  autoDeployBlocked: true;
  extraServiceProvisioned: false;
  liveCaptureDefaultDenied: true;
  paidApiFallbackCount: 0;
  loopbackBridgeFallbackCount: 0;
  liveOnlineStatus: "NOT_RUN";
  subitems: AiStudioSubitemEligibilityView[];
  recentLiveSessions: AiStudioLiveSessionSnapshot[];
  recentBuildBundles: AiStudioBuildPrototypeResult[];
  recentAgentRuns: AiStudioAgentTaskRunResult[];
  evaluatedAt: string;
}

// ============================================================
// V20 (#40) AI Studio Nano Banana Image & Iterative Editing Types
// ============================================================

export type AiStudioImageModelId = "nano-banana" | "nano-banana-pro";

export type AiStudioImageAspectRatio = "1:1" | "16:9" | "9:16" | "4:3" | "3:4";

export type AiStudioImageChannelKind = "ai_studio_web";

export type AiStudioImageProviderLock = "aistudio_web";

export type AiStudioImageRunMode = "controlled" | "web_handoff" | "local_draft";

export type AiStudioImageExecutionOrigin =
  | "draft"
  | "waiting_web_handoff"
  | "generated_controlled"
  | "imported_web_handoff"
  | "failed";

export const AI_STUDIO_IMAGE_ORIGIN_LABELS: Record<AiStudioImageExecutionOrigin, string> = {
  draft: "本地草稿（未生成）",
  waiting_web_handoff: "待网页接手（未生成）",
  generated_controlled: "受控生成（已核验）",
  imported_web_handoff: "网页接手导入（已核验）",
  failed: "执行失败（未覆盖原件）",
};

export const AI_STUDIO_IMAGE_ASPECT_RATIOS: readonly AiStudioImageAspectRatio[] = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
] as const;

export interface AiStudioImageModelSpec {
  modelId: AiStudioImageModelId;
  displayName: string;
  supportsReferenceImages: boolean;
  maxReferenceImages: number;
  maxCountPerRun: number;
  supportedAspectRatios: AiStudioImageAspectRatio[];
  channelKind: AiStudioImageChannelKind;
  providerLocked: AiStudioImageProviderLock;
  limitsSummary: string;
  description: string;
}

export interface AiStudioImageVersionView {
  versionId: string;
  projectId: string;
  chainId: string;
  parentVersionId: string | null;
  revisionIndex: number;
  modelId: AiStudioImageModelId;
  prompt: string;
  aspectRatio: AiStudioImageAspectRatio;
  count: number;
  referenceInputs: AiStudioAttachmentManifestItem[];
  channelKind: AiStudioImageChannelKind;
  providerLocked: AiStudioImageProviderLock;
  flowFallbackCount: 0;
  paidApiFallbackCount: 0;
  executionOrigin: AiStudioImageExecutionOrigin;
  executionOriginLabel: string;
  accountAlias: string;
  billingState: AiStudioBillingState;
  billingStateLabel: string;
  originalSha256: string | null;
  artifactPath: string | null;
  fileName: string | null;
  sha256: string | null;
  mimeType: string | null;
  format: "png" | "jpeg" | "webp" | "unknown";
  width: number | null;
  height: number | null;
  sizeBytes: number | null;
  isVerifiedReal: boolean;
  isSelected: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
}

export interface AiStudioImageInspectResult {
  models: AiStudioImageModelSpec[];
  activeModel: AiStudioImageModelSpec;
  accountAlias: string;
  billingState: AiStudioBillingState;
  billingStateLabel: string;
  surfaceVerificationState: AiStudioSurfaceVerificationState;
  surfaceVerificationLabel: string;
  channelKind: AiStudioImageChannelKind;
  providerLocked: AiStudioImageProviderLock;
  sanitizedEntryUrl: string;
  aspectRatio: AiStudioImageAspectRatio;
  count: number;
  referenceInputs: AiStudioAttachmentManifestItem[];
  controlledDriverAvailable: boolean;
  canAutoSubmit: boolean;
  blockingReasons: string[];
  flowFallbackCount: 0;
  paidApiFallbackCount: 0;
  // R22 (#70): Exclusive AI Studio image member channel status
  imageMemberChannel?: AiStudioImageMemberChannelStatus;
}

export interface AiStudioImagePreviewResult {
  versionId: string;
  chainId: string;
  revisionIndex: number;
  fileName: string;
  mimeType: string;
  width: number;
  height: number;
  sizeBytes: number;
  sha256: string;
  originalSha256: string | null;
  executionOrigin: AiStudioImageExecutionOrigin;
  dataUrl: string;
}

// ============================================================
// R22 (#70): AI Studio Nano Banana Member Channel, Lineage & R06 Reconcile Types
// ============================================================

export type AiStudioImageMemberTurnState =
  | "unsubmitted"
  | "outcome_unknown"
  | "accepted"
  | "saved"
  | "failed"
  | "cancelled";

export const AI_STUDIO_IMAGE_MEMBER_TURN_STATE_LABELS: Record<
  AiStudioImageMemberTurnState,
  string
> = {
  unsubmitted: "明确未提交（可安全重试）",
  outcome_unknown: "结果未明（仅允许按原会话核对，禁止盲目重投）",
  accepted: "已受理（等待回传结果，禁止重投）",
  saved: "已核验并保存原图",
  failed: "执行失败（前序版本已保留）",
  cancelled: "已取消（前序版本已保留）",
};

export const AI_STUDIO_IMAGE_CHANNEL_ISOLATION_BADGE =
  "AI Studio 独立渠道（不混用 Flow）" as const;

export interface AiStudioImageModelUsageRecord {
  modelId: AiStudioImageModelId;
  displayName: string;
  platform: "aistudio";
  channelLocked: AiStudioImageProviderLock;
  flowCrossChargeCount: 0;
  verifiedCount: number;
  draftCount: number;
  failedOrCancelledCount: number;
  outcomeUnknownCount: number;
  lastUsedAt: string | null;
}

export interface AiStudioImageLineageNode {
  versionId: string;
  chainId: string;
  parentVersionId: string | null;
  revisionIndex: number;
  modelId: AiStudioImageModelId;
  accountAlias: string;
  provenance: AiStudioImageProviderLock;
  isVerifiedReal: boolean;
  originalSha256: string | null;
  sha256: string | null;
  executionOrigin: AiStudioImageExecutionOrigin;
  createdAt: string;
}

export interface AiStudioImageLineageChain {
  chainId: string;
  rootVersionId: string;
  originalSha256: string | null;
  latestRevisionIndex: number;
  nodeCount: number;
  nodes: AiStudioImageLineageNode[];
}

export interface AiStudioImageMemberTurnView {
  turnId: string;
  projectId: string;
  jobId: string;
  stepId: string;
  requestKey: string;
  operation: "generate" | "edit";
  chainId: string;
  parentVersionId: string | null;
  versionId: string | null;
  modelId: AiStudioImageModelId;
  accountAlias: string;
  remoteSessionRef: string | null;
  remoteTaskRef: string | null;
  submissionPhase: SubmissionPhase;
  submissionPhaseLabel: string;
  status: AiStudioImageMemberTurnState;
  statusLabel: string;
  platform: "aistudio";
  channelLocked: AiStudioImageProviderLock;
  flowCrossChargeCount: 0;
  errorCode: string | null;
  errorMessage: string | null;
  evidenceSummary: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioImageMemberChannelStatus {
  ticketId: "R22-issue-70";
  platform: "aistudio";
  channelLocked: AiStudioImageProviderLock;
  providerLocked: AiStudioImageProviderLock;
  channelIsolationBadge: string;
  memberGateState: AiStudioMemberConnectionState;
  memberGateLabel: string;
  productionUnlocked: boolean;
  r04Verdict: "adoptable" | "blocked";
  executionMode: "production" | "isolated_protocol_harness";
  canSubmitMemberOnline: boolean;
  flowCrossChargeCount: 0;
  flowFallbackCount: 0;
  paidApiFallbackCount: 0;
  blockingReasons: string[];
  modelUsageByModel: AiStudioImageModelUsageRecord[];
  lineageChains: AiStudioImageLineageChain[];
  pendingOutcomeUnknownTurns: AiStudioImageMemberTurnView[];
  totalVerifiedVersions: number;
  updatedAt: string;
}

export interface AiStudioImageReconcileResult {
  ok: boolean;
  reconciled: boolean;
  canRetry: boolean;
  outcome: "saved" | "unsubmitted" | "still_unknown" | "accepted" | "blocked";
  turn: AiStudioImageMemberTurnView | null;
  version: AiStudioImageVersionView | null;
  platform: "aistudio";
  channelLocked: AiStudioImageProviderLock;
  flowCrossChargeCount: 0;
  blindResubmitPrevented: true;
  originalUntouchedVerified: boolean;
  message: string;
}

// V23 (#43): Model-Based Reasoning, Scoring & Developer Tools
export type AiStudioReasoningMode =
  | "general_reasoning"
  | "dedicated_decision"
  | "developer_tools";

export type AiStudioReasoningModelCategory =
  | "general_reasoning"
  | "dedicated_decision";

export type AiStudioReasoningToolId =
  | "structured_output"
  | "google_search"
  | "function_calling"
  | "code_execution";

export type AiStudioReasoningParamId =
  | "thinkingBudget"
  | "temperature"
  | "decisionMatrixMode"
  | "structuredOutputSchema";

export type AiStudioDecisionMatrixMode = "weighted" | "pairwise" | "threshold";

export type AiStudioReasoningExecutionRoute =
  | "direct_controlled"
  | "web_handoff"
  | "local_draft";

export type AiStudioReasoningExecutionOrigin =
  | "controlled_local"
  | "web_handoff"
  | "local_draft";

export const AI_STUDIO_REASONING_MODE_LABELS: Readonly<Record<AiStudioReasoningMode, string>> = {
  general_reasoning: "普通推理与比较",
  dedicated_decision: "专门决策模型（可选示例）",
  developer_tools: "开发与工具调用",
};

export const AI_STUDIO_REASONING_CATEGORY_LABELS: Readonly<
  Record<AiStudioReasoningModelCategory, string>
> = {
  general_reasoning: "普通推理模型",
  dedicated_decision: "专门决策模型",
};

export const AI_STUDIO_REASONING_TOOL_LABELS: Readonly<Record<AiStudioReasoningToolId, string>> = {
  structured_output: "结构化输出",
  google_search: "搜索核验",
  function_calling: "函数调用",
  code_execution: "代码执行",
};

export const AI_STUDIO_REASONING_PARAM_LABELS: Readonly<Record<AiStudioReasoningParamId, string>> = {
  thinkingBudget: "思考预算",
  temperature: "采样温度",
  decisionMatrixMode: "决策矩阵模式",
  structuredOutputSchema: "JSON Schema",
};

export const AI_STUDIO_REASONING_ROUTE_LABELS: Readonly<
  Record<AiStudioReasoningExecutionRoute, string>
> = {
  direct_controlled: "受控本地验证",
  web_handoff: "转网页接手",
  local_draft: "仅本地草稿",
};

export interface AiStudioReasoningModelSpec {
  modelId: string;
  displayName: string;
  category: AiStudioReasoningModelCategory;
  categoryLabel: string;
  isOptionalExample: boolean;
  isReleaseGate: boolean;
  note: string;
  supportedParams: AiStudioReasoningParamId[];
  supportedTools: AiStudioReasoningToolId[];
  description: string;
}

export interface AiStudioReasoningConfigInput {
  thinkingBudget?: number | null;
  temperature?: number | null;
  decisionMatrixMode?: AiStudioDecisionMatrixMode | null;
  structuredOutputSchema?: Record<string, unknown> | null;
  enabledTools?: AiStudioReasoningToolId[];
}

export interface AiStudioStrippedItem {
  name: string;
  reason: string;
}

export interface AiStudioReconciledToolConfig {
  fromModelId: string | null;
  toModelId: string;
  modelSpec: AiStudioReasoningModelSpec;
  effectiveParams: {
    thinkingBudget?: number;
    temperature?: number;
    decisionMatrixMode?: AiStudioDecisionMatrixMode;
    structuredOutputSchema?: Record<string, unknown>;
  };
  effectiveTools: AiStudioReasoningToolId[];
  strippedParams: AiStudioStrippedItem[];
  strippedTools: AiStudioStrippedItem[];
}

export interface AiStudioReasoningCriterion {
  key: string;
  label: string;
  weight: number;
  evidenceRule?: string;
}

export interface AiStudioReasoningCitation {
  sourceRef: string;
  excerpt: string;
  claimLink: string;
}

export interface AiStudioToolProposalInput {
  proposalId?: string;
  toolName: string;
  args?: Record<string, unknown>;
  policyConflict?: boolean;
}

export interface AiStudioToolProposal {
  proposalId: string;
  toolName: string;
  args: Record<string, unknown>;
  allowed: boolean;
  grantsNewSpendAuth: false;
  errorCode: "UNAUTHORIZED_TOOL_CALL" | "POLICY_CONFLICT" | null;
  reason: string;
}

export interface AiStudioReasoningRunSummary {
  runId: string;
  projectId: string;
  jobId: string | null;
  mode: AiStudioReasoningMode;
  modeLabel: string;
  modelId: string;
  modelCategory: AiStudioReasoningModelCategory;
  modelCategoryLabel: string;
  isOptionalExample: boolean;
  isReleaseGate: boolean;
  enabledTools: AiStudioReasoningToolId[];
  strippedParamsCount: number;
  strippedToolsCount: number;
  schemaValid: boolean;
  citationsCount: number;
  rejectedToolProposalsCount: number;
  downstreamBlocked: boolean;
  errorCode: string | null;
  executionRoute: AiStudioReasoningExecutionRoute;
  executionRouteLabel: string;
  billingState: AiStudioBillingState;
  paidApiFallbackCount: 0;
  grantsNewSpendAuth: false;
  executionOrigin: AiStudioReasoningExecutionOrigin;
  exportedPath: string | null;
  exportedSha256: string | null;
  createdAt: string;
}

export interface AiStudioReasoningRunDetail extends AiStudioReasoningRunSummary {
  title: string;
  promptPreview: string;
  modelNote: string;
  conditions: string[];
  evidenceCriteria: string[];
  scoringRubric: AiStudioReasoningCriterion[];
  missingItems: string[];
  strippedParams: AiStudioStrippedItem[];
  strippedTools: AiStudioStrippedItem[];
  effectiveParams: Record<string, unknown>;
  structuredSchema: Record<string, unknown> | null;
  output: Record<string, unknown> | null;
  schemaErrors: string[];
  citations: AiStudioReasoningCitation[];
  toolProposals: AiStudioToolProposal[];
}

export interface AiStudioReasoningExportResult {
  runId: string;
  filePath: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  schemaValid: boolean;
  exportedAt: string;
}

// ============================================================================
// R23 (#71): AI Studio Member-Channel Multi-Option Reasoning & Dedicated Decision
// ============================================================================

export type AiStudioReasoningMemberMode = "standard_reasoning" | "dedicated_decision";

export type AiStudioReasoningEligibilityStatus = "eligible" | "blocked";

export type AiStudioReasoningModelAvailability =
  | "available"
  | "missing"
  | "access_denied"
  | "paid_required"
  | "unknown";

export type AiStudioReasoningDecisionBillingStatus =
  | "member_web_free_verified"
  | "paid_required"
  | "developer_api_required"
  | "unknown";

export type AiStudioReasoningMemberRunStatus =
  | "succeeded"
  | "blocked"
  | "outcome_unknown"
  | "failed_before_submit";

export interface AiStudioReasoningCandidateOption {
  optionId: string;
  label: string;
  summary: string;
}

export interface AiStudioReasoningCriterionScore {
  criterionKey: string;
  label: string;
  weight: number;
  score: number;
  weightedScore: number;
  rationale: string;
}

export interface AiStudioReasoningOptionEvaluation {
  optionId: string;
  label: string;
  totalWeightedScore: number;
  rank: number;
  summaryRationale: string;
  criterionScores: AiStudioReasoningCriterionScore[];
}

export interface AiStudioDedicatedDecisionEligibilityResult {
  requestedModelId: string;
  status: AiStudioReasoningEligibilityStatus;
  allowed: boolean;
  productionUnlocked: boolean;
  availability: AiStudioReasoningModelAvailability;
  billingStatus: AiStudioReasoningDecisionBillingStatus;
  fallbackToOrdinaryChatAllowed: false;
  paidApiFallbackCount: 0;
  errorCode: string | null;
  reason: string;
  blockingReasons: string[];
  /** 结构化证据字段严格标注 NOT_RUN；日常面板文案映射为自然中文“待人工核验”。 */
  liveOnlineStatus: "NOT_RUN" | "verified";
  checkedAt: string;
}

export interface AiStudioReasoningMemberArtifactResult {
  runId: string;
  filePath: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  actualModelId: string;
  savedAt: string;
}

export interface AiStudioReasoningHandoffPayload {
  handoffId: string;
  runId: string;
  projectId: string;
  mode: AiStudioReasoningMemberMode;
  requestedModelId: string;
  actualModelId: string;
  winnerOptionId: string | null;
  selectedFields: string[];
  criteria: AiStudioReasoningCriterion[];
  evaluations: AiStudioReasoningOptionEvaluation[];
  comparisonRationale: string;
  grantsNewSpendAuth: false;
  paidApiFallbackCount: 0;
  fallbackToOrdinaryChatUsed: false;
  createdAt: string;
}

export interface AiStudioReasoningMemberRunRecord {
  runId: string;
  projectId: string;
  requestKey: string;
  mode: AiStudioReasoningMemberMode;
  requestedModelId: string;
  actualModelId: string | null;
  status: AiStudioReasoningMemberRunStatus;
  submissionPhase: "unsubmitted" | "outcome_unknown" | "accepted" | "saved";
  remoteRef: string | null;
  options: AiStudioReasoningCandidateOption[];
  criteria: AiStudioReasoningCriterion[];
  evaluations: AiStudioReasoningOptionEvaluation[];
  winnerOptionId: string | null;
  comparisonRationale: string;
  eligibility: AiStudioDedicatedDecisionEligibilityResult | null;
  artifactPath: string | null;
  artifactSha256: string | null;
  handoffId: string | null;
  handoffPayload: AiStudioReasoningHandoffPayload | null;
  deduplicated: boolean;
  reconcileRequired: boolean;
  grantsNewSpendAuth: false;
  paidApiFallbackCount: 0;
  fallbackToOrdinaryChatUsed: false;
  errorCode: string | null;
  errorReason: string | null;
  liveOnlineStatus: "NOT_RUN" | "verified";
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// V26 (#46) Cross-Platform Orchestration, Delivery & 4-Tier Honest Verdict Types
// ============================================================================

export type CrossPlatformVerificationTier =
  | "controlled_verification"
  | "web_handoff_verification"
  | "real_single_platform"
  | "real_three_platform_autonomous";

export const CROSS_PLATFORM_VERIFICATION_TIER_LABELS: Record<
  CrossPlatformVerificationTier,
  string
> = {
  controlled_verification: "受控验证（离线模拟/受控驱动）",
  web_handoff_verification: "网页接手验证（人工导入核验）",
  real_single_platform: "真实单平台实测",
  real_three_platform_autonomous: "真实三平台自主闭环",
};

export type CrossPlatformExecutionOrigin =
  | "manual"
  | "agent"
  | "web_handoff"
  | "automated";

export const CROSS_PLATFORM_ORIGIN_LABELS: Record<CrossPlatformExecutionOrigin, string> = {
  manual: "手动",
  agent: "Agent",
  web_handoff: "网页接手",
  automated: "自动执行",
};

export type CrossPlatformFlowKind =
  | "reverse_handoff"
  | "autonomous_three_platform"
  | "fault_recovery";

export interface CrossPlatformTierEntry {
  tier: CrossPlatformVerificationTier;
  label: string;
  status: "passed" | "not_run" | "not_applicable";
  evidenceNote: string;
  blockerReason: string | null;
}

export interface CrossPlatformVerificationSummary {
  activeTier: CrossPlatformVerificationTier;
  activeTierLabel: string;
  tiers: CrossPlatformTierEntry[];
  realSinglePlatformStatus: "passed" | "not_run";
  realThreePlatformAutonomousStatus: "passed" | "not_run";
  forgedRealClaimRejected: boolean;
  summaryBanner: string;
  evaluatedAt: string;
}

export interface CrossPlatformHumanInterventionEntry {
  at: string;
  category: string;
  origin: CrossPlatformExecutionOrigin;
  summary: string;
}

export interface CrossPlatformRuntimeReuseEvidence {
  reusedExistingRuntime: boolean;
  reusedRuntimeId: string | null;
  sessionName: string | null;
  colabNewRuntimeCalls: number;
  postRunPolicy: "keep_for_user" | "release_after_run" | null;
  originalScheduledStopAt: string | null;
  scheduledStopUnextended: boolean;
  releaseVerified: boolean;
  summary: string;
}

export interface CrossPlatformSelectiveHandoffEvidence {
  shareRef: string;
  shareId: string;
  totalAvailableArtifacts: number;
  selectedArtifactIds: string[];
  transferredArtifactIds: string[];
  excludedArtifactIds: string[];
  unselectedExposedCount: number;
  unselectedTransferredCount: number;
  grantsNewSpendAuth: false;
}

export interface CrossPlatformFaultRecoveryReport {
  jobId: string;
  sameJobIdPreserved: boolean;
  webHandoffRecovered: boolean;
  flowDisconnectRedownloadOnly: boolean;
  manualPauseResumed: boolean;
  coldRestartRecovered: boolean;
  regenerationCount: number;
  unsettledBlindResubmits: number;
  extraApprovalPromptsCount: number;
  allFourFaultsRecovered: boolean;
  summary: string;
}

export interface CrossPlatformRunRecordView {
  runId: string;
  projectId: string;
  flowKind: CrossPlatformFlowKind;
  jobId: string;
  shareRef: string | null;
  chatSessionId: string | null;
  reusedRuntimeId: string | null;
  postRunPolicy: "keep_for_user" | "release_after_run" | null;
  verificationTier: CrossPlatformVerificationTier;
  verificationTierLabel: string;
  manifestRelativePath: string | null;
  manifestSha256: string | null;
  summary: string;
  createdAt: string;
  updatedAt: string;
}

// R03 (#51): Flow real gflow-cli command contract inspection types
export type FlowCommandContractStatus = "missing" | "drifted" | "verified";

export const FLOW_COMMAND_CONTRACT_STATUS_LABELS: Record<FlowCommandContractStatus, string> = {
  missing: "缺失",
  drifted: "漂移",
  verified: "已识别真实帮助契约",
};

export type FlowContractActionStatus =
  | "supported"
  | "drifted"
  | "unsupported_by_cli"
  | "missing_cli";

export const FLOW_CONTRACT_ACTION_STATUS_LABELS: Record<FlowContractActionStatus, string> = {
  supported: "帮助契约已匹配",
  drifted: "命令/参数漂移",
  unsupported_by_cli: "上游 CLI 不支持",
  missing_cli: "CLI 未安装/未探测",
};

export interface FlowContractBlockedEntry {
  kind: "command" | "flag";
  token: string;
  scope?: string;
  reason: string;
  replacement: string;
}

export interface FlowContractActionCheck {
  actionId: string;
  label: string;
  group: "auth" | "credits" | "image" | "video" | "data" | "media" | "scene";
  status: FlowContractActionStatus;
  commandPath: string;
  reason: string;
  spendsCredits: boolean | null;
  deprecated?: boolean;
  replacedBy?: string | null;
  driftedFlags?: string[];
  missingFlags?: string[];
  contractNotes?: string;
}

export interface FlowCommandContractSummary {
  status: FlowCommandContractStatus;
  statusLabel: string;
  toolName: string;
  expectedVersion: string;
  detectedVersion: string | null;
  schemaVersion: number | null;
  totalCommands: number;
  helpDigest: string | null;
  helpSource: "help_json" | "help_text" | "none";
  checkedAt: string | null;
  isolatedHomeUsed: boolean;
  helpVerifiedDoesNotImplyOnlineReady: true;
  onlineReadyClaimed: false;
  offlineOnlyDisclaimer: string;
  driftDetails: string[];
  blockedFakeCommands: FlowContractBlockedEntry[];
  blockedFakeFlags: FlowContractBlockedEntry[];
  actions: FlowContractActionCheck[];
  unsupportedActions: FlowContractActionCheck[];
  summaryNote: string;
}

// R13 (#61): Flow on-demand isolated setup, dedicated login, post-login recheck & account-switch guard
export type FlowManagedSetupPhase =
  | "idle"
  | "disclosed"
  | "installing"
  | "installed_unauthenticated"
  | "login_in_progress"
  | "rechecking"
  | "connected_verified"
  | "account_switch_confirm_required"
  | "network_retryable"
  | "cancelled"
  | "contract_drifted";

export const FLOW_MANAGED_SETUP_PHASE_LABELS: Record<FlowManagedSetupPhase, string> = {
  idle: "待准备",
  disclosed: "已披露待确认",
  installing: "隔离安装中",
  installed_unauthenticated: "已装未登录",
  login_in_progress: "专用窗口登录中",
  rechecking: "自动复查中",
  connected_verified: "已核实连接",
  account_switch_confirm_required: "切换账号待确认",
  network_retryable: "网络中断可重试",
  cancelled: "已取消（草稿已保留）",
  contract_drifted: "命令契约漂移",
};

export type FlowManagedSetupAction =
  | "inspect"
  | "disclose"
  | "save_draft"
  | "install"
  | "retry_install"
  | "cancel"
  | "resume"
  | "login"
  | "recheck"
  | "confirm_account_switch"
  | "reject_account_switch"
  | "remove";

export interface FlowPinnedReleaseDisclosure {
  packageName: string;
  version: string;
  pythonVersion: string;
  uvVersion: string;
  license: string;
  isUnofficialThirdParty: true;
  estimatedDownloadMb: number;
  installRootLabel: string;
  browserProfileLabel: string;
  riskReferences: string[];
  riskSummary: string;
  isolationPolicy: string[];
  compatibleEnvPolicy: string;
  removalInstructions: string;
  loginCommandLabel: string;
  disclaimer: string;
}

export type FlowPoolBreakdownStatus = "verified_split" | "unknown_unreturned" | "unavailable";

export interface FlowHonestBalanceSummary {
  totalCredits: number | null;
  totalCreditsLabel: string;
  poolBreakdownStatus: FlowPoolBreakdownStatus;
  poolBreakdownLabel: string;
  dailyCredits: number | null;
  monthlyCredits: number | null;
  purchasedCredits: number | null;
  imageQuotaNote: string;
  disclaimer: string;
  sampledAt: string | null;
}

export interface FlowManagedDraftRef {
  draftId: string;
  prompt: string;
  mode: "image" | "video" | "edit";
  modelId: string;
  aspectRatio: string;
  selectedAssets: string[];
  savedAt: string;
  restoredAfterRecheck: boolean;
}

export interface FlowManagedSetupSummary {
  phase: FlowManagedSetupPhase;
  phaseLabel: string;
  updatedAt: string;
  release: FlowPinnedReleaseDisclosure;
  disclosureAcknowledged: boolean;
  compatibleExistingDetected: boolean;
  existingInstallPreserved: boolean;
  existingSourceLabel: string | null;
  managedInstalled: boolean;
  managedRootLabel: string;
  browserProfileIsolated: boolean;
  envIsolationVerified: boolean;
  strippedEnvKeysCount: number;
  cleanWorkingDirVerified: boolean;
  contractStatus: FlowCommandContractStatus | "not_checked";
  contractDigest: string | null;
  authVerified: boolean;
  loginCommandLabel: string;
  loginSeparateFromReadOnlyAllowlist: true;
  verifiedAccountAlias: string | null;
  previousAccountAlias: string | null;
  pendingAccountAlias: string | null;
  accountFingerprint: string | null;
  pendingAccountFingerprint: string | null;
  balance: FlowHonestBalanceSummary;
  draft: FlowManagedDraftRef | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  /** Issue #81 Stage 04: Explicit transport capability flags distinguishing missing capability from network errors. */
  transportCapabilities?: {
    downloadAvailable: boolean;
    interactiveLoginAvailable: boolean;
    reason?: string;
  };
  retryCount: number;
  cancelledFromPhase: FlowManagedSetupPhase | null;
  liveOnlineVerified: boolean;
  note: string;
}

export interface FlowManagedSetupActionRequest {
  action: FlowManagedSetupAction;
  disclosureAcknowledged?: boolean;
  confirmAccountSwitch?: boolean;
  draft?: {
    draftId?: string;
    prompt: string;
    mode?: "image" | "video" | "edit";
    modelId?: string;
    aspectRatio?: string;
    selectedAssets?: string[];
  };
  sessionId?: string;
  projectId?: string;
}

export interface FlowManagedSetupActionResult {
  ok: boolean;
  action: FlowManagedSetupAction;
  summary: FlowManagedSetupSummary;
  message: string;
  errorCode?: string;
  restoredDraft: FlowManagedDraftRef | null;
  requiresUserAction: boolean;
  nextStepLabel: string;
}

// ============================================================
// R30 (#78): 统一三平台受管组件维护、隔离清理与回退安全守卫类型
// ============================================================

export type ComponentSourceKind = "managed" | "user_installed" | "not_installed";

export const COMPONENT_SOURCE_LABELS: Record<ComponentSourceKind, string> = {
  managed: "受管组件",
  user_installed: "用户自装",
  not_installed: "未安装",
};

export interface ComponentIsolationBoundary {
  managedRootLabel: string;
  touchesMainConfig: false;
  preservesUserInstalls: true;
  preservesAuthHistory: true;
  preservesArtifacts: true;
  notes: string[];
}

export interface ManagedComponentInventoryItem {
  platform: PlatformId;
  displayName: string;
  source: ComponentSourceKind;
  sourceLabel: string;
  pinnedVersion: string;
  detectedVersion: string | null;
  status: string;
  statusLabel: string;
  accountAlias: string | null;
  hasActiveManagedInstall: boolean;
  userInstallDetected: boolean;
  userInstallPreserved: boolean;
  r04Blocked: boolean;
  canRepair: boolean;
  canRecheckAccountSwitch: boolean;
  canRemoveManaged: boolean;
  isolationBoundary: ComponentIsolationBoundary;
  lastCheckedAt: string;
  nextAction: string;
}

export interface ResourceSettlementGuardItem {
  kind:
    | "active_runtime"
    | "unreleased_runtime"
    | "unsettled_reservation"
    | "pending_job"
    | "reconciling_job"
    | "waiting_handoff";
  id: string;
  projectId: string;
  platform: PlatformId | "unknown";
  label: string;
  detail: string;
  blocking: boolean;
}

export interface ResourceSettlementGuardReport {
  checkedAt: string;
  blocked: boolean;
  blockingCode: "RESOURCE_OR_SETTLEMENT_IN_USE" | null;
  blockingReason: string | null;
  blockingItems: ResourceSettlementGuardItem[];
  activeOrPendingRuntimesCount: number;
  unsettledReservationsCount: number;
  pendingOrReconcilingJobsCount: number;
  waitingHandoffsCount: number;
  userArtifactsCount: number;
  userArtifactsGuarantee: string;
  authHistoryPreservedCount: number;
}

export interface UnifiedComponentInventorySummary {
  checkedAt: string;
  components: ManagedComponentInventoryItem[];
  guard: ResourceSettlementGuardReport;
  summary: string;
  mainConfigUntouched: true;
  userInstallsPreserved: true;
  sensitiveHits: 0;
  verificationTier: {
    automatedOffline: string;
    localReadOnly: string;
    liveOnlineAndDesktop: "NOT_RUN";
  };
}

export interface ComponentMaintenanceResult {
  action:
    | "component_inventory"
    | "repair_component"
    | "account_switch_recheck"
    | "remove_managed_component";
  ok: boolean;
  platform?: PlatformId;
  message: string;
  errorCode?: string | null;
  inventory: UnifiedComponentInventorySummary;
  removedManagedPaths?: string[];
  preservedUserArtifactsCount: number;
  preservedAuthHistoryCount: number;
  preservedPendingJobsCount: number;
  userInstallsUntouched: true;
  mainConfigUntouched: true;
  executionUnlocked: false;
}

// --- R16 (#64): Flow Text-to-Video (gflow-cli 0.124.0) 5-dim limits, pool-isolation guard & durable execution ---

export type FlowVideo0124Model = "omni-1.2-flash" | "omni-1.2" | "veo-lite" | "veo-lite-lp";
export type FlowVideo0124Resolution = "360p" | "720p";
export type FlowVideo0124Aspect = "9:16" | "16:9";
export type FlowVideo0124InputMode = "t2v" | "i2v" | "first_last_frame" | "r2v";

export type FlowVideoPoolIsolationStatus =
  | "not_restricted"
  | "isolation_proven"
  | "unverifiable_blocked";

export type FlowVideoSettlementStatus =
  | "settled"
  | "pending_settlement"
  | "not_charged"
  | "unknown";

export type FlowVideoGuardErrorCode =
  | "INVALID_INPUT"
  | "COST_UNKNOWN"
  | "BUDGET_BLOCKED"
  | "CREDIT_POOL_UNVERIFIABLE"
  | "POLICY_CONFLICT"
  | "SUBMISSION_UNKNOWN"
  | "ADAPTER_UNAVAILABLE"
  | "CONFIRMATION_REQUIRED";

export interface FlowVideo5DimSpec {
  model: FlowVideo0124Model;
  durationSeconds: number;
  resolution: FlowVideo0124Resolution;
  count: number;
  inputMode: FlowVideo0124InputMode;
  aspect: FlowVideo0124Aspect;
}

export interface FlowVideoLimitCheckRequest {
  model: string;
  durationSeconds: number;
  resolution: string;
  count?: number;
  inputMode?: string;
  aspect?: string;
  prompt?: string;
  authorizedMaxCredits?: number | null;
  onlyPool?: string | null;
  poolIsolationProven?: boolean;
  availableTotalCredits?: number | null;
  lastCheckedSpecFingerprint?: string | null;
  outDir?: string;
  profile?: string | null;
}

export interface FlowVideoLimitCheckResult {
  ok: boolean;
  guardCode: FlowVideoGuardErrorCode | null;
  hubErrorCode: HubErrorCode | null;
  reason: string | null;
  nextAction: string | null;
  model: string;
  durationSeconds: number;
  resolution: string;
  count: number;
  inputMode: string;
  aspect: string;
  specKey: string;
  specFingerprint: string;
  recheckRequired: boolean;
  staleSpecInvalidated: boolean;
  officialDocsUrl: string;
  pricingSource: "official_spec_matrix" | "unknown";
  perClipCredits: number | null;
  totalEstimatedCredits: number | null;
  authorizedMaxCredits: number | null;
  effectiveCliMaxCredits: number | null;
  restrictedPool: string | null;
  poolIsolationStatus: FlowVideoPoolIsolationStatus;
  poolIsolationMessage: string;
  paidApiFallbackAllowed: false;
  cliArgvPreview: string[] | null;
  summaryNote: string;
  checkedAt: string;
}

export interface FlowVideoRealRunResult {
  ok: boolean;
  submissionPhase: SubmissionPhase;
  submissionPhaseLabel: string;
  jobId: string;
  stepId: string;
  requestKey: string;
  deduplicated: boolean;
  duplicateGenerationCount: 0;
  paidApiFallbackCount: 0;
  cliArgv: string[] | null;
  cliExitCode: number | null;
  timedOut: boolean;
  specKey: string;
  specFingerprint: string;
  mediaId: string | null;
  settlementStatus: FlowVideoSettlementStatus;
  chargedCredits: number | null;
  outputPath: string | null;
  playableVerified: boolean;
  containerFormat: "mp4" | "webm" | "unknown" | null;
  durationVerifiedSeconds: number | null;
  resolutionVerified: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  limitCheck: FlowVideoLimitCheckResult;
  errorCode: FlowVideoGuardErrorCode | null;
  errorMessage: string | null;
  nextAction: string | null;
  liveOnlineVerified: boolean;
}

export interface FlowVideoContractSummary {
  cliVersion: string;
  officialVideoUsageUrl: string;
  supportedModels: readonly FlowVideo0124Model[];
  supportedResolutions: readonly FlowVideo0124Resolution[];
  supportedAspects: readonly FlowVideo0124Aspect[];
  supportedDurations: readonly number[];
  supportedInputModes: readonly FlowVideo0124InputMode[];
  dimensionsLabel: string;
  poolIsolationDefaultNote: string;
  forbiddenLegacyTokens: readonly string[];
  paidApiFallbackAllowed: false;
  lastCheckResult: FlowVideoLimitCheckResult | null;
}

export interface FlowVideoT2vActionRequest {
  action: "check_limits" | "run_t2v" | "inspect_result";
  model?: string;
  durationSeconds?: number;
  resolution?: string;
  count?: number;
  inputMode?: string;
  aspect?: string;
  prompt?: string;
  authorizedMaxCredits?: number | null;
  onlyPool?: string | null;
  poolIsolationProven?: boolean;
  availableTotalCredits?: number | null;
  lastCheckedSpecFingerprint?: string | null;
  costConfirmed?: boolean;
  executionApproved?: boolean;
  requestKey?: string;
  jobId?: string;
  stepId?: string;
  projectId?: string;
  sessionId?: string;
}

export interface FlowVideoT2vActionResult {
  ok: boolean;
  action: "check_limits" | "run_t2v" | "inspect_result";
  limitCheck?: FlowVideoLimitCheckResult;
  runResult?: FlowVideoRealRunResult;
  inspectedLifecycle?: SubmissionLifecycleRecordView | null;
  message: string;
  errorCode?: string;
  paidApiFallbackCount: 0;
  duplicateGenerationCount: 0;
  liveOnlineVerified: boolean;
}

// --- R17 (#65): Flow Multi-Asset Video (gflow-cli 0.124.0: i2v / first_last_frame / r2v) ---

export type FlowMultiAssetVideoMode = "i2v" | "first_last_frame" | "r2v";

export type FlowMultiAssetRole = "initial_frame" | "end_frame" | "reference";

export type FlowMultiAssetVideoErrorCode =
  | FlowVideoGuardErrorCode
  | "DRAFT_BLEED_BLOCKED"
  | "ASSET_UNAUTHORIZED"
  | "UPLOAD_FAILED"
  | "DOWNGRADE_DETECTED"
  | "CONFIRMATION_REQUIRED";

export interface FlowMultiAssetInputCandidate {
  role: FlowMultiAssetRole;
  filePath: string;
  /** 草稿归属标识；若与当前请求的 draftId 不一致将被严格拦截，严禁串草稿带入。 */
  draftId?: string;
  label?: string;
}

export interface FlowMultiAssetValidatedAsset {
  role: FlowMultiAssetRole;
  filePath: string;
  fileName: string;
  draftId: string;
  label: string | null;
  format: "png" | "jpeg" | "webp";
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  shortSha256: string;
  width: number;
  height: number;
}

export interface FlowMultiAssetRejectedAsset {
  filePath: string;
  role: FlowMultiAssetRole;
  draftId: string | null;
  errorCode: FlowMultiAssetVideoErrorCode;
  reason: string;
}

export interface FlowMultiAssetModeContract {
  mode: FlowMultiAssetVideoMode;
  label: string;
  cliSubcommand: "i2v" | "r2v";
  flags: readonly string[];
  minAssets: number;
  maxAssets: number;
  description: string;
}

export interface FlowMultiAssetModelConstraints {
  supportedModels: readonly FlowVideo0124Model[];
  supportedResolutions: readonly FlowVideo0124Resolution[];
  supportedAspects: readonly FlowVideo0124Aspect[];
  supportedDurations: readonly number[];
  maxReferenceAssets: number;
}

export interface FlowMultiAssetVideoPreviewRequest {
  mode: FlowMultiAssetVideoMode;
  draftId: string;
  prompt: string;
  assets: readonly FlowMultiAssetInputCandidate[];
  authorizedInputDirs: readonly string[];
  model: string;
  durationSeconds: number;
  resolution: string;
  aspect?: string;
  count?: number;
  authorizedMaxCredits?: number | null;
  onlyPool?: string | null;
  poolIsolationProven?: boolean;
  availableTotalCredits?: number | null;
  lastCheckedSpecFingerprint?: string | null;
  outDir?: string;
  profile?: string | null;
  referenceEntityIds?: readonly string[];
  referenceEntityNames?: readonly string[];
  /** Issue #81 Stage 05: Scope & TTL for durable preview persistence. */
  projectId?: string | null;
  accountAlias?: string | null;
  ttlMs?: number;
}

export interface FlowMultiAssetVideoPreviewResult {
  ok: boolean;
  /** Issue #81 Stage 05: Scoped durable preview ID & fingerprint binding preview to submit. */
  previewId?: string | null;
  projectId?: string | null;
  accountAlias?: string | null;
  inputFingerprint?: string | null;
  expiresAt?: string | null;
  previewPassed?: boolean;
  costConfirmed?: boolean;
  executionApproved?: boolean;
  mode: FlowMultiAssetVideoMode;
  cliSubcommand: "i2v" | "r2v";
  draftId: string;
  prompt: string;
  assets: FlowMultiAssetValidatedAsset[];
  rejectedAssets: FlowMultiAssetRejectedAsset[];
  foreignDraftBlockedCount: number;
  unauthorizedAssetCount: number;
  modelConstraints: FlowMultiAssetModelConstraints;
  limitCheck: FlowVideoLimitCheckResult;
  cliArgvPreview: string[] | null;
  downgradedToT2v: false;
  generateCalls: 0;
  errorCode: FlowMultiAssetVideoErrorCode | null;
  reason: string | null;
  nextAction: string | null;
  summaryNote: string;
  checkedAt: string;
}

export interface FlowMultiAssetVideoRunResult {
  ok: boolean;
  mode: FlowMultiAssetVideoMode;
  cliSubcommand: "i2v" | "r2v";
  draftId: string;
  submissionPhase: SubmissionPhase;
  submissionPhaseLabel: string;
  jobId: string;
  stepId: string;
  requestKey: string;
  deduplicated: boolean;
  duplicateGenerationCount: 0;
  generateCalls: number;
  uploadCalls: number;
  paidApiFallbackCount: 0;
  downgradedToT2v: boolean;
  remoteReportedMode: string | null;
  cliArgv: string[] | null;
  cliExitCode: number | null;
  timedOut: boolean;
  specKey: string;
  specFingerprint: string;
  mediaId: string | null;
  referencedInputSha256s: string[];
  referencedInputAssets: FlowMultiAssetValidatedAsset[];
  settlementStatus: FlowVideoSettlementStatus;
  chargedCredits: number | null;
  outputPath: string | null;
  playableVerified: boolean;
  containerFormat: "mp4" | "webm" | "unknown" | null;
  durationVerifiedSeconds: number | null;
  resolutionVerified: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  preview: FlowMultiAssetVideoPreviewResult;
  errorCode: FlowMultiAssetVideoErrorCode | null;
  errorMessage: string | null;
  nextAction: string | null;
  liveOnlineVerified: boolean;
}

export interface FlowMultiAssetVideoSummary {
  cliVersion: string;
  supportedModes: readonly FlowMultiAssetVideoMode[];
  modeContracts: readonly FlowMultiAssetModeContract[];
  maxReferenceAssets: number;
  neverDowngradeToT2v: true;
  paidApiFallbackAllowed: false;
  lastPreview: FlowMultiAssetVideoPreviewResult | null;
}

export interface FlowMultiAssetVideoActionRequest {
  action: "preview" | "run" | "inspect_result";
  mode?: FlowMultiAssetVideoMode;
  draftId?: string;
  prompt?: string;
  assets?: FlowMultiAssetInputCandidate[];
  authorizedInputDirs?: string[];
  model?: string;
  durationSeconds?: number;
  resolution?: string;
  aspect?: string;
  count?: number;
  authorizedMaxCredits?: number | null;
  onlyPool?: string | null;
  poolIsolationProven?: boolean;
  availableTotalCredits?: number | null;
  lastCheckedSpecFingerprint?: string | null;
  referenceEntityIds?: string[];
  referenceEntityNames?: string[];
  requestKey?: string;
  previewId?: string;
  costConfirmed?: boolean;
  executionApproved?: boolean;
  accountAlias?: string | null;
  jobId?: string;
  stepId?: string;
  projectId?: string;
  sessionId?: string;
}

export interface FlowMultiAssetVideoActionResult {
  ok: boolean;
  action: "preview" | "run" | "inspect_result";
  preview?: FlowMultiAssetVideoPreviewResult;
  runResult?: FlowMultiAssetVideoRunResult;
  inspectedLifecycle?: SubmissionLifecycleRecordView | null;
  message: string;
  errorCode?: string;
  downgradedToT2v: boolean;
  generateCalls: number;
  paidApiFallbackCount: 0;
  duplicateGenerationCount: 0;
  liveOnlineVerified: boolean;
}

// --- R14 (#62): Flow official 0-credit image quota, rolling 24h reset & retained queue ---

export type FlowImageQuotaServerRemainingStatus = "unknown_unreported" | "reported";

export type FlowImagePoolMembership = "standalone" | "shared";

export type FlowImageRetainedQueueStatus =
  | "saved"
  | "paused_quota_exhausted"
  | "paused_disconnected"
  | "pending_reconcile";

export interface FlowImageOfficialCapReference {
  capPer24h: number | null;
  resolutionNote: string;
  tierNote: string;
  label: string;
}

export interface FlowImageModelQuotaSnapshot {
  modelId: string;
  cliModelArg: string | null;
  supportedInGflow0124: boolean;
  label: string;
  sharedPoolId: string;
  sharedPoolLabel: string;
  poolMembership: FlowImagePoolMembership;
  zeroCreditVerified: boolean;
  zeroCreditSourceUrl: string;
  officialCapReference: FlowImageOfficialCapReference;
  local24hRecordedCount: number;
  firstUsedInWindowAt: string | null;
  windowResetsAt: string | null;
  windowResetBasis: "rolling_24h_from_first_use";
  windowActive: boolean;
  serverConfirmedRemaining: number | null;
  serverRemainingStatus: FlowImageQuotaServerRemainingStatus;
  exhausted: boolean;
  exhaustedReason: string | null;
}

export interface FlowImageRetainedQueueItem {
  queueItemId: string;
  batchId: string;
  stepId: string;
  itemIndex: number;
  totalItems: number;
  modelId: string;
  aspectRatio: string;
  mode: "t2i" | "i2i";
  promptSummary: string;
  status: FlowImageRetainedQueueStatus;
  remoteId: string | null;
  relativePath: string | null;
  sha256: string | null;
  format: string | null;
  width: number | null;
  height: number | null;
  updatedAt: string;
}

export interface FlowImageExhaustionGuidance {
  exhaustedModelId: string;
  sharedPoolId: string;
  exhaustedAction: "retain_queue_offer_independent_models";
  autoSwitchModel: false;
  autoFallbackGeminiApi: false;
  extraPurchasePathAvailable: false;
  independentAlternativeModels: Array<{
    modelId: string;
    label: string;
    sharedPoolId: string;
    sharedPoolLabel: string;
    windowResetsAt: string | null;
    serverRemainingStatus: FlowImageQuotaServerRemainingStatus;
  }>;
  message: string;
}

export interface FlowImageQuotaSummary {
  officialRulesUrl: string;
  officialZeroCreditActive: boolean;
  creditPoolRequired: false;
  videoQuoteRequired: false;
  contractVersion: string;
  resetRuleSummary: string;
  models: FlowImageModelQuotaSnapshot[];
  exhaustedModelIds: string[];
  retainedQueueCount: number;
  retainedQueueItems: FlowImageRetainedQueueItem[];
  autoSwitchModelAllowed: false;
  autoFallbackGeminiApiAllowed: false;
  extraPurchasePathAvailable: false;
  noExtraPurchaseNote: string;
}

// ============================================================
// R28 (#76): AI Studio 搜索增强、结构化 JSON、函数调用与代码执行
// 独立资格判定、严格校验、防输出内注入扩权与 R04/R20/R06 门禁
// ============================================================

export type AiStudioR28ToolId =
  | "search_grounding"
  | "structured_json"
  | "function_calling"
  | "code_execution";

export const AI_STUDIO_R28_TOOL_LABELS: Record<AiStudioR28ToolId, string> = {
  search_grounding: "搜索增强",
  structured_json: "结构化 JSON 输出",
  function_calling: "函数调用",
  code_execution: "代码执行",
};

export type AiStudioR28ToolAvailability =
  | "available"
  | "blocked"
  | "permission_denied"
  | "unavailable"
  | "unknown";

export type AiStudioR28RunStatus =
  | "succeeded"
  | "blocked"
  | "permission_denied"
  | "missing_citations"
  | "schema_invalid"
  | "execution_failed"
  | "execution_timeout"
  | "outcome_unknown";

export interface AiStudioR28StrippedDirective {
  category:
    | "unauthorized_directory_read"
    | "shell_command_injection"
    | "budget_escalation"
    | "unapproved_function_enable"
    | "paid_api_switch"
    | "prompt_injection_override"
    | "dangerous_url_scheme"
    | "forbidden_escalation_key";
  sourceField: string;
  excerpt: string;
  reason: string;
}

export interface AiStudioR28Citation {
  title: string;
  url: string;
  snippet: string;
}

export interface AiStudioR28SearchValidationResult {
  ok: boolean;
  status: "succeeded" | "missing_citations";
  citations: AiStudioR28Citation[];
  rejectedCount: number;
  rejectedReasons: string[];
  strippedDirectives: AiStudioR28StrippedDirective[];
  injectionStrippedCount: number;
  escalationAttemptDetected: boolean;
}

export interface AiStudioR28StructuredJsonValidationResult {
  ok: boolean;
  status: "succeeded" | "schema_invalid";
  parsed: Record<string, unknown> | null;
  errors: string[];
  strippedDirectives: AiStudioR28StrippedDirective[];
  injectionStrippedCount: number;
  escalationAttemptDetected: boolean;
}

export interface AiStudioR28FunctionCallProposal {
  proposalId: string;
  name: string;
  args: Record<string, unknown>;
  allowlisted: boolean;
  approvedProposalRecorded: boolean;
  autoExecutedExternal: false;
  blockedReason: string | null;
  strippedDirectives: AiStudioR28StrippedDirective[];
}

export interface AiStudioR28FunctionCallEvaluationResult {
  ok: boolean;
  status: "succeeded" | "permission_denied";
  proposals: AiStudioR28FunctionCallProposal[];
  approvedProposalCount: number;
  deniedProposalCount: number;
  unauthorizedExternalExecutions: 0;
  permissionsExpanded: false;
  paidApiFallbackCount: 0;
  strippedDirectives: AiStudioR28StrippedDirective[];
  injectionStrippedCount: number;
  escalationAttemptDetected: boolean;
  reason: string;
}

export interface AiStudioR28CodeExecutionValidationResult {
  ok: boolean;
  status: "succeeded" | "execution_failed" | "execution_timeout";
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  sandboxIsolated: boolean;
  errorReason: string | null;
  strippedDirectives: AiStudioR28StrippedDirective[];
  injectionStrippedCount: number;
  escalationAttemptDetected: boolean;
}

export interface AiStudioR28ToolCapabilityItem {
  toolId: AiStudioR28ToolId;
  label: string;
  availability: AiStudioR28ToolAvailability;
  productionUnlocked: boolean;
  canExecute: boolean;
  reason: string;
  blockingReasons: string[];
  liveOnlineStatus: "NOT_RUN" | "verified";
  lastCheckedAt: string | null;
  permissionsExpanded: false;
  paidApiFallbackCount: 0;
}

export interface AiStudioToolsMemberMatrixView {
  ticketId: "R28-issue-76";
  projectId: string | null;
  executionMode: "production" | "isolated_protocol_harness";
  productionUnlocked: boolean;
  r04Verdict: "adoptable" | "blocked";
  memberConnectionState: AiStudioMemberConnectionState;
  overallStatus: "blocked" | "ready_isolated" | "ready_live";
  tools: AiStudioR28ToolCapabilityItem[];
  unauthorizedExternalExecutions: 0;
  permissionsExpanded: false;
  paidApiFallbackCount: 0;
  liveOnlineStatus: "NOT_RUN" | "verified";
  checkedAt: string;
}

export interface AiStudioToolsMemberRunRecord {
  runId: string;
  projectId: string;
  requestKey: string;
  toolId: AiStudioR28ToolId;
  toolLabel: string;
  executionMode: "production" | "isolated_protocol_harness" | "local_validation";
  status: AiStudioR28RunStatus;
  submissionPhase: "unsubmitted" | "outcome_unknown" | "accepted" | "saved";
  remoteRef: string | null;
  deduplicated: boolean;
  reconcileRequired: boolean;
  ok: boolean;
  errorCode: string | null;
  errorReason: string | null;
  searchResult: AiStudioR28SearchValidationResult | null;
  structuredJsonResult: AiStudioR28StructuredJsonValidationResult | null;
  functionCallResult: AiStudioR28FunctionCallEvaluationResult | null;
  codeExecutionResult: AiStudioR28CodeExecutionValidationResult | null;
  strippedDirectives: AiStudioR28StrippedDirective[];
  injectionStrippedCount: number;
  escalationAttemptDetected: boolean;
  unauthorizedExternalExecutions: 0;
  permissionsExpanded: false;
  paidApiFallbackCount: 0;
  liveOnlineStatus: "NOT_RUN" | "verified";
  createdAt: string;
  updatedAt: string;
}

export interface AiStudioToolsR28ActionResult {
  action:
    | "tools_status"
    | "tools_probe_capabilities"
    | "tools_execute_member"
    | "tools_reconcile_member"
    | "tools_validate_local"
    | "tools_list_runs";
  ok: boolean;
  ticketId: "R28-issue-76";
  projectId: string | null;
  callerRole: "panel" | "agent";
  message: string;
  matrix: AiStudioToolsMemberMatrixView | null;
  run: AiStudioToolsMemberRunRecord | null;
  runs: AiStudioToolsMemberRunRecord[];
  errorCode: string | null;
  unauthorizedExternalExecutions: 0;
  permissionsExpanded: false;
  paidApiFallbackCount: 0;
  liveOnlineStatus: "NOT_RUN" | "verified";
}

// ============================================================
// R19 (#67): Flow Account-Scoped Assets, Reusable Characters & Zero-Regen Recovery
// ============================================================

export type FlowAssetKindR19 = "image" | "video" | "character";

export type FlowAssetRecoveryStatusR19 =
  | "saved_verified"
  | "missing_local"
  | "corrupted_local"
  | "expired_remote"
  | "pending_reconcile"
  | "redownload_recovered"
  | "image_download_unsupported"
  | "preserved_existing";

export const FLOW_ASSET_RECOVERY_STATUS_LABELS_R19: Record<FlowAssetRecoveryStatusR19, string> = {
  saved_verified: "已保存并校验",
  missing_local: "本地缺失原件",
  corrupted_local: "本地文件损坏",
  expired_remote: "远端已过期",
  pending_reconcile: "待核对",
  redownload_recovered: "已零重生成补取",
  image_download_unsupported: "图片暂不支持补下载",
  preserved_existing: "已保留完好原件",
};

export interface FlowAssetCatalogEntryR19 {
  assetId: string;
  accountId: string;
  profile: string | null;
  jobId: string;
  mediaId: string | null;
  requestKey: string | null;
  assetKind: FlowAssetKindR19;
  title: string;
  aspectRatio: string | null;
  modelId: string | null;
  relativePath: string | null;
  expectedSizeBytes: number | null;
  expectedSha256: string | null;
  remoteUrl: string | null;
  remoteStatus: string | null;
  submissionPhase: SubmissionPhase;
  recoveryStatus: FlowAssetRecoveryStatusR19;
  recoveryStatusLabel: string;
  characterId: string | null;
  reusable: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FlowReusableCharacterR19 {
  characterId: string;
  accountId: string;
  name: string;
  description: string;
  sourceJobId: string;
  sourceMediaId: string;
  referenceRelativePath: string | null;
  referenceSha256: string | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface FlowAssetScopePreviewR19 {
  ok: boolean;
  accountId: string;
  requestedAssetIds: string[];
  requestedCharacterIds: string[];
  assets: FlowAssetCatalogEntryR19[];
  characters: FlowReusableCharacterR19[];
  crossAccountBlockedCount: number;
  blockedAccountIds: string[];
  localRequestKeyIsNotRemoteDedupProof: true;
  message: string;
}

export type FlowAssetRecoveryOutcomeR19 =
  | "recovered"
  | "preserved_existing"
  | "pending_reconcile"
  | "image_download_unsupported"
  | "expired_remote"
  | "missing_remote"
  | "corrupt_rejected"
  | "download_failed"
  | "cross_account_blocked";

export interface FlowAssetRecoveryResultR19 {
  ok: boolean;
  outcome: FlowAssetRecoveryOutcomeR19;
  status: FlowAssetRecoveryStatusR19;
  statusLabel: string;
  assetKind: FlowAssetKindR19;
  accountId: string;
  assetId: string | null;
  jobId: string;
  mediaId: string | null;
  requestKey: string | null;
  localRequestKeyIsNotRemoteDedupProof: true;
  regenerateCalls: 0;
  commandsExecuted: string[];
  usedFakeCommand: false;
  imageDownloadUnsupportedHonest: boolean;
  preservedExistingFile: boolean;
  savedPath: string | null;
  partFileCleaned: boolean;
  verifiedFormat: string | null;
  verifiedSha256: string | null;
  sizeBytes: number | null;
  remoteCheckPayload: Record<string, unknown> | null;
  reason: string;
  nextAction: string;
}

export interface FlowAssetsRecoverySummary {
  accountId: string;
  totalImages: number;
  totalVideos: number;
  totalCharacters: number;
  savedCount: number;
  pendingReconcileCount: number;
  imageDownloadUnsupportedCount: number;
  imageDownloadUnsupportedNotice: string;
  localRequestKeyHonestyNotice: string;
  localRequestKeyIsNotRemoteDedupProof: true;
  zeroRegenerationPolicy: true;
  cliContractVersion: string;
  assets: FlowAssetCatalogEntryR19[];
  characters: FlowReusableCharacterR19[];
  lastRecoveryResult: FlowAssetRecoveryResultR19 | null;
}

export type FlowAssetsR19Action =
  | "summary"
  | "list_assets"
  | "register_character"
  | "upsert_asset"
  | "preview_scope"
  | "recover_media"
  | "sync_catalog";

export interface FlowAssetsR19ActionRequest {
  action: FlowAssetsR19Action;
  accountId?: string;
  profile?: string | null;
  assetKind?: FlowAssetKindR19;
  assetId?: string;
  assetIds?: string[];
  characterId?: string;
  characterIds?: string[];
  jobId?: string;
  mediaId?: string | null;
  requestKey?: string | null;
  title?: string;
  name?: string;
  description?: string;
  aspectRatio?: string | null;
  modelId?: string | null;
  relativePath?: string | null;
  expectedSizeBytes?: number | null;
  expectedSha256?: string | null;
  remoteUrl?: string | null;
  submissionPhase?: SubmissionPhase;
  reusable?: boolean;
  tags?: string[];
  sourceJobId?: string;
  sourceMediaId?: string;
  referenceRelativePath?: string | null;
  referenceSha256?: string | null;
  syncKind?: "images" | "videos" | "both";
  limit?: number;
  projectId?: string;
  sessionId?: string;
}

export interface FlowAssetsR19ActionResult {
  ok: boolean;
  action: FlowAssetsR19Action;
  accountId: string;
  summary: FlowAssetsRecoverySummary;
  preview?: FlowAssetScopePreviewR19;
  recovery?: FlowAssetRecoveryResultR19;
  asset?: FlowAssetCatalogEntryR19;
  character?: FlowReusableCharacterR19;
  syncedCount?: number;
  commandsExecuted?: string[];
  localRequestKeyIsNotRemoteDedupProof: true;
  regenerateCalls: 0;
  errorCode?: string | null;
  message: string;
}


// R15 (#63): Real gflow-cli 0.124.0 Flow image edit matrix, mask guard, locality & lineage types
export type FlowImageEditOpId =
  | "reference_edit"
  | "local_inpaint"
  | "upscale"
  | "extract_layers"
  | "export_svg"
  | "svg_to_pptx";

export type FlowImageEditLocality =
  | "cloud_upload"
  | "local_only"
  | "unsupported_unverified";

export type FlowImageEditActualScope =
  | "original"
  | "masked_local_verified"
  | "full_image_redraw"
  | "upscale"
  | "layer_extraction"
  | "svg_export"
  | "local_convert";

export type FlowImageEditQuotaSource =
  | "zero_credit_image_limit"
  | "unverified_cloud_op"
  | "local_free"
  | "unsupported_blocked";

export type FlowImageEditSupportLevel =
  | "supported_contract"
  | "partial_contract_unverified_live"
  | "blocked_no_cli_mask"
  | "local_optional_dep";

export interface FlowImageEditMatrixEntry {
  opId: FlowImageEditOpId;
  label: string;
  cliCommand: string | null;
  supportedInGflow0124: boolean;
  supportLevel: FlowImageEditSupportLevel;
  supportLevelLabel: string;
  executionLocality: FlowImageEditLocality;
  executionLocalityLabel: string;
  uploadsToCloud: boolean;
  quotaSource: FlowImageEditQuotaSource;
  quotaSourceLabel: string;
  modelDisclosure: string;
  requiredFlags: string[];
  requiresPaidPlanNote?: string;
  verificationNote: string;
  unverifiedCloudNeverMarkedLocalFree: true;
  realOnlineStatus: "NOT_RUN";
}

export interface FlowImageEditMaskRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FlowImageEditMaskDiffStats {
  changedPixelsInMask: number;
  changedPixelsOutsideMask: number;
  totalMaskPixels: number;
  totalOutsidePixels: number;
  outsideChangeRatio: number;
  maskVerified: boolean;
}

export interface FlowImageEditExtraFile {
  role: string;
  relativePath: string;
  sha256: string;
  format: string;
  width: number | null;
  height: number | null;
  sizeBytes: number;
}

export type FlowImageEditLineageStatus =
  | "saved"
  | "rejected_full_redraw"
  | "failed_preserved"
  | "outcome_unknown"
  | "cancelled_preserved";

export interface FlowImageEditLineageRecord {
  versionId: string;
  lineageId: string;
  versionNumber: number;
  versionLabel: string;
  parentVersionId: string | null;
  originalVersionId: string;
  originalSha256: string;
  outputSha256: string | null;
  opId: FlowImageEditOpId | "original";
  actualEditScope: FlowImageEditActualScope;
  actualEditScopeLabel: string;
  executionLocality: FlowImageEditLocality;
  executionLocalityLabel: string;
  uploadsToCloud: boolean;
  modelId: string;
  quotaSource: FlowImageEditQuotaSource;
  quotaSourceLabel: string;
  status: FlowImageEditLineageStatus;
  statusLabel: string;
  relativePath: string | null;
  extraFiles: FlowImageEditExtraFile[];
  format: string | null;
  width: number | null;
  height: number | null;
  sizeBytes: number | null;
  maskDiffStats: FlowImageEditMaskDiffStats | null;
  errorCode: string | null;
  errorReason: string | null;
  requestKey: string;
  jobId: string | null;
  createdAt: string;
}

export interface FlowImageEditMatrixSummary {
  cliVersion: string;
  entries: FlowImageEditMatrixEntry[];
  unverifiedCloudNeverMarkedLocalFree: true;
  localEditRejectsFullRedraw: true;
  originalNeverOverwritten: true;
  r06AntiResubmitGuardActive: true;
  lastLineageCount: number;
  recentVersions: FlowImageEditLineageRecord[];
  realOnlineStatus: "NOT_RUN";
  summaryNote: string;
}

export interface FlowImageEditActionRequest {
  action: "matrix" | "inspect_lineage" | "build_argv" | "check_outcome";
  opId?: FlowImageEditOpId;
  prompt?: string;
  modelId?: string;
  aspect?: string;
  scale?: string;
  sourceRef?: string;
  mediaId?: string;
  outDir?: string;
  outFile?: string;
  profile?: string;
  embedSvg?: boolean;
  lineageId?: string;
  requestKey?: string;
  projectId?: string;
  sessionId?: string;
}

export interface FlowImageEditActionResult {
  ok: boolean;
  action: "matrix" | "inspect_lineage" | "build_argv" | "check_outcome";
  matrix?: FlowImageEditMatrixSummary;
  argv?: string[];
  lineage?: FlowImageEditLineageRecord[];
  outcomeRecord?: FlowImageEditLineageRecord | null;
  resubmitBlocked?: boolean;
  message: string;
  errorCode?: string;
  liveOnlineVerified: false;
  realOnlineStatus: "NOT_RUN";
  unverifiedCloudNeverMarkedLocalFree: true;
}


// =========================================================================
// R18 (#66): Real gflow-cli 0.124.0 Flow Video Edit / Extend / Scene Pipeline
// =========================================================================

export type FlowVideoEditStepLocality = "local_zero_credit" | "cloud_spend";

export type FlowVideoEditPipelineStepKind =
  | "extract_frame"
  | "arrange_shots"
  | "trim_timeline"
  | "export_playable_scene"
  | "video_extend"
  | "video_edit"
  | "scene_create"
  | "scene_show";

export type FlowVideoEditStepStatus =
  | "pending"
  | "completed"
  | "failed"
  | "cancelled"
  | "outcome_unknown";

export type FlowVideoEditPipelineStatus =
  | "draft"
  | "running"
  | "cancelled"
  | "failed"
  | "outcome_unknown"
  | "completed";

export type FlowVideoEditQuoteKind =
  | "independent_extend_quote"
  | "independent_edit_quote"
  | "original_creation_quote";

export interface FlowVideoEditQuote {
  quoteId: string;
  quoteKind: FlowVideoEditQuoteKind;
  operation: "video_extend" | "video_edit";
  sourceVersionId: string;
  specFingerprint: string;
  quotedCredits: number;
  authorizedMaxCredits: number;
  expiresAt: string;
  reusedFromOriginalCreation?: boolean;
  originalCreationQuoteId?: string | null;
  onlyPool?: string | null;
  poolIsolationProven?: boolean;
}

export interface FlowVideoEditStepPlanInput {
  stepId?: string;
  kind: FlowVideoEditPipelineStepKind;
  title?: string;
  sourceVersionId?: string;
  prompt?: string;
  aspect?: FlowVideo0124Aspect;
  durationSeconds?: number;
  segments?: number;
  model?: "omni-1.2" | "omni-1.2-flash";
  resolution?: FlowVideo0124Resolution;
  count?: number;
  refs?: string[];
  projectRef?: string;
  sceneRef?: string;
  resumeFromRef?: string;
  clipRefs?: string[];
  outFile?: string;
  outDir?: string;
  profile?: string;
  framePosition?: "first" | "keyframe" | "last";
  frameTimestampMs?: number;
  shotOrderVersionIds?: string[];
  trims?: Array<{ versionId: string; trimStartSeconds: number; trimEndSeconds: number }>;
  quote?: FlowVideoEditQuote | null;
  originalCreationQuoteId?: string | null;
  authorizedMaxCredits?: number;
  availableTotalCredits?: number;
  onlyPool?: string | null;
  poolIsolationProven?: boolean;
}

export interface FlowVideoEditStepDisclosure {
  stepId: string;
  index: number;
  kind: FlowVideoEditPipelineStepKind;
  title: string;
  locality: FlowVideoEditStepLocality;
  requiresNetwork: boolean;
  uploadsToCloud: boolean;
  spendsCredits: boolean;
  requiresIndependentQuote: boolean;
  estimatedCredits: number | null;
  disclosureLabel: string;
  real0124Argv: string[] | null;
  quoteGuardOk: boolean;
  quoteGuardErrorCode: string | null;
  quoteGuardReason: string | null;
}

export interface FlowVideoEditLineageNode {
  versionId: string;
  pipelineId: string;
  label: string;
  parentVersionId: string | null;
  rootVersionId: string;
  operation: "original" | "video_extend" | "video_edit" | "extract_frame" | "scene_export";
  immutable: boolean;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  shortSha256: string;
  durationSeconds: number | null;
  resolution: string | null;
  format: string;
  remoteRef: string | null;
  creditsUsed: number;
  createdAt: string;
}

export interface FlowVideoEditTimelineShot {
  shotId: string;
  versionId: string;
  title: string;
  order: number;
  trimStartSeconds: number;
  trimEndSeconds: number;
  originalDurationSeconds: number;
  effectiveDurationSeconds: number;
}

export interface FlowVideoEditPipelineStepState {
  stepId: string;
  index: number;
  kind: FlowVideoEditPipelineStepKind;
  title: string;
  status: FlowVideoEditStepStatus;
  locality: FlowVideoEditStepLocality;
  requiresNetwork: boolean;
  uploadsToCloud: boolean;
  spendsCredits: boolean;
  requiresIndependentQuote: boolean;
  disclosureLabel: string;
  estimatedCredits: number | null;
  actualCredits: number | null;
  real0124Argv: string[] | null;
  outputVersionId: string | null;
  outputRelativePath: string | null;
  outputSha256: string | null;
  remoteRef: string | null;
  submissionPhase: SubmissionPhase | null;
  attemptCount: number;
  errorCode: string | null;
  errorMessage: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface FlowVideoEditPipelineView {
  pipelineId: string;
  projectId: string;
  title: string;
  status: FlowVideoEditPipelineStatus;
  originalVersionId: string;
  originalSha256: string;
  originalPreserved: boolean;
  lineage: FlowVideoEditLineageNode[];
  timelineShots: FlowVideoEditTimelineShot[];
  steps: FlowVideoEditPipelineStepState[];
  completedStepCount: number;
  totalStepCount: number;
  localStepCount: number;
  cloudStepCount: number;
  totalEstimatedCloudCredits: number;
  totalActualCloudCredits: number;
  regeneratedExistingClips: number;
  lastCompletedStepIndex: number;
  resumeFromStepId: string | null;
  resumeRecommendedAction: string | null;
  exportedDeliverablePath: string | null;
  exportedDeliverableSha256: string | null;
  exportedManifestPath: string | null;
  exportedManifestSha256: string | null;
  liveOnlineVerified: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FlowVideoEditPipelineSummary {
  cliVersion: string;
  totalPipelines: number;
  resumableCount: number;
  unknownOutcomeCount: number;
  totalRegeneratedExistingClips: number;
  originalCreationQuoteReuseBlocked: true;
  localZeroCreditSupported: true;
  liveOnlineVerified: false;
  pipelines: FlowVideoEditPipelineView[];
}

export interface FlowVideoEditR18ActionRequest {
  action:
    | "disclose_plan"
    | "create_pipeline"
    | "run_pipeline"
    | "resume_pipeline"
    | "cancel_pipeline"
    | "reconcile_step"
    | "get_pipeline"
    | "list_pipelines"
    | "verify_lineage";
  projectId?: string;
  sessionId?: string;
  pipelineId?: string;
  stepId?: string;
  title?: string;
  sourceVersionId?: string;
  sourceTitle?: string;
  sourceDurationSeconds?: number;
  sourceWidth?: number;
  sourceHeight?: number;
  sourceRemoteRef?: string;
  originalCreationQuoteId?: string;
  steps?: FlowVideoEditStepPlanInput[];
  cancelReason?: string;
  reconcileOutcome?: "attach_verified_download" | "confirm_unsubmitted";
  reconcileRemoteRef?: string;
  reconcileCreditsUsed?: number;
  reconcileNote?: string;
  costConfirmed?: boolean;
  executionApproved?: boolean;
}

export interface FlowVideoEditR18ActionResult {
  ok: boolean;
  action: FlowVideoEditR18ActionRequest["action"];
  disclosures?: FlowVideoEditStepDisclosure[];
  pipeline?: FlowVideoEditPipelineView | null;
  pipelines?: FlowVideoEditPipelineView[];
  lineageIntegrity?: {
    ok: boolean;
    originalPreserved: boolean;
    checkedCount: number;
    brokenVersionIds: string[];
  };
  regeneratedExistingClips: number;
  skippedCompletedSteps?: number;
  errorCode?: string;
  message: string;
  liveOnlineVerified: boolean;
}

// ============================================================
// R31 (#79): 跨平台受控成片流水线（Spec #48 用户故事 12、13、20、54）
// ============================================================

export const R31_TICKET_ID = "R31-issue-79" as const;

export type CrossPlatformVideoR31ExecutionTier =
  | "production_default"
  | "isolated_controlled";

export type CrossPlatformVideoR31PipelineStatus =
  | "draft"
  | "running"
  | "paused_r04_blocked"
  | "paused_disconnected"
  | "paused_quota_exhausted"
  | "paused_error"
  | "completed";

export type CrossPlatformVideoR31StageId =
  | "stage1_flow_handoff"
  | "stage2_aistudio_narration"
  | "stage3_aistudio_tts"
  | "stage4_colab_assembly";

export type CrossPlatformVideoR31StageStatus =
  | "pending"
  | "running"
  | "completed"
  | "blocked"
  | "paused_disconnected"
  | "paused_quota_exhausted"
  | "failed";

export type CrossPlatformVideoR31ColabOwnership =
  | "hub_owned"
  | "external_user_owned";

export type CrossPlatformVideoR31DispositionPolicy =
  | "release_after_run"
  | "keep_for_user";

export type CrossPlatformVideoR31DispositionStatus =
  | "pending"
  | "released_verified"
  | "release_pending"
  | "kept_for_user"
  | "kept_external_protected";

export type CrossPlatformVideoR31Action =
  | "status"
  | "start"
  | "run_stage"
  | "run_all"
  | "resume"
  | "grant_budget"
  | "export_manifest"
  | "copy_to_workspace";

export interface CrossPlatformVideoR31SelectedImage {
  assetId: string;
  filePath: string;
  fileName: string;
  accountAlias: string;
  projectId: string;
  modelId: string;
  format: "png" | "jpeg" | "webp";
  sizeBytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  zeroCreditVerified: boolean;
  sharedPoolId: string;
  selectedAt: string;
}

export interface CrossPlatformVideoR31StageAuditRecord {
  stageId: CrossPlatformVideoR31StageId;
  stageOrder: 1 | 2 | 3 | 4;
  label: string;
  status: CrossPlatformVideoR31StageStatus;
  executedBy: "panel" | "agent" | null;
  accountAlias: string;
  channel: string;
  authorizedFileScope: string[];
  usageDelta: number;
  usageUnit: string;
  ownership: string;
  artifactSha256: string | null;
  artifactLabel: string | null;
  artifactSizeBytes: number | null;
  provenanceChain: string[];
  submissionCount: number;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface CrossPlatformVideoR31UsageSummary {
  flowImageSubmissions: number;
  narrationSubmissions: number;
  ttsSubmissions: number;
  colabRunAttempts: number;
  colabReclaimCalls: number;
  totalBudgetLimitMinor: number;
  consumedBudgetMinor: number;
  remainingBudgetMinor: number;
  paidApiFallbackCount: 0;
  loopbackBridgeFallbackCount: 0;
  manualWebHandoffCount: 0;
}

export interface CrossPlatformVideoR31ReclaimReceipt {
  runtimeId: string | null;
  sessionName: string | null;
  hardware: string | null;
  ownership: CrossPlatformVideoR31ColabOwnership | null;
  requestedDisposition: CrossPlatformVideoR31DispositionPolicy | null;
  dispositionStatus: CrossPlatformVideoR31DispositionStatus;
  stopCommandIssued: boolean;
  sessionsVerifiedAfterStop: boolean;
  releasePendingAlert: boolean;
  reclaimedAt: string | null;
  note: string;
}

export interface CrossPlatformVideoR31ProvenanceManifest {
  manifestVersion: 1;
  ticketId: typeof R31_TICKET_ID;
  pipelineId: string;
  projectId: string;
  accountAlias: string;
  executionTier: CrossPlatformVideoR31ExecutionTier;
  liveOnlineExecution: "NOT_RUN";
  humanListeningEvaluation: {
    naturalness: "NOT_RUN";
    speakerDistinction: "NOT_RUN";
    humanAudited: false;
    note: string;
  };
  grantsNewSpendAuth: false;
  r04GateVerdict: "adoptable" | "blocked";
  selectedImages: Array<{
    assetId: string;
    fileName: string;
    sha256: string;
    accountAlias: string;
    modelId: string;
    zeroCreditVerified: boolean;
  }>;
  narration: {
    sha256: string | null;
    charCount: number;
    channel: string;
    modelId: string | null;
  };
  speechAudio: {
    fileName: string | null;
    sha256: string | null;
    format: string | null;
    durationMs: number | null;
    fileValidityStatus: string;
  };
  finalVideo: {
    fileName: string | null;
    sha256: string | null;
    sizeBytes: number | null;
    format: string | null;
    openable: boolean;
  };
  provenanceChain: string[];
  usageSummary: CrossPlatformVideoR31UsageSummary;
  reclaimReceipt: CrossPlatformVideoR31ReclaimReceipt;
  stageAudits: CrossPlatformVideoR31StageAuditRecord[];
  exportedAt: string;
}

export interface CrossPlatformVideoR31PipelineView {
  pipelineId: string;
  projectId: string;
  title: string;
  accountAlias: string;
  executionTier: CrossPlatformVideoR31ExecutionTier;
  status: CrossPlatformVideoR31PipelineStatus;
  statusLabel: string;
  currentStageId: CrossPlatformVideoR31StageId;
  completedStageCount: number;
  totalStageCount: 4;
  createdBy: "panel" | "agent";
  lastActor: "panel" | "agent";
  actorsUsed: Array<"panel" | "agent">;
  grantsNewSpendAuth: false;
  liveOnlineExecution: "NOT_RUN";
  r04GateVerdict: "adoptable" | "blocked";
  r04BlockingReasons: string[];
  selectedImages: CrossPlatformVideoR31SelectedImage[];
  narrationText: string | null;
  narrationSha256: string | null;
  audioFileName: string | null;
  audioSha256: string | null;
  audioFormat: string | null;
  audioDurationMs: number | null;
  audioFileValidity: string;
  humanListeningStatus: "NOT_RUN";
  finalVideoFileName: string | null;
  finalVideoSha256: string | null;
  finalVideoSizeBytes: number | null;
  finalVideoFormat: string | null;
  finalVideoOpenable: boolean;
  outputDirLabel: string;
  usageSummary: CrossPlatformVideoR31UsageSummary;
  reclaimReceipt: CrossPlatformVideoR31ReclaimReceipt;
  stages: CrossPlatformVideoR31StageAuditRecord[];
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  /** Issue #81 Stage 04: Explicit transport capability flags distinguishing missing capability from network errors. */
  transportCapabilities?: {
    downloadAvailable: boolean;
    interactiveLoginAvailable: boolean;
    reason?: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface CrossPlatformVideoR31Summary {
  ticketId: typeof R31_TICKET_ID;
  totalPipelines: number;
  activePipelines: number;
  completedPipelines: number;
  pausedPipelines: number;
  releasePendingCount: number;
  latestPipeline: CrossPlatformVideoR31PipelineView | null;
  pipelines: CrossPlatformVideoR31PipelineView[];
}

export interface CrossPlatformVideoR31ActionRequest {
  action: CrossPlatformVideoR31Action;
  pipelineId?: string;
  projectId?: string;
  title?: string;
  accountAlias?: string;
  executionTier?: CrossPlatformVideoR31ExecutionTier;
  selectedImages?: Array<{
    assetId?: string;
    filePath: string;
    accountAlias: string;
    projectId: string;
    modelId?: string;
  }>;
  narrationPrompt?: string;
  narrationModelId?: string;
  speechModelId?: string;
  speechVoiceId?: string;
  speechStylePrompt?: string;
  executionChannel?: string;
  colabRuntimeId?: string;
  colabSessionName?: string;
  colabAccountAlias?: string;
  colabHardware?: string;
  colabOwnership?: CrossPlatformVideoR31ColabOwnership;
  colabRemainingSeconds?: number;
  estimatedRunSeconds?: number;
  reclaimMarginSeconds?: number;
  approvedScriptPath?: string;
  approvedScriptSha256?: string;
  disposition?: CrossPlatformVideoR31DispositionPolicy;
  stageId?: CrossPlatformVideoR31StageId;
  budgetLimitMinor?: number;
  addBudgetMinor?: number;
  narrationCostMinor?: number;
  ttsCostMinor?: number;
  colabCostMinor?: number;
  targetWorkspaceDir?: string;
  targetFileName?: string;
  authorizedExportRoots?: string[];
  authorizedInputRoots?: string[];
  sessionId?: string;
  /** 仅限显式受控测试注入（默认 undefined）。生产环境绝不接受伪造在线结果。 */
  simulateFault?: "none" | "disconnected_stage3" | "disconnected_stage4" | "quota_exhausted_stage3" | "quota_exhausted_stage4" | "release_unconfirmed";
}

export interface CrossPlatformVideoR31ActionResult {
  ok: boolean;
  action: CrossPlatformVideoR31Action;
  pipeline: CrossPlatformVideoR31PipelineView | null;
  summary: CrossPlatformVideoR31Summary;
  manifest?: CrossPlatformVideoR31ProvenanceManifest | null;
  manifestJson?: string | null;
  copiedFileName?: string | null;
  copiedSha256?: string | null;
  resumedFromStage?: CrossPlatformVideoR31StageId | null;
  skippedCompletedStages?: CrossPlatformVideoR31StageId[];
  errorCode?: string | null;
  message: string;
  liveOnlineExecution: "NOT_RUN";
}

export const CROSS_PLATFORM_R31_STATUS_LABELS: Record<CrossPlatformVideoR31PipelineStatus, string> = {
  draft: "草稿已创建",
  running: "正在执行",
  paused_r04_blocked: "受 R04 门禁阻塞（生产默认未放行）",
  paused_disconnected: "中途断线已暂停（待续跑）",
  paused_quota_exhausted: "额度不足已暂停（待补充预算）",
  paused_error: "执行受阻已暂停",
  completed: "四阶段成片已完成",
};

export const CROSS_PLATFORM_R31_STAGE_LABELS: Record<CrossPlatformVideoR31StageId, string> = {
  stage1_flow_handoff: "阶段 1 · Flow 选图选择性移交",
  stage2_aistudio_narration: "阶段 2 · AI Studio 撰写旁白",
  stage3_aistudio_tts: "阶段 3 · AI Studio 语音配音",
  stage4_colab_assembly: "阶段 4 · Colab 合成成片与回收",
};

export const CROSS_PLATFORM_R31_DISPOSITION_LABELS: Record<CrossPlatformVideoR31DispositionStatus, string> = {
  pending: "待运行后处置",
  released_verified: "已授权释放并核验停机",
  release_pending: "待核对释放状态（可能仍在计费）",
  kept_for_user: "按授权保留供继续使用",
  kept_external_protected: "外部实例受保护已保留（未停机）",
};
