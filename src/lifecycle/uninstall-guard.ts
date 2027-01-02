import { isProjectDispatchPaused } from "../storage/dispatch-state.js";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ensureDiagnosticsSchema,
  listPreservedArtifactsForProject,
  listRemoteResourceOwnership,
} from "../diagnostics/schema.js";
import {
  HUB_ERROR_CODES,
  HubError,
  type LifecycleSnapshotSummary,
  type LifecycleUninstallReadiness,
  type LifecycleUpgradeReadiness,
  type PlatformId,
  type ProtectedResourceSummaryItem,
  type RemoteResourceOwnershipRecord,
  type SelectableProject,
} from "../shared/index.js";
import { HubDatabase } from "../storage/index.js";
import { buildHubLevelAutonomyVerdict } from "../workflow/autonomy-verdict.js";
import type { WorkflowDeliveryManifest } from "../shared/index.js";
import {
  HUB_PACKAGE_CAPABILITY_MATRIX,
  buildLifecyclePackageInfo,
} from "./capabilities.js";
import {
  getMigrationLockdownState,
  getPostRollbackReconcileState,
} from "./lockdown.js";
import type {
  PendingJobSnapshotSummary,
  RemoteResourceHandbackConfirmation,
  UninstallPendingJobItem,
  UninstallPreflightReport,
  UninstallUserArtifactAuditItem,
  UninstallWaitingHandoffItem,
} from "./types.js";

export const COLAB_OFFICIAL_MANAGE_URL = "https://colab.research.google.com/";
export const FLOW_OFFICIAL_MANAGE_URL = "https://labs.google/fx/tools/flow";
export const AISTUDIO_OFFICIAL_MANAGE_URL = "https://aistudio.google.com/prompts/new_chat";

export const USER_ARTIFACTS_GUARANTEE_TEXT =
  "卸载仅清理插件安装目录，100% 完整保留所有项目工作区下的用户产物文件（AIHub/outputs/... 零删除）。";

export const EXTERNAL_CREDENTIALS_UNTOUCHED_TEXT =
  "卸载绝不触碰或删除外部工具的独立授权与配置（含本机 colab CLI OAuth 凭据、gflow-cli 配置及浏览器登录资料）；如需撤销登录请由原工具自行完成。";

function tableExists(conn: DatabaseSync, tableName: string): boolean {
  const row = conn
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { ok: number } | undefined;
  return Boolean(row);
}

function defaultOfficialUrlForPlatform(platform: PlatformId): string {
  if (platform === "colab") return COLAB_OFFICIAL_MANAGE_URL;
  if (platform === "flow") return FLOW_OFFICIAL_MANAGE_URL;
  return AISTUDIO_OFFICIAL_MANAGE_URL;
}

/**
 * Returns Global Toolbox scope followed by every registered legacy project without merging
 * same-name legacy entries. Used by lifecycle upgrade/rollback/uninstall audits so resources
 * owned by Global Toolbox (`proj_000000000000`) are NEVER overlooked.
 */
export function listAllScopeProjects(db: HubDatabase): SelectableProject[] {
  const globalProj = db.ensureGlobalToolboxProject();
  const legacyProjects = db.listLegacyProjects();
  return [
    {
      projectId: globalProj.projectId,
      alias: globalProj.alias,
      updatedAt: globalProj.updatedAt,
      scopeKind: globalProj.scopeKind,
    },
    ...legacyProjects,
  ];
}

