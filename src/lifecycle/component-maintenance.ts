import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  buildAiStudioExtensionManifestSpec,
  buildManagedUninstallSpec,
  type AiStudioMemberConnector,
} from "../adapters/aistudio/index.js";
import {
  COLAB_PINNED_RELEASE,
  MANAGED_COLAB_DIR_LABEL,
  buildColabManagedInstallInventory,
  type ColabManagedInstaller,
} from "../adapters/colab/managed-installer.js";
import type { ColabNativeRecognitionReport } from "../adapters/colab/native-recognition.js";
import {
  FLOW_MANAGED_ROOT_LABEL,
  FLOW_PINNED_RELEASE,
  type FlowManagedSetupManager,
} from "../adapters/flow/managed-setup.js";
import { ensureDiagnosticsSchema, listPreservedArtifactsForProject, listRemoteResourceOwnership } from "../diagnostics/schema.js";
import {
  COMPONENT_SOURCE_LABELS,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeDisplayText,
  type ComponentIsolationBoundary,
  type ComponentMaintenanceResult,
  type ComponentSourceKind,
  type ManagedComponentInventoryItem,
  type PlatformId,
  type ResourceSettlementGuardItem,
  type ResourceSettlementGuardReport,
  type UnifiedComponentInventorySummary,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import { assertIsolatedTargetPath, assertSafeUninstallDeletionTarget } from "./isolation-guard.js";
import {
  USER_ARTIFACTS_GUARANTEE_TEXT,
  collectPendingJobsSnapshot,
  listAllScopeProjects,
  listWaitingHandoffsFromAiStudioDb,
} from "./uninstall-guard.js";

const MANAGED_PLATFORMS: readonly PlatformId[] = ["colab", "flow", "aistudio"] as const;

const PLATFORM_DISPLAY_NAMES: Record<PlatformId, string> = {
  colab: "Google Colab CLI",
  flow: "Google Flow（gflow-cli）",
  aistudio: "Google AI Studio 会员连接器",
};

const WINDOWS_ABS_PATH_RE = /[A-Za-z]:\\[^\s"'`),;\]}】]+/g;

function tableExists(conn: DatabaseSync, tableName: string): boolean {
  const row = conn
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { ok: number } | undefined;
  return Boolean(row);
}

function normalizeForCmp(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictChildPath(candidate: string, ancestor: string): boolean {
  const cand = normalizeForCmp(candidate);
  const anc = normalizeForCmp(ancestor);
  if (!cand || !anc || cand === anc) {
    return false;
  }
  const sep = process.platform === "win32" ? "\\" : "/";
  return cand.startsWith(`${anc}${sep}`);
}

function sanitizeOptionalText(value: string | null | undefined, maxLen = 180): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const cleaned = sanitizeDisplayText(trimmed, maxLen).replace(WINDOWS_ABS_PATH_RE, "<redacted-path>");
  if (detectSensitivePatterns(cleaned).length > 0) {
    return "<redacted>";
  }
  return cleaned;
}

function countAuthorizationHistoryRows(conn: DatabaseSync): number {
  let count = 0;
  if (tableExists(conn, "policy_change_history")) {
    const row = conn.prepare("SELECT COUNT(*) AS cnt FROM policy_change_history").get() as
      | { cnt: number }
      | undefined;
    count += Number(row?.cnt ?? 0);
  }
  if (tableExists(conn, "authorization_grants")) {
    const row = conn.prepare("SELECT COUNT(*) AS cnt FROM authorization_grants").get() as
      | { cnt: number }
      | undefined;
    count += Number(row?.cnt ?? 0);
  }
  return count;
}

function countAllUserArtifacts(conn: DatabaseSync, projectIds: readonly string[]): number {
  const seen = new Set<string>();
  if (tableExists(conn, "job_artifacts")) {
    const rows = conn.prepare("SELECT artifact_id FROM job_artifacts").all() as Array<{
      artifact_id: string;
    }>;
    for (const r of rows) {
      seen.add(r.artifact_id);
    }
  }
  if (tableExists(conn, "diagnostics_preserved_artifacts")) {
    for (const pid of projectIds) {
      for (const art of listPreservedArtifactsForProject(conn, pid)) {
        seen.add(art.artifactId);
      }
    }
  }
  return seen.size;
}

function inferPlatformFromJobOrString(raw: string | null | undefined): PlatformId | "unknown" {
  const lower = (raw ?? "").toLowerCase();
  if (lower.includes("colab")) return "colab";
  if (lower.includes("flow")) return "flow";
  if (lower.includes("aistudio") || lower.includes("ai_studio")) return "aistudio";
  return "unknown";
}

function appendMaintenanceEvent(
  db: HubDatabase,
  projectId: string | null,
  eventType: string,
  summary: string,
): void {
  const safeSummary = sanitizeDisplayText(summary, 240).replace(WINDOWS_ABS_PATH_RE, "<redacted-path>");
  const targetProjectId = projectId ?? db.ensureGlobalToolboxProject().projectId;
  try {
    if (db.getProjectById(targetProjectId)) {
      db.appendProjectEvent(targetProjectId, eventType, safeSummary);
    }
  } catch {
    // 审计写入失败不覆盖原始安全结果
  }
}

/**
 * 强路径隔离校验：仅允许操作 `<dataDir>/managed-tools/<platform>` 受管子目录。
 * 硬性拒绝用户主配置目录（`~/.gemini/config`、`config.json`）、外部工具目录、浏览器配置与用户工作区。
 */
export function assertManagedSubdirContained(
  dataDir: string,
  platform: PlatformId,
  options: {
    projectWorkspacePaths?: readonly string[];
    externalToolDirs?: readonly string[];
    allowRealUserConfigDir?: boolean;
  } = {},
): string {
  const safeDataDir = assertIsolatedTargetPath(dataDir, "插件隔离数据目录", {
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });
  if (!MANAGED_PLATFORMS.includes(platform)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `不支持的受管组件平台标识：${String(platform)}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "仅支持 colab、flow 或 aistudio。",
    });
  }

  const managedToolsRoot = path.join(safeDataDir, "managed-tools");
  const targetDir = path.join(managedToolsRoot, platform);

  if (!isStrictChildPath(targetDir, managedToolsRoot) || !isStrictChildPath(targetDir, safeDataDir)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `安全拦截：受管组件目录越界（${platform}）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "受管组件清理严格限定于 <dataDir>/managed-tools/<platform>。",
    });
  }

  assertSafeUninstallDeletionTarget({
    deletionPath: targetDir,
    label: `受管组件目录(${platform})`,
    projectWorkspacePaths: options.projectWorkspacePaths,
    externalToolDirs: options.externalToolDirs,
    allowRealUserConfigDir: options.allowRealUserConfigDir,
  });

  return targetDir;
}

