import crypto from "node:crypto";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { AdapterRegistry, AiStudioAdapter } from "../adapters/index.js";
import type { PolicyEngine } from "../policy/index.js";
import {
  HUB_ERROR_CODES,
  HubError,
  JOB_STATUS_LABELS,
  sanitizeDisplayText,
  validateProjectId,
  type CleanableJobItem,
  type CleanupExecuteResult,
  type CleanupPreviewResult,
  type HubErrorCode,
  type JobArtifactKind,
  type JobStatus,
  type JobStepStatus,
  type PlatformId,
  type PreservedBudgetCounterItem,
  type PreservedUserArtifactItem,
  type ProtectedJobSummaryItem,
  type ProtectedOpenDraftItem,
  type ProtectedResourceSummaryItem,
  type RemoteResourceOwnershipRecord,
  type StepAttemptStatus,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import { PLATFORM_OFFICIAL_VERIFY_URLS, resolveArtifactTargetPath } from "../worker/index.js";
import {
  ensureDiagnosticsSchema,
  listPreservedArtifactsForProject,
  listRemoteResourceOwnership,
  upsertPreservedArtifactInTx,
  upsertRequestKeyTombstoneInTx,
} from "./schema.js";

const CLEANUP_PREVIEW_TTL_MS = 15 * 60 * 1000;

const TERMINAL_JOB_STATUSES = new Set<JobStatus>([
  "completed",
  "blocked",
  "failed",
  "cancelled",
]);

const ACTIVE_JOB_STATUSES = new Set<JobStatus>([
  "queued",
  "running",
  "paused",
  "waiting_handoff",
]);

const ACTIVE_STEP_STATUSES = new Set<JobStepStatus>([
  "queued",
  "reserved",
  "submitting",
  "running",
  "verifying",
  "paused",
  "waiting_handoff",
]);

const ACTIVE_ATTEMPT_STATUSES = new Set<StepAttemptStatus>([
  "reserved",
  "submitting",
  "running",
  "waiting_handoff",
]);

interface JobRowForCleanup {
  job_id: string;
  project_id: string;
  plan_id: string;
  request_key: string;
  payload_fingerprint: string;
  account_alias: string;
  submitted_policy_version: number;
  effective_policy_version: number;
  output_dir: string;
  status: JobStatus;
  blocked_code: HubErrorCode | null;
  total_steps: number;
  completed_steps: number;
  blocked_steps: number;
  failed_steps: number;
  created_at: string;
  finished_at: string | null;
}

interface ArtifactRowForCleanup {
  artifact_id: string;
  job_id: string;
  step_id: string;
  project_id: string;
  platform: PlatformId;
  kind: JobArtifactKind;
  title: string;
  relative_path: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  verification_status: "verified" | "simulated_verified" | "failed";
  verification_note: string;
  remote_ref: string | null;
  is_simulated: number;
  created_at: string;
}

interface PreviewStoredCandidates {
  cleanableJobIds: string[];
  cleanableEventIds: number[];
  closedDraftIds: string[];
  cleanableResolvedProposalIds: string[];
  cleanablePlanIds: string[];
}

interface CleanupScopeEvaluation {
  cleanableJobs: JobRowForCleanup[];
  cleanableJobItems: CleanableJobItem[];
  cleanableStepCount: number;
  cleanableAttemptCount: number;
  cleanableLedgerEntryCount: number;
  cleanableEventIds: number[];
  closedDraftIds: string[];
  cleanableResolvedProposalIds: string[];
  cleanablePlanIds: string[];
  protectedJobIds: Set<string>;
  activeJobs: ProtectedJobSummaryItem[];
  unsettledReservationJobs: ProtectedJobSummaryItem[];
  reconcilingJobs: ProtectedJobSummaryItem[];
  unreleasedResources: ProtectedResourceSummaryItem[];
  openDrafts: ProtectedOpenDraftItem[];
  pendingProposalsCount: number;
  preservedBudgetCounters: PreservedBudgetCounterItem[];
  preservedUserArtifacts: PreservedUserArtifactItem[];
  existingTombstonesCount: number;
}

function checkArtifactDiskExists(
  db: HubDatabase,
  projectId: string,
  relativePath: string,
): boolean {
  try {
    const resolved = resolveArtifactTargetPath(db, projectId, relativePath);
    if (!resolved) {
      return false;
    }
    return fs.existsSync(resolved.targetPath);
  } catch {
    return false;
  }
}

function extractJobIdFromReason(reason: string): string | null {
  const match = /\b(job_[a-f0-9]{12})\b/.exec(reason);
  return match?.[1] ?? null;
}

function evaluateCleanupScopeInConn(params: {
  conn: DatabaseSync;
  db: HubDatabase;
  aiStudio: AiStudioAdapter;
  policyEngine: PolicyEngine;
  projectId: string;
  includeClosedDrafts: boolean;
  includeResolvedProposals: boolean;
  includeUnreferencedPlans: boolean;
  adapterUnreleasedResources: ProtectedResourceSummaryItem[];
  adapterReferencedJobIds: Set<string>;
}): CleanupScopeEvaluation {
  const { conn, db, aiStudio, policyEngine, projectId } = params;

  // 1. Load unreleased remote resource ownership records from SQLite
  const dbUnreleasedRows: RemoteResourceOwnershipRecord[] = listRemoteResourceOwnership(
    conn,
    projectId,
    { onlyUnreleased: true },
  );

  const unreleasedResourceJobIds = new Set<string>(params.adapterReferencedJobIds);
  const unreleasedRemoteRefs = new Set<string>();
  const unreleasedResources: ProtectedResourceSummaryItem[] = [];

  for (const res of dbUnreleasedRows) {
    if (res.jobId) {
      unreleasedResourceJobIds.add(res.jobId);
    }
    unreleasedRemoteRefs.add(res.remoteRef);
    unreleasedResources.push({
      resourceId: res.resourceId,
      jobId: res.jobId,
      platform: res.platform,
      remoteRef: res.remoteRef,
      releaseState: res.releaseState,
      ownership: res.ownership,
      officialVerifyUrl:
        res.officialVerifyUrl ?? PLATFORM_OFFICIAL_VERIFY_URLS[res.platform],
      reason:
        res.note ??
        (res.releaseState === "release_pending"
          ? "远端资源处于 RELEASE_PENDING 待释放核实状态，清理历史严禁删除其归属与核对线索。"
          : "远端资源仍在运行中，清理历史严禁删除其归属记录，防止误停或遗漏回收。"),
    });
  }

  for (const adapterRes of params.adapterUnreleasedResources) {
    if (!unreleasedRemoteRefs.has(adapterRes.remoteRef)) {
      unreleasedResources.push(adapterRes);
      unreleasedRemoteRefs.add(adapterRes.remoteRef);
      if (adapterRes.jobId) {
        unreleasedResourceJobIds.add(adapterRes.jobId);
      }
    }
  }

  // 2. Load all jobs in this project and classify each against all 4 protection pillars
  const jobs = conn
    .prepare(
      `SELECT job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
              submitted_policy_version, effective_policy_version, output_dir, status,
              blocked_code, total_steps, completed_steps, blocked_steps, failed_steps,
              created_at, finished_at
       FROM jobs
       WHERE project_id = ?
       ORDER BY created_at DESC, job_id DESC`,
    )
    .all(projectId) as unknown as JobRowForCleanup[];

  const cleanableJobs: JobRowForCleanup[] = [];
  const cleanableJobItems: CleanableJobItem[] = [];
  const protectedJobIds = new Set<string>();
  const activeJobs: ProtectedJobSummaryItem[] = [];
  const unsettledReservationJobs: ProtectedJobSummaryItem[] = [];
  const reconcilingJobs: ProtectedJobSummaryItem[] = [];

  for (const job of jobs) {
    const stepRows = conn
      .prepare(
        `SELECT step_id, status, blocked_code, remote_ref
         FROM job_steps
         WHERE job_id = ?`,
      )
      .all(job.job_id) as Array<{
      step_id: string;
      status: JobStepStatus;
      blocked_code: HubErrorCode | null;
      remote_ref: string | null;
    }>;

    const attemptRows = conn
      .prepare(
        `SELECT attempt_id, status, submission_state, error_code, remote_ref
         FROM step_attempts
         WHERE job_id = ?`,
      )
      .all(job.job_id) as Array<{
      attempt_id: string;
      status: StepAttemptStatus;
      submission_state: "not_submitted" | "submitted" | "unknown";
      error_code: HubErrorCode | null;
      remote_ref: string | null;
    }>;

    // Check unsettled reservations per (platform, unit_key) AND per (attempt_id, platform, unit_key)
    const pendingUnitRows = conn
      .prepare(
        `SELECT platform, unit_key, SUM(reserved_delta_minor) AS net_res
         FROM budget_ledger_entries
         WHERE job_id = ?
         GROUP BY platform, unit_key
         HAVING SUM(reserved_delta_minor) > 0`,
      )
      .all(job.job_id) as Array<{
      platform: PlatformId;
      unit_key: string;
      net_res: number;
    }>;

    const pendingAttemptUnitRows = conn
      .prepare(
        `SELECT attempt_id, platform, unit_key, SUM(reserved_delta_minor) AS net_res
         FROM budget_ledger_entries
         WHERE job_id = ?
         GROUP BY attempt_id, platform, unit_key
         HAVING SUM(reserved_delta_minor) > 0`,
      )
      .all(job.job_id) as Array<{
      attempt_id: string;
      platform: PlatformId;
      unit_key: string;
      net_res: number;
    }>;

    const pendingRemoteArtifactRows = conn
      .prepare(
        `SELECT remote_artifact_ref, download_status
         FROM reconcile_remote_artifacts
         WHERE job_id = ? AND download_status != 'verified'`,
      )
      .all(job.job_id) as Array<{
      remote_artifact_ref: string;
      download_status: string;
    }>;

    const reconcileRefRows = conn
      .prepare(
        `SELECT expected_remote_ref FROM reconcile_attempt_records
         WHERE job_id = ? AND expected_remote_ref IS NOT NULL`,
      )
      .all(job.job_id) as Array<{ expected_remote_ref: string }>;

    // Pillar 1: Active job (do not double-count a reconciling job solely because its downstream step is parked in queued)
    const isActive =
      ACTIVE_JOB_STATUSES.has(job.status) ||
      stepRows.some(
        (s) =>
          ACTIVE_STEP_STATUSES.has(s.status) &&
          !(s.status === "queued" && job.status === "reconciling"),
      ) ||
      attemptRows.some((a) => ACTIVE_ATTEMPT_STATUSES.has(a.status));

    // Pillar 2: Unsettled reservation
    const hasUnsettledReservation =
      pendingUnitRows.length > 0 || pendingAttemptUnitRows.length > 0;

    // Pillar 3: Unreleased remote resource
    const hasReleasePendingCode =
      job.blocked_code === HUB_ERROR_CODES.RELEASE_PENDING ||
      stepRows.some((s) => s.blocked_code === HUB_ERROR_CODES.RELEASE_PENDING) ||
      attemptRows.some((a) => a.error_code === HUB_ERROR_CODES.RELEASE_PENDING);
    const hasUnreleasedResource =
      hasReleasePendingCode || unreleasedResourceJobIds.has(job.job_id);

    // Pillar 4: Reconciling / pending remote artifact recovery / unknown submission
    const isReconciling =
      job.status === "reconciling" ||
      stepRows.some((s) => s.status === "reconciling") ||
      attemptRows.some(
        (a) => a.status === "unknown_submission" || a.submission_state === "unknown",
      ) ||
      pendingRemoteArtifactRows.length > 0;

    if (isActive) {
      protectedJobIds.add(job.job_id);
      activeJobs.push({
        jobId: job.job_id,
        status: job.status,
        statusLabel: JOB_STATUS_LABELS[job.status] ?? job.status,
        reason: `任务当前处于活动状态（${JOB_STATUS_LABELS[job.status] ?? job.status}），严禁在清理历史时删除。`,
      });
    }

    if (hasUnsettledReservation) {
      protectedJobIds.add(job.job_id);
      const pendingUnitLabels = Array.from(
        new Set([
          ...pendingUnitRows.map((u) => `${u.platform}:${u.unit_key}(预留 ${u.net_res})`),
          ...pendingAttemptUnitRows.map((u) => `${u.platform}:${u.unit_key}(预留 ${u.net_res})`),
        ]),
      );
      unsettledReservationJobs.push({
        jobId: job.job_id,
        status: job.status,
        statusLabel: JOB_STATUS_LABELS[job.status] ?? job.status,
        pendingUnits: pendingUnitLabels,
        reason: `存在未核销的在途预留（${pendingUnitLabels.join("、")}），必须保留用于后续核清与防超额。`,
      });
    }

    if (isReconciling) {
      protectedJobIds.add(job.job_id);
      const remoteRefs = Array.from(
        new Set([
          ...stepRows.map((s) => s.remote_ref).filter((x): x is string => Boolean(x)),
          ...attemptRows.map((a) => a.remote_ref).filter((x): x is string => Boolean(x)),
          ...reconcileRefRows.map((r) => r.expected_remote_ref),
          ...pendingRemoteArtifactRows.map((r) => r.remote_artifact_ref),
        ]),
      );
      reconcilingJobs.push({
        jobId: job.job_id,
        status: job.status,
        statusLabel: JOB_STATUS_LABELS[job.status] ?? job.status,
        remoteRefs,
        reason:
          pendingRemoteArtifactRows.length > 0
            ? "存在待补下载的原远端产物引用，必须保留对账与远端引用线索。"
            : "任务处于待对账/提交结果未知状态，必须保留发送前尝试记录与远端编号以便重启后找回且不重投。",
      });
    }

    if (hasUnreleasedResource) {
      protectedJobIds.add(job.job_id);
      if (hasReleasePendingCode && !unreleasedResources.some((r) => r.jobId === job.job_id)) {
        const ref =
          stepRows.find((s) => s.blocked_code === HUB_ERROR_CODES.RELEASE_PENDING)?.remote_ref ??
          `pending_release_${job.job_id}`;
        unreleasedResources.push({
          resourceId: `job_release_${job.job_id}`,
          jobId: job.job_id,
          platform: "colab",
          remoteRef: ref,
          releaseState: "release_pending",
          ownership: "hub_owned",
          officialVerifyUrl: PLATFORM_OFFICIAL_VERIFY_URLS.colab,
          reason: "任务关联步骤存在 RELEASE_PENDING 未证实释放告警，必须保留任务及资源归属线索。",
        });
      }
    }

    const isProtected =
      isActive ||
      hasUnsettledReservation ||
      hasUnreleasedResource ||
      isReconciling ||
      !TERMINAL_JOB_STATUSES.has(job.status);

    if (!isProtected) {
      const artCountRow = conn
        .prepare("SELECT COUNT(*) AS cnt FROM job_artifacts WHERE job_id = ?")
        .get(job.job_id) as { cnt: number };
      cleanableJobs.push(job);
      cleanableJobItems.push({
        jobId: job.job_id,
        status: job.status,
        statusLabel: JOB_STATUS_LABELS[job.status] ?? job.status,
        finishedAt: job.finished_at,
        artifactCount: Number(artCountRow.cnt),
        requestKeyPreserved: true,
      });
    }
  }

  // 3. Count cleanable sub-rows for the cleanable terminal jobs
  let cleanableStepCount = 0;
  let cleanableAttemptCount = 0;
  let cleanableLedgerEntryCount = 0;
  for (const job of cleanableJobs) {
    cleanableStepCount += Number(
      (
        conn
          .prepare("SELECT COUNT(*) AS cnt FROM job_steps WHERE job_id = ?")
          .get(job.job_id) as { cnt: number }
      ).cnt,
    );
    cleanableAttemptCount += Number(
      (
        conn
          .prepare("SELECT COUNT(*) AS cnt FROM step_attempts WHERE job_id = ?")
          .get(job.job_id) as { cnt: number }
      ).cnt,
    );
    cleanableLedgerEntryCount += Number(
      (
        conn
          .prepare("SELECT COUNT(*) AS cnt FROM budget_ledger_entries WHERE job_id = ?")
          .get(job.job_id) as { cnt: number }
      ).cnt,
    );
  }

  // 4. Identify cleanable unreferenced task_plans (ONLY plans used by cleanableJobs and NOT referenced by any surviving protected job!)
  const cleanablePlanIds: string[] = [];
  if (params.includeUnreferencedPlans && cleanableJobs.length > 0) {
    const protectedPlanIds = new Set<string>();
    for (const job of jobs) {
      if (protectedJobIds.has(job.job_id)) {
        protectedPlanIds.add(job.plan_id);
      }
    }
    const candidatePlanIds = new Set(cleanableJobs.map((j) => j.plan_id));
    for (const planId of candidatePlanIds) {
      if (!protectedPlanIds.has(planId)) {
        cleanablePlanIds.push(planId);
      }
    }
  }

  // 5. Identify cleanable redundant project_events (protect project_registered & any event referencing protected jobs or unreleased resources!)
  const allProjectEvents = conn
    .prepare(
      `SELECT id, event_type, summary
       FROM project_events
       WHERE project_id = ?
       ORDER BY id ASC`,
    )
    .all(projectId) as Array<{ id: number; event_type: string; summary: string }>;

  const protectedRefsForEvents = [
    ...Array.from(protectedJobIds),
    ...Array.from(unreleasedRemoteRefs),
  ];

  const cleanableEventIds: number[] = [];
  for (const ev of allProjectEvents) {
    if (ev.event_type === "project_registered") {
      continue;
    }
    const mentionsProtected = protectedRefsForEvents.some(
      (ref) => ref && ev.summary.includes(ref),
    );
    if (!mentionsProtected) {
      cleanableEventIds.push(Number(ev.id));
    }
  }

  // 6. Identify cleanable resolved policy proposals (strictly keep pending!)
  const pendingProposalsCount = Number(
    (
      conn
        .prepare(
          "SELECT COUNT(*) AS cnt FROM policy_proposals WHERE project_id = ? AND status = 'pending'",
        )
        .get(projectId) as { cnt: number }
    ).cnt,
  );

  const cleanableResolvedProposalIds = params.includeResolvedProposals
    ? (
        conn
          .prepare(
            "SELECT proposal_id FROM policy_proposals WHERE project_id = ? AND status != 'pending'",
          )
          .all(projectId) as Array<{ proposal_id: string }>
      ).map((r) => r.proposal_id)
    : [];

  // 7. Identify AI Studio closed drafts (cleanable) vs open/active drafts (protected!)
  const allDrafts = aiStudio.store.listDrafts(projectId);
  const aiProjectState = aiStudio.store.getProjectState(projectId);
  const activeDraftId = aiProjectState?.activeDraftId ?? null;
  const closedDraftIds = params.includeClosedDrafts
    ? aiStudio.store.listClosedDraftIds(projectId)
    : [];
  const closedDraftSet = new Set(closedDraftIds);

  const openDrafts: ProtectedOpenDraftItem[] = allDrafts
    .filter((d) => !closedDraftSet.has(d.draftId) && (d.viewState === "open" || d.draftId === activeDraftId))
    .map((d) => ({
      draftId: d.draftId,
      targetModel: d.targetModel,
      viewState: d.viewState,
      reason: "处于打开/等待接手状态的本地分析草稿，清理历史绝不删除。",
    }));

  // 8. Build preserved local user artifacts inventory (BOTH active job_artifacts AND archived preserved artifacts — ZERO disk deletion!)
  const preservedUserArtifacts: PreservedUserArtifactItem[] = [];
  const seenArtifactIds = new Set<string>();

  const activeArtifactRows = conn
    .prepare(
      `SELECT * FROM job_artifacts
       WHERE project_id = ?
       ORDER BY created_at DESC, artifact_id DESC`,
    )
    .all(projectId) as unknown as ArtifactRowForCleanup[];

  for (const art of activeArtifactRows) {
    seenArtifactIds.add(art.artifact_id);
    preservedUserArtifacts.push({
      artifactId: art.artifact_id,
      jobId: art.job_id,
      stepId: art.step_id,
      platform: art.platform,
      title: art.title,
      relativePath: art.relative_path,
      sizeBytes: Number(art.size_bytes),
      sha256: art.sha256,
      diskFileExists: checkArtifactDiskExists(db, projectId, art.relative_path),
      source: "active_job_artifact",
    });
  }

  const archivedArtifacts = listPreservedArtifactsForProject(conn, projectId);
  for (const art of archivedArtifacts) {
    if (seenArtifactIds.has(art.artifactId)) {
      continue;
    }
    seenArtifactIds.add(art.artifactId);
    preservedUserArtifacts.push({
      artifactId: art.artifactId,
      jobId: art.jobId,
      stepId: art.stepId,
      platform: art.platform,
      title: art.title,
      relativePath: art.relativePath,
      sizeBytes: art.sizeBytes,
      sha256: art.sha256,
      diskFileExists: checkArtifactDiskExists(db, projectId, art.relativePath),
      source: "preserved_archive",
    });
  }

  // 9. Collect preserved budget counters (NEVER zeroed by cleanup!)
  const preservedBudgetCounters: PreservedBudgetCounterItem[] = [];
  const policyOverview = policyEngine.getOverview(projectId);
  if (policyOverview.accountAlias) {
    const accRows = conn
      .prepare(
        `SELECT platform, unit_key, cycle_key, used_minor, reserved_minor
         FROM account_cycle_budgets
         WHERE account_alias = ? AND (used_minor > 0 OR reserved_minor > 0)`,
      )
      .all(policyOverview.accountAlias) as Array<{
      platform: PlatformId;
      unit_key: string;
      cycle_key: string;
      used_minor: number;
      reserved_minor: number;
    }>;
    for (const row of accRows) {
      preservedBudgetCounters.push({
        platform: row.platform,
        unitKey: row.unit_key,
        cycleKey: row.cycle_key,
        usedMinor: Number(row.used_minor),
        reservedMinor: Number(row.reserved_minor),
        scope: "account_cycle",
      });
    }
  }

  const projBudgetRows = conn
    .prepare(
      `SELECT platform, unit_key, cycle_key, used_minor, reserved_minor
       FROM project_budget_usage
       WHERE project_id = ? AND (used_minor > 0 OR reserved_minor > 0)`,
    )
    .all(projectId) as Array<{
    platform: PlatformId;
    unit_key: string;
    cycle_key: string;
    used_minor: number;
    reserved_minor: number;
  }>;
  for (const row of projBudgetRows) {
    preservedBudgetCounters.push({
      platform: row.platform,
      unitKey: row.unit_key,
      cycleKey: row.cycle_key,
      usedMinor: Number(row.used_minor),
      reservedMinor: Number(row.reserved_minor),
      scope: "project_cycle",
    });
  }

  for (const counter of aiStudio.store.listAllLocalCounters(projectId)) {
    if (counter.count > 0) {
      preservedBudgetCounters.push({
        platform: "aistudio",
        unitKey: `model:${counter.model}`,
        cycleKey: counter.dateKey,
        usedMinor: counter.count,
        reservedMinor: 0,
        scope: "aistudio_local_counter",
      });
    }
  }

  const existingTombstonesCount = Number(
    (
      conn
        .prepare("SELECT COUNT(*) AS cnt FROM diagnostics_request_key_tombstones WHERE project_id = ?")
        .get(projectId) as { cnt: number }
    ).cnt,
  );

  return {
    cleanableJobs,
    cleanableJobItems,
    cleanableStepCount,
    cleanableAttemptCount,
    cleanableLedgerEntryCount,
    cleanableEventIds,
    closedDraftIds,
    cleanableResolvedProposalIds,
    cleanablePlanIds,
    protectedJobIds,
    activeJobs,
    unsettledReservationJobs,
    reconcilingJobs,
    unreleasedResources,
    openDrafts,
    pendingProposalsCount,
    preservedBudgetCounters,
    preservedUserArtifacts,
    existingTombstonesCount,
  };
}

function computeCleanupScopeHash(
  projectId: string,
  evalResult: CleanupScopeEvaluation,
): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        projectId,
        cleanableJobs: evalResult.cleanableJobs.map((j) => `${j.job_id}:${j.status}`),
        cleanableEventIds: evalResult.cleanableEventIds,
        closedDraftIds: evalResult.closedDraftIds,
        cleanableResolvedProposalIds: evalResult.cleanableResolvedProposalIds,
        cleanablePlanIds: evalResult.cleanablePlanIds,
        protectedJobs: Array.from(evalResult.protectedJobIds).sort(),
        unreleasedResources: evalResult.unreleasedResources
          .map((r) => `${r.resourceId}:${r.releaseState}`)
          .sort(),
        openDrafts: evalResult.openDrafts.map((d) => d.draftId).sort(),
        pendingProposalsCount: evalResult.pendingProposalsCount,
      }),
    )
    .digest("hex");
}