export function listWaitingHandoffsFromAiStudioDb(
  dataDir: string | null,
  projectId?: string,
): UninstallWaitingHandoffItem[] {
  if (!dataDir) {
    return [];
  }
  const aiStudioPath = path.join(dataDir, "aistudio-state.sqlite");
  if (!fs.existsSync(aiStudioPath)) {
    return [];
  }
  const conn = new DatabaseSync(aiStudioPath, { readOnly: true });
  try {
    const items: UninstallWaitingHandoffItem[] = [];
    const seenJobStep = new Set<string>();

    if (tableExists(conn, "aistudio_handoff_steps")) {
      const rows = projectId
        ? (conn
            .prepare(
              `SELECT handoff_ref, project_id, job_id, step_id, target_model, status
               FROM aistudio_handoff_steps
               WHERE project_id = ? AND status = 'waiting_handoff'
               ORDER BY created_at DESC`,
            )
            .all(projectId) as Array<{
            handoff_ref: string;
            project_id: string;
            job_id: string;
            step_id: string;
            target_model: string;
            status: string;
          }>)
        : (conn
            .prepare(
              `SELECT handoff_ref, project_id, job_id, step_id, target_model, status
               FROM aistudio_handoff_steps
               WHERE status = 'waiting_handoff'
               ORDER BY created_at DESC`,
            )
            .all() as Array<{
            handoff_ref: string;
            project_id: string;
            job_id: string;
            step_id: string;
            target_model: string;
            status: string;
          }>);

      for (const r of rows) {
        seenJobStep.add(`${r.project_id}::${r.job_id}::${r.step_id}`);
        items.push({
          handoffRef: r.handoff_ref,
          projectId: r.project_id,
          jobId: r.job_id,
          stepId: r.step_id,
          targetModel: r.target_model,
          status: r.status,
        });
      }
    }

    // Also include active or reconciling T14 one-time Playground step permits so upgrade/uninstall preflight
    // never overlooks an in-flight or disconnected automated AI Studio step!
    if (tableExists(conn, "aistudio_step_permits")) {
      const permitRows = projectId
        ? (conn
            .prepare(
              `SELECT permit_id, project_id, job_id, step_id, target_model, status
               FROM aistudio_step_permits
               WHERE project_id = ?
                 AND status IN ('issued', 'pre_upload_verified', 'pre_submit_verified', 'submitting', 'reconciling')
               ORDER BY created_at DESC`,
            )
            .all(projectId) as Array<{
            permit_id: string;
            project_id: string;
            job_id: string;
            step_id: string;
            target_model: string;
            status: string;
          }>)
        : (conn
            .prepare(
              `SELECT permit_id, project_id, job_id, step_id, target_model, status
               FROM aistudio_step_permits
               WHERE status IN ('issued', 'pre_upload_verified', 'pre_submit_verified', 'submitting', 'reconciling')
               ORDER BY created_at DESC`,
            )
            .all() as Array<{
            permit_id: string;
            project_id: string;
            job_id: string;
            step_id: string;
            target_model: string;
            status: string;
          }>);

      for (const p of permitRows) {
        const key = `${p.project_id}::${p.job_id}::${p.step_id}`;
        if (seenJobStep.has(key)) {
          continue;
        }
        seenJobStep.add(key);
        items.push({
          handoffRef: p.permit_id,
          projectId: p.project_id,
          jobId: p.job_id,
          stepId: p.step_id,
          targetModel: p.target_model,
          status: `permit:${p.status}`,
        });
      }
    }

    return items;
  } catch {
    return [];
  } finally {
    conn.close();
  }
}

interface UnsettledJobReservationInfo {
  jobId: string;
  units: string[];
}

function queryUnsettledReservationsByJob(
  conn: DatabaseSync,
  projectId?: string,
): Map<string, UnsettledJobReservationInfo> {
  const map = new Map<string, UnsettledJobReservationInfo>();
  if (!tableExists(conn, "budget_ledger_entries")) {
    return map;
  }
  const rows = projectId
    ? (conn
        .prepare(
          `SELECT job_id, platform, unit_key, SUM(reserved_delta_minor) AS net_reserved
           FROM budget_ledger_entries
           WHERE project_id = ?
           GROUP BY job_id, platform, unit_key
           HAVING SUM(reserved_delta_minor) > 0`,
        )
        .all(projectId) as Array<{
        job_id: string;
        platform: string;
        unit_key: string;
        net_reserved: number;
      }>)
    : (conn
        .prepare(
          `SELECT job_id, platform, unit_key, SUM(reserved_delta_minor) AS net_reserved
           FROM budget_ledger_entries
           GROUP BY job_id, platform, unit_key
           HAVING SUM(reserved_delta_minor) > 0`,
        )
        .all() as Array<{
        job_id: string;
        platform: string;
        unit_key: string;
        net_reserved: number;
      }>);

  for (const row of rows) {
    const existing = map.get(row.job_id) ?? { jobId: row.job_id, units: [] };
    existing.units.push(`${row.platform}:${row.unit_key}(${Number(row.net_reserved)})`);
    map.set(row.job_id, existing);
  }
  return map;
}