/**
 * 全量清点未结算任务、未释放/活动机器、待接手记录、用户产物与授权历史。
 * 只要存在任何使用中资源或未决任务，即返回 `blocked: true` 与 `RESOURCE_OR_SETTLEMENT_IN_USE`。
 */
export function inspectResourceAndSettlementGuard(
  db: HubDatabase,
  options: {
    dataDir?: string | null;
    nowIso?: string;
  } = {},
): ResourceSettlementGuardReport {
  ensureDiagnosticsSchema(db);
  const conn = db.getConnection();
  const checkedAt = options.nowIso ?? new Date().toISOString();
  const effectiveDataDir = options.dataDir ?? db.getDataDir();
  const allProjects = listAllScopeProjects(db);
  const projectIds = allProjects.map((p) => p.projectId);

  const blockingItems: ResourceSettlementGuardItem[] = [];
  const seenRuntimeIds = new Set<string>();

  // 1. remote_resource_ownership (running / release_pending)
  for (const pid of projectIds) {
    const unreleased = listRemoteResourceOwnership(conn, pid, { onlyUnreleased: true });
    for (const rec of unreleased) {
      seenRuntimeIds.add(`${rec.projectId}::${rec.resourceId}`);
      const isPendingRelease = rec.releaseState === "release_pending";
      blockingItems.push({
        kind: isPendingRelease ? "unreleased_runtime" : "active_runtime",
        id: rec.resourceId,
        projectId: rec.projectId,
        platform: rec.platform,
        label: isPendingRelease
          ? `未证实释放实例（RELEASE_PENDING）`
          : `活动远端实例（运行中）`,
        detail: `${sanitizeDisplayText(rec.remoteRef, 80)} [${rec.releaseState}]`,
        blocking: true,
      });
    }
  }

  // 2. colab_owned_runtimes (when present and not released/handed back)
  if (tableExists(conn, "colab_owned_runtimes")) {
    const colabRows = conn
      .prepare(
        `SELECT runtime_id, project_id, session_name, status
         FROM colab_owned_runtimes
         WHERE status NOT IN ('released_verified', 'handed_back_to_user', 'release_failed_verified_stopped')`,
      )
      .all() as Array<{
      runtime_id: string;
      project_id: string;
      session_name: string | null;
      status: string;
    }>;
    for (const r of colabRows) {
      const key = `${r.project_id}::${r.runtime_id}`;
      if (seenRuntimeIds.has(key)) continue;
      seenRuntimeIds.add(key);
      blockingItems.push({
        kind: r.status.includes("release") ? "unreleased_runtime" : "active_runtime",
        id: r.runtime_id,
        projectId: r.project_id,
        platform: "colab",
        label: "Colab 自建实例尚未释放核验",
        detail: `${sanitizeDisplayText(r.session_name ?? r.runtime_id, 80)} [${r.status}]`,
        blocking: true,
      });
    }
  }

  // 3. job_runtimes (when present and active/stopping/release_pending)
  if (tableExists(conn, "job_runtimes")) {
    const rtRows = conn
      .prepare(
        `SELECT runtime_id, project_id, platform, session_name, status
         FROM job_runtimes
         WHERE status IN ('starting', 'running', 'active', 'stopping', 'release_pending')`,
      )
      .all() as Array<{
      runtime_id: string;
      project_id: string;
      platform: string | null;
      session_name: string | null;
      status: string;
    }>;
    for (const r of rtRows) {
      const key = `${r.project_id}::${r.runtime_id}`;
      if (seenRuntimeIds.has(key)) continue;
      seenRuntimeIds.add(key);
      blockingItems.push({
        kind: r.status === "release_pending" ? "unreleased_runtime" : "active_runtime",
        id: r.runtime_id,
        projectId: r.project_id,
        platform: inferPlatformFromJobOrString(r.platform),
        label: r.status === "release_pending" ? "任务关联实例待释放" : "任务关联实例运行中",
        detail: `${sanitizeDisplayText(r.session_name ?? r.runtime_id, 80)} [${r.status}]`,
        blocking: true,
      });
    }
  }

  // 4. Pending / reconciling jobs & unsettled reservations
  const pendingJobs = collectPendingJobsSnapshot(db);
  let unsettledReservationsCount = 0;
  let pendingOrReconcilingJobsCount = 0;

  for (const pj of pendingJobs) {
    if (pj.unsettledUnits.length > 0) {
      unsettledReservationsCount += 1;
      blockingItems.push({
        kind: "unsettled_reservation",
        id: pj.jobId,
        projectId: pj.projectId,
        platform: inferPlatformFromJobOrString(pj.unsettledUnits[0]),
        label: "存在未结算预算预留",
        detail: sanitizeDisplayText(pj.unsettledUnits.join(", "), 120),
        blocking: true,
      });
    }

    if (pj.status === "reconciling") {
      pendingOrReconcilingJobsCount += 1;
      blockingItems.push({
        kind: "reconciling_job",
        id: pj.jobId,
        projectId: pj.projectId,
        platform: inferPlatformFromJobOrString(pj.unsettledUnits[0]),
        label: "待对账任务（禁止盲覆盖或破坏性清理）",
        detail: `状态 ${pj.status}，尝试记录 ${pj.attemptIds.length} 条`,
        blocking: true,
      });
    } else if (["queued", "running", "paused", "waiting_handoff"].includes(pj.status)) {
      pendingOrReconcilingJobsCount += 1;
      blockingItems.push({
        kind: pj.status === "waiting_handoff" ? "waiting_handoff" : "pending_job",
        id: pj.jobId,
        projectId: pj.projectId,
        platform: inferPlatformFromJobOrString(pj.unsettledUnits[0]),
        label: pj.status === "waiting_handoff" ? "待网页接手任务" : "未完成/进行中任务",
        detail: `状态 ${pj.status}，尝试记录 ${pj.attemptIds.length} 条`,
        blocking: true,
      });
    }
  }

  // 5. AI Studio waiting handoffs & active step permits
  const waitingHandoffs = listWaitingHandoffsFromAiStudioDb(effectiveDataDir);
  const seenJobIds = new Set(pendingJobs.map((j) => j.jobId));
  let extraWaitingHandoffsCount = 0;
  for (const wh of waitingHandoffs) {
    if (seenJobIds.has(wh.jobId) && wh.status === "waiting_handoff") {
      continue;
    }
    extraWaitingHandoffsCount += 1;
    blockingItems.push({
      kind: "waiting_handoff",
      id: wh.handoffRef,
      projectId: wh.projectId,
      platform: "aistudio",
      label: "AI Studio 待接手/未决许可",
      detail: `${sanitizeDisplayText(wh.targetModel, 64)} [${wh.status}]`,
      blocking: true,
    });
  }

  const activeOrPendingRuntimesCount = blockingItems.filter(
    (item) => item.kind === "active_runtime" || item.kind === "unreleased_runtime",
  ).length;
  const waitingHandoffsCount =
    blockingItems.filter((item) => item.kind === "waiting_handoff").length;
  const userArtifactsCount = countAllUserArtifacts(conn, projectIds);
  const authHistoryPreservedCount = countAuthorizationHistoryRows(conn);

  const blocked = blockingItems.length > 0;
  const blockingReason = blocked
    ? `硬性拦截（RESOURCE_OR_SETTLEMENT_IN_USE）：检测到未核清资源或任务（活动/待释放实例 ${activeOrPendingRuntimesCount} 个、未结算预留 ${unsettledReservationsCount} 项、未完成/待对账任务 ${pendingOrReconcilingJobsCount} 项、待接手 ${waitingHandoffsCount} 项），严禁破坏性清理或移除受管组件。`
    : null;

  return {
    checkedAt,
    blocked,
    blockingCode: blocked ? "RESOURCE_OR_SETTLEMENT_IN_USE" : null,
    blockingReason,
    blockingItems,
    activeOrPendingRuntimesCount,
    unsettledReservationsCount,
    pendingOrReconcilingJobsCount,
    waitingHandoffsCount: Math.max(waitingHandoffsCount, extraWaitingHandoffsCount),
    userArtifactsCount,
    userArtifactsGuarantee: USER_ARTIFACTS_GUARANTEE_TEXT,
    authHistoryPreservedCount,
  };
}