async function collectAdapterUnreleasedResources(
  adapters: AdapterRegistry,
  projectId: string,
): Promise<{
  resources: ProtectedResourceSummaryItem[];
  referencedJobIds: Set<string>;
}> {
  const resources: ProtectedResourceSummaryItem[] = [];
  const referencedJobIds = new Set<string>();

  try {
    const platforms = await adapters.collectAllStatuses({ projectId, refresh: false });
    for (const plat of platforms) {
      if (!plat.runtimes || plat.runtimes.length === 0) {
        continue;
      }
      for (const rt of plat.runtimes) {
        if (rt.ownership === "hub_owned" || rt.ownership === "ownership_unknown") {
          const matchedJobId = extractJobIdFromReason(rt.ownershipReason);
          if (matchedJobId) {
            referencedJobIds.add(matchedJobId);
          }
          resources.push({
            resourceId: `adapter_${plat.id}_${rt.id}`,
            jobId: matchedJobId,
            platform: plat.id,
            remoteRef: rt.id,
            releaseState: "running",
            ownership: rt.ownership,
            officialVerifyUrl: plat.officialUrl,
            reason: sanitizeDisplayText(
              `平台检测到未释放活动实例（${rt.ownershipLabel} · ${rt.hardware}）：${rt.ownershipReason}`,
              220,
            ),
          });
        }
      }
    }
  } catch {
    // Never fail cleanup preview/execute if a read-only adapter is temporarily offline
  }

  return { resources, referencedJobIds };
}