export function collectPendingJobsSnapshotFromConn(
  conn: DatabaseSync,
  projectId?: string,
): PendingJobSnapshotSummary[] {
  if (!tableExists(conn, "jobs")) {
    return [];
  }

  const unsettledMap = queryUnsettledReservationsByJob(conn, projectId);
  const jobRows = projectId
    ? (conn
        .prepare(
          `SELECT job_id, project_id, status
           FROM jobs
           WHERE project_id = ?
           ORDER BY updated_at DESC, job_id ASC`,
        )
        .all(projectId) as Array<{ job_id: string; project_id: string; status: string }>)
    : (conn
        .prepare(
          `SELECT job_id, project_id, status
           FROM jobs
           ORDER BY updated_at DESC, job_id ASC`,
        )
        .all() as Array<{ job_id: string; project_id: string; status: string }>);

  const pendingStatuses = new Set(["queued", "running", "paused", "reconciling", "waiting_handoff"]);
  const result: PendingJobSnapshotSummary[] = [];

  for (const job of jobRows) {
    const unsettled = unsettledMap.get(job.job_id)?.units ?? [];
    if (!pendingStatuses.has(job.status) && unsettled.length === 0) {
      continue;
    }

    const attemptRows = conn
      .prepare(
        `SELECT attempt_id, remote_ref FROM step_attempts WHERE job_id = ? ORDER BY attempt_no ASC`,
      )
      .all(job.job_id) as Array<{ attempt_id: string; remote_ref: string | null }>;

    const remoteRefs = new Set<string>();
    for (const a of attemptRows) {
      if (a.remote_ref) {
        remoteRefs.add(a.remote_ref);
      }
    }

    if (tableExists(conn, "reconcile_attempt_records")) {
      const recRows = conn
        .prepare(
          `SELECT expected_remote_ref FROM reconcile_attempt_records WHERE job_id = ?`,
        )
        .all(job.job_id) as Array<{ expected_remote_ref: string | null }>;
      for (const r of recRows) {
        if (r.expected_remote_ref) {
          remoteRefs.add(r.expected_remote_ref);
        }
      }
    }

    result.push({
      jobId: job.job_id,
      projectId: job.project_id,
      status: job.status,
      unsettledUnits: unsettled,
      attemptIds: attemptRows.map((a) => a.attempt_id),
      remoteRefs: [...remoteRefs],
    });
  }

  // v5 optional extension. Only inventory opaque IDs, never prompts or receipt nonces.
  if (tableExists(conn, "hub_scoped_tasks")) {
    const rows = conn.prepare(
      `SELECT task_id, project_id, status, attempt_seq, reserved_minor, platform, budget_unit_key
       FROM hub_scoped_tasks WHERE status IN ('queued','running','reconciling')
       AND (? IS NULL OR project_id = ?) ORDER BY task_id`,
    ).all(projectId ?? null, projectId ?? null);
    for (const row of rows) {
      result.push({
        jobId: String(row.task_id), projectId: String(row.project_id), status: String(row.status),
        unsettledUnits: Number(row.reserved_minor) > 0 ? [String(row.budget_unit_key ?? row.platform)] : [],
        attemptIds: [String(row.task_id) + "#" + String(row.attempt_seq)], remoteRefs: [],
      });
    }
  }
  return result;
}

export function collectPendingJobsSnapshot(
  db: HubDatabase,
  projectId?: string,
): PendingJobSnapshotSummary[] {
  return collectPendingJobsSnapshotFromConn(db.getConnection(), projectId);
}

function mapResourceToProtectedSummary(
  rec: RemoteResourceOwnershipRecord,
): ProtectedResourceSummaryItem {
  return {
    resourceId: rec.resourceId,
    jobId: rec.jobId,
    platform: rec.platform,
    remoteRef: rec.remoteRef,
    releaseState: rec.releaseState,
    ownership: rec.ownership,
    officialVerifyUrl: rec.officialVerifyUrl ?? defaultOfficialUrlForPlatform(rec.platform),
    reason:
      rec.note ??
      (rec.releaseState === "release_pending"
        ? "自建远端算力实例处于 RELEASE_PENDING（停机尚未经后端核实），卸载前必须核实释放或由用户显式签署交还接管。"
        : "自建远端算力实例处于运行中，卸载前必须完成释放核验或由用户显式签署交还接管。"),
  };
}