export interface UnifiedComponentInventoryInput {
  db: HubDatabase;
  dataDir?: string | null;
  projectId?: string | null;
  colabInstaller?: ColabManagedInstaller | null;
  flowSetup?: FlowManagedSetupManager | null;
  memberConnector?: AiStudioMemberConnector | null;
  nowIso?: string;
}

function buildColabInventoryItem(params: {
  db: HubDatabase;
  dataDir: string | null;
  colabInstaller?: ColabManagedInstaller | null;
  nowIso: string;
}): ManagedComponentInventoryItem {
  const inventory = buildColabManagedInstallInventory({
    db: params.db,
    dataDir: params.dataDir,
  });
  const installerSummary = params.colabInstaller?.getStatus() ?? null;
  const hasManaged = inventory.hasActiveManagedInstall || Boolean(installerSummary?.activeReceipt?.status === "active");
  const pendingPlan = installerSummary?.pendingPlan ?? null;
  const hasUserCli =
    Boolean(pendingPlan?.existingCliDetected) ||
    installerSummary?.strategy === "skip_reuse_compatible" ||
    installerSummary?.strategy === "install_managed_parallel_keep_user" ||
    installerSummary?.status === "skipped_existing_compatible" ||
    Boolean(
      !hasManaged &&
        installerSummary?.postLoginRecheckStatus &&
        installerSummary.postLoginRecheckStatus !== "not_found",
    );

  let source: ComponentSourceKind = "not_installed";
  if (hasManaged) {
    source = "managed";
  } else if (hasUserCli) {
    source = "user_installed";
  }

  const detectedVersion = hasManaged
    ? (inventory.activeReceipt?.version ?? installerSummary?.activeReceipt?.version ?? inventory.pinnedVersion)
    : sanitizeOptionalText(pendingPlan?.existingCliVersion ?? null, 32);

  const status = hasManaged
    ? (installerSummary?.status ?? "active")
    : source === "user_installed"
      ? (installerSummary?.postLoginRecheckStatus ?? "user_installed")
      : (installerSummary?.status ?? "not_installed");

  const statusLabel = hasManaged
    ? (installerSummary?.statusLabel ?? "受管组件已安装（仅只读就绪）")
    : source === "user_installed"
      ? (installerSummary?.statusLabel || "检测到用户自装 colab CLI（保持原样）")
      : "未安装受管组件";

  const boundary: ComponentIsolationBoundary = {
    managedRootLabel: MANAGED_COLAB_DIR_LABEL,
    touchesMainConfig: false,
    preservesUserInstalls: true,
    preservesAuthHistory: true,
    preservesArtifacts: true,
    notes: [
      "仅操作插件隔离目录 managed-tools/colab/，绝不修改系统 PATH 或宿主主配置。",
      "移除受管组件绝不卸载或改动用户原有的系统/uv colab CLI 与 OAuth 凭据。",
      "真实干净新机安装验收状态仍为 NOT_RUN。",
    ],
  };

  return {
    platform: "colab",
    displayName: PLATFORM_DISPLAY_NAMES.colab,
    source,
    sourceLabel: COMPONENT_SOURCE_LABELS[source],
    pinnedVersion: COLAB_PINNED_RELEASE.version,
    detectedVersion,
    status,
    statusLabel: sanitizeDisplayText(statusLabel, 120),
    accountAlias: sanitizeOptionalText(
      installerSummary?.postLoginAccountVerified ? "已核实 Colab 账号（脱敏）" : null,
      64,
    ),
    hasActiveManagedInstall: hasManaged,
    userInstallDetected: hasUserCli,
    userInstallPreserved: true,
    r04Blocked: false,
    canRepair: Boolean(params.colabInstaller),
    canRecheckAccountSwitch: Boolean(params.colabInstaller),
    canRemoveManaged: hasManaged,
    isolationBoundary: boundary,
    lastCheckedAt: params.nowIso,
    nextAction: hasManaged
      ? "可修复状态核查、换号复查或仅移除受管目录副本。"
      : source === "user_installed"
        ? "沿用本机自装 colab CLI；仅作只读核验与换号复查，不覆盖原安装。"
        : "按需在 Colab 页面确认披露后准备受管 0.8.1。",
  };
}