export interface PreviewCleanupParams {
  db: HubDatabase;
  adapters: AdapterRegistry;
  aiStudio: AiStudioAdapter;
  policyEngine: PolicyEngine;
  projectId: string;
  clock: () => Date;
  includeClosedDrafts?: boolean;
  includeResolvedProposals?: boolean;
  includeUnreferencedPlans?: boolean;
}

export async function previewProjectCleanup(
  params: PreviewCleanupParams,
): Promise<CleanupPreviewResult> {
  ensureDiagnosticsSchema(params.db);
  const projectId = validateProjectId(params.projectId);
  const project = params.db.getProjectById(projectId);
  if (!project) {
    throw new HubError({
      code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
      message: "指定的项目不存在或尚未登记，无法预览清理范围。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先选择或登记有效的当前项目。",
    });
  }

  const includeClosedDrafts = params.includeClosedDrafts !== false;
  const includeResolvedProposals = params.includeResolvedProposals !== false;
  const includeUnreferencedPlans = params.includeUnreferencedPlans !== false;

  const adapterSnapshot = await collectAdapterUnreleasedResources(params.adapters, projectId);
  const now = params.clock();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + CLEANUP_PREVIEW_TTL_MS).toISOString();

  const { previewToken, baseStateVersion, evaluation } = params.db.runInTransaction((conn) => {
    const evalResult = evaluateCleanupScopeInConn({
      conn,
      db: params.db,
      aiStudio: params.aiStudio,
      policyEngine: params.policyEngine,
      projectId,
      includeClosedDrafts,
      includeResolvedProposals,
      includeUnreferencedPlans,
      adapterUnreleasedResources: adapterSnapshot.resources,
      adapterReferencedJobIds: adapterSnapshot.referencedJobIds,
    });

    const stateVersion = params.db.getStateVersion();
    const candidates: PreviewStoredCandidates = {
      cleanableJobIds: evalResult.cleanableJobs.map((j) => j.job_id),
      cleanableEventIds: evalResult.cleanableEventIds,
      closedDraftIds: evalResult.closedDraftIds,
      cleanableResolvedProposalIds: evalResult.cleanableResolvedProposalIds,
      cleanablePlanIds: evalResult.cleanablePlanIds,
    };
    const candidateJson = JSON.stringify(candidates);
    const scopeHash = computeCleanupScopeHash(projectId, evalResult);
    const token = `cln_${crypto.randomBytes(8).toString("hex")}`;

    conn
      .prepare(
        `INSERT INTO diagnostics_cleanup_previews (
          preview_token, project_id, base_state_version, scope_hash,
          include_closed_drafts, include_resolved_proposals, include_unreferenced_plans,
          candidate_summary_json, created_at, expires_at, consumed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        token,
        projectId,
        stateVersion,
        scopeHash,
        includeClosedDrafts ? 1 : 0,
        includeResolvedProposals ? 1 : 0,
        includeUnreferencedPlans ? 1 : 0,
        candidateJson,
        nowIso,
        expiresIso,
      );

    return {
      previewToken: token,
      baseStateVersion: stateVersion,
      evaluation: evalResult,
    };
  });

  const totalCleanable =
    evaluation.cleanableJobs.length +
    evaluation.cleanableEventIds.length +
    evaluation.closedDraftIds.length +
    evaluation.cleanableResolvedProposalIds.length +
    evaluation.cleanablePlanIds.length;

  const safetyGuarantees = [
    "本地磁盘产物文件（AIHub/outputs/...）零删除，且已完结任务的产物索引会自动归档至永久保留索引表，清理后仍可找回并打开。",
    "所有活动任务（排队/运行/暂停）、待对账任务、未核销预留与未释放远端资源归属记录 100% 受保护，绝不误删。",
    "当前周期已消耗预算账目（account_cycle_budgets / project_budget_usage / AI Studio 本机计数）绝不归零，防止清理后超额消费。",
    "已清理完结任务的幂等 requestKey 防重指纹将自动转存为防重墓碑，清理或重启后重放旧 requestKey 绝不重复执行或重复扣费。",
  ];

  const summary =
    totalCleanable > 0
      ? `项目「${project.alias}」安全清理预览（令牌 ${previewToken} · 状态 v${baseStateVersion}）：可安全清理已完成/已核清任务 ${evaluation.cleanableJobs.length} 项、冗余事件 ${evaluation.cleanableEventIds.length} 条、已关闭旧草稿 ${evaluation.closedDraftIds.length} 份、已完结提案 ${evaluation.cleanableResolvedProposalIds.length} 条；受保护保留：活动任务 ${evaluation.activeJobs.length} 项、未结算预留 ${evaluation.unsettledReservationJobs.length} 项、待对账任务 ${evaluation.reconcilingJobs.length} 项、未释放远端资源 ${evaluation.unreleasedResources.length} 项、本地用户素材文件 ${evaluation.preservedUserArtifacts.length} 份（磁盘零删除）。`
      : `项目「${project.alias}」当前无可清理的已完成冗余历史（令牌 ${previewToken}）；已受保护保留活动任务 ${evaluation.activeJobs.length} 项、未结算预留 ${evaluation.unsettledReservationJobs.length} 项、待对账任务 ${evaluation.reconcilingJobs.length} 项、未释放远端资源 ${evaluation.unreleasedResources.length} 项、本地素材 ${evaluation.preservedUserArtifacts.length} 份。`;

  return {
    action: "preview_cleanup",
    projectId,
    projectAlias: project.alias,
    previewToken,
    baseStateVersion,
    createdAt: nowIso,
    expiresAt: expiresIso,
    hasCleanableItems: totalCleanable > 0,
    cleanable: {
      completedJobs: evaluation.cleanableJobItems,
      cleanableJobCount: evaluation.cleanableJobs.length,
      cleanableStepCount: evaluation.cleanableStepCount,
      cleanableAttemptCount: evaluation.cleanableAttemptCount,
      cleanableLedgerEntryCount: evaluation.cleanableLedgerEntryCount,
      cleanableEventCount: evaluation.cleanableEventIds.length,
      cleanableClosedDraftCount: evaluation.closedDraftIds.length,
      closedDraftIds: evaluation.closedDraftIds,
      cleanableResolvedProposalCount: evaluation.cleanableResolvedProposalIds.length,
      cleanablePlanCount: evaluation.cleanablePlanIds.length,
      cleanablePlanIds: evaluation.cleanablePlanIds,
    },
    preservedUserArtifacts: evaluation.preservedUserArtifacts,
    protectedItems: {
      activeJobs: evaluation.activeJobs,
      unsettledReservationJobs: evaluation.unsettledReservationJobs,
      reconcilingJobs: evaluation.reconcilingJobs,
      unreleasedResources: evaluation.unreleasedResources,
      openDrafts: evaluation.openDrafts,
      pendingProposalsCount: evaluation.pendingProposalsCount,
      preservedBudgetCounters: evaluation.preservedBudgetCounters,
      existingIdempotencyTombstonesCount: evaluation.existingTombstonesCount,
      newIdempotencyTombstonesCount: evaluation.cleanableJobs.length,
      preservedIdempotencyKeyCount:
        evaluation.existingTombstonesCount + evaluation.cleanableJobs.length,
    },
    safetyGuarantees,
    summary,
  };
}

export interface ExecuteCleanupParams {
  db: HubDatabase;
  adapters: AdapterRegistry;
  aiStudio: AiStudioAdapter;
  policyEngine: PolicyEngine;
  projectId: string;
  previewToken?: string;
  confirmCleanup?: boolean;
  reason?: string;
  clock: () => Date;
}

export async function executeProjectCleanup(
  params: ExecuteCleanupParams,
): Promise<CleanupExecuteResult> {
  ensureDiagnosticsSchema(params.db);
  const projectId = validateProjectId(params.projectId);
  const project = params.db.getProjectById(projectId);
  if (!project) {
    throw new HubError({
      code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
      message: "指定的项目不存在或尚未登记，无法执行历史清理。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先选择或登记有效的当前项目。",
    });
  }

  const previewToken = params.previewToken?.trim() ?? "";
  if (params.confirmCleanup !== true || !previewToken) {
    throw new HubError({
      code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      message: "安全历史清理必须先执行范围预览（preview_cleanup），并携带返回的 previewToken 与 confirmCleanup=true 确认执行。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先调用 hub_diagnostics(action='preview_cleanup') 核对生效范围与受保护清单，再传入 previewToken 与 confirmCleanup=true。",
    });
  }

  const adapterSnapshot = await collectAdapterUnreleasedResources(params.adapters, projectId);
  const now = params.clock();
  const nowIso = now.toISOString();

  const txOutcome = params.db.runInTransaction((conn) => {
    const previewRow = conn
      .prepare(
        `SELECT preview_token, project_id, base_state_version, scope_hash, include_closed_drafts,
                include_resolved_proposals, include_unreferenced_plans,
                candidate_summary_json, expires_at, consumed_at
         FROM diagnostics_cleanup_previews
         WHERE preview_token = ? AND project_id = ?`,
      )
      .get(previewToken, projectId) as
      | {
          preview_token: string;
          project_id: string;
          base_state_version: number;
          scope_hash: string;
          include_closed_drafts: number;
          include_resolved_proposals: number;
          include_unreferenced_plans: number;
          candidate_summary_json: string;
          expires_at: string;
          consumed_at: string | null;
        }
      | undefined;

    if (!previewRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "未找到属于当前项目的有效清理预览令牌（不支持跨项目或伪造令牌）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请重新执行 preview_cleanup 获取当前项目的最新预览令牌。",
      });
    }

    if (previewRow.consumed_at !== null) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "该清理预览令牌已使用过，严禁重复执行同一清理令牌。",
        retryable: false,
        possibleCharge: false,
        nextAction: "如需再次清理，请重新调用 preview_cleanup 生成新预览。",
      });
    }

    if (Date.parse(previewRow.expires_at) < now.getTime()) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "该清理预览令牌已过期，已中止清理。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请重新调用 preview_cleanup 核对最新范围后再确认执行。",
      });
    }

    const previewedCandidates = JSON.parse(
      previewRow.candidate_summary_json,
    ) as PreviewStoredCandidates;
    const previewedJobSet = new Set(previewedCandidates.cleanableJobIds);
    const previewedEventSet = new Set(previewedCandidates.cleanableEventIds);
    const previewedProposalSet = new Set(previewedCandidates.cleanableResolvedProposalIds);
    const previewedPlanSet = new Set(previewedCandidates.cleanablePlanIds);
    const previewedDraftSet = new Set(previewedCandidates.closedDraftIds);

    // Re-evaluate ALL 4 protection pillars LIVE inside the BEGIN IMMEDIATE transaction!
    const liveEval = evaluateCleanupScopeInConn({
      conn,
      db: params.db,
      aiStudio: params.aiStudio,
      policyEngine: params.policyEngine,
      projectId,
      includeClosedDrafts: Boolean(previewRow.include_closed_drafts),
      includeResolvedProposals: Boolean(previewRow.include_resolved_proposals),
      includeUnreferencedPlans: Boolean(previewRow.include_unreferenced_plans),
      adapterUnreleasedResources: adapterSnapshot.resources,
      adapterReferencedJobIds: adapterSnapshot.referencedJobIds,
    });

    // Validate project-scoped cleanup fingerprint (survives harmless UI tab switches & other projects' activity,
    // while strictly blocking execution whenever this project's jobs, events, drafts, proposals, or resources changed!)
    const liveScopeHash = computeCleanupScopeHash(projectId, liveEval);
    if (liveScopeHash !== previewRow.scope_hash) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `自预览（状态 v${previewRow.base_state_version}）以来当前项目的任务、事件、草稿或受保护状态已发生变化，为防止误删已拒绝执行。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请重新执行 preview_cleanup 核对最新生效范围与受保护清单后再确认。",
      });
    }

    // Intersect live-eligible items with previewed scope (NEVER delete anything not previewed or no longer eligible)
    const jobsToDelete = liveEval.cleanableJobs.filter((j) => previewedJobSet.has(j.job_id));
    const eventsToDelete = liveEval.cleanableEventIds.filter((id) => previewedEventSet.has(id));
    const proposalsToDelete = liveEval.cleanableResolvedProposalIds.filter((id) =>
      previewedProposalSet.has(id),
    );
    const closedDraftsToDelete = liveEval.closedDraftIds.filter((id) =>
      previewedDraftSet.has(id),
    );

    let deletedSteps = 0;
    let deletedAttempts = 0;
    let deletedLedgerEntries = 0;

    for (const job of jobsToDelete) {
      // 1. Archive ALL user artifact metadata into diagnostics_preserved_artifacts BEFORE deleting job!
      const artRows = conn
        .prepare("SELECT * FROM job_artifacts WHERE job_id = ? AND project_id = ?")
        .all(job.job_id, projectId) as unknown as ArtifactRowForCleanup[];

      const remoteRefRows = conn
        .prepare(
          `SELECT step_id, relative_path, remote_artifact_ref
           FROM reconcile_remote_artifacts
           WHERE job_id = ? AND project_id = ?`,
        )
        .all(job.job_id, projectId) as Array<{
        step_id: string;
        relative_path: string;
        remote_artifact_ref: string;
      }>;
      const remoteRefByStepPath = new Map(
        remoteRefRows.map((r) => [`${r.step_id}:${r.relative_path}`, r.remote_artifact_ref]),
      );

      for (const art of artRows) {
        const remoteArtifactRef =
          remoteRefByStepPath.get(`${art.step_id}:${art.relative_path}`) ?? art.remote_ref;
        upsertPreservedArtifactInTx(conn, {
          artifact_id: art.artifact_id,
          project_id: art.project_id,
          original_job_id: art.job_id,
          step_id: art.step_id,
          platform: art.platform,
          kind: art.kind,
          title: art.title,
          relative_path: art.relative_path,
          mime_type: art.mime_type,
          size_bytes: Number(art.size_bytes),
          sha256: art.sha256,
          verification_status: art.verification_status,
          verification_note: sanitizeDisplayText(
            `${art.verification_note}（原任务历史已安全清理，磁盘素材与归档索引已完整保留）`,
            200,
          ),
          remote_ref: art.remote_ref,
          remote_artifact_ref: remoteArtifactRef,
          is_simulated: Number(art.is_simulated),
          original_created_at: art.created_at,
          preserved_at: nowIso,
        });
      }

      // 2. Write idempotency requestKey tombstone BEFORE deleting job!
      upsertRequestKeyTombstoneInTx(conn, {
        project_id: job.project_id,
        request_key: job.request_key,
        payload_fingerprint: job.payload_fingerprint,
        original_job_id: job.job_id,
        original_plan_id: job.plan_id,
        account_alias: job.account_alias,
        submitted_policy_version: Number(job.submitted_policy_version),
        effective_policy_version: Number(job.effective_policy_version),
        output_dir: job.output_dir,
        original_status: job.status,
        total_steps: Number(job.total_steps),
        completed_steps: Number(job.completed_steps),
        blocked_steps: Number(job.blocked_steps),
        failed_steps: Number(job.failed_steps),
        original_created_at: job.created_at,
        original_finished_at: job.finished_at,
        cleaned_at: nowIso,
      });

      // Count cascaded sub-rows for accurate audit reporting
      deletedSteps += Number(
        (
          conn
            .prepare("SELECT COUNT(*) AS cnt FROM job_steps WHERE job_id = ?")
            .get(job.job_id) as { cnt: number }
        ).cnt,
      );
      deletedAttempts += Number(
        (
          conn
            .prepare("SELECT COUNT(*) AS cnt FROM step_attempts WHERE job_id = ?")
            .get(job.job_id) as { cnt: number }
        ).cnt,
      );
      deletedLedgerEntries += Number(
        (
          conn
            .prepare("SELECT COUNT(*) AS cnt FROM budget_ledger_entries WHERE job_id = ?")
            .get(job.job_id) as { cnt: number }
        ).cnt,
      );

      // 3. Delete the completed settled job row (cascades its job_steps / step_attempts / budget_ledger_entries / job_artifacts / reconcile_*;
      //    NEVER touches account_cycle_budgets, project_budget_usage, remote_resource_ownership, or disk files!)
      conn
        .prepare("DELETE FROM jobs WHERE job_id = ? AND project_id = ?")
        .run(job.job_id, projectId);
    }

    // 4. Delete unreferenced plans ONLY if previewed AND zero surviving jobs still reference them!
    let deletedPlans = 0;
    const candidatePlans = liveEval.cleanablePlanIds.filter((id) => previewedPlanSet.has(id));
    for (const planId of candidatePlans) {
      const stillReferenced = conn
        .prepare("SELECT 1 AS ok FROM jobs WHERE plan_id = ? LIMIT 1")
        .get(planId) as { ok: number } | undefined;
      if (!stillReferenced) {
        const res = conn
          .prepare("DELETE FROM task_plans WHERE plan_id = ? AND project_id = ?")
          .run(planId, projectId);
        deletedPlans += Number(res.changes ?? 0);
      }
    }

    // 5. Delete non-protected redundant events
    let deletedEvents = 0;
    const delEventStmt = conn.prepare(
      "DELETE FROM project_events WHERE id = ? AND project_id = ?",
    );
    for (const evId of eventsToDelete) {
      const res = delEventStmt.run(evId, projectId);
      deletedEvents += Number(res.changes ?? 0);
    }

    // 6. Delete resolved non-pending policy proposals (strictly never touches pending!)
    let deletedProposals = 0;
    const delPropStmt = conn.prepare(
      "DELETE FROM policy_proposals WHERE proposal_id = ? AND project_id = ? AND status != 'pending'",
    );
    for (const propId of proposalsToDelete) {
      const res = delPropStmt.run(propId, projectId);
      deletedProposals += Number(res.changes ?? 0);
    }

    // 7. Mark preview token consumed
    conn
      .prepare(
        "UPDATE diagnostics_cleanup_previews SET consumed_at = ? WHERE preview_token = ?",
      )
      .run(nowIso, previewToken);

    // 8. Re-query preserved artifacts & tombstone counts post-cleanup
    const preservedArtifactsPost: PreservedUserArtifactItem[] = [];
    const seenArtIds = new Set<string>();
    const survivingActiveArts = conn
      .prepare("SELECT * FROM job_artifacts WHERE project_id = ? ORDER BY created_at DESC")
      .all(projectId) as unknown as ArtifactRowForCleanup[];
    for (const art of survivingActiveArts) {
      seenArtIds.add(art.artifact_id);
      preservedArtifactsPost.push({
        artifactId: art.artifact_id,
        jobId: art.job_id,
        stepId: art.step_id,
        platform: art.platform,
        title: art.title,
        relativePath: art.relative_path,
        sizeBytes: Number(art.size_bytes),
        sha256: art.sha256,
        diskFileExists: checkArtifactDiskExists(params.db, projectId, art.relative_path),
        source: "active_job_artifact",
      });
    }
    for (const art of listPreservedArtifactsForProject(conn, projectId)) {
      if (seenArtIds.has(art.artifactId)) continue;
      seenArtIds.add(art.artifactId);
      preservedArtifactsPost.push({
        artifactId: art.artifactId,
        jobId: art.jobId,
        stepId: art.stepId,
        platform: art.platform,
        title: art.title,
        relativePath: art.relativePath,
        sizeBytes: art.sizeBytes,
        sha256: art.sha256,
        diskFileExists: checkArtifactDiskExists(params.db, projectId, art.relativePath),
        source: "preserved_archive",
      });
    }

    const totalTombstones = Number(
      (
        conn
          .prepare("SELECT COUNT(*) AS cnt FROM diagnostics_request_key_tombstones WHERE project_id = ?")
          .get(projectId) as { cnt: number }
      ).cnt,
    );

    const safeReason = params.reason ? `（备注：${sanitizeDisplayText(params.reason, 80)}）` : "";
    params.db.appendProjectEventInTx(
      projectId,
      "history_cleaned",
      `已完成项目历史安全清理${safeReason}：清理已完结任务 ${jobsToDelete.length} 项、冗余事件 ${deletedEvents} 条、已关闭草稿 ${closedDraftsToDelete.length} 份；磁盘素材零删除（保留索引 ${preservedArtifactsPost.length} 份），受保护活动/待对账/未释放资源与防重墓碑（${totalTombstones} 条）均完整保留。`,
      nowIso,
    );
    const nextStateVersion = params.db.bumpStateVersionInTx();

    return {
      nextStateVersion,
      deletedJobs: jobsToDelete.length,
      deletedSteps,
      deletedAttempts,
      deletedLedgerEntries,
      deletedEvents,
      deletedProposals,
      deletedPlans,
      closedDraftsToDelete,
      preservedArtifactsPost,
      totalTombstones,
      liveEval,
    };
  });

  // Delete previewed closed AI Studio drafts from aistudio-state.sqlite (never touches open drafts or local counters)
  const deletedClosedDrafts = params.aiStudio.store.deleteClosedDrafts(
    projectId,
    txOutcome.closedDraftsToDelete,
  );

  const summary = `已完成项目「${project.alias}」安全历史清理：清理已完结任务 ${txOutcome.deletedJobs} 项、冗余事件 ${txOutcome.deletedEvents} 条、已关闭草稿 ${deletedClosedDrafts} 份、已完结提案 ${txOutcome.deletedProposals} 条；磁盘用户素材零删除（完整保留 ${txOutcome.preservedArtifactsPost.length} 份可找回索引），受保护活动任务 ${txOutcome.liveEval.activeJobs.length} 项、未结算预留 ${txOutcome.liveEval.unsettledReservationJobs.length} 项、待对账任务 ${txOutcome.liveEval.reconcilingJobs.length} 项、未释放远端资源 ${txOutcome.liveEval.unreleasedResources.length} 项、当期已用预算账目与 ${txOutcome.totalTombstones} 条防重 requestKey 墓碑均完好无损。`;

  return {
    action: "execute_cleanup",
    projectId,
    projectAlias: project.alias,
    previewToken,
    executedAt: nowIso,
    stateVersion: txOutcome.nextStateVersion,
    deleted: {
      jobs: txOutcome.deletedJobs,
      steps: txOutcome.deletedSteps,
      attempts: txOutcome.deletedAttempts,
      ledgerEntries: txOutcome.deletedLedgerEntries,
      events: txOutcome.deletedEvents,
      closedDrafts: deletedClosedDrafts,
      resolvedProposals: txOutcome.deletedProposals,
      unreferencedPlans: txOutcome.deletedPlans,
    },
    preserved: {
      diskFilesDeleted: 0,
      userArtifactsCount: txOutcome.preservedArtifactsPost.length,
      userArtifacts: txOutcome.preservedArtifactsPost,
      activeJobsCount: txOutcome.liveEval.activeJobs.length,
      unsettledReservationJobsCount: txOutcome.liveEval.unsettledReservationJobs.length,
      reconcilingJobsCount: txOutcome.liveEval.reconcilingJobs.length,
      unreleasedResourcesCount: txOutcome.liveEval.unreleasedResources.length,
      openDraftsCount: txOutcome.liveEval.openDrafts.length,
      pendingProposalsCount: txOutcome.liveEval.pendingProposalsCount,
      budgetCountersIntact: true,
      budgetCountersCount: txOutcome.liveEval.preservedBudgetCounters.length,
      idempotencyTombstonesCount: txOutcome.totalTombstones,
    },
    summary,
  };
}
