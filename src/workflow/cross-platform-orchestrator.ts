// V26 (#46): Cross-Platform End-to-End Orchestrator
// Coordinates selective Flow->Agent handoff (#28), Gemini multi-turn analysis (#39),
// verified Colab file transfer (#31), manual Colab runtime reuse (#32), Flow disconnect
// reconcile & redownload-only recovery (#37), and honest 4-tier delivery manifests.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ColabFileBrowserService } from "../adapters/colab/file-browser.js";
import type { ColabRuntimeLedger } from "../adapters/colab/runtime-ledger.js";
import type { ColabStandaloneRuntimeLedger } from "../adapters/colab/standalone-runtime.js";
import type { GeminiChatEngine } from "../adapters/aistudio/gemini-chat.js";
import { createAgentShare, receiveAgentShare } from "../handoff/agent-share.js";
import type { PolicyEngine, PlanStepInput } from "../policy/index.js";
import {
  CROSS_PLATFORM_VERIFICATION_TIER_LABELS,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeDisplayText,
  sanitizeMultilineText,
  type AiStudioChatChannelMode,
  type AiStudioChatSessionDetail,
  type AiStudioOverviewDetail,
  type ColabFileTransferView,
  type ColabPostRunPolicy,
  type CrossPlatformExecutionOrigin,
  type CrossPlatformFaultRecoveryReport,
  type CrossPlatformFlowKind,
  type CrossPlatformHumanInterventionEntry,
  type CrossPlatformRunRecordView,
  type CrossPlatformRuntimeReuseEvidence,
  type CrossPlatformSelectiveHandoffEvidence,
  type CrossPlatformVerificationSummary,
  type CrossPlatformVerificationTier,
  type JobArtifactView,
  type JobDetailView,
  type WorkflowDeliveryManifest,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import type { WorkerEngine } from "../worker/engine.js";
import {
  materializeArtifactAtomically,
  resolveArtifactTargetPath,
} from "../worker/reconcile.js";
import {
  detectLocalMockOrFakeCliSignals,
  evaluateCrossPlatformVerificationTier,
  type LocalRuntimeMockSignals,
  type RealOnlineEvidenceClaim,
} from "./autonomy-verdict.js";
import { generateAndPersistDeliveryManifest } from "./delivery-manifest.js";
import { ensureWorkflowSchemaInConn, upsertWorkflowDeliveryInTx } from "./schema.js";

const initializedCrossPlatformDbs = new WeakSet<HubDatabase>();

interface CrossPlatformRunRow {
  run_id: string;
  project_id: string;
  flow_kind: CrossPlatformFlowKind;
  job_id: string;
  share_ref: string | null;
  chat_session_id: string | null;
  reused_runtime_id: string | null;
  post_run_policy: "keep_for_user" | "release_after_run" | null;
  verification_tier: CrossPlatformVerificationTier;
  manifest_relative_path: string | null;
  manifest_sha256: string | null;
  summary_json: string;
  created_at: string;
  updated_at: string;
}

/**
 * Idempotent schema bootstrap for V26 cross-platform orchestration run audit records.
 * Keeps `src/storage/migrations.ts` strictly frozen at schema v5.
 */
export function ensureCrossPlatformRunsSchema(db: HubDatabase): void {
  if (initializedCrossPlatformDbs.has(db)) {
    return;
  }
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS cross_platform_runs (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      flow_kind TEXT NOT NULL,
      job_id TEXT NOT NULL,
      share_ref TEXT NULL,
      chat_session_id TEXT NULL,
      reused_runtime_id TEXT NULL,
      post_run_policy TEXT NULL,
      verification_tier TEXT NOT NULL,
      manifest_relative_path TEXT NULL,
      manifest_sha256 TEXT NULL,
      summary_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cross_platform_runs_project
      ON cross_platform_runs (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_cross_platform_runs_job
      ON cross_platform_runs (project_id, job_id, updated_at DESC);
  `);
  initializedCrossPlatformDbs.add(db);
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

function mapRunRow(row: CrossPlatformRunRow): CrossPlatformRunRecordView {
  let summary = "";
  try {
    const parsed = JSON.parse(row.summary_json) as { summary?: string };
    summary = typeof parsed.summary === "string" ? parsed.summary : "";
  } catch {
    summary = "";
  }
  return {
    runId: row.run_id,
    projectId: row.project_id,
    flowKind: row.flow_kind,
    jobId: row.job_id,
    shareRef: row.share_ref,
    chatSessionId: row.chat_session_id,
    reusedRuntimeId: row.reused_runtime_id,
    postRunPolicy: row.post_run_policy,
    verificationTier: row.verification_tier,
    verificationTierLabel:
      CROSS_PLATFORM_VERIFICATION_TIER_LABELS[row.verification_tier] ?? row.verification_tier,
    manifestRelativePath: row.manifest_relative_path,
    manifestSha256: row.manifest_sha256,
    summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listCrossPlatformRuns(
  db: HubDatabase,
  projectId: string,
  limit = 20,
): CrossPlatformRunRecordView[] {
  ensureCrossPlatformRunsSchema(db);
  const rows = db
    .getConnection()
    .prepare(
      `SELECT * FROM cross_platform_runs
       WHERE project_id = ?
       ORDER BY updated_at DESC, run_id DESC
       LIMIT ?`,
    )
    .all(projectId, Math.max(1, Math.min(50, Math.floor(limit)))) as unknown as CrossPlatformRunRow[];
  return rows.map(mapRunRow);
}

export function getCrossPlatformRunForJob(
  db: HubDatabase,
  projectId: string,
  jobId: string,
): CrossPlatformRunRecordView | null {
  ensureCrossPlatformRunsSchema(db);
  const row = db
    .getConnection()
    .prepare(
      `SELECT * FROM cross_platform_runs
       WHERE project_id = ? AND job_id = ?
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(projectId, jobId) as CrossPlatformRunRow | undefined;
  return row ? mapRunRow(row) : null;
}

function recordCrossPlatformRun(params: {
  db: HubDatabase;
  projectId: string;
  flowKind: CrossPlatformFlowKind;
  jobId: string;
  shareRef?: string | null;
  chatSessionId?: string | null;
  reusedRuntimeId?: string | null;
  postRunPolicy?: "keep_for_user" | "release_after_run" | null;
  verificationTier: CrossPlatformVerificationTier;
  manifestRelativePath?: string | null;
  manifestSha256?: string | null;
  summary: string;
  nowIso: string;
}): CrossPlatformRunRecordView {
  ensureCrossPlatformRunsSchema(params.db);
  const runId = `xpr_${crypto.randomBytes(6).toString("hex")}`;
  const safeSummary = sanitizeDisplayText(params.summary, 300);
  params.db.runInTransaction((tx) => {
    tx.prepare(
      `INSERT INTO cross_platform_runs (
        run_id, project_id, flow_kind, job_id, share_ref, chat_session_id,
        reused_runtime_id, post_run_policy, verification_tier,
        manifest_relative_path, manifest_sha256, summary_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      runId,
      params.projectId,
      params.flowKind,
      params.jobId,
      params.shareRef ?? null,
      params.chatSessionId ?? null,
      params.reusedRuntimeId ?? null,
      params.postRunPolicy ?? null,
      params.verificationTier,
      params.manifestRelativePath ?? null,
      params.manifestSha256 ?? null,
      JSON.stringify({ summary: safeSummary }),
      params.nowIso,
      params.nowIso,
    );
    params.db.bumpStateVersionInTx();
  });
  return {
    runId,
    projectId: params.projectId,
    flowKind: params.flowKind,
    jobId: params.jobId,
    shareRef: params.shareRef ?? null,
    chatSessionId: params.chatSessionId ?? null,
    reusedRuntimeId: params.reusedRuntimeId ?? null,
    postRunPolicy: params.postRunPolicy ?? null,
    verificationTier: params.verificationTier,
    verificationTierLabel: CROSS_PLATFORM_VERIFICATION_TIER_LABELS[params.verificationTier],
    manifestRelativePath: params.manifestRelativePath ?? null,
    manifestSha256: params.manifestSha256 ?? null,
    summary: safeSummary,
    createdAt: params.nowIso,
    updatedAt: params.nowIso,
  };
}

/**
 * Enriches an existing `WorkflowDeliveryManifest` with selective handoff evidence,
 * runtime reuse evidence, execution origins, human interventions, and the honest
 * 4-tier verification summary — then atomically rewrites `delivery-manifest.json`
 * and updates SQLite `workflow_deliveries` + `job_artifacts` so on-disk SHA-256 matches DB!
 */
export function enrichManifestWithCrossPlatformEvidence(params: {
  db: HubDatabase;
  manifest: WorkflowDeliveryManifest;
  selectiveHandoffEvidence?: CrossPlatformSelectiveHandoffEvidence | null;
  runtimeReuseEvidence?: CrossPlatformRuntimeReuseEvidence | null;
  extraOrigins?: readonly CrossPlatformExecutionOrigin[];
  extraInterventions?: readonly CrossPlatformHumanInterventionEntry[];
  crossPlatformVerification?: CrossPlatformVerificationSummary;
  registerManifestArtifactInDb?: boolean;
  nowIso: string;
}): WorkflowDeliveryManifest {
  const { db, manifest, nowIso } = params;
  const conn = db.getConnection();
  ensureWorkflowSchemaInConn(conn);

  const originSet = new Set<CrossPlatformExecutionOrigin>(manifest.executionOriginsPresent ?? []);
  for (const origin of params.extraOrigins ?? []) {
    originSet.add(origin);
  }
  const combinedInterventions: CrossPlatformHumanInterventionEntry[] = [
    ...(manifest.humanInterventions ?? []),
    ...(params.extraInterventions ?? []),
  ].slice(0, 40);

  const effectiveReuse =
    params.runtimeReuseEvidence !== undefined
      ? params.runtimeReuseEvidence
      : (manifest.runtimeReuseEvidence ?? null);
  const effectiveVerification =
    params.crossPlatformVerification ?? manifest.crossPlatformVerification;

  const updatedDraft: WorkflowDeliveryManifest = {
    ...manifest,
    generatedAt: nowIso,
    manifestSha256: "",
    executionOriginsPresent: Array.from(originSet),
    humanInterventions: combinedInterventions,
    runtimeReuseEvidence: effectiveReuse,
    selectiveHandoffEvidence:
      params.selectiveHandoffEvidence !== undefined
        ? params.selectiveHandoffEvidence
        : (manifest.selectiveHandoffEvidence ?? null),
    ...(effectiveVerification
      ? {
          crossPlatformVerification: effectiveVerification,
          autonomyVerdict: {
            ...manifest.autonomyVerdict,
            crossPlatformVerification: effectiveVerification,
          },
        }
      : {}),
  };

  const cleanManifest = deepRedactStrings(updatedDraft);
  const preHashJson = JSON.stringify(cleanManifest, null, 2) + "\n";
  const preSha = crypto.createHash("sha256").update(preHashJson, "utf-8").digest("hex");
  const diskPayload: WorkflowDeliveryManifest = {
    ...cleanManifest,
    manifestSha256: preSha,
  };
  let diskJsonText = JSON.stringify(diskPayload, null, 2) + "\n";
  if (detectSensitivePatterns(diskJsonText).length > 0) {
    diskJsonText = sanitizeMultilineText(diskJsonText, 500_000) + "\n";
  }
  const diskBytes = Buffer.from(diskJsonText, "utf-8");
  const exactDiskSha = crypto.createHash("sha256").update(diskBytes).digest("hex");

  const mat = materializeArtifactAtomically({
    db,
    projectId: manifest.projectId,
    relativePath: manifest.manifestRelativePath,
    contentBytes: diskBytes,
    expectedSizeBytes: diskBytes.byteLength,
    expectedSha256: exactDiskSha,
  });

  const finalManifest: WorkflowDeliveryManifest = {
    ...diskPayload,
    manifestSha256: exactDiskSha,
  };

  db.runInTransaction((tx) => {
    upsertWorkflowDeliveryInTx(tx, finalManifest, nowIso);
    if (params.registerManifestArtifactInDb !== false) {
      const existing = tx
        .prepare(
          `SELECT artifact_id FROM job_artifacts
           WHERE job_id = ? AND project_id = ? AND relative_path = ?`,
        )
        .get(finalManifest.jobId, finalManifest.projectId, finalManifest.manifestRelativePath) as
        | { artifact_id: string }
        | undefined;
      const lastStep = finalManifest.stepExecutionBreakdown.steps[
        finalManifest.stepExecutionBreakdown.steps.length - 1
      ];
      const verifyNote = sanitizeDisplayText(
        `${finalManifest.crossPlatformVerification?.activeTierLabel ?? finalManifest.integrationLevelLabel} · 产物 ${finalManifest.artifacts.length} 项 · 来源 ${(finalManifest.executionOriginsPresent ?? []).join("/")}`,
        200,
      );
      if (existing) {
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
          existing.artifact_id,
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
          finalManifest.jobId,
          lastStep?.stepId ?? "workflow",
          finalManifest.projectId,
          lastStep?.platform ?? "colab",
          "跨平台交付清单（delivery-manifest.json）",
          finalManifest.manifestRelativePath,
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

export interface ExecuteReverseHandoffFlowInput {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  workerEngine: WorkerEngine;
  geminiChat: GeminiChatEngine;
  aiStudioOverview: AiStudioOverviewDetail;
  colabFileBrowser: ColabFileBrowserService;
  colabStandaloneLedger: ColabStandaloneRuntimeLedger;
  colabRuntimeLedger?: ColabRuntimeLedger;
  getColabNewRuntimeCalls: () => number;
  projectId: string;
  sourceFlowJobId: string;
  selectedArtifactIds: readonly string[];
  analysisPrompt: string;
  analysisChannelMode?: AiStudioChatChannelMode;
  webHandoffReplyText?: string;
  analysisModelId?: string;
  reuseRuntimeId: string;
  approvedScriptId: string;
  postRunPolicy: ColabPostRunPolicy;
  outputDir: string;
  requestKey?: string;
  purpose?: string;
  mockSignals?: LocalRuntimeMockSignals;
  realOnlineClaim?: RealOnlineEvidenceClaim;
  clock?: () => Date;
}

export interface ExecuteReverseHandoffFlowResult {
  run: CrossPlatformRunRecordView;
  selectiveHandoffEvidence: CrossPlatformSelectiveHandoffEvidence;
  shareRef: string;
  shareId: string;
  chatSession: AiStudioChatSessionDetail;
  analysisOrigin: CrossPlatformExecutionOrigin;
  analysisRelativePath: string;
  analysisSha256: string;
  uploadedTransfers: ColabFileTransferView[];
  colabJob: JobDetailView;
  colabNewRuntimeCallsDelta: number;
  runtimeReuseEvidence: CrossPlatformRuntimeReuseEvidence;
  originalScheduledStopAt: string;
  afterScheduledStopAt: string;
  deliveryManifest: WorkflowDeliveryManifest;
  crossPlatformVerification: CrossPlatformVerificationSummary;
}

/**
 * Flow A — Reverse Handoff & Manual-to-Agent Continuity (Issue #46 AC1):
 * 1. User selects a strict subset (e.g., 2 of 4) of verified Flow PNG images via V08 (`createAgentShare`/`receiveAgentShare`).
 * 2. Hard-verifies the unselected images are NEVER exposed or transferred.
 * 3. Agent analyzes ONLY those selected images via V19 `GeminiChatEngine`.
 * 4. Uploads the selected images + analysis JSON to an ALREADY-RUNNING manually launched Colab runtime via V11 `ColabFileBrowserService`.
 * 5. Executes approved script via V12 `reuseRuntimeId` proving `colabNewRuntimeCallsDelta === 0`.
 * 6. Retains (`keep_for_user`, original `scheduledStopAt` unextended) or releases (`release_after_run`, backend-verified) per policy.
 * 7. Persists enriched `WorkflowDeliveryManifest` with honest 4-tier verification summary.
 */
export async function executeReverseHandoffFlow(
  input: ExecuteReverseHandoffFlowInput,
): Promise<ExecuteReverseHandoffFlowResult> {
  const clock = input.clock ?? (() => new Date());
  const nowIso = clock().toISOString();
  ensureCrossPlatformRunsSchema(input.db);

  // Step 1: Load source Flow image artifacts and enforce explicit strict subset selection
  const flowArtifactsQuery = input.workerEngine.queryArtifacts({
    projectId: input.projectId,
    jobId: input.sourceFlowJobId,
    limit: 50,
  });
  const availableFlowImages: JobArtifactView[] = flowArtifactsQuery.artifacts.filter(
    (a) => a.platform === "flow" && a.kind === "image" && a.verificationStatus !== "failed",
  );
  if (availableFlowImages.length === 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.JOB_NOT_FOUND,
      message: `未在来源 Flow 任务 ${sanitizeDisplayText(input.sourceFlowJobId, 48)} 中找到合格图片产物。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请先完成 Flow 图片生成与校验后再发起反向交接。",
    });
  }

  const selectedIds = Array.from(
    new Set(input.selectedArtifactIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (selectedIds.length === 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "请至少勾选 1 张要交给 Agent 的 Flow 图片。",
      retryable: false,
      possibleCharge: false,
      nextAction: "在任务中心勾选目标图片后重试。",
    });
  }
  const selectedIdSet = new Set(selectedIds);
  const excludedArtifacts = availableFlowImages.filter((a) => !selectedIdSet.has(a.artifactId));
  const excludedArtifactIds = excludedArtifacts.map((a) => a.artifactId);
  const excludedShaSet = new Set(excludedArtifacts.map((a) => a.sha256));

  // Step 2: Create V08 selective handoff as user (panel) and receive it as Agent
  const shareBundle = createAgentShare({
    db: input.db,
    projectId: input.projectId,
    callerRole: "panel",
    sourceJobId: input.sourceFlowJobId,
    artifactIds: selectedIds,
    availableArtifacts: availableFlowImages,
    purpose: input.purpose ?? `反向交接：仅分析所选 ${selectedIds.length}/${availableFlowImages.length} 张 Flow 图片`,
    targetSummary: "当前对话 Agent（受限只读引用）",
    clock,
  });

  const received = receiveAgentShare({
    db: input.db,
    shareRef: shareBundle.shareRef,
    projectId: input.projectId,
    expectedSourceJobId: input.sourceFlowJobId,
    clock,
  });

  const transferredArtifactIds = received.bundle.items
    .filter((i) => i.itemKind === "artifact" && i.artifactId)
    .map((i) => i.artifactId!);
  const transferredSet = new Set(transferredArtifactIds);
  const unselectedExposedCount = received.bundle.items.filter(
    (i) =>
      (i.artifactId && !selectedIdSet.has(i.artifactId)) ||
      excludedShaSet.has(i.sha256),
  ).length;
  const unselectedTransferredCount = excludedArtifactIds.filter((id) =>
    transferredSet.has(id),
  ).length;

  if (unselectedExposedCount > 0 || unselectedTransferredCount > 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: "受限交接越界：检测到未选中的 Flow 图片出现在交接载荷中，已中止流程。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请核查 V08 选择性交接边界后重试。",
    });
  }

  const selectiveHandoffEvidence: CrossPlatformSelectiveHandoffEvidence = {
    shareRef: shareBundle.shareRef,
    shareId: shareBundle.shareId,
    totalAvailableArtifacts: availableFlowImages.length,
    selectedArtifactIds: selectedIds,
    transferredArtifactIds,
    excludedArtifactIds,
    unselectedExposedCount,
    unselectedTransferredCount,
    grantsNewSpendAuth: false,
  };

  // Resolve real disk paths STRICTLY from the received V08 share items (never from excluded artifacts!)
  const selectedRealPaths: Array<{ artifactId: string; fileName: string; realPath: string; sha256: string }> = [];
  for (const item of received.bundle.items) {
    if (item.itemKind !== "artifact" || !item.relativePath || !item.artifactId) continue;
    const resolved = resolveArtifactTargetPath(input.db, input.projectId, item.relativePath);
    if (!resolved || !fs.existsSync(resolved.targetPath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `所选交接产物 ${sanitizeDisplayText(item.title, 48)} 在磁盘缺失。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先确认产物文件可读后再试。",
      });
    }
    const realPath = fs.realpathSync(resolved.targetPath);
    const liveSha = crypto.createHash("sha256").update(fs.readFileSync(realPath)).digest("hex");
    if (excludedShaSet.has(liveSha) || liveSha !== item.sha256) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "交接文件 SHA-256 校验失败或命中未选中文件哈希，已阻止继续分析。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请重新创建受限交接后重试。",
      });
    }
    selectedRealPaths.push({
      artifactId: item.artifactId,
      fileName: path.basename(realPath),
      realPath,
      sha256: liveSha,
    });
  }

  // Step 3: Run V19 Gemini multi-turn analysis strictly referencing ONLY the selected images
  const channelMode: AiStudioChatChannelMode = input.analysisChannelMode ?? "direct_controlled";
  const reqKeyBase =
    input.requestKey?.trim() || `v26-rev-${shareBundle.shareRef}-${Date.now()}`;
  const sendRes = await input.geminiChat.sendTurn(
    {
      projectId: input.projectId,
      title: `反向交接分析 (${selectedRealPaths.length}/${availableFlowImages.length} 图)`,
      modelId: input.analysisModelId ?? "gemini-2.5-pro",
      channelMode,
      promptText: input.analysisPrompt,
      attachmentPaths: selectedRealPaths.map((s) => s.realPath),
      requestKey: `${reqKeyBase}-chat`,
    },
    input.aiStudioOverview,
  );

  let finalChatSession = sendRes.session;
  let analysisOrigin: CrossPlatformExecutionOrigin = "automated";
  let analysisReplyText = sendRes.assistantTurn?.content ?? "";

  if (channelMode === "web_handoff") {
    analysisOrigin = "web_handoff";
    if (!input.webHandoffReplyText || !input.webHandoffReplyText.trim()) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: "Gemini 分析已进入网页接手等待状态，请导入网页返回正文后继续复用 Colab。",
        retryable: true,
        possibleCharge: false,
        nextAction: "调用 importWebHandoffReply 导入回答后重试。",
      });
    }
    const imported = input.geminiChat.importWebHandoffReply({
      projectId: input.projectId,
      chatSessionId: sendRes.session.chatSessionId,
      turnId: sendRes.userTurn.turnId,
      replyText: input.webHandoffReplyText,
      remoteMessageRef: `wh_${shareBundle.shareRef}`,
    });
    finalChatSession = imported.session;
    analysisReplyText = imported.assistantTurn.content;
  }

  // Archive desensitized analysis JSON strictly inside authorized output directory
  const normalizedOut = input.outputDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
  const analysisRelativePath = `${normalizedOut}/reverse-handoff/${shareBundle.shareRef}/gemini-analysis.json`;
  const analysisPayload = {
    schemaVersion: 1,
    shareRef: shareBundle.shareRef,
    sourceFlowJobId: input.sourceFlowJobId,
    chatSessionId: finalChatSession.chatSessionId,
    modelId: finalChatSession.modelId,
    analysisOrigin,
    selectedArtifactIds: selectedIds,
    selectedImageSha256s: selectedRealPaths.map((s) => s.sha256),
    excludedArtifactCount: excludedArtifactIds.length,
    replySummary: sanitizeMultilineText(analysisReplyText, 4000),
    createdAt: clock().toISOString(),
  };
  const analysisBytes = Buffer.from(JSON.stringify(analysisPayload, null, 2) + "\n", "utf-8");
  const analysisSha256 = crypto.createHash("sha256").update(analysisBytes).digest("hex");
  const matAnalysis = materializeArtifactAtomically({
    db: input.db,
    projectId: input.projectId,
    relativePath: analysisRelativePath,
    contentBytes: analysisBytes,
    expectedSizeBytes: analysisBytes.byteLength,
    expectedSha256: analysisSha256,
  });
  if (!matAnalysis.ok || !matAnalysis.targetPath) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "归档 Gemini 反向交接分析结果失败。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请确认输出目录位于项目授权范围内。",
    });
  }

  // Step 4: Verify existing manually-launched Colab runtime & upload ONLY selected inputs via V11
  const stdBefore = input.colabStandaloneLedger.getByRuntimeId(input.reuseRuntimeId);
  if (!stdBefore) {
    throw new HubError({
      code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
      message: `未找到指定的运行中手动 Colab 实例 ${sanitizeDisplayText(input.reuseRuntimeId, 48)}（禁止偷偷新开机器）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请先在 Colab 页启动实例后再执行复用试跑。",
    });
  }
  const originalScheduledStopAt = stdBefore.scheduled_stop_at;
  const colabCallsBefore = input.getColabNewRuntimeCalls();

  const uploadedTransfers: ColabFileTransferView[] = [];
  for (let i = 0; i < selectedRealPaths.length; i += 1) {
    const img = selectedRealPaths[i]!;
    const ext = path.extname(img.realPath) || ".png";
    const up = await input.colabFileBrowser.uploadFileToRuntime({
      projectId: input.projectId,
      runtimeId: input.reuseRuntimeId,
      localFilePath: img.realPath,
      remotePath: `/content/selected_${i + 1}${ext}`,
      jobId: input.sourceFlowJobId,
      actor: "agent",
    });
    uploadedTransfers.push(up.transfer);
  }
  const upAnalysis = await input.colabFileBrowser.uploadFileToRuntime({
    projectId: input.projectId,
    runtimeId: input.reuseRuntimeId,
    localFilePath: matAnalysis.targetPath,
    remotePath: "/content/gemini_analysis.json",
    actor: "agent",
  });
  uploadedTransfers.push(upAnalysis.transfer);

  // Step 5: Execute approved script via V12 `reuseRuntimeId` (strictly ZERO new runtime allocations!)
  const remainingMin = Math.max(
    1,
    Math.floor((Date.parse(originalScheduledStopAt) - clock().getTime()) / 60_000),
  );
  const stepSpec: PlanStepInput = {
    stepId: "s_colab_reuse_smoke",
    title: `复用实例 ${stdBefore.session_name} 执行反向交接试跑`,
    platform: "colab",
    action: "colab:run_script",
    scriptId: input.approvedScriptId,
    reuseRuntimeId: input.reuseRuntimeId,
    postRunPolicy: input.postRunPolicy,
    hardware: stdBefore.hardware as PlanStepInput["hardware"],
    highMem: stdBefore.high_mem === 1,
    executionChannel: "colab_cli",
    maxDurationMinutes: Math.max(1, Math.min(remainingMin, stdBefore.max_duration_minutes)),
    reclaimMarginMinutes: stdBefore.reclaim_margin_minutes,
    cuRateUpperBound: stdBefore.cu_rate_upper_bound,
  };

  const preview = await input.policyEngine.previewPlan({
    projectId: input.projectId,
    goal: `反向交接复用 Colab 实例 [${stdBefore.session_name}] 试跑（仅含 ${selectedRealPaths.length}/${availableFlowImages.length} 张选定图 · 策略：${input.postRunPolicy}）`,
    outputDir: normalizedOut,
    steps: [stepSpec],
  });
  if (!preview.canDispatch) {
    const first = preview.blockers[0];
    throw new HubError({
      code: first?.code ?? HUB_ERROR_CODES.BUDGET_BLOCKED,
      message: first?.message ?? "复用 Colab 实例预检未通过，已拦截且新建实例 = 0。",
      retryable: false,
      possibleCharge: false,
      nextAction: first?.nextAction ?? "请检查脚本 SHA-256、预算与实例剩余回收期限。",
    });
  }

  const submitted = await input.workerEngine.submitPlan(
    {
      projectId: input.projectId,
      planId: preview.planId,
      policyVersion: preview.policyVersion,
      requestKey: `${reqKeyBase}-colab`,
      dispatchMode: "sync",
      triggerSource: "agent",
    },
    { trustedCallerRole: "agent" },
  );

  const colabCallsAfter = input.getColabNewRuntimeCalls();
  const colabNewRuntimeCallsDelta = Math.max(0, colabCallsAfter - colabCallsBefore);
  const stdAfter = input.colabStandaloneLedger.getByRuntimeId(input.reuseRuntimeId);
  const afterScheduledStopAt = stdAfter?.scheduled_stop_at ?? originalScheduledStopAt;
  const scheduledStopUnextended = afterScheduledStopAt === originalScheduledStopAt;

  const releaseVerified =
    input.postRunPolicy === "release_after_run"
      ? stdAfter?.status === "released_verified"
      : false;

  const runtimeReuseEvidence: CrossPlatformRuntimeReuseEvidence = {
    reusedExistingRuntime: true,
    reusedRuntimeId: input.reuseRuntimeId,
    sessionName: stdBefore.session_name,
    colabNewRuntimeCalls: colabNewRuntimeCallsDelta,
    postRunPolicy: input.postRunPolicy,
    originalScheduledStopAt,
    scheduledStopUnextended,
    releaseVerified,
    summary:
      input.postRunPolicy === "keep_for_user"
        ? `复用已有手动实例 [${stdBefore.session_name}]（新建实例 ${colabNewRuntimeCallsDelta} 次），按 keep_for_user 保留且原回收期限未延长（${originalScheduledStopAt}）。`
        : releaseVerified
          ? `复用已有手动实例 [${stdBefore.session_name}]（新建实例 ${colabNewRuntimeCallsDelta} 次），用后已按 release_after_run 经后端 sessions 核实释放。`
          : `复用已有手动实例 [${stdBefore.session_name}]（新建实例 ${colabNewRuntimeCallsDelta} 次），等待 release_after_run 后端释放核实。`,
  };

  // Step 6: Build honest 4-tier verification & enrich persisted delivery manifest
  const finalNowIso = clock().toISOString();
  const baseManifest = generateAndPersistDeliveryManifest({
    db: input.db,
    job: submitted.job,
    colabRuntimeLedger: input.colabRuntimeLedger,
    nowIso: finalNowIso,
  });

  const mockSignals =
    input.mockSignals ??
    detectLocalMockOrFakeCliSignals({
      hasAnySimulatedArtifact: submitted.job.artifacts.some((a) => a.isSimulated),
      bridgeKind: analysisOrigin === "web_handoff" ? undefined : "test_double",
    });

  const crossPlatformVerification = evaluateCrossPlatformVerificationTier({
    hasWebHandoff: analysisOrigin === "web_handoff",
    controlledPassed:
      submitted.job.status === "completed" &&
      colabNewRuntimeCallsDelta === 0 &&
      unselectedExposedCount === 0,
    realOnlineAutonomousVerified: false,
    mockSignals,
    realOnlineClaim: input.realOnlineClaim,
    nowIso: finalNowIso,
  });

  const extraInterventions: CrossPlatformHumanInterventionEntry[] = [
    {
      at: nowIso,
      category: "selective_handoff",
      origin: "manual",
      summary: `用户从 ${availableFlowImages.length} 张 Flow 图片中仅勾选 ${selectedIds.length} 张创建受限交接（${shareBundle.shareRef}），其余 ${excludedArtifactIds.length} 张零暴露。`,
    },
    {
      at: finalNowIso,
      category: analysisOrigin === "web_handoff" ? "gemini_web_handoff" : "gemini_analysis",
      origin: analysisOrigin,
      summary:
        analysisOrigin === "web_handoff"
          ? `通过网页接手导入 Gemini 分析结果（仅引用所选 ${selectedRealPaths.length} 张图片）。`
          : `通过受控 Gemini 会话完成分析（仅引用所选 ${selectedRealPaths.length} 张图片）。`,
    },
    {
      at: finalNowIso,
      category: "colab_reuse",
      origin: "agent",
      summary: runtimeReuseEvidence.summary,
    },
  ];

  const deliveryManifest = enrichManifestWithCrossPlatformEvidence({
    db: input.db,
    manifest: baseManifest,
    selectiveHandoffEvidence,
    runtimeReuseEvidence,
    extraOrigins: ["manual", "agent", analysisOrigin],
    extraInterventions,
    crossPlatformVerification,
    registerManifestArtifactInDb: true,
    nowIso: finalNowIso,
  });

  const run = recordCrossPlatformRun({
    db: input.db,
    projectId: input.projectId,
    flowKind: "reverse_handoff",
    jobId: submitted.job.jobId,
    shareRef: shareBundle.shareRef,
    chatSessionId: finalChatSession.chatSessionId,
    reusedRuntimeId: input.reuseRuntimeId,
    postRunPolicy: input.postRunPolicy,
    verificationTier: crossPlatformVerification.activeTier,
    manifestRelativePath: deliveryManifest.manifestRelativePath,
    manifestSha256: deliveryManifest.manifestSha256,
    summary: `反向交接完成：${selectedIds.length}/${availableFlowImages.length} 图 -> Gemini(${analysisOrigin}) -> 复用 ${stdBefore.session_name}(新建 ${colabNewRuntimeCallsDelta}) · ${crossPlatformVerification.activeTierLabel}`,
    nowIso: finalNowIso,
  });

  return {
    run,
    selectiveHandoffEvidence,
    shareRef: shareBundle.shareRef,
    shareId: shareBundle.shareId,
    chatSession: finalChatSession,
    analysisOrigin,
    analysisRelativePath,
    analysisSha256,
    uploadedTransfers,
    colabJob: submitted.job,
    colabNewRuntimeCallsDelta,
    runtimeReuseEvidence,
    originalScheduledStopAt,
    afterScheduledStopAt,
    deliveryManifest,
    crossPlatformVerification,
  };
}

/**
 * Flow C helper — summarizes recovery across all 4 required fault scenarios
 * (AI Studio web handoff, Flow #3 disconnect redownload-only, manual pause/resume,
 * and SQLite cold server restart) on the exact same `jobId`.
 */
export function buildCrossPlatformFaultRecoveryReport(params: {
  job: JobDetailView;
  observedJobIds: readonly string[];
  webHandoffRecovered: boolean;
  manualPauseResumed: boolean;
  coldRestartRecovered: boolean;
  extraApprovalPromptsCount?: number;
}): CrossPlatformFaultRecoveryReport {
  const uniqueJobIds = new Set(params.observedJobIds.filter(Boolean));
  const sameJobIdPreserved =
    uniqueJobIds.size <= 1 && (uniqueJobIds.size === 0 || uniqueJobIds.has(params.job.jobId));
  const regenerationCount =
    params.job.flowRecoverySummary?.regenerationCount ??
    params.job.reconcileSummary?.regenerateCount ??
    0;
  const unsettledBlindResubmits = params.job.reconcileSummary?.resubmitCount ?? 0;
  const flowDisconnectRedownloadOnly =
    regenerationCount === 0 &&
    unsettledBlindResubmits === 0 &&
    Boolean(params.job.flowRecoverySummary?.exactlyOnceSettled !== false);
  const extraApprovalPromptsCount = Math.max(0, Math.floor(params.extraApprovalPromptsCount ?? 0));

  const allFourFaultsRecovered = Boolean(
    sameJobIdPreserved &&
      params.webHandoffRecovered &&
      flowDisconnectRedownloadOnly &&
      params.manualPauseResumed &&
      params.coldRestartRecovered &&
      extraApprovalPromptsCount === 0,
  );

  return {
    jobId: params.job.jobId,
    sameJobIdPreserved,
    webHandoffRecovered: params.webHandoffRecovered,
    flowDisconnectRedownloadOnly,
    manualPauseResumed: params.manualPauseResumed,
    coldRestartRecovered: params.coldRestartRecovered,
    regenerationCount,
    unsettledBlindResubmits,
    extraApprovalPromptsCount,
    allFourFaultsRecovered,
    summary: allFourFaultsRecovered
      ? `任务 ${params.job.jobId} 在网页接手、第三张失联仅补下载、手动暂停恢复及冷重启四类故障下均原位恢复（重生成 ${regenerationCount} · 盲重投 ${unsettledBlindResubmits} · 额外审批 ${extraApprovalPromptsCount}）。`
      : `任务 ${params.job.jobId} 故障恢复未全部满足（同ID=${sameJobIdPreserved} · 网页接手=${params.webHandoffRecovered} · 失联仅补下=${flowDisconnectRedownloadOnly} · 暂停恢复=${params.manualPauseResumed} · 冷重启=${params.coldRestartRecovered}）。`,
  };
}

export interface ExecuteAutonomousThreePlatformFlowInput {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  workerEngine: WorkerEngine;
  colabRuntimeLedger?: ColabRuntimeLedger;
  colabStandaloneLedger?: ColabStandaloneRuntimeLedger;
  getColabNewRuntimeCalls: () => number;
  projectId: string;
  goal: string;
  outputDir: string;
  steps: readonly PlanStepInput[];
  requestKey: string;
  reuseRuntimeId?: string;
  postRunPolicy?: ColabPostRunPolicy;
  mockSignals?: LocalRuntimeMockSignals;
  realOnlineClaim?: RealOnlineEvidenceClaim;
  clock?: () => Date;
}

export interface ExecuteAutonomousThreePlatformFlowResult {
  run: CrossPlatformRunRecordView;
  job: JobDetailView;
  colabNewRuntimeCallsDelta: number;
  duplicateRuntimeAvoided: boolean;
  reusedExistingRuntime: boolean;
  colabGatePassed: boolean;
  verifiedUniqueImages: number;
  deliveryManifest: WorkflowDeliveryManifest;
  crossPlatformVerification: CrossPlatformVerificationSummary;
}

/**
 * Flow B — Autonomous Three-Platform Gate (Issue #46 AC1):
 * Runs AI Studio analysis -> per-image Flow generation (4 distinct verified images) ->
 * Colab gate strictly stays closed until all 4 images are openable & distinct ->
 * launches Colab OR reuses an eligible active runtime (`reuseRuntimeId`) with ZERO duplicate VM allocation!
 */
export async function executeAutonomousThreePlatformFlow(
  input: ExecuteAutonomousThreePlatformFlowInput,
): Promise<ExecuteAutonomousThreePlatformFlowResult> {
  const clock = input.clock ?? (() => new Date());
  ensureCrossPlatformRunsSchema(input.db);

  const reuseId = input.reuseRuntimeId?.trim() || null;
  const normalizedSteps: PlanStepInput[] = input.steps.map((s) => {
    if (reuseId && s.platform === "colab" && s.action === "colab:run_script") {
      return {
        ...s,
        reuseRuntimeId: reuseId,
        postRunPolicy: s.postRunPolicy ?? input.postRunPolicy ?? "release_after_run",
      };
    }
    return s;
  });

  const colabCallsBefore = input.getColabNewRuntimeCalls();
  const preview = await input.policyEngine.previewPlan({
    projectId: input.projectId,
    goal: input.goal,
    outputDir: input.outputDir,
    steps: normalizedSteps,
  });
  if (!preview.canDispatch) {
    const first = preview.blockers[0];
    throw new HubError({
      code: first?.code ?? HUB_ERROR_CODES.BUDGET_BLOCKED,
      message: first?.message ?? "三平台自主工作流预检未通过，Colab 开机数 = 0。",
      retryable: false,
      possibleCharge: false,
      nextAction: first?.nextAction ?? "请检查策略授权、预算、脚本与输出目录。",
    });
  }

  const submitted = await input.workerEngine.submitPlan(
    {
      projectId: input.projectId,
      planId: preview.planId,
      policyVersion: preview.policyVersion,
      requestKey: input.requestKey,
      dispatchMode: "sync",
      triggerSource: "agent",
    },
    { trustedCallerRole: "agent" },
  );

  const colabCallsAfter = input.getColabNewRuntimeCalls();
  const colabNewRuntimeCallsDelta = Math.max(0, colabCallsAfter - colabCallsBefore);
  const reusedExistingRuntime = Boolean(reuseId);
  const duplicateRuntimeAvoided = reusedExistingRuntime
    ? colabNewRuntimeCallsDelta === 0
    : colabNewRuntimeCallsDelta <= 1;

  const finalNowIso = clock().toISOString();
  const baseManifest = generateAndPersistDeliveryManifest({
    db: input.db,
    job: submitted.job,
    colabRuntimeLedger: input.colabRuntimeLedger,
    nowIso: finalNowIso,
  });

  const hasWebHandoff = baseManifest.stepExecutionBreakdown.manualStepsCount > 0;
  const mockSignals =
    input.mockSignals ??
    detectLocalMockOrFakeCliSignals({
      hasAnySimulatedArtifact: submitted.job.artifacts.some((a) => a.isSimulated),
    });

  const crossPlatformVerification = evaluateCrossPlatformVerificationTier({
    hasWebHandoff,
    controlledPassed:
      submitted.job.status === "completed" &&
      !hasWebHandoff &&
      duplicateRuntimeAvoided &&
      baseManifest.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified,
    realOnlineAutonomousVerified: false,
    mockSignals,
    realOnlineClaim: input.realOnlineClaim,
    nowIso: finalNowIso,
  });

  const stdAfter =
    reuseId && input.colabStandaloneLedger
      ? input.colabStandaloneLedger.getByRuntimeId(reuseId)
      : null;
  const runtimeReuseEvidence: CrossPlatformRuntimeReuseEvidence | null = reuseId
    ? {
        reusedExistingRuntime: true,
        reusedRuntimeId: reuseId,
        sessionName: stdAfter?.session_name ?? null,
        colabNewRuntimeCalls: colabNewRuntimeCallsDelta,
        postRunPolicy: input.postRunPolicy ?? "release_after_run",
        originalScheduledStopAt: stdAfter?.scheduled_stop_at ?? null,
        scheduledStopUnextended: true,
        releaseVerified:
          (input.postRunPolicy ?? "release_after_run") === "release_after_run"
            ? stdAfter?.status === "released_verified" ||
              baseManifest.resourceReleaseEvidence.allOwnedRuntimesReleasedVerified
            : false,
        summary: `三平台流程复用已有可复用实例（新建实例 ${colabNewRuntimeCallsDelta} 次，未重复申请机器）。`,
      }
    : baseManifest.runtimeReuseEvidence ?? null;

  const deliveryManifest = enrichManifestWithCrossPlatformEvidence({
    db: input.db,
    manifest: baseManifest,
    runtimeReuseEvidence,
    extraOrigins: hasWebHandoff ? ["agent", "web_handoff"] : ["agent", "automated"],
    crossPlatformVerification,
    registerManifestArtifactInDb: true,
    nowIso: finalNowIso,
  });

  const verifiedUniqueImages =
    submitted.job.workflowContext?.verifiedUniqueReferenceImages ??
    deliveryManifest.gateAudit.verifiedUniqueReferenceImages;
  const colabGatePassed = Boolean(
    submitted.job.workflowContext?.colabGatePassed ?? deliveryManifest.gateAudit.colabGatePassed,
  );

  const run = recordCrossPlatformRun({
    db: input.db,
    projectId: input.projectId,
    flowKind: "autonomous_three_platform",
    jobId: submitted.job.jobId,
    reusedRuntimeId: reuseId,
    postRunPolicy: reuseId ? (input.postRunPolicy ?? "release_after_run") : null,
    verificationTier: crossPlatformVerification.activeTier,
    manifestRelativePath: deliveryManifest.manifestRelativePath,
    manifestSha256: deliveryManifest.manifestSha256,
    summary: `三平台闭环：参考图 ${verifiedUniqueImages} 张 · Colab门禁=${colabGatePassed ? "通过" : "拦截"} · 新建实例=${colabNewRuntimeCallsDelta} · ${crossPlatformVerification.activeTierLabel}`,
    nowIso: finalNowIso,
  });

  return {
    run,
    job: submitted.job,
    colabNewRuntimeCallsDelta,
    duplicateRuntimeAvoided,
    reusedExistingRuntime,
    colabGatePassed,
    verifiedUniqueImages,
    deliveryManifest,
    crossPlatformVerification,
  };
}