function buildFlowInventoryItem(params: {
  flowSetup?: FlowManagedSetupManager | null;
  nowIso: string;
}): ManagedComponentInventoryItem {
  const summary = params.flowSetup?.getSummary() ?? null;
  const hasManaged = Boolean(summary?.managedInstalled);
  const hasUserCli = Boolean(summary?.compatibleExistingDetected);

  let source: ComponentSourceKind = "not_installed";
  if (hasManaged) {
    source = "managed";
  } else if (hasUserCli) {
    source = "user_installed";
  }

  const detectedVersion = hasManaged
    ? FLOW_PINNED_RELEASE.version
    : hasUserCli
      ? FLOW_PINNED_RELEASE.version
      : null;

  const status = summary?.phase ?? "not_installed";
  const statusLabel = summary?.phaseLabel ?? "尚未准备受管 Flow 组件";

  const boundary: ComponentIsolationBoundary = {
    managedRootLabel: FLOW_MANAGED_ROOT_LABEL,
    touchesMainConfig: false,
    preservesUserInstalls: true,
    preservesAuthHistory: true,
    preservesArtifacts: true,
    notes: [
      "独立 GFLOW_CLI_HOME 与专用 browser-profile，绝不读取用户日常 Chrome 配置或 Cookie。",
      "启动前剥离 GEMINI_API_KEY / OPENAI_API_KEY 等密钥变量，绝不回退付费 API。",
      "移除仅清理 managed-tools/flow/，绝不改动本机自装 gflow-cli。",
    ],
  };

  return {
    platform: "flow",
    displayName: PLATFORM_DISPLAY_NAMES.flow,
    source,
    sourceLabel: COMPONENT_SOURCE_LABELS[source],
    pinnedVersion: FLOW_PINNED_RELEASE.version,
    detectedVersion,
    status,
    statusLabel: sanitizeDisplayText(statusLabel, 120),
    accountAlias: sanitizeOptionalText(summary?.verifiedAccountAlias ?? null, 64),
    hasActiveManagedInstall: hasManaged,
    userInstallDetected: hasUserCli,
    userInstallPreserved: summary?.existingInstallPreserved ?? true,
    r04Blocked: false,
    canRepair: Boolean(params.flowSetup),
    canRecheckAccountSwitch: Boolean(params.flowSetup),
    canRemoveManaged: hasManaged,
    isolationBoundary: boundary,
    lastCheckedAt: params.nowIso,
    nextAction: hasManaged
      ? "支持契约修复复查、换号确认拦截或仅移除 managed-tools/flow/。"
      : source === "user_installed"
        ? "检测到兼容自装 gflow，已原样保留；仍强制使用隔离会话。"
        : "按需在 Flow 页面查看风险披露并准备隔离环境。",
  };
}

