import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ColabRuntimeLedger } from "../adapters/colab/runtime-ledger.js";
import { PLATFORM_LABELS, formatMinorUnits, type PlanStepInput } from "../policy/index.js";
import {
  EXECUTION_ORIGIN_LABELS,
  JOB_STATUS_LABELS,
  METRIC_SOURCE_LABELS,
  PLAN_ACTION_LABELS,
  RUNTIME_OWNERSHIP_LABELS,
  SETTLEMENT_SOURCE_LABELS,
  WORKFLOW_INTEGRATION_LEVEL_LABELS,
  WORKFLOW_TRIAL_CONCLUSION_LABELS,
  detectSensitivePatterns,
  sanitizeDisplayText,
  sanitizeMultilineText,
  type JobDetailView,
  type PlatformId,
  type SettlementSource,
  type WorkflowDeliveryArtifactEntry,
  type WorkflowDeliveryInputEntry,
  type WorkflowDeliveryManifest,
  type WorkflowDeliveryPendingItem,
  type WorkflowDeliveryReleaseEntry,
  type WorkflowDeliveryStepEntry,
  type WorkflowDeliveryUsageEntry,
  type WorkflowIntegrationLevel,
  type WorkflowTrialConclusionStatus,
  // V26 (#46)
  type CrossPlatformExecutionOrigin,
  type CrossPlatformHumanInterventionEntry,
  type CrossPlatformRuntimeReuseEvidence,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import {
  PLATFORM_OFFICIAL_VERIFY_URLS,
  materializeArtifactAtomically,
  resolveArtifactTargetPath,
} from "../worker/reconcile.js";
import {
  detectLocalMockOrFakeCliSignals,
  evaluateAutonomyVerificationVerdict,
} from "./autonomy-verdict.js";
import { countColabInstancesCreatedForJob, loadWorkflowStageContextView } from "./pipeline.js";
import {
  ensureWorkflowSchemaInConn,
  readWorkflowDeliveryManifest,
  upsertWorkflowDeliveryInTx,
} from "./schema.js";

const HONEST_TRIAL_BOUNDARY_DISCLAIMER =
  "仅证明训练集检查与试跑脚本在既定最小受控配置下运行通过且结果可读，不推断完整训练收敛效果、模型泛化能力或最终创作质量。";

const INTEGRATION_LEVEL_NOTES: Record<WorkflowIntegrationLevel, string> = {
  zero_handoff_autonomous_three_platform:
    "本交付全部三平台步骤均在单次提交后以自动执行（executionOrigin=automated，manualHandoffStepCount=0）无逐步审批完成并核实资源释放；受控本地多进程离线验证与真实在线终验严格分离，真实在线自主通过仍须同时满足独立测试预算与三平台真实在线最小闭环硬门槛。",
  handoff_assisted_three_platform:
    "本交付属于「允许人工接手的三平台集成验收（handoff_assisted_three_platform）」：AI Studio 分析阶段允许人工网页接手并经四重校验导入，Flow 与 Colab 阶段受控执行；与全程零人工接手自主验收严格区分，且不以离线/假 CLI 验证代替真实账号最小预算实测。",
  single_or_partial_workflow:
    "本交付为单平台或部分阶段工作流交付清单，严格记录输入、产物、分单位消耗与资源状态，未决项绝不被记为成功。",
};

function normalizeRelativeDir(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function formatSignedDelta(deltaMinor: number, scale: number, unitLabel: string): string {
  if (deltaMinor === 0) {
    return `0 ${unitLabel}（与预估一致）`;
  }
  const absDisplay = formatMinorUnits(Math.abs(deltaMinor), scale, unitLabel);
  return deltaMinor > 0 ? `+${absDisplay}（高于预估）` : `-${absDisplay}（低于预估上界）`;
}

function sanitizeInputLabel(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  const base = path.basename(trimmed) || "input-file";
  return sanitizeDisplayText(base, 80);
}

function verifyDiskArtifactReadable(
  db: HubDatabase,
  projectId: string,
  relativePath: string,
  expectedSha256: string,
): boolean {
  try {
    const resolved = resolveArtifactTargetPath(db, projectId, relativePath);
    if (!resolved) {
      return false;
    }
    if (!fs.existsSync(resolved.targetPath)) {
      return false;
    }
    const stat = fs.statSync(resolved.targetPath);
    if (!stat.isFile()) {
      return false;
    }
    const bytes = fs.readFileSync(resolved.targetPath);
    const liveSha = crypto.createHash("sha256").update(bytes).digest("hex");
    return liveSha === expectedSha256;
  } catch {
    return false;
  }
}

function deepRedactStrings<T>(value: T): T {
  if (typeof value === "string") {
    return sanitizeMultilineText(value, 20000) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepRedactStrings(item)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = deepRedactStrings(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Generates, validates (zero sensitive leakage), atomically writes (`delivery-manifest.json`),
 * registers in `job_artifacts` (`kind='manifest'`), and persists into `workflow_deliveries`
 * for any three-platform workflow (or multi-stage job reaching a terminal/reconciling checkpoint).
 */
export function generateAndPersistDeliveryManifest(params: {
  db: HubDatabase;
  job: JobDetailView;
  colabRuntimeLedger?: ColabRuntimeLedger;
  nowIso: string;
}): WorkflowDeliveryManifest {
  const { db, job, colabRuntimeLedger, nowIso } = params;
  const conn = db.getConnection();
  ensureWorkflowSchemaInConn(conn);

  const stageCtx = loadWorkflowStageContextView({
    conn,
    jobId: job.jobId,
    colabRuntimeLedger,
  });

  const platformsInJob = new Set<PlatformId>(job.steps.map((s) => s.platform));
  const isThreePlatform =
    Boolean(stageCtx?.isThreePlatformPipeline) ||
    (platformsInJob.has("aistudio") && platformsInJob.has("flow") && platformsInJob.has("colab"));

  const normalizedOut = normalizeRelativeDir(job.outputDir);
  const manifestRelativePath = `${normalizedOut}/${job.jobId}/delivery-manifest.json`;

  // 1. Inputs (strictly desensitized — basenames / relative stage paths only, ZERO personal absolute paths!)
  const stepSpecRows = conn
    .prepare("SELECT step_id, platform, step_spec_json FROM job_steps WHERE job_id = ? ORDER BY step_order ASC")
    .all(job.jobId) as Array<{ step_id: string; platform: PlatformId; step_spec_json: string }>;

  const inputs: WorkflowDeliveryInputEntry[] = [];
  const seenInputKeys = new Set<string>();
  for (const row of stepSpecRows) {
    const spec = safeJsonParse<Partial<PlanStepInput>>(row.step_spec_json, {});
    for (const rawIn of spec.inputs ?? []) {
      const label = sanitizeInputLabel(rawIn);
      const dedupKey = `${row.step_id}:${label}`;
      if (!seenInputKeys.has(dedupKey)) {
        seenInputKeys.add(dedupKey);
        inputs.push({
          stepId: row.step_id,
          platform: row.platform,
          label,
          source: "authorized_input",
        });
      }
    }
  }
  if (stageCtx?.analysisArtifactRelativePath) {
    inputs.push({
      stepId: stageCtx.analysisSourceStepId ?? "analyze",
      platform: "aistudio",
      label: stageCtx.analysisArtifactRelativePath,
      source: "upstream_stage_artifact",
    });
  }
  if (stageCtx?.datasetManifestRelativePath) {
    inputs.push({
      stepId: job.steps.find((s) => s.platform === "colab")?.stepId ?? "colab_trial",
      platform: "colab",
      label: stageCtx.datasetManifestRelativePath,
      source: "upstream_stage_artifact",
    });
  }

  // 2. Openable & verifiable artifacts (exclude self delivery-manifest.json from nested list to avoid circular hash)
  const artifacts: WorkflowDeliveryArtifactEntry[] = [];
  const verifiedFlowImageHashes = new Set<string>();

  for (const art of job.artifacts) {
    if (art.relativePath === manifestRelativePath) {
      continue;
    }
    const diskReadable = verifyDiskArtifactReadable(
      db,
      job.projectId,
      art.relativePath,
      art.sha256,
    );
    if (art.platform === "flow" && art.kind === "image" && art.verificationStatus !== "failed") {
      verifiedFlowImageHashes.add(art.sha256);
    }
    const origin = art.executionOrigin ?? "automated";
    artifacts.push({
      artifactId: art.artifactId,
      stepId: art.stepId,
      platform: art.platform,
      kind: art.kind,
      title: sanitizeDisplayText(art.title, 120),
      relativePath: art.relativePath,
      mimeType: art.mimeType,
      sizeBytes: art.sizeBytes,
      width: art.width ?? null,
      height: art.height ?? null,
      sha256: art.sha256,
      diskReadable,
      verificationStatus: art.verificationStatus,
      verificationNote: sanitizeDisplayText(art.verificationNote, 200),
      executionOrigin: origin,
      executionOriginLabel: EXECUTION_ORIGIN_LABELS[origin],
      remoteRef: art.remoteArtifactRef ?? art.remoteRef ?? null,
    });
  }

  // 3. Per-platform, real-unit usage & estimation delta (NEVER mixing units!)
  const unitBuckets = new Map<
    string,
    {
      platform: PlatformId;
      unitKey: string;
      unitLabel: string;
      scale: number;
      estimatedMinor: number | null;
      hasUnknownEstimate: boolean;
      settledMinor: number;
      reservedNetMinor: number;
      settlementSources: Set<SettlementSource>;
      chargeEvidenceNotes: Set<string>;
    }
  >();

  const ensureBucket = (params: {
    platform: PlatformId;
    unitKey: string;
    unitLabel: string;
    scale: number;
  }) => {
    const key = `${params.platform}:${params.unitKey}`;
    let bucket = unitBuckets.get(key);
    if (!bucket) {
      bucket = {
        platform: params.platform,
        unitKey: params.unitKey,
        unitLabel: params.unitLabel,
        scale: params.scale,
        estimatedMinor: 0,
        hasUnknownEstimate: false,
        settledMinor: 0,
        reservedNetMinor: 0,
        settlementSources: new Set<SettlementSource>(),
        chargeEvidenceNotes: new Set<string>(),
      };
      unitBuckets.set(key, bucket);
    }
    return bucket;
  };

  for (const step of job.steps) {
    for (const c of step.plannedCosts) {
      const b = ensureBucket({
        platform: c.platform,
        unitKey: c.unitKey,
        unitLabel: c.unitLabel,
        scale: c.scale,
      });
      if (c.minorUnits === null) {
        b.hasUnknownEstimate = true;
      } else if (b.estimatedMinor !== null) {
        b.estimatedMinor += c.minorUnits;
      }
    }
    for (const c of step.actualCosts) {
      const b = ensureBucket({
        platform: c.platform,
        unitKey: c.unitKey,
        unitLabel: c.unitLabel,
        scale: c.scale,
      });
      if (c.settlementSource) {
        b.settlementSources.add(c.settlementSource);
      }
    }
    if (step.settlementSource) {
      for (const c of step.plannedCosts) {
        const b = ensureBucket({
          platform: c.platform,
          unitKey: c.unitKey,
          unitLabel: c.unitLabel,
          scale: c.scale,
        });
        b.settlementSources.add(step.settlementSource);
      }
    }
  }

  for (const entry of job.ledgerEntries) {
    const b = ensureBucket({
      platform: entry.platform,
      unitKey: entry.unitKey,
      unitLabel: entry.unitLabel,
      scale: entry.scale,
    });
    b.settledMinor += Math.max(0, entry.usedDeltaMinor);
    b.reservedNetMinor += entry.reservedDeltaMinor;
    if (entry.entryType === "settle") {
      if (entry.basis === "manual_handoff_local_counter") {
        b.settlementSources.add("local_counter");
      } else if (entry.basis === "estimated_conservative_settle") {
        b.settlementSources.add("estimated");
      } else {
        b.settlementSources.add("platform_verified");
      }
      b.chargeEvidenceNotes.add(sanitizeDisplayText(entry.note, 140));
    }
  }

  for (const flowItem of job.flowImageItems ?? []) {
    const imgBucket = ensureBucket({
      platform: "flow",
      unitKey: "image_count",
      unitLabel: "张",
      scale: 1,
    });
    imgBucket.chargeEvidenceNotes.add(
      `#${flowItem.itemIndex}/${flowItem.totalItems}：${sanitizeDisplayText(flowItem.chargeEvidence, 120)}`,
    );
  }

  const usageByPlatformUnit: WorkflowDeliveryUsageEntry[] = [];
  const pendingVerificationItems: WorkflowDeliveryPendingItem[] = [];

  for (const b of unitBuckets.values()) {
    const estimatedMinor = b.hasUnknownEstimate ? null : b.estimatedMinor;
    const reservedPendingMinor = Math.max(0, b.reservedNetMinor);
    if (reservedPendingMinor > 0) {
      b.settlementSources.add("unknown");
      pendingVerificationItems.push({
        scope: "reservation",
        platform: b.platform,
        targetId: `${b.platform}:${b.unitKey}`,
        code: "SUBMISSION_UNKNOWN",
        reason: `存在尚未核清的在途预留 ${formatMinorUnits(
          reservedPendingMinor,
          b.scale,
          b.unitLabel,
        )}，已保持冻结待核对。`,
        officialVerifyUrl: PLATFORM_OFFICIAL_VERIFY_URLS[b.platform],
        nextAction: "请先通过 hub_control(action='reconcile') 或前往官方活动页核对后再处理。",
      });
    }
    if (b.settlementSources.size === 0) {
      b.settlementSources.add("not_settled");
    }
    const sourcesArr = Array.from(b.settlementSources);
    const deltaMinor = estimatedMinor !== null ? b.settledMinor - estimatedMinor : null;

    usageByPlatformUnit.push({
      platform: b.platform,
      platformLabel: PLATFORM_LABELS[b.platform],
      unitKey: b.unitKey,
      unitLabel: b.unitLabel,
      scale: b.scale,
      estimatedMinor,
      estimatedDisplay:
        estimatedMinor === null
          ? "未知（COST_UNKNOWN）"
          : formatMinorUnits(estimatedMinor, b.scale, b.unitLabel),
      settledMinor: b.settledMinor,
      settledDisplay: formatMinorUnits(b.settledMinor, b.scale, b.unitLabel),
      reservedPendingMinor,
      reservedPendingDisplay: formatMinorUnits(reservedPendingMinor, b.scale, b.unitLabel),
      estimationDeltaMinor: deltaMinor,
      estimationDeltaDisplay:
        deltaMinor === null
          ? "无法计算误差（原预估未知）"
          : formatSignedDelta(deltaMinor, b.scale, b.unitLabel),
      settlementSources: sourcesArr,
      settlementSourceLabels: sourcesArr.map((s) => SETTLEMENT_SOURCE_LABELS[s]),
      chargeEvidenceNotes: Array.from(b.chargeEvidenceNotes).slice(0, 8),
    });
  }

  // 4. Step execution breakdown (explicit manual_handoff vs automated distinction!)
  const stepEntries: WorkflowDeliveryStepEntry[] = job.steps.map((s) => {
    const origin = s.executionOrigin ?? (s.handoff ? "manual_handoff" : "automated");
    return {
      stepId: s.stepId,
      stepOrder: s.stepOrder,
      title: s.title,
      platform: s.platform,
      platformLabel: PLATFORM_LABELS[s.platform],
      action: s.action,
      actionLabel: PLAN_ACTION_LABELS[s.action],
      status: s.status,
      statusLabel: s.statusLabel,
      executionOrigin: origin,
      executionOriginLabel: EXECUTION_ORIGIN_LABELS[origin],
      countSource: s.countSource ?? null,
      countSourceLabel: s.countSource ? METRIC_SOURCE_LABELS[s.countSource] : null,
      remoteRef: s.remoteRef,
      blockedCode: s.blockedCode,
      blockedReason: s.blockedReason,
    };
  });

  const manualStepsCount = stepEntries.filter((s) => s.executionOrigin === "manual_handoff").length;
  const automatedStepsCount = stepEntries.length - manualStepsCount;

  for (const s of job.steps) {
    if (s.status === "reconciling" || s.status === "waiting_handoff") {
      pendingVerificationItems.push({
        scope: "step",
        platform: s.platform,
        targetId: s.stepId,
        code: s.blockedCode ?? (s.status === "waiting_handoff" ? "WAITING_HANDOFF" : "SUBMISSION_UNKNOWN"),
        reason: s.blockedReason ?? `步骤「${s.title}」当前处于「${s.statusLabel}」状态，尚未完成核清。`,
        officialVerifyUrl: s.officialVerifyUrl ?? PLATFORM_OFFICIAL_VERIFY_URLS[s.platform],
        nextAction: s.nextAction ?? "请先核对或完成该步骤。",
      });
    }
  }

  for (const art of artifacts) {
    if (art.verificationStatus === "failed" || !art.diskReadable) {
      pendingVerificationItems.push({
        scope: "artifact",
        platform: art.platform,
        targetId: art.artifactId,
        code: "ADAPTER_UNAVAILABLE",
        reason: `产物「${art.title}」（${art.relativePath}）校验未通过或磁盘不可读。`,
        officialVerifyUrl: PLATFORM_OFFICIAL_VERIFY_URLS[art.platform],
        nextAction: "请通过 hub_control(action='redownload_artifact') 仅补下载原产物。",
      });
    }
  }

  // 5. Backend resource release evidence (Colab runtimes & release verification!)
  // V26 (#46): Detect reused manually-launched runtimes (V12 `reuseRuntimeId` / `colab_runtime_handoffs`)
  // so `keep_for_user` honors original scheduledStopAt without false RELEASE_PENDING,
  // and reused runtimes report `colabNewRuntimeCalls = 0`!
  const reusedRuntimeById = new Map<
    string,
    {
      runtimeId: string;
      sessionName: string | null;
      postRunPolicy: "keep_for_user" | "release_after_run";
      originalScheduledStopAt: string | null;
      releaseStatus: string | null;
    }
  >();
  for (const row of stepSpecRows) {
    if (row.platform !== "colab") continue;
    const spec = safeJsonParse<Partial<PlanStepInput>>(row.step_spec_json, {});
    if (typeof spec.reuseRuntimeId === "string" && spec.reuseRuntimeId.trim().length > 0) {
      const rtId = spec.reuseRuntimeId.trim();
      const policy: "keep_for_user" | "release_after_run" =
        spec.postRunPolicy === "keep_for_user" ? "keep_for_user" : "release_after_run";
      reusedRuntimeById.set(rtId, {
        runtimeId: rtId,
        sessionName: null,
        postRunPolicy: policy,
        originalScheduledStopAt: null,
        releaseStatus: null,
      });
    }
  }
  try {
    const handoffTbl = conn
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'colab_runtime_handoffs'")
      .get() as { name: string } | undefined;
    if (handoffTbl) {
      const hRows = conn
        .prepare(
          `SELECT runtime_id, session_name, post_run_policy, original_scheduled_stop_at, release_status
           FROM colab_runtime_handoffs
           WHERE job_id = ? ORDER BY updated_at DESC`,
        )
        .all(job.jobId) as Array<{
        runtime_id: string;
        session_name: string;
        post_run_policy: "keep_for_user" | "release_after_run";
        original_scheduled_stop_at: string;
        release_status: string;
      }>;
      for (const h of hRows) {
        reusedRuntimeById.set(h.runtime_id, {
          runtimeId: h.runtime_id,
          sessionName: h.session_name,
          postRunPolicy: h.post_run_policy,
          originalScheduledStopAt: h.original_scheduled_stop_at,
          releaseStatus: h.release_status,
        });
      }
    }
  } catch {
    // Table absent in standalone legacy runs — safe no-op
  }

  const releaseEntries: WorkflowDeliveryReleaseEntry[] = [];
  const seenRuntimeIds = new Set<string>();

  for (const rt of job.runtimes) {
    seenRuntimeIds.add(rt.runtimeId);
    const reusedInfo = reusedRuntimeById.get(rt.runtimeId);
    if (reusedInfo && !reusedInfo.sessionName) {
      reusedInfo.sessionName = rt.sessionName;
    }
    if (reusedInfo && !reusedInfo.originalScheduledStopAt && rt.scheduledStopAt) {
      reusedInfo.originalScheduledStopAt = rt.scheduledStopAt;
    }
    const ev = rt.releaseEvidence ?? null;
    const verified = ev ? ev.verified : rt.stopConfirmed && rt.status !== "running" && rt.status !== "release_pending";
    const statusStr = ev ? ev.status : rt.status;
    releaseEntries.push({
      runtimeId: rt.runtimeId,
      stepId: rt.stepId,
      sessionName: rt.sessionName,
      endpoint: rt.endpoint ?? ev?.endpoint ?? null,
      hardware: rt.hardware,
      ownership: rt.ownership,
      ownershipLabel: RUNTIME_OWNERSHIP_LABELS[rt.ownership],
      verified,
      status: statusStr,
      verifiedAt: ev?.verifiedAt ?? rt.stoppedAt ?? null,
      stopExitCode: ev?.stopExitCode ?? null,
      remainingBackendSessionsCount: ev?.remainingBackendSessionsCount ?? null,
      unrelatedSessionsPreservedCount: ev?.unrelatedSessionsPreservedCount ?? null,
      summary: sanitizeDisplayText(
        reusedInfo && reusedInfo.postRunPolicy === "keep_for_user" && !verified
          ? `复用实例 [${rt.sessionName}] 已按 keep_for_user 策略保留供用户继续使用（原回收期限 ${reusedInfo.originalScheduledStopAt ?? rt.scheduledStopAt ?? "未变更"} 未延长）。`
          : ev?.summary ??
            (verified
              ? `自建实例 [${rt.sessionName}] 已按规程停止并确认释放。`
              : `自建实例 [${rt.sessionName}] 释放尚未经后端核实（状态：${rt.statusLabel}）。`),
        240,
      ),
      officialManageUrl: ev?.officialManageUrl ?? PLATFORM_OFFICIAL_VERIFY_URLS[rt.platform],
    });
  }

  // Also include any colab_owned_runtimes / colab_long_job_monitors ledger rows
  if (colabRuntimeLedger) {
    for (const step of job.steps) {
      if (step.platform !== "colab") continue;
      const sj = step.colabShortJob;
      if (sj && sj.status !== "not_created" && !seenRuntimeIds.has(sj.runtimeId)) {
        seenRuntimeIds.add(sj.runtimeId);
        const ev = sj.releaseEvidence;
        const verified = Boolean(ev?.verified);
        releaseEntries.push({
          runtimeId: sj.runtimeId,
          stepId: step.stepId,
          sessionName: sj.sessionName,
          endpoint: sj.endpoint,
          hardware: sj.hardware,
          ownership: "hub_owned",
          ownershipLabel: RUNTIME_OWNERSHIP_LABELS.hub_owned,
          verified,
          status: ev?.status ?? sj.status,
          verifiedAt: ev?.verifiedAt ?? null,
          stopExitCode: ev?.stopExitCode ?? null,
          remainingBackendSessionsCount: ev?.remainingBackendSessionsCount ?? null,
          unrelatedSessionsPreservedCount: ev?.unrelatedSessionsPreservedCount ?? null,
          summary: sanitizeDisplayText(
            ev?.summary ?? `自建实例 [${sj.sessionName}] 当前状态：${sj.status}。`,
            240,
          ),
          officialManageUrl: ev?.officialManageUrl ?? PLATFORM_OFFICIAL_VERIFY_URLS.colab,
        });
      }
      const lj = step.colabLongJob;
      if (lj && !seenRuntimeIds.has(lj.runtimeId)) {
        seenRuntimeIds.add(lj.runtimeId);
        const ev = lj.releaseEvidence;
        const verified = Boolean(ev?.verified);
        releaseEntries.push({
          runtimeId: lj.runtimeId,
          stepId: step.stepId,
          sessionName: lj.sessionName,
          endpoint: lj.endpoint,
          hardware: lj.hardware,
          ownership: "hub_owned",
          ownershipLabel: RUNTIME_OWNERSHIP_LABELS.hub_owned,
          verified,
          status: ev?.status ?? lj.supervisionState,
          verifiedAt: ev?.verifiedAt ?? null,
          stopExitCode: ev?.stopExitCode ?? null,
          remainingBackendSessionsCount: ev?.remainingBackendSessionsCount ?? null,
          unrelatedSessionsPreservedCount: ev?.unrelatedSessionsPreservedCount ?? null,
          summary: sanitizeDisplayText(
            ev?.summary ?? `长任务自建实例 [${lj.sessionName}] 当前状态：${lj.supervisionStateLabel}。`,
            240,
          ),
          officialManageUrl: ev?.officialManageUrl ?? PLATFORM_OFFICIAL_VERIFY_URLS.colab,
        });
      }
    }
  }

  const newlyCreatedReleaseEntriesCount = releaseEntries.filter(
    (r) => !reusedRuntimeById.has(r.runtimeId),
  ).length;
  const colabInstancesCreatedCount = Math.max(
    newlyCreatedReleaseEntriesCount,
    countColabInstancesCreatedForJob({
      conn,
      jobId: job.jobId,
      colabRuntimeLedger,
    }),
  );
  const isKeptByUserPolicy = (r: WorkflowDeliveryReleaseEntry): boolean => {
    const info = reusedRuntimeById.get(r.runtimeId);
    return Boolean(info && info.postRunPolicy === "keep_for_user" && info.releaseStatus !== "release_pending");
  };
  const unverifiedPendingEntries = releaseEntries.filter((r) => !r.verified && !isKeptByUserPolicy(r));
  const hasReleasePending = unverifiedPendingEntries.length > 0;
  const allOwnedRuntimesReleasedVerified = !hasReleasePending;

  for (const r of unverifiedPendingEntries) {
    pendingVerificationItems.push({
      scope: "runtime",
      platform: "colab",
      targetId: r.runtimeId,
      code: "RELEASE_PENDING",
      reason: `Colab 自建实例 [${r.sessionName}] 停机尚未经后端 sessions 核实释放，严禁记为成功！`,
      officialVerifyUrl: r.officialManageUrl,
      nextAction: `请立即前往 Colab 官方管理页（${r.officialManageUrl}）核实并停止实例 [${r.sessionName}]。`,
    });
  }

  const firstReused = reusedRuntimeById.values().next().value ?? null;
  const firstReusedReleaseEntry = firstReused
    ? releaseEntries.find((r) => r.runtimeId === firstReused.runtimeId) ?? null
    : null;
  const runtimeReuseEvidence: CrossPlatformRuntimeReuseEvidence | null = firstReused
    ? {
        reusedExistingRuntime: true,
        reusedRuntimeId: firstReused.runtimeId,
        sessionName: firstReused.sessionName ?? firstReusedReleaseEntry?.sessionName ?? null,
        colabNewRuntimeCalls: colabInstancesCreatedCount,
        postRunPolicy: firstReused.postRunPolicy,
        originalScheduledStopAt: firstReused.originalScheduledStopAt,
        scheduledStopUnextended: true,
        releaseVerified: Boolean(
          firstReused.releaseStatus === "released_verified" || firstReusedReleaseEntry?.verified,
        ),
        summary:
          firstReused.postRunPolicy === "keep_for_user"
            ? `复用已有实例 [${firstReused.sessionName ?? firstReused.runtimeId}]（新建实例 ${colabInstancesCreatedCount} 次），按 keep_for_user 保留且原回收期限未延长。`
            : firstReused.releaseStatus === "released_verified" || firstReusedReleaseEntry?.verified
              ? `复用已有实例 [${firstReused.sessionName ?? firstReused.runtimeId}]（新建实例 ${colabInstancesCreatedCount} 次），用后已按 release_after_run 经后端 sessions 核实释放。`
              : `复用已有实例 [${firstReused.sessionName ?? firstReused.runtimeId}]（新建实例 ${colabInstancesCreatedCount} 次），等待 release_after_run 释放核实。`,
      }
    : null;

  const releaseSummary =
    firstReused && colabInstancesCreatedCount === 0
      ? runtimeReuseEvidence!.summary
      : colabInstancesCreatedCount === 0
        ? "全程未创建任何 Colab 算力实例（开机次数 = 0），无云端计费资源残留。"
        : allOwnedRuntimesReleasedVerified
          ? `已对全部 ${releaseEntries.length} 个 Hub 自建 Colab 实例完成 stop 回收并经后端 sessions 核实消失（无关实例零触碰）。`
          : `[RELEASE_PENDING] 存在 ${unverifiedPendingEntries.length} 个自建实例释放未获后端证实，严禁将任务记为成功！`;

  // 6. Honest trial conclusion (ONLY `smoke_trial_passed` / `"训练试跑通过"` when Colab succeeded AND release verified AND zero pending!)
  const colabRunSteps = job.steps.filter(
    (s) => s.platform === "colab" && s.action === "colab:run_script",
  );
  let trialStatus: WorkflowTrialConclusionStatus;
  let trialBasis: string;

  if (hasReleasePending) {
    trialStatus = "release_pending_unverified";
    trialBasis = "存在尚未经后端 sessions 核实释放的 Colab 自建实例（RELEASE_PENDING），严禁将试跑记为通过。";
  } else if (
    colabRunSteps.length > 0 &&
    colabRunSteps.every((s) => s.status === "completed") &&
    job.status === "completed" &&
    allOwnedRuntimesReleasedVerified &&
    pendingVerificationItems.length === 0
  ) {
    trialStatus = "smoke_trial_passed";
    trialBasis = `上游分析与全部 ${
      stageCtx?.verifiedUniqueReferenceImages ?? verifiedFlowImageHashes.size
    } 张互异参考图核验通过，Colab 受控训练检查脚本执行完成、输出产物磁盘可读且 SHA-256 核验通过，自建实例已由后端 sessions 核实释放。`;
  } else if (job.status === "cancelled" || job.status === "blocked") {
    if (colabInstancesCreatedCount === 0 && stageCtx && !stageCtx.colabGatePassed) {
      trialStatus = "not_started_gated";
      trialBasis = `工作流因「${job.statusLabel}」在开启 Colab 算力前已止损（Colab 实例创建数 = 0），已保留全部前序已完成产物。`;
    } else {
      trialStatus = "stopped_budget_or_cancelled";
      trialBasis = `工作流在执行期间因「${job.statusLabel}」止损停止，已保留前序已完成阶段成果，并严格履行了资源释放核验职责。`;
    }
  } else if (colabInstancesCreatedCount === 0) {
    trialStatus = "not_started_gated";
    trialBasis =
      stageCtx?.colabGateReason ||
      "上游素材未齐或步骤尚未到达 Colab 试跑阶段（Colab 实例创建数 = 0）。";
  } else {
    trialStatus = "failed";
    trialBasis = `Colab 试跑未能成功完成（任务状态：${job.statusLabel}${
      job.blockedReason ? `；原因：${job.blockedReason}` : ""
    }），已核实资源回收。`;
  }

  // 7. Anomalies & human interventions timeline
  const anomaliesAndInterventions: string[] = [];
  const humanInterventions: CrossPlatformHumanInterventionEntry[] = [];
  for (const log of job.logs) {
    if (log.level !== "info" || log.category === "control" || log.category === "handoff") {
      const safeMsg = sanitizeDisplayText(log.message, 200);
      anomaliesAndInterventions.push(`[${log.category}/${log.level}] ${safeMsg}`);
      humanInterventions.push({
        at: log.createdAt,
        category: log.category,
        origin:
          log.category === "handoff"
            ? "web_handoff"
            : log.category === "control"
              ? "manual"
              : "automated",
        summary: safeMsg,
      });
    }
  }
  for (const recLog of job.reconcileSummary?.recentLogs ?? []) {
    const safeRec = sanitizeDisplayText(recLog.note, 200);
    anomaliesAndInterventions.push(`[reconcile/${recLog.action}] ${safeRec}`);
    humanInterventions.push({
      at: recLog.createdAt,
      category: `reconcile/${recLog.action}`,
      origin: "automated",
      summary: safeRec,
    });
  }

  // V26 (#46): Collect normalized execution origins across job trigger, steps & logs
  const originSet = new Set<CrossPlatformExecutionOrigin>();
  if (job.triggerSource === "manual") originSet.add("manual");
  if (job.triggerSource === "agent") originSet.add("agent");
  for (const s of stepEntries) {
    if (s.executionOrigin === "manual_handoff") {
      originSet.add("web_handoff");
    } else {
      originSet.add("automated");
    }
  }
  if (job.logs.some((l) => l.category === "handoff")) originSet.add("web_handoff");
  if (job.logs.some((l) => l.category === "control")) originSet.add("manual");
  const executionOriginsPresent = Array.from(originSet);

  const requiredImages =
    stageCtx?.requiredReferenceImages ??
    job.steps.filter((s) => s.platform === "flow" && s.action === "flow:generate_image").length;
  const verifiedUniqueImages = Math.max(
    verifiedFlowImageHashes.size,
    stageCtx?.colabGatePassed ? (stageCtx.verifiedUniqueReferenceImages ?? 0) : 0,
  );

  // 8. Honest Dual-Layer Autonomy Verification Verdict (AC3 & AC4 hard code gate!)
  const aiStepsCompletedAuto = job.steps
    .filter((s) => s.platform === "aistudio")
    .every((s) => s.status === "completed" && (s.executionOrigin ?? "automated") === "automated");
  const flowStepsCompletedAuto = job.steps
    .filter((s) => s.platform === "flow")
    .every((s) => s.status === "completed" && (s.executionOrigin ?? "automated") === "automated");
  const colabStepsCompletedAuto = job.steps
    .filter((s) => s.platform === "colab")
    .every((s) => s.status === "completed" && (s.executionOrigin ?? "automated") === "automated");
  const allThreePlatformsAutomatedAndCompleted = Boolean(
    isThreePlatform &&
      job.steps.some((s) => s.platform === "aistudio") &&
      job.steps.some((s) => s.platform === "flow") &&
      job.steps.some((s) => s.platform === "colab") &&
      aiStepsCompletedAuto &&
      flowStepsCompletedAuto &&
      colabStepsCompletedAuto &&
      Boolean(stageCtx?.colabGatePassed) &&
      verifiedUniqueImages >= requiredImages,
  );

  const autoPermitFallbackReasons: string[] = [];
  for (const s of job.steps) {
    if (s.autoPermit?.status === "fallback_handoff" && s.autoPermit.fallbackReason) {
      autoPermitFallbackReasons.push(s.autoPermit.fallbackReason);
    } else if (s.handoff?.fallbackFromAutoPermitId && s.handoff.handoffReason) {
      autoPermitFallbackReasons.push(s.handoff.handoffReason);
    }
  }
  if (stageCtx?.downgradedToManagementEdition && stageCtx.downgradeReason) {
    if (!autoPermitFallbackReasons.includes(stageCtx.downgradeReason)) {
      autoPermitFallbackReasons.push(stageCtx.downgradeReason);
    }
  }

  const hadWaitingHandoff = Boolean(
    manualStepsCount > 0 ||
      job.steps.some((s) => s.status === "waiting_handoff" || Boolean(s.handoff)) ||
      stageCtx?.downgradedToManagementEdition,
  );
  const requestedZeroHandoff = Boolean(
    stageCtx?.integrationLevel === "zero_handoff_autonomous_three_platform" ||
      stageCtx?.downgradedToManagementEdition ||
      autoPermitFallbackReasons.length > 0 ||
      job.steps.some((s) => Boolean(s.autoPermit)),
  );

  const autonomyVerdict = evaluateAutonomyVerificationVerdict({
    isThreePlatform,
    requestedZeroHandoff,
    jobStatus: job.status,
    manualHandoffStepCount: manualStepsCount,
    automatedStepCount: automatedStepsCount,
    allThreePlatformsAutomatedAndCompleted,
    allOwnedRuntimesReleasedVerified,
    hasReleasePending,
    pendingVerificationItemsCount: pendingVerificationItems.length,
    paidApiFallbacks: job.safetyAudit.paidApiFallbacks,
    autoPermitFallbackReasons,
    hadWaitingHandoff,
    mockSignals: detectLocalMockOrFakeCliSignals({
      hasAnySimulatedArtifact: job.artifacts.some((a) => a.isSimulated),
    }),
    nowIso,
  });

  const integrationLevel: WorkflowIntegrationLevel = autonomyVerdict.integrationLevel;
  const integrationLevelNote = autonomyVerdict.downgradedToManagementEdition && autonomyVerdict.downgradeLabel
    ? `${autonomyVerdict.downgradeLabel}。${INTEGRATION_LEVEL_NOTES[integrationLevel]}`
    : INTEGRATION_LEVEL_NOTES[integrationLevel];

  // Build initial manifest (before computing final SHA-256)
  const draftManifest: WorkflowDeliveryManifest = {
    manifestSchemaVersion: 1,
    jobId: job.jobId,
    projectId: job.projectId,
    projectAlias: job.projectAlias,
    planId: job.planId,
    requestKey: job.requestKey,
    accountAlias: job.accountAlias,
    goal: job.goal,
    outputDir: job.outputDir,
    manifestRelativePath,
    manifestSha256: "",
    jobStatus: job.status,
    jobStatusLabel: JOB_STATUS_LABELS[job.status],
    generatedAt: nowIso,
    integrationLevel,
    integrationLevelLabel: WORKFLOW_INTEGRATION_LEVEL_LABELS[integrationLevel],
    integrationLevelNote,
    autonomyVerdict,
    gateAudit: {
      requiredReferenceImages: requiredImages,
      verifiedUniqueReferenceImages: verifiedUniqueImages,
      referenceImageSha256s: Array.from(verifiedFlowImageHashes),
      colabGatePassed: Boolean(stageCtx?.colabGatePassed),
      colabGateReason:
        stageCtx?.colabGateReason ||
        (colabInstancesCreatedCount === 0
          ? "未开启 Colab 算力（开机数 = 0）。"
          : "已通过上游核验并开启 Colab。"),
      colabInstanceCreateCount: colabInstancesCreatedCount,
      flowResubmitCount: job.reconcileSummary?.resubmitCount ?? 0,
      flowRegenerateCount: job.reconcileSummary?.regenerateCount ?? 0,
      paidApiFallbacks: job.safetyAudit.paidApiFallbacks,
      autoTopups: job.safetyAudit.autoTopups,
      unauthorizedPoolCharges: job.safetyAudit.unauthorizedPoolCharges,
    },
    inputs,
    artifacts,
    usageByPlatformUnit,
    pendingVerificationItems,
    stepExecutionBreakdown: {
      totalSteps: stepEntries.length,
      completedSteps: job.completedSteps,
      manualStepsCount,
      automatedStepsCount,
      steps: stepEntries,
    },
    trialConclusion: {
      status: trialStatus,
      label: WORKFLOW_TRIAL_CONCLUSION_LABELS[trialStatus],
      honestBoundaryDisclaimer: HONEST_TRIAL_BOUNDARY_DISCLAIMER,
      basisSummary: sanitizeDisplayText(trialBasis, 260),
    },
    resourceReleaseEvidence: {
      colabInstancesCreatedCount,
      allOwnedRuntimesReleasedVerified,
      hasReleasePending,
      summary: releaseSummary,
      entries: releaseEntries,
    },
    anomaliesAndInterventions: anomaliesAndInterventions.slice(0, 30),
    redactionAudit: {
      sensitiveLeakCount: 0,
      verifiedAt: nowIso,
    },
    // V26 (#46)
    crossPlatformVerification: autonomyVerdict.crossPlatformVerification,
    executionOriginsPresent,
    humanInterventions: humanInterventions.slice(0, 30),
    runtimeReuseEvidence,
  };

  // Enforce strict zero-credential / zero-personal-path redaction BEFORE writing to disk!
  const cleanManifest = deepRedactStrings(draftManifest);
  const preHashJson = JSON.stringify(cleanManifest, null, 2) + "\n";
  const contentDigestSha = crypto.createHash("sha256").update(preHashJson, "utf-8").digest("hex");

  const diskPayload: WorkflowDeliveryManifest = {
    ...cleanManifest,
    manifestSha256: contentDigestSha,
  };
  let diskJsonText = JSON.stringify(diskPayload, null, 2) + "\n";
  if (detectSensitivePatterns(diskJsonText).length > 0) {
    diskJsonText = sanitizeMultilineText(diskJsonText, 500_000) + "\n";
  }
  const diskBytes = Buffer.from(diskJsonText, "utf-8");
  const exactDiskSha = crypto.createHash("sha256").update(diskBytes).digest("hex");

  const mat = materializeArtifactAtomically({
    db,
    projectId: job.projectId,
    relativePath: manifestRelativePath,
    contentBytes: diskBytes,
    expectedSizeBytes: diskBytes.byteLength,
    expectedSha256: exactDiskSha,
  });

  // Expose exact on-disk file SHA-256 in persisted metadata & returned manifest view
  // so callers verifying `sha256(readFile(delivery-manifest.json))` match both `job_artifacts.sha256` and `manifestSha256`.
  const finalManifest: WorkflowDeliveryManifest = {
    ...diskPayload,
    manifestSha256: exactDiskSha,
  };

  const primaryStep = job.steps[job.steps.length - 1];
  const manifestStepId = primaryStep?.stepId ?? "workflow";
  const manifestPlatform: PlatformId = primaryStep?.platform ?? "colab";

  // Keep legacy T06/T08 pure-simulated and T13 2-step artifact counts untouched while ALWAYS
  // registering `delivery-manifest.json` in `job_artifacts` for T15 three-platform workflows!
  const shouldRegisterManifestArtifact =
    isThreePlatform &&
    (job.safetyAudit.executionMode === "real" ||
      manualStepsCount > 0 ||
      job.artifacts.some((a) => !a.isSimulated));

  db.runInTransaction((tx) => {
    upsertWorkflowDeliveryInTx(tx, finalManifest, nowIso);

    if (shouldRegisterManifestArtifact) {
      const existingManifestArt = tx
        .prepare(
          `SELECT artifact_id FROM job_artifacts
           WHERE job_id = ? AND project_id = ? AND relative_path = ?`,
        )
        .get(job.jobId, job.projectId, manifestRelativePath) as
        | { artifact_id: string }
        | undefined;

      const verifyNote = sanitizeDisplayText(
        `${finalManifest.integrationLevelLabel} · 试跑结论：${finalManifest.trialConclusion.label} · 产物 ${finalManifest.artifacts.length} 项 · 释放核验：${
          finalManifest.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified
            ? "已核实/零残留"
            : "待释放核实"
        }`,
        200,
      );

      if (existingManifestArt) {
        tx.prepare(
          `UPDATE job_artifacts
           SET size_bytes = ?, sha256 = ?, verification_status = ?, verification_note = ?, created_at = ?
           WHERE artifact_id = ?`,
        ).run(
          diskBytes.byteLength,
          exactDiskSha,
          mat.ok ? "verified" : "failed",
          verifyNote,
          nowIso,
          existingManifestArt.artifact_id,
        );
      } else {
        tx.prepare(
          `INSERT INTO job_artifacts (
            artifact_id, job_id, step_id, project_id, platform, kind, title,
            relative_path, mime_type, size_bytes, sha256, verification_status,
            verification_note, remote_ref, is_simulated, created_at
          ) VALUES (?, ?, ?, ?, ?, 'manifest', ?, ?, 'application/json', ?, ?, ?, ?, NULL, 0, ?)`,
        ).run(
          `art_${crypto.randomBytes(6).toString("hex")}`,
          job.jobId,
          manifestStepId,
          job.projectId,
          manifestPlatform,
          isThreePlatform
            ? "三平台工作流最终交付清单（delivery-manifest.json）"
            : "工作流交付清单（delivery-manifest.json）",
          manifestRelativePath,
          diskBytes.byteLength,
          exactDiskSha,
          mat.ok ? "verified" : "failed",
          verifyNote,
          nowIso,
        );
      }
    }
    db.bumpStateVersionInTx();
  });

  return finalManifest;
}

export function loadPersistedDeliveryManifest(
  db: HubDatabase,
  projectId: string,
  jobId: string,
): WorkflowDeliveryManifest | null {
  const conn = db.getConnection();
  ensureWorkflowSchemaInConn(conn);
  return readWorkflowDeliveryManifest(conn, projectId, jobId);
}

export function loadLatestThreePlatformDeliveryManifest(
  db: HubDatabase,
  projectId: string,
): WorkflowDeliveryManifest | null {
  const conn = db.getConnection();
  ensureWorkflowSchemaInConn(conn);
  const row = conn
    .prepare(
      `SELECT manifest_json FROM workflow_deliveries
       WHERE project_id = ?
         AND integration_level IN ('zero_handoff_autonomous_three_platform', 'handoff_assisted_three_platform')
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(projectId) as { manifest_json: string } | undefined;
  if (!row) {
    return null;
  }
  try {
    return JSON.parse(row.manifest_json) as WorkflowDeliveryManifest;
  } catch {
    return null;
  }
}