function countUserArtifactsForProject(conn: DatabaseSync, projectId: string): number {
  const seen = new Set<string>();
  if (tableExists(conn, "job_artifacts")) {
    const rows = conn
      .prepare("SELECT artifact_id FROM job_artifacts WHERE project_id = ?")
      .all(projectId) as Array<{ artifact_id: string }>;
    for (const r of rows) seen.add(r.artifact_id);
  }
  if (tableExists(conn, "diagnostics_preserved_artifacts")) {
    for (const art of listPreservedArtifactsForProject(conn, projectId)) {
      seen.add(art.artifactId);
    }
  }
  return seen.size;
}

/**
 * Builds a project-isolated lifecycle readiness summary for HubSnapshot and
 * `hub_diagnostics({ action: "lifecycle_preflight" })`.
 * Strictly prevents leaking any other project's names, job IDs, or resource IDs
 * while still exposing aggregate safety counts if another project holds unreleased instances.
 */
export function buildLifecycleSnapshotSummary(params: {
  db: HubDatabase;
  projectId: string | null;
  nowIso: string;
}): LifecycleSnapshotSummary {
  ensureDiagnosticsSchema(params.db);
  const conn = params.db.getConnection();
  const packageInfo = buildLifecyclePackageInfo(params.db.schemaVersion);
  const migrationLockdown = getMigrationLockdownState(params.db);
  const postRollbackReconcile = getPostRollbackReconcileState(params.db);

  const allProjects = listAllScopeProjects(params.db);
  const currentProjectId = params.projectId;

  const currentPendingJobs = currentProjectId
    ? collectPendingJobsSnapshot(params.db, currentProjectId)
    : [];
  const currentWaitingHandoffs = currentProjectId
    ? listWaitingHandoffsFromAiStudioDb(params.db.getDataDir(), currentProjectId)
    : [];
  const currentUnreleasedRaw = currentProjectId
    ? listRemoteResourceOwnership(conn, currentProjectId, { onlyUnreleased: true })
    : [];

  let otherProjectsPendingJobCount = 0;
  let otherProjectsUnreleasedResourceCount = 0;
  for (const proj of allProjects) {
    if (currentProjectId && proj.projectId === currentProjectId) {
      continue;
    }
    const pPending = collectPendingJobsSnapshot(params.db, proj.projectId);
    const pHandoffs = listWaitingHandoffsFromAiStudioDb(params.db.getDataDir(), proj.projectId);
    const pUnreleased = listRemoteResourceOwnership(conn, proj.projectId, {
      onlyUnreleased: true,
    });
    otherProjectsPendingJobCount += pPending.length + pHandoffs.length;
    otherProjectsUnreleasedResourceCount += pUnreleased.length;
  }

  const activeJobCount = currentPendingJobs.filter((j) =>
    ["queued", "running", "paused"].includes(j.status),
  ).length;
  const reconcilingJobCount = currentPendingJobs.filter((j) => j.status === "reconciling").length;
  const waitingHandoffCount = Math.max(
    currentWaitingHandoffs.length,
    currentPendingJobs.filter((j) => j.status === "waiting_handoff").length,
  );
  const unsettledReservationCount = currentPendingJobs.filter(
    (j) => j.unsettledUnits.length > 0,
  ).length;
  const dispatchPaused = currentProjectId
    ? isProjectDispatchPaused(conn, currentProjectId)
    : false;
  const userArtifactsPreservedCount = currentProjectId
    ? countUserArtifactsForProject(conn, currentProjectId)
    : 0;

  const unreleasedResources = currentUnreleasedRaw.map(mapResourceToProtectedSummary);
  const totalUnreleasedCount =
    unreleasedResources.length + otherProjectsUnreleasedResourceCount;
  const totalPendingCount =
    currentPendingJobs.length + waitingHandoffCount + otherProjectsPendingJobCount;

  const officialManageUrls = new Set<string>([COLAB_OFFICIAL_MANAGE_URL]);
  for (const res of unreleasedResources) {
    if (res.officialVerifyUrl) {
      officialManageUrls.add(res.officialVerifyUrl);
    }
  }

  let upgradeRecommendation =
    "当前无阻塞性未释放资源，可按“暂停派发 → 备份账本与兼容包 → 升级”流程安全推进。";
  if (migrationLockdown?.active) {
    upgradeRecommendation =
      "当前处于迁移失败保护态（已禁止新提交）：请先只读对账在途任务，再回退至兼容版本并执行启动对账，严禁盲覆盖旧备份。";
  } else if (postRollbackReconcile?.pending) {
    upgradeRecommendation =
      "当前处于回退后待对账状态：请重启兼容版服务完成自动启动对账，确认原任务核清后再解除暂停。";
  } else if (totalUnreleasedCount > 0) {
    upgradeRecommendation =
      "检测到未证实释放的远端算力实例：升级前务必先暂停派发、核对实例释放或备份完整账本，切勿强行覆盖记录。";
  } else if (totalPendingCount > 0) {
    upgradeRecommendation =
      "检测到未决任务或未结算预留：升级前请先暂停新派发并备份账本，若迁移失败回退时严禁用旧备份覆盖未决尝试记录。";
  }

  const upgradeReadiness: LifecycleUpgradeReadiness = {
    readyForUpgradeAfterBackup: !migrationLockdown?.active && !postRollbackReconcile?.pending,
    dispatchPaused,
    activeJobCount,
    reconcilingJobCount,
    waitingHandoffCount,
    unsettledReservationCount,
    unreleasedResourceCount: unreleasedResources.length,
    otherProjectsHavePendingWork:
      otherProjectsPendingJobCount > 0 || otherProjectsUnreleasedResourceCount > 0,
    recommendation: upgradeRecommendation,
  };

  let uninstallStatus: LifecycleUninstallReadiness["status"] = "ready";
  let uninstallStatusLabel = "可安全卸载（无未释放实例）";
  let blockingCode: "RELEASE_PENDING" | null = null;

  if (totalUnreleasedCount > 0) {
    uninstallStatus = "blocked_release_pending";
    uninstallStatusLabel = `已阻塞卸载（RELEASE_PENDING：${totalUnreleasedCount} 个未释放实例）`;
    blockingCode = "RELEASE_PENDING";
  } else if (totalPendingCount > 0) {
    uninstallStatus = "warning_pending_tasks";
    uninstallStatusLabel = `存在未决任务/预留（${totalPendingCount} 项，卸载将保留账本与产物）`;
  }

  const uninstallReadiness: LifecycleUninstallReadiness = {
    status: uninstallStatus,
    statusLabel: uninstallStatusLabel,
    canUninstallDirectly: totalUnreleasedCount === 0,
    blockingCode,
    unreleasedResources,
    pendingJobsCount: currentPendingJobs.length,
    reconcilingJobsCount: reconcilingJobCount,
    waitingHandoffCount,
    unsettledReservationCount,
    otherProjectsUnreleasedResourceCount,
    otherProjectsPendingJobCount,
    userArtifactsPreservedCount,
    userArtifactsGuarantee: USER_ARTIFACTS_GUARANTEE_TEXT,
    externalCredentialsUntouchedNote: EXTERNAL_CREDENTIALS_UNTOUCHED_TEXT,
    officialManageUrls: [...officialManageUrls],
  };

  let latestThreePlatformManifest: WorkflowDeliveryManifest | null = null;
  if (currentProjectId && tableExists(conn, "workflow_deliveries")) {
    const manifestRow = conn
      .prepare(
        `SELECT manifest_json FROM workflow_deliveries
         WHERE project_id = ?
           AND integration_level IN ('zero_handoff_autonomous_three_platform', 'handoff_assisted_three_platform')
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(currentProjectId) as { manifest_json: string } | undefined;
    if (manifestRow) {
      try {
        latestThreePlatformManifest = JSON.parse(
          manifestRow.manifest_json,
        ) as WorkflowDeliveryManifest;
      } catch {
        latestThreePlatformManifest = null;
      }
    }
  }

  const autonomyVerdict = buildHubLevelAutonomyVerdict({
    latestManifest: latestThreePlatformManifest,
    hasActiveWaitingHandoff: waitingHandoffCount > 0,
    nowIso: params.nowIso,
  });

  return {
    packageInfo,
    migrationLockdown,
    postRollbackReconcile,
    capabilityMatrix: [...HUB_PACKAGE_CAPABILITY_MATRIX],
    autonomyVerdict,
    upgradeReadiness,
    uninstallReadiness,
    checkedAt: params.nowIso,
  };
}

/**
 * Full-database uninstall preflight audit across all projects in `dataDir`.
 */
export function preflightUninstall(params: {
  pluginsDir: string;
  dataDir: string;
  nowIso?: string;
}): UninstallPreflightReport {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const installedPluginDir = path.join(path.resolve(params.pluginsDir), "ai-hub");
  const manifestPath = path.join(installedPluginDir, "plugin.json");
  let pluginInstalled = false;
  let installedVersion: string | null = null;
  if (fs.existsSync(manifestPath)) {
    pluginInstalled = true;
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as { version?: string };
      installedVersion = m.version ?? null;
    } catch {
      installedVersion = null;
    }
  }

  const mainDbPath = path.join(path.resolve(params.dataDir), "ai-hub.sqlite");
  if (!fs.existsSync(mainDbPath)) {
    return {
      checkedAt: nowIso,
      pluginsDir: path.resolve(params.pluginsDir),
      dataDir: path.resolve(params.dataDir),
      pluginInstalled,
      installedVersion,
      canUninstallDirectly: true,
      blockingCode: null,
      blockingReason: null,
      unreleasedResources: [],
      pendingJobs: [],
      unsettledReservationJobs: [],
      waitingHandoffs: [],
      userArtifacts: [],
      userArtifactsGuarantee: USER_ARTIFACTS_GUARANTEE_TEXT,
      externalToolCredentialsPolicy: EXTERNAL_CREDENTIALS_UNTOUCHED_TEXT,
      officialManageUrls: [COLAB_OFFICIAL_MANAGE_URL],
      packageInfo: buildLifecyclePackageInfo(0),
      capabilityMatrix: [...HUB_PACKAGE_CAPABILITY_MATRIX],
    };
  }

  const db = new HubDatabase(params.dataDir);
  try {
    ensureDiagnosticsSchema(db);
    const conn = db.getConnection();
    const projects = listAllScopeProjects(db);
    const projectAliasMap = new Map(projects.map((p) => [p.projectId, p.alias]));

    const unreleasedResources: UninstallPreflightReport["unreleasedResources"] = [];
    const pendingJobs: UninstallPendingJobItem[] = [];
    const unsettledReservationJobs: UninstallPendingJobItem[] = [];
    const userArtifacts: UninstallUserArtifactAuditItem[] = [];
    const seenArtifactIds = new Set<string>();
    const officialUrls = new Set<string>([COLAB_OFFICIAL_MANAGE_URL]);

    for (const proj of projects) {
      const projUnreleased = listRemoteResourceOwnership(conn, proj.projectId, {
        onlyUnreleased: true,
      });
      for (const rec of projUnreleased) {
        const officialUrl = rec.officialVerifyUrl ?? defaultOfficialUrlForPlatform(rec.platform);
        officialUrls.add(officialUrl);
        unreleasedResources.push({
          ...mapResourceToProtectedSummary(rec),
          projectId: rec.projectId,
          sessionName: rec.sessionName,
          hardware: rec.hardware,
          ownership: rec.ownership,
          releaseState: rec.releaseState,
        });
      }

      const projPending = collectPendingJobsSnapshot(db, proj.projectId);
      for (const pj of projPending) {
        const item: UninstallPendingJobItem = {
          jobId: pj.jobId,
          projectId: pj.projectId,
          projectAlias: projectAliasMap.get(pj.projectId) ?? pj.projectId,
          status: pj.status,
          unsettledReservationUnits: pj.unsettledUnits,
          remoteRefs: pj.remoteRefs,
          officialVerifyUrls: [COLAB_OFFICIAL_MANAGE_URL, FLOW_OFFICIAL_MANAGE_URL],
        };
        pendingJobs.push(item);
        if (pj.unsettledUnits.length > 0) {
          unsettledReservationJobs.push(item);
        }
      }

      const workspaceRealPath = db.getProjectWorkspaceRealPath(proj.projectId);
      if (tableExists(conn, "job_artifacts")) {
        const artRows = conn
          .prepare(
            `SELECT artifact_id, job_id, relative_path, sha256
             FROM job_artifacts WHERE project_id = ?`,
          )
          .all(proj.projectId) as Array<{
          artifact_id: string;
          job_id: string;
          relative_path: string;
          sha256: string;
        }>;
        for (const r of artRows) {
          if (seenArtifactIds.has(r.artifact_id)) continue;
          seenArtifactIds.add(r.artifact_id);
          const diskFileExists = workspaceRealPath
            ? fs.existsSync(path.resolve(workspaceRealPath, ...r.relative_path.split("/")))
            : false;
          userArtifacts.push({
            artifactId: r.artifact_id,
            projectId: proj.projectId,
            jobId: r.job_id,
            relativePath: r.relative_path,
            sha256: r.sha256,
            diskFileExists,
          });
        }
      }

      for (const preserved of listPreservedArtifactsForProject(conn, proj.projectId)) {
        if (seenArtifactIds.has(preserved.artifactId)) continue;
        seenArtifactIds.add(preserved.artifactId);
        const diskFileExists = workspaceRealPath
          ? fs.existsSync(path.resolve(workspaceRealPath, ...preserved.relativePath.split("/")))
          : false;
        userArtifacts.push({
          artifactId: preserved.artifactId,
          projectId: proj.projectId,
          jobId: preserved.jobId,
          relativePath: preserved.relativePath,
          sha256: preserved.sha256,
          diskFileExists,
        });
      }
    }

    const waitingHandoffs = listWaitingHandoffsFromAiStudioDb(db.getDataDir());
    const canUninstallDirectly = unreleasedResources.length === 0;
    const blockingCode = canUninstallDirectly ? null : "RELEASE_PENDING";
    const blockingReason = canUninstallDirectly
      ? null
      : `检测到 ${unreleasedResources.length} 个尚未证实释放的自建远端算力实例（${unreleasedResources
          .map((r) => `${r.resourceId}/${r.remoteRef} [${r.releaseState}]`)
          .join("、")}），已阻止静默卸载。请先核实释放，或显式签署远端资源交还确认并前往官方管理页（${[...officialUrls].join(" / ")}）人工接管。`;

    return {
      checkedAt: nowIso,
      pluginsDir: path.resolve(params.pluginsDir),
      dataDir: path.resolve(params.dataDir),
      pluginInstalled,
      installedVersion,
      canUninstallDirectly,
      blockingCode,
      blockingReason,
      unreleasedResources,
      pendingJobs,
      unsettledReservationJobs,
      waitingHandoffs,
      userArtifacts,
      userArtifactsGuarantee: USER_ARTIFACTS_GUARANTEE_TEXT,
      externalToolCredentialsPolicy: EXTERNAL_CREDENTIALS_UNTOUCHED_TEXT,
      officialManageUrls: [...officialUrls],
      packageInfo: buildLifecyclePackageInfo(db.schemaVersion),
      capabilityMatrix: [...HUB_PACKAGE_CAPABILITY_MATRIX],
    };
  } finally {
    db.close();
  }
}

/**
 * Validates that every unreleased remote resource is explicitly acknowledged before
 * allowing uninstall with handback to the user.
 */
export function validateHandbackConfirmation(
  unreleasedResources: UninstallPreflightReport["unreleasedResources"],
  confirmation: RemoteResourceHandbackConfirmation | undefined,
): void {
  if (unreleasedResources.length === 0) {
    return;
  }

  const requiredIds = unreleasedResources.map((r) => r.resourceId);
  const officialUrls = [
    ...new Set(
      unreleasedResources.map((r) => r.officialVerifyUrl ?? COLAB_OFFICIAL_MANAGE_URL),
    ),
  ];

  if (
    !confirmation ||
    confirmation.confirmedByUser !== true ||
    confirmation.acknowledgedManualReleaseResponsibility !== true
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.RELEASE_PENDING,
      message: `阻止静默卸载（RELEASE_PENDING）：仍有 ${unreleasedResources.length} 个未证实释放的自建远端资源（${unreleasedResources
        .map((r) => `${r.resourceId}:${r.remoteRef}`)
        .join("、")}）。`,
      retryable: false,
      possibleCharge: true,
      nextAction: `请先完成后端释放核验，或由用户显式签署远端资源交还确认（逐一确认资源 ID：${requiredIds.join(
        ", ",
      )}，并知悉官方管理页 ${officialUrls.join(" / ")}）。`,
    });
  }

  const ackSet = new Set(confirmation.acknowledgedResourceIds.map((id) => id.trim()));
  const missingIds = requiredIds.filter((id) => !ackSet.has(id));
  if (missingIds.length > 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.RELEASE_PENDING,
      message: `远端资源交还确认不完整（RELEASE_PENDING）：遗漏未确认的资源 ID：${missingIds.join("、")}。`,
      retryable: false,
      possibleCharge: true,
      nextAction: `请在 handbackConfirmation.acknowledgedResourceIds 中完整列出所有未释放资源（${requiredIds.join(
        ", ",
      )}），并知悉官方管理页 ${officialUrls.join(" / ")}。`,
    });
  }
}