function buildAiStudioInventoryItem(params: {
  dataDir: string | null;
  projectId: string | null;
  memberConnector?: AiStudioMemberConnector | null;
  nowIso: string;
}): ManagedComponentInventoryItem {
  const uninstallSpec = buildManagedUninstallSpec();
  const manifestSpec = buildAiStudioExtensionManifestSpec();
  const memberStatus = params.memberConnector?.getStatus(params.projectId) ?? null;

  const managedDirExists = (() => {
    if (!params.dataDir) return false;
    const managedDir = path.join(path.resolve(params.dataDir), "managed-tools", "aistudio");
    if (!fs.existsSync(managedDir)) return false;
    try {
      return fs.readdirSync(managedDir).length > 0;
    } catch {
      return false;
    }
  })();

  const r04Blocked = memberStatus
    ? memberStatus.state === "r04_blocked" || !memberStatus.productionUnlocked
    : true;

  let source: ComponentSourceKind = "not_installed";
  if (managedDirExists) {
    source = "managed";
  }

  const status = memberStatus?.state ?? "r04_blocked";
  const statusLabel = memberStatus?.stateLabel ?? "R04 阻塞（未解锁生产会员连接）";

  const boundary: ComponentIsolationBoundary = {
    managedRootLabel: "<dataDir>/managed-tools/aistudio/",
    touchesMainConfig: false,
    preservesUserInstalls: true,
    preservesAuthHistory: true,
    preservesArtifacts: true,
    notes: [
      "零自建 HTTP 服务器、零开放 TCP 端口，与 127.0.0.1 回环测试桥物理隔离。",
      `权限仅限 nativeMessaging 与 https://aistudio.google.com/*，绝不触碰 ${uninstallSpec.neverTouches[0]}。`,
      uninstallSpec.userActionForExtension,
      "未通过 R04 生产门禁前严禁解锁自动操作或回退开发者付费 API。",
    ],
  };

  return {
    platform: "aistudio",
    displayName: PLATFORM_DISPLAY_NAMES.aistudio,
    source,
    sourceLabel: COMPONENT_SOURCE_LABELS[source],
    pinnedVersion: manifestSpec.version,
    detectedVersion: managedDirExists ? manifestSpec.version : null,
    status,
    statusLabel: sanitizeDisplayText(statusLabel, 120),
    accountAlias: sanitizeOptionalText(memberStatus?.accountAlias ?? null, 64),
    hasActiveManagedInstall: managedDirExists,
    userInstallDetected: false,
    userInstallPreserved: true,
    r04Blocked,
    canRepair: true,
    canRecheckAccountSwitch: Boolean(params.memberConnector),
    canRemoveManaged: managedDirExists,
    isolationBoundary: boundary,
    lastCheckedAt: params.nowIso,
    nextAction: r04Blocked
      ? "保持 R04 阻塞保护（零在线提交、零回环桥降级）；待 Chrome Web Store 审核与合规门禁放行后启用。"
      : managedDirExists
        ? "支持只读复查与仅移除 managed-tools/aistudio/ 受管文件。"
        : "等待受管组件就绪与专用标签页绑定。",
  };
}

/**
 * 统一汇聚 R07（Colab）、R13（Flow）、R20（AI Studio）三平台的受管 vs 用户自装清单、
 * 隔离边界与资源/未决任务守卫结果，确保零敏感路径/凭据泄露。
 */
export function buildUnifiedComponentInventory(
  input: UnifiedComponentInventoryInput,
): UnifiedComponentInventorySummary {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const effectiveDataDir = input.dataDir ?? input.db.getDataDir();

  const colab = buildColabInventoryItem({
    db: input.db,
    dataDir: effectiveDataDir,
    colabInstaller: input.colabInstaller,
    nowIso,
  });
  const flow = buildFlowInventoryItem({
    flowSetup: input.flowSetup,
    nowIso,
  });
  const aistudio = buildAiStudioInventoryItem({
    dataDir: effectiveDataDir,
    projectId: input.projectId ?? null,
    memberConnector: input.memberConnector,
    nowIso,
  });

  const guard = inspectResourceAndSettlementGuard(input.db, {
    dataDir: effectiveDataDir,
    nowIso,
  });

  const components = [colab, flow, aistudio];
  const managedCount = components.filter((c) => c.source === "managed").length;
  const userCount = components.filter((c) => c.source === "user_installed").length;

  const summaryParts = [
    `三平台组件盘点：受管 ${managedCount} 项 · 用户自装 ${userCount} 项 · 未安装 ${3 - managedCount - userCount} 项`,
    `AI Studio：${aistudio.r04Blocked ? "R04 阻塞（安全关闭）" : aistudio.statusLabel}`,
    guard.blocked
      ? `破坏性清理已拦截（${guard.blockingCode}：${guard.blockingItems.length} 项未核清）`
      : "无在途资源/未结算预留阻塞",
  ];

  const result: UnifiedComponentInventorySummary = {
    checkedAt: nowIso,
    components,
    guard,
    summary: sanitizeDisplayText(summaryParts.join(" · "), 260),
    mainConfigUntouched: true,
    userInstallsPreserved: true,
    sensitiveHits: 0,
    verificationTier: {
      automatedOffline: "组件盘点、隔离守卫与受管目录清理经受控隔离自动化验证",
      localReadOnly: "仅读取本地数据库、受管清单与只读契约状态",
      liveOnlineAndDesktop: "NOT_RUN",
    },
  };

  const serialized = JSON.stringify(result);
  const leaks = detectSensitivePatterns(serialized);
  if (leaks.length > 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.INTERNAL_ERROR,
      message: `组件清单脱敏自检拦截到敏感模式（${leaks.join(", ")}），已中止返回。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请检查组件状态别名与描述文本脱敏逻辑。",
    });
  }

  return result;
}

export interface ComponentMaintenanceActionParams {
  db: HubDatabase;
  dataDir?: string | null;
  projectId?: string | null;
  platform: PlatformId;
  callerRole: "panel" | "agent";
  userConfirmed?: boolean;
  colabInstaller?: ColabManagedInstaller | null;
  colabRecognitionOverride?: ColabNativeRecognitionReport;
  flowSetup?: FlowManagedSetupManager | null;
  memberConnector?: AiStudioMemberConnector | null;
  projectWorkspacePaths?: readonly string[];
  externalToolDirs?: readonly string[];
  allowRealUserConfigDir?: boolean;
  nowIso?: string;
}

/**
 * 非破坏性组件修复与自检（零消费、零登录、零覆盖用户自装、零解锁执行）。
 */
export async function repairManagedComponent(
  params: ComponentMaintenanceActionParams,
): Promise<ComponentMaintenanceResult> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const effectiveDataDir = params.dataDir ?? params.db.getDataDir();
  let message = "";
  let ok = true;
  let errorCode: string | null = null;

  if (params.platform === "colab") {
    if (!params.colabInstaller) {
      ok = false;
      errorCode = HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
      message = "当前实例未挂载 Colab 受管安装器，仅返回只读组件盘点。";
    } else {
      const current = params.colabInstaller.getStatus();
      const planRes = await params.colabInstaller.buildColabInstallPlan({
        draft: current.preservedDraft,
        recognitionReport: params.colabRecognitionOverride,
      });
      ok = planRes.ok;
      errorCode = planRes.errorCode ?? null;
      message = `Colab 组件修复核查完成：${planRes.message}（未改写用户自装 CLI，executionUnlocked=false）`;
    }
  } else if (params.platform === "flow") {
    if (!params.flowSetup) {
      ok = false;
      errorCode = HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
      message = "当前实例未挂载 Flow 受管准备管理器，仅返回只读组件盘点。";
    } else {
      const inspectRes = await params.flowSetup.performAction(
        { action: "inspect" },
        params.callerRole,
      );
      ok = inspectRes.ok;
      errorCode = inspectRes.errorCode ?? null;
      message = `Flow 组件修复核查完成：${inspectRes.message}（未覆盖本机自装 gflow，executionUnlocked=false）`;
    }
  } else if (params.platform === "aistudio") {
    const spec = buildManagedUninstallSpec();
    const memberStatus = params.memberConnector?.getStatus(params.projectId ?? null) ?? null;
    const r04Blocked = memberStatus
      ? memberStatus.state === "r04_blocked" || !memberStatus.productionUnlocked
      : true;
    if (r04Blocked) {
      ok = true;
      errorCode = "R04_GATE_BLOCKED";
      message = `AI Studio 规格核验完好（受管范围 ${spec.managedSubdirRelative}）；当前保持 R04 阻塞保护，未启用在线连接、未回退回环测试桥或付费 API。`;
    } else {
      ok = true;
      message = `AI Studio 受管组件规格与隔离边界核验通过（范围 ${spec.managedSubdirRelative}）。`;
    }
  }

  const inventory = buildUnifiedComponentInventory({
    db: params.db,
    dataDir: effectiveDataDir,
    projectId: params.projectId,
    colabInstaller: params.colabInstaller,
    flowSetup: params.flowSetup,
    memberConnector: params.memberConnector,
    nowIso,
  });

  appendMaintenanceEvent(
    params.db,
    params.projectId ?? null,
    "component_repair_checked",
    `[${params.platform}] ${message}`,
  );

  return {
    action: "repair_component",
    ok,
    platform: params.platform,
    message: sanitizeDisplayText(message, 260),
    errorCode,
    inventory,
    preservedUserArtifactsCount: inventory.guard.userArtifactsCount,
    preservedAuthHistoryCount: inventory.guard.authHistoryPreservedCount,
    preservedPendingJobsCount: inventory.guard.pendingOrReconcilingJobsCount,
    userInstallsUntouched: true,
    mainConfigUntouched: true,
    executionUnlocked: false,
  };
}

/**
 * 换号后安全复查：重新只读核验登录态与账号指纹；检测到换号立即冻结旧假设并要求确认。
 * 绝不沿用旧授权、绝不解锁消费或执行（`executionUnlocked: false`）。
 */
export async function recheckAfterAccountSwitch(
  params: ComponentMaintenanceActionParams,
): Promise<ComponentMaintenanceResult> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const effectiveDataDir = params.dataDir ?? params.db.getDataDir();
  let message = "";
  let ok = true;
  let errorCode: string | null = null;

  if (params.platform === "colab") {
    if (!params.colabInstaller) {
      ok = false;
      errorCode = HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
      message = "当前实例未挂载 Colab 受管安装器，无法执行换号复查。";
    } else {
      const recheckRes = await params.colabInstaller.recheckAfterLogin({
        recognitionReport: params.colabRecognitionOverride,
      });
      ok = recheckRes.ok;
      errorCode = recheckRes.errorCode ?? null;
      message = `Colab 换号复查完成：${recheckRes.message}（旧授权不自动扩权，executionUnlocked=false）`;
    }
  } else if (params.platform === "flow") {
    if (!params.flowSetup) {
      ok = false;
      errorCode = HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
      message = "当前实例未挂载 Flow 受管准备管理器，无法执行换号复查。";
    } else {
      const recheckRes = await params.flowSetup.performAction(
        { action: "recheck" },
        params.callerRole,
      );
      ok = recheckRes.ok;
      errorCode = recheckRes.errorCode ?? null;
      message = `Flow 换号复查完成：${recheckRes.message}`;
    }
  } else if (params.platform === "aistudio") {
    if (!params.memberConnector) {
      ok = true;
      errorCode = "R04_GATE_BLOCKED";
      message = "AI Studio 当前未挂载会员连接器，保持 R04 阻塞保护。";
    } else if (params.projectId) {
      const recover = await params.memberConnector.recoverAfterReopen(params.projectId);
      ok = recover.ok;
      errorCode = recover.code;
      message = `AI Studio 换号/重开复查完成：${recover.reason}`;
    } else {
      const status = params.memberConnector.getStatus(null);
      ok = true;
      errorCode = status.pauseCode;
      message = `AI Studio 复查状态：${status.stateLabel}（未绑定具体会话）。`;
    }
  }

  const inventory = buildUnifiedComponentInventory({
    db: params.db,
    dataDir: effectiveDataDir,
    projectId: params.projectId,
    colabInstaller: params.colabInstaller,
    flowSetup: params.flowSetup,
    memberConnector: params.memberConnector,
    nowIso,
  });

  appendMaintenanceEvent(
    params.db,
    params.projectId ?? null,
    "component_account_switch_recheck",
    `[${params.platform}] ${message}`,
  );

  return {
    action: "account_switch_recheck",
    ok,
    platform: params.platform,
    message: sanitizeDisplayText(message, 260),
    errorCode,
    inventory,
    preservedUserArtifactsCount: inventory.guard.userArtifactsCount,
    preservedAuthHistoryCount: inventory.guard.authHistoryPreservedCount,
    preservedPendingJobsCount: inventory.guard.pendingOrReconcilingJobsCount,
    userInstallsUntouched: true,
    mainConfigUntouched: true,
    executionUnlocked: false,
  };
}

/**
 * 仅移除指定平台受管目录（`<dataDir>/managed-tools/<platform>`）内的受管组件。
 * 硬门禁：
 * 1. Agent 无权静默移除（必须由本人在右栏确认，`callerRole === "panel"` 且 `userConfirmed === true`）。
 * 2. 存在任何未释放/活动机器、未结算预留、未完成/待对账任务或待接手项时，硬性拒绝（`RESOURCE_OR_SETTLEMENT_IN_USE`）。
 * 3. 100% 保留用户原有自装工具、账户隔离边界、授权历史、用户产物与待处理记录，绝不触碰 `.gemini/config` 或 `config.json`。
 */
export async function removeManagedComponentOnly(
  params: ComponentMaintenanceActionParams,
): Promise<ComponentMaintenanceResult> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const effectiveDataDir = params.dataDir ?? params.db.getDataDir();

  const preInventory = buildUnifiedComponentInventory({
    db: params.db,
    dataDir: effectiveDataDir,
    projectId: params.projectId,
    colabInstaller: params.colabInstaller,
    flowSetup: params.flowSetup,
    memberConnector: params.memberConnector,
    nowIso,
  });

  // Gate 1: Panel user confirmation mandatory
  if (params.callerRole !== "panel" || !params.userConfirmed) {
    return {
      action: "remove_managed_component",
      ok: false,
      platform: params.platform,
      errorCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      message: "安全拦截：移除受管组件必须由本人在右侧栏确认，Agent 无权静默删除。",
      inventory: preInventory,
      preservedUserArtifactsCount: preInventory.guard.userArtifactsCount,
      preservedAuthHistoryCount: preInventory.guard.authHistoryPreservedCount,
      preservedPendingJobsCount: preInventory.guard.pendingOrReconcilingJobsCount,
      userInstallsUntouched: true,
      mainConfigUntouched: true,
      executionUnlocked: false,
    };
  }

  // Gate 2: Active resource & unsettled task hard block
  if (preInventory.guard.blocked) {
    return {
      action: "remove_managed_component",
      ok: false,
      platform: params.platform,
      errorCode: HUB_ERROR_CODES.RESOURCE_OR_SETTLEMENT_IN_USE,
      message:
        preInventory.guard.blockingReason ??
        "硬性拦截（RESOURCE_OR_SETTLEMENT_IN_USE）：存在未核清资源或未决任务，禁止移除受管组件。",
      inventory: preInventory,
      preservedUserArtifactsCount: preInventory.guard.userArtifactsCount,
      preservedAuthHistoryCount: preInventory.guard.authHistoryPreservedCount,
      preservedPendingJobsCount: preInventory.guard.pendingOrReconcilingJobsCount,
      userInstallsUntouched: true,
      mainConfigUntouched: true,
      executionUnlocked: false,
    };
  }

  if (!effectiveDataDir) {
    return {
      action: "remove_managed_component",
      ok: false,
      platform: params.platform,
      errorCode: HUB_ERROR_CODES.INVALID_INPUT,
      message: "缺少隔离数据目录路径，无法定位受管组件目录。",
      inventory: preInventory,
      preservedUserArtifactsCount: preInventory.guard.userArtifactsCount,
      preservedAuthHistoryCount: preInventory.guard.authHistoryPreservedCount,
      preservedPendingJobsCount: preInventory.guard.pendingOrReconcilingJobsCount,
      userInstallsUntouched: true,
      mainConfigUntouched: true,
      executionUnlocked: false,
    };
  }

  // Gate 3: Strict managed-only path containment check
  const managedTargetDir = assertManagedSubdirContained(effectiveDataDir, params.platform, {
    projectWorkspacePaths: params.projectWorkspacePaths,
    externalToolDirs: params.externalToolDirs,
    allowRealUserConfigDir: params.allowRealUserConfigDir,
  });

  const removedManagedPaths: string[] = [];
  let message = "";

  if (params.platform === "colab") {
    if (params.colabInstaller) {
      const rmRes = await params.colabInstaller.removeManagedColabInstall({
        callerRole: "panel",
        userConfirmed: true,
      });
      if (!rmRes.ok) {
        return {
          action: "remove_managed_component",
          ok: false,
          platform: "colab",
          errorCode: rmRes.errorCode ?? HUB_ERROR_CODES.INTERNAL_ERROR,
          message: rmRes.message,
          inventory: preInventory,
          preservedUserArtifactsCount: preInventory.guard.userArtifactsCount,
          preservedAuthHistoryCount: preInventory.guard.authHistoryPreservedCount,
          preservedPendingJobsCount: preInventory.guard.pendingOrReconcilingJobsCount,
          userInstallsUntouched: true,
          mainConfigUntouched: true,
          executionUnlocked: false,
        };
      }
      removedManagedPaths.push(`<dataDir>/managed-tools/colab/`);
      message = rmRes.message;
    } else if (fs.existsSync(managedTargetDir)) {
      fs.rmSync(managedTargetDir, { recursive: true, force: true });
      removedManagedPaths.push(`<dataDir>/managed-tools/colab/`);
      message = "已仅清理受管目录 <dataDir>/managed-tools/colab/，用户自装 colab CLI 与历史记录完好保留。";
    } else {
      message = "未检测到可移除的 Colab 受管目录内容，用户自装工具未受影响。";
    }
  } else if (params.platform === "flow") {
    if (params.flowSetup) {
      const rmRes = await params.flowSetup.performAction({ action: "remove" }, "panel");
      if (!rmRes.ok) {
        return {
          action: "remove_managed_component",
          ok: false,
          platform: "flow",
          errorCode: rmRes.errorCode ?? HUB_ERROR_CODES.INTERNAL_ERROR,
          message: rmRes.message,
          inventory: preInventory,
          preservedUserArtifactsCount: preInventory.guard.userArtifactsCount,
          preservedAuthHistoryCount: preInventory.guard.authHistoryPreservedCount,
          preservedPendingJobsCount: preInventory.guard.pendingOrReconcilingJobsCount,
          userInstallsUntouched: true,
          mainConfigUntouched: true,
          executionUnlocked: false,
        };
      }
      if (fs.existsSync(managedTargetDir)) {
        fs.rmSync(managedTargetDir, { recursive: true, force: true });
      }
      removedManagedPaths.push(`<dataDir>/managed-tools/flow/`);
      message = "已仅移除受管目录 <dataDir>/managed-tools/flow/，本机自装 gflow-cli、日常 Chrome 与授权历史完好保留。";
    } else if (fs.existsSync(managedTargetDir)) {
      fs.rmSync(managedTargetDir, { recursive: true, force: true });
      removedManagedPaths.push(`<dataDir>/managed-tools/flow/`);
      message = "已仅清理受管目录 <dataDir>/managed-tools/flow/，本机自装 gflow-cli 与历史记录完好保留。";
    } else {
      message = "未检测到可移除的 Flow 受管目录内容，本机自装工具未受影响。";
    }
  } else if (params.platform === "aistudio") {
    const spec = buildManagedUninstallSpec();
    if (fs.existsSync(managedTargetDir)) {
      fs.rmSync(managedTargetDir, { recursive: true, force: true });
      removedManagedPaths.push(`<dataDir>/${spec.managedSubdirRelative}/`);
      message = `已仅移除受管目录 <dataDir>/${spec.managedSubdirRelative}/（未触碰浏览器主配置、Cookie、扩展或 HKCU 注册表键）。${spec.userActionForExtension}`;
    } else {
      message = `未检测到 AI Studio 受管目录文件，日常 Chrome 与授权历史完好保留。${spec.userActionForExtension}`;
    }
  }

  const postInventory = buildUnifiedComponentInventory({
    db: params.db,
    dataDir: effectiveDataDir,
    projectId: params.projectId,
    colabInstaller: params.colabInstaller,
    flowSetup: params.flowSetup,
    memberConnector: params.memberConnector,
    nowIso,
  });

  appendMaintenanceEvent(
    params.db,
    params.projectId ?? null,
    "managed_component_removed",
    `[${params.platform}] 仅移除受管组件目录，保留授权历史 ${postInventory.guard.authHistoryPreservedCount} 条与用户产物 ${postInventory.guard.userArtifactsCount} 份。`,
  );

  return {
    action: "remove_managed_component",
    ok: true,
    platform: params.platform,
    message: sanitizeDisplayText(message, 260),
    errorCode: null,
    inventory: postInventory,
    removedManagedPaths,
    preservedUserArtifactsCount: postInventory.guard.userArtifactsCount,
    preservedAuthHistoryCount: postInventory.guard.authHistoryPreservedCount,
    preservedPendingJobsCount: postInventory.guard.pendingOrReconcilingJobsCount,
    userInstallsUntouched: true,
    mainConfigUntouched: true,
    executionUnlocked: false,
  };
}

/**
 * 导出脱敏组件维护诊断 JSON 载荷（保证零个人路径、零邮箱、零密钥、零 Cookie）。
 */
export function exportSanitizedComponentDiagnostics(
  input: UnifiedComponentInventoryInput,
): {
  schemaVersion: 1;
  generatedAt: string;
  inventory: UnifiedComponentInventorySummary;
  sensitiveHits: 0;
  serializedJson: string;
} {
  const inventory = buildUnifiedComponentInventory(input);
  const payload = {
    schemaVersion: 1 as const,
    generatedAt: inventory.checkedAt,
    inventory,
    sensitiveHits: 0 as const,
  };
  const serializedJson = JSON.stringify(payload, null, 2);
  const leaks = detectSensitivePatterns(serializedJson);
  if (leaks.length > 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.INTERNAL_ERROR,
      message: `组件脱敏诊断导出拦截到敏感信息模式（${leaks.join(", ")}），已中止。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请排查组件维护诊断字段。",
    });
  }
  return {
    ...payload,
    serializedJson,
  };
}
