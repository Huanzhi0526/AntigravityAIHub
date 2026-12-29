import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  inspectFlowImageBytes,
  type ExistingImageDigestRecord,
} from "../adapters/flow/image-inspector.js";
import type { ColabRuntimeLedger } from "../adapters/colab/runtime-ledger.js";
import {
  validatePlanOutputDir,
  verifyApprovedScriptIntegrity,
  type PlanStepInput,
  type StoredProjectPolicyState,
} from "../policy/index.js";
import {
  HUB_ERROR_CODES,
  WORKFLOW_INTEGRATION_LEVEL_LABELS,
  detectSensitivePatterns,
  sanitizeDisplayText,
  type AiStudioValidatedAnalysisResult,
  type ExecutionOrigin,
  type HubErrorCode,
  type JobArtifactKind,
  type JobStepStatus,
  type PlatformId,
  type WorkflowIntegrationLevel,
  type WorkflowStageContextView,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import {
  materializeArtifactAtomically,
  resolveArtifactTargetPath,
} from "../worker/reconcile.js";
import type { WorkflowStageUploadItem } from "../worker/types.js";
import {
  buildThreePlatformStopConditions,
  detectThreePlatformPlanPreview,
} from "./plan-detector.js";
export { buildThreePlatformStopConditions, detectThreePlatformPlanPreview };

import {
  ensureWorkflowSchemaInConn,
  readWorkflowStageContextRow,
  upsertWorkflowStageContextInTx,
} from "./schema.js";

const SHELL_OR_CONTROL_RE = /[;&|`$<>\r\n\u0000-\u001F\u007F]+/g;
const URL_STRIP_RE = /\b(?:https?|file|ftp):\/\/\S+/gi;

interface StoredStepLite {
  step_id: string;
  step_order: number;
  title: string;
  platform: PlatformId;
  action: string;
  depends_on_json: string;
  step_spec_json: string;
  status: JobStepStatus;
}

interface StoredArtifactLite {
  artifact_id: string;
  step_id: string;
  platform: PlatformId;
  kind: JobArtifactKind;
  title: string;
  relative_path: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  verification_status: "verified" | "simulated_verified" | "failed";
  is_simulated: number;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeRelativeDir(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
}

function sanitizePromptSegment(raw: string, maxLen: number): string {
  const cleaned = raw
    .replace(URL_STRIP_RE, "")
    .replace(SHELL_OR_CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return sanitizeDisplayText(cleaned, maxLen);
}

/**
 * Initializes persistent workflow stage context when a job is created in SQLite.
 */
export function initializeWorkflowStageContextInTx(
  conn: DatabaseSync,
  params: {
    jobId: string;
    projectId: string;
    steps: readonly PlanStepInput[];
    nowIso: string;
  },
): void {
  ensureWorkflowSchemaInConn(conn);
  const summary = detectThreePlatformPlanPreview(params.steps);
  if (!summary) {
    // Also track Flow->Colab pipelines even without AI Studio if present
    const flowImageSteps = params.steps.filter(
      (s) => s.platform === "flow" && s.action === "flow:generate_image",
    );
    const colabSteps = params.steps.filter(
      (s) => s.platform === "colab" && s.action === "colab:run_script",
    );
    if (flowImageSteps.length === 0 || colabSteps.length === 0) {
      return;
    }
    const reqCount = flowImageSteps.reduce((acc, s) => acc + Math.max(1, s.count ?? 1), 0);
    upsertWorkflowStageContextInTx(conn, {
      jobId: params.jobId,
      projectId: params.projectId,
      isThreePlatform: false,
      integrationLevel: "single_or_partial_workflow",
      requiredReferenceImages: reqCount,
      colabGatePassed: false,
      colabGateReason: `等待上游 ${reqCount} 张合格且互不重复的 Flow 参考图齐备（Colab 实例创建数 = 0）。`,
      nowIso: params.nowIso,
    });
    return;
  }

  upsertWorkflowStageContextInTx(conn, {
    jobId: params.jobId,
    projectId: params.projectId,
    isThreePlatform: true,
    integrationLevel: summary.integrationLevel,
    requiredReferenceImages: summary.requiredReferenceImageCount,
    analysisSummaryJson: JSON.stringify({
      requestedZeroHandoff: Boolean(summary.requestedZeroHandoff),
      downgradedToManagementEdition: false,
      downgradeReason: null,
      analysisExecutionOrigin: null,
    }),
    colabGatePassed: false,
    colabGateReason: summary.requestedZeroHandoff
      ? `等待 AI Studio 自动分析回读与全部 ${summary.requiredReferenceImageCount} 张合格互异 Flow 参考图齐备（Colab 实例创建数 = 0）。`
      : `等待 AI Studio 人工导入分析结果与全部 ${summary.requiredReferenceImageCount} 张合格互异 Flow 参考图齐备（Colab 实例创建数 = 0）。`,
    nowIso: params.nowIso,
  });
}

/**
 * Records an explicit downgrade from an intended zero-handoff automated three-platform workflow
 * into `"handoff_assisted_three_platform"` (management edition) when a step falls back to `waiting_handoff`.
 */
export function markWorkflowDowngradedToManagementInTx(
  conn: DatabaseSync,
  params: {
    jobId: string;
    projectId: string;
    reason: string;
    nowIso: string;
  },
): void {
  ensureWorkflowSchemaInConn(conn);
  const existing = readWorkflowStageContextRow(conn, params.jobId);
  if (!existing || !existing.is_three_platform) {
    return;
  }
  const prevSummary = safeJsonParse<Record<string, unknown>>(existing.analysis_summary_json, {});
  const safeReason = sanitizeDisplayText(params.reason, 220);
  const nextSummary = {
    ...prevSummary,
    downgradedToManagementEdition: true,
    downgradeReason: safeReason,
  };
  upsertWorkflowStageContextInTx(conn, {
    jobId: params.jobId,
    projectId: params.projectId,
    isThreePlatform: true,
    integrationLevel: "handoff_assisted_three_platform",
    requiredReferenceImages: Number(existing.required_reference_images),
    analysisSummaryJson: JSON.stringify(nextSummary),
    colabGatePassed: false,
    colabGateReason: `已降级为管理版三平台工作流（${safeReason}）；等待人工网页接手导入并齐备 ${Number(
      existing.required_reference_images,
    )} 张互异参考图后再开启 Colab（当前开机数 = 0）。`,
    nowIso: params.nowIso,
  });
}

/**
 * Composes a safe, CLI-allowlist-compliant per-image Flow prompt from validated AI Studio
 * character features + base prompt + specific variation item.
 */
export function composeFlowPromptFromAnalysis(
  analysis: AiStudioValidatedAnalysisResult,
  variationIndexZeroBased: number,
): string {
  const variations = analysis.variations;
  const variation =
    variations.length > 0
      ? variations[Math.min(variationIndexZeroBased, variations.length - 1)]!
      : null;

  const base = sanitizePromptSegment(analysis.basePrompt, 120);
  const outfit = sanitizePromptSegment(analysis.characterFeatures.outfit, 70);
  const palette = sanitizePromptSegment(analysis.characterFeatures.palette.join("/"), 48);
  const varTitle = variation ? sanitizePromptSegment(variation.title, 36) : "";
  const varComp = variation ? sanitizePromptSegment(variation.compositionPrompt, 120) : "";
  const camera = variation?.cameraOrFraming
    ? sanitizePromptSegment(variation.cameraOrFraming, 36)
    : "";
  const mood = variation?.lightingOrMood
    ? sanitizePromptSegment(variation.lightingOrMood, 36)
    : "";

  const parts: string[] = [];
  if (base) parts.push(base);
  if (outfit) parts.push(`Outfit:${outfit}`);
  if (palette) parts.push(`Palette:${palette}`);
  if (varTitle || varComp) {
    parts.push(`Var${variationIndexZeroBased + 1} ${varTitle} ${varComp}`.trim());
  }
  if (camera) parts.push(`Cam:${camera}`);
  if (mood) parts.push(`Mood:${mood}`);

  return sanitizePromptSegment(parts.join(" | "), 360) || `Reference variation ${variationIndexZeroBased + 1}`;
}

export interface PropagateAnalysisOutcome {
  injectedStepIds: string[];
  injectedPromptsByStep: Record<string, string>;
}

/**
 * Stage 1 -> Stage 2 cross-platform context propagation:
 * Persists validated AI Studio character features & 4 variations, and injects per-image
 * merged prompts directly into each downstream queued Flow image step's `step_spec_json`
 * (surviving disconnect/crash restarts before image #4 runs!).
 */
export function propagateAiStudioAnalysisToFlowStepsInTx(
  conn: DatabaseSync,
  params: {
    projectId: string;
    jobId: string;
    sourceStepId: string;
    analysisArtifactRelativePath: string;
    validatedResult: AiStudioValidatedAnalysisResult;
    executionOrigin?: ExecutionOrigin;
    nowIso: string;
  },
): PropagateAnalysisOutcome {
  ensureWorkflowSchemaInConn(conn);

  const stepRows = conn
    .prepare(
      `SELECT step_id, step_order, title, platform, action, depends_on_json, step_spec_json, status
       FROM job_steps
       WHERE job_id = ?
       ORDER BY step_order ASC`,
    )
    .all(params.jobId) as unknown as StoredStepLite[];

  const flowImageSteps = stepRows.filter(
    (s) => s.platform === "flow" && s.action === "flow:generate_image",
  );
  const colabSteps = stepRows.filter(
    (s) => s.platform === "colab" && s.action === "colab:run_script",
  );

  const injectedStepIds: string[] = [];
  const injectedPromptsByStep: Record<string, string> = {};

  flowImageSteps.forEach((flowRow, idx) => {
    const spec = safeJsonParse<PlanStepInput>(flowRow.step_spec_json, {
      stepId: flowRow.step_id,
      title: flowRow.title,
      platform: "flow",
      action: "flow:generate_image",
    });

    // Only inject into pending/queued/paused steps (never rewrite already-submitted steps)
    if (
      flowRow.status === "queued" ||
      flowRow.status === "paused" ||
      flowRow.status === "skipped_upstream"
    ) {
      const zeroIdx =
        spec.flowImageIndex !== undefined && spec.flowImageIndex >= 1
          ? spec.flowImageIndex - 1
          : idx;
      const mergedPrompt = composeFlowPromptFromAnalysis(params.validatedResult, zeroIdx);
      const nextSpec: PlanStepInput = {
        ...spec,
        prompt: mergedPrompt,
      };
      conn
        .prepare(
          `UPDATE job_steps
           SET step_spec_json = ?, updated_at = ?
           WHERE job_id = ? AND step_id = ?`,
        )
        .run(JSON.stringify(nextSpec), params.nowIso, params.jobId, flowRow.step_id);

      injectedStepIds.push(flowRow.step_id);
      injectedPromptsByStep[flowRow.step_id] = mergedPrompt;
    }
  });

  const existingCtx = readWorkflowStageContextRow(conn, params.jobId);
  const isThreePlatform =
    Boolean(existingCtx?.is_three_platform) ||
    (flowImageSteps.length > 0 && colabSteps.length > 0);
  const requiredImages =
    existingCtx && Number(existingCtx.required_reference_images) > 0
      ? Number(existingCtx.required_reference_images)
      : flowImageSteps.length > 0
        ? Math.max(
            params.validatedResult.variations.length === 4 ? 4 : flowImageSteps.length,
            flowImageSteps.length,
          )
        : 0;

  const executionOrigin: ExecutionOrigin = params.executionOrigin ?? "manual_handoff";
  const prevSummary = safeJsonParse<Record<string, unknown>>(existingCtx?.analysis_summary_json, {});
  const requestedZeroHandoff = Boolean(prevSummary.requestedZeroHandoff);
  const downgradedToManagementEdition =
    executionOrigin === "manual_handoff" &&
    (Boolean(prevSummary.downgradedToManagementEdition) || requestedZeroHandoff);
  const existingDowngradeReason =
    typeof prevSummary.downgradeReason === "string" && prevSummary.downgradeReason.trim().length > 0
      ? prevSummary.downgradeReason
      : downgradedToManagementEdition
        ? "AI Studio 分析步骤经由人工网页接手导入完成，已明确降级为管理版三平台工作流。"
        : null;

  const effectiveIntegrationLevel: WorkflowIntegrationLevel = !isThreePlatform
    ? "single_or_partial_workflow"
    : executionOrigin === "automated" && !downgradedToManagementEdition
      ? "zero_handoff_autonomous_three_platform"
      : "handoff_assisted_three_platform";

  const analysisSummary = {
    ...prevSummary,
    sourceStepId: params.sourceStepId,
    analysisExecutionOrigin: executionOrigin,
    requestedZeroHandoff,
    downgradedToManagementEdition,
    downgradeReason: existingDowngradeReason,
    summary: sanitizeDisplayText(params.validatedResult.characterFeatures.summary, 160),
    outfit: sanitizeDisplayText(params.validatedResult.characterFeatures.outfit, 120),
    palette: params.validatedResult.characterFeatures.palette.slice(0, 8),
    variationCount: params.validatedResult.variations.length,
    variationTitles: params.validatedResult.variations.map((v) =>
      sanitizeDisplayText(v.title, 48),
    ),
    resultSha256: params.validatedResult.resultSha256,
  };

  upsertWorkflowStageContextInTx(conn, {
    jobId: params.jobId,
    projectId: params.projectId,
    isThreePlatform,
    integrationLevel: effectiveIntegrationLevel,
    requiredReferenceImages: requiredImages,
    analysisSourceStepId: params.sourceStepId,
    analysisArtifactRelativePath: params.analysisArtifactRelativePath,
    analysisSummaryJson: JSON.stringify(analysisSummary),
    flowInjectedPromptsJson: JSON.stringify(injectedPromptsByStep),
    colabGatePassed: false,
    colabGateReason:
      requiredImages > 0
        ? `已将 AI Studio ${
            executionOrigin === "automated" ? "自动回读" : "人工导入"
          }分析结果（${params.validatedResult.variations.length} 条构图差异）注入 ${
            injectedStepIds.length
          } 个 Flow 生图步骤；等待 ${requiredImages} 张合格且互异的参考图全部完成后才允许开启 Colab 算力（当前开机数 = 0）。`
        : "AI Studio 分析结果已导入。",
    nowIso: params.nowIso,
  });

  return {
    injectedStepIds,
    injectedPromptsByStep,
  };
}

export interface ColabUpstreamGateEvaluation {
  /** False when this Colab step has NO upstream Flow image dependencies (independent T09 job). */
  gated: boolean;
  passed: boolean;
  requiredImageCount: number;
  verifiedUniqueImageCount: number;
  duplicateDetected: boolean;
  verifiedImageSha256s: string[];
  code?: HubErrorCode;
  reason: string;
  nextAction?: string;
  uploads: WorkflowStageUploadItem[];
  datasetManifestRelativePath: string | null;
}

function collectUpstreamStepIds(
  targetStepId: string,
  stepsById: Map<string, StoredStepLite>,
): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [];
  const target = stepsById.get(targetStepId);
  if (!target) {
    return visited;
  }
  for (const dep of safeJsonParse<string[]>(target.depends_on_json, [])) {
    queue.push(dep);
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    const row = stepsById.get(current);
    if (!row) {
      continue;
    }
    for (const parentDep of safeJsonParse<string[]>(row.depends_on_json, [])) {
      if (!visited.has(parentDep)) {
        queue.push(parentDep);
      }
    }
  }
  return visited;
}

/**
 * HARD PRE-DISPATCH GATE BEFORE RESERVING OR PROVISIONING ANY COLAB RUNTIME:
 * Guarantees `colabNewCount === 0` whenever upstream Flow reference images are NOT all
 * completed, locally readable, binary-decodable PNG/JPEG/WebP, dimension-valid, and
 * strictly SHA-256 unique (exact 4/4 for the three-platform workflow), OR when the
 * approved training-check script / output directory check fails!
 *
 * When ALL checks pass, materializes a desensitized `workflow-dataset-manifest.json`
 * and returns the controlled `WorkflowStageUploadItem[]` (analysis JSON + 4 verified
 * unique PNGs + dataset manifest) for `ColabShortJobDriver` to upload into the Hub-owned VM.
 */
export function evaluateAndPrepareColabUpstreamGate(params: {
  db: HubDatabase;
  projectId: string;
  jobId: string;
  colabStepId: string;
  colabSpec: PlanStepInput;
  outputDir: string;
  policy: StoredProjectPolicyState;
  nowIso: string;
}): ColabUpstreamGateEvaluation {
  const conn = params.db.getConnection();
  ensureWorkflowSchemaInConn(conn);

  const allSteps = conn
    .prepare(
      `SELECT step_id, step_order, title, platform, action, depends_on_json, step_spec_json, status
       FROM job_steps
       WHERE job_id = ?
       ORDER BY step_order ASC`,
    )
    .all(params.jobId) as unknown as StoredStepLite[];

  const stepsById = new Map<string, StoredStepLite>(allSteps.map((s) => [s.step_id, s]));
  const upstreamIds = collectUpstreamStepIds(params.colabStepId, stepsById);
  const upstreamFlowImageSteps = allSteps.filter(
    (s) =>
      upstreamIds.has(s.step_id) &&
      s.platform === "flow" &&
      s.action === "flow:generate_image",
  );

  // Independent T09 Colab short job without upstream Flow reference images -> pass through untouched!
  if (upstreamFlowImageSteps.length === 0) {
    return {
      gated: false,
      passed: true,
      requiredImageCount: 0,
      verifiedUniqueImageCount: 0,
      duplicateDetected: false,
      verifiedImageSha256s: [],
      reason: "本 Colab 步骤无上游 Flow 参考图依赖，沿用标准受控短任务准入核验。",
      uploads: [],
      datasetManifestRelativePath: null,
    };
  }

  const upstreamAiStudioSteps = allSteps.filter(
    (s) =>
      upstreamIds.has(s.step_id) &&
      s.platform === "aistudio" &&
      s.action === "aistudio:analyze",
  );
  const existingCtx = readWorkflowStageContextRow(conn, params.jobId);
  const isThreePlatform =
    Boolean(existingCtx?.is_three_platform) || upstreamAiStudioSteps.length > 0;

  const isAllSimulatedFlow =
    upstreamFlowImageSteps.length > 0 &&
    upstreamFlowImageSteps.every((flowStep) => {
      const arts = conn
        .prepare(
          `SELECT is_simulated FROM job_artifacts
           WHERE job_id = ? AND project_id = ? AND step_id = ? AND platform = 'flow' AND kind = 'image'`,
        )
        .all(params.jobId, params.projectId, flowStep.step_id) as Array<{ is_simulated: number }>;
      return arts.length > 0 && arts.every((a) => Number(a.is_simulated) === 1);
    });

  let requiredCount = upstreamFlowImageSteps.length;
  if (!isAllSimulatedFlow) {
    if (existingCtx && Number(existingCtx.required_reference_images) > 0) {
      requiredCount = Math.max(requiredCount, Number(existingCtx.required_reference_images));
    }
    for (const aiStep of upstreamAiStudioSteps) {
      const aiSpec = safeJsonParse<PlanStepInput>(aiStep.step_spec_json, {
        stepId: aiStep.step_id,
        title: aiStep.title,
        platform: "aistudio",
        action: "aistudio:analyze",
      });
      if (aiSpec.expectedVariationCount === 4) {
        requiredCount = Math.max(4, requiredCount);
      }
    }
  }

  const preservedIntegrationLevel: WorkflowIntegrationLevel = !isThreePlatform
    ? "single_or_partial_workflow"
    : existingCtx?.integration_level === "zero_handoff_autonomous_three_platform"
      ? "zero_handoff_autonomous_three_platform"
      : "handoff_assisted_three_platform";

  const persistGateState = (
    passed: boolean,
    verifiedUnique: number,
    duplicateDetected: boolean,
    reason: string,
    datasetManifestRel: string | null = null,
  ): void => {
    params.db.runInTransaction((tx) => {
      upsertWorkflowStageContextInTx(tx, {
        jobId: params.jobId,
        projectId: params.projectId,
        isThreePlatform,
        integrationLevel: preservedIntegrationLevel,
        requiredReferenceImages: requiredCount,
        verifiedUniqueImages: verifiedUnique,
        duplicateDetected,
        colabGatePassed: passed,
        colabGateReason: sanitizeDisplayText(reason, 260),
        datasetManifestRelativePath: datasetManifestRel,
        nowIso: params.nowIso,
      });
    });
  };

  // Gate 1: Upstream AI Studio steps must be completed
  const incompleteAi = upstreamAiStudioSteps.filter((s) => s.status !== "completed");
  if (incompleteAi.length > 0) {
    const reason = `上游 AI Studio 分析步骤（${incompleteAi
      .map((s) => `${s.step_id}:${s.status}`)
      .join("、")}）尚未完成导入，已硬性拦截 Colab 算力申请（Colab 实例创建数 = 0）。`;
    persistGateState(false, 0, false, reason);
    return {
      gated: true,
      passed: false,
      requiredImageCount: requiredCount,
      verifiedUniqueImageCount: 0,
      duplicateDetected: false,
      verifiedImageSha256s: [],
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      reason,
      nextAction: "请先完成 AI Studio 分析导入及全部 Flow 参考图核验后再启动 Colab 试跑。",
      uploads: [],
      datasetManifestRelativePath: null,
    };
  }

  // Gate 2: All upstream Flow image steps must be completed (zero reconciling/blocked/failed/queued!)
  const incompleteFlow = upstreamFlowImageSteps.filter((s) => s.status !== "completed");
  if (incompleteFlow.length > 0) {
    const hasReconciling = incompleteFlow.some((s) => s.status === "reconciling");
    const reason = `${requiredCount} 张合格且不重复的参考图未齐（上游 Flow 步骤 ${incompleteFlow
      .map((s) => `${s.step_id}:${s.status}`)
      .join("、")} 未完成），已硬性拦截 Colab 算力申请（Colab 实例创建数 = 0，等待期间不占用 GPU/算力）。`;
    persistGateState(false, upstreamFlowImageSteps.length - incompleteFlow.length, false, reason);
    return {
      gated: true,
      passed: false,
      requiredImageCount: requiredCount,
      verifiedUniqueImageCount: upstreamFlowImageSteps.length - incompleteFlow.length,
      duplicateDetected: false,
      verifiedImageSha256s: [],
      code: hasReconciling ? HUB_ERROR_CODES.SUBMISSION_UNKNOWN : HUB_ERROR_CODES.BUDGET_BLOCKED,
      reason,
      nextAction: hasReconciling
        ? "请先通过 hub_control(action='reconcile' 或 'redownload_artifact') 核清并补齐缺失参考图，待全部合格不重复图齐备后再开启 Colab。"
        : "请先补齐全部合格且互异的参考图后再启动 Colab 试跑。",
      uploads: [],
      datasetManifestRelativePath: null,
    };
  }

  // Gate 3: Verify EVERY upstream Flow image artifact on disk:
  //   readable + binary PNG/JPEG/WebP decodability + dimensions + SHA-256 match + strict uniqueness!
  const artifactRows = conn
    .prepare(
      `SELECT artifact_id, step_id, platform, kind, title, relative_path, mime_type,
              size_bytes, sha256, verification_status, is_simulated
       FROM job_artifacts
       WHERE job_id = ? AND project_id = ?
       ORDER BY created_at ASC, artifact_id ASC`,
    )
    .all(params.jobId, params.projectId) as unknown as StoredArtifactLite[];

  const seenHashes = new Map<string, ExistingImageDigestRecord>(); // sha256 -> { stepId, itemIndex }
  const verifiedImages: Array<{
    stepId: string;
    artifact: StoredArtifactLite;
    realPath: string | null;
    width: number | null;
    height: number | null;
    sha256: string;
    sizeBytes: number;
  }> = [];
  const gateProblems: string[] = [];
  let duplicateDetected = false;

  for (let flowIdx = 0; flowIdx < upstreamFlowImageSteps.length; flowIdx += 1) {
    const flowStep = upstreamFlowImageSteps[flowIdx]!;
    const flowArts = artifactRows.filter(
      (a) => a.step_id === flowStep.step_id && a.platform === "flow" && a.kind === "image",
    );
    const art = flowArts[flowArts.length - 1];
    if (!art) {
      gateProblems.push(`步骤 ${flowStep.step_id} 缺少已归档参考图产物`);
      continue;
    }
    if (art.verification_status === "failed") {
      gateProblems.push(`步骤 ${flowStep.step_id} 参考图核验状态为 failed`);
      continue;
    }

    const resolvedTarget = resolveArtifactTargetPath(
      params.db,
      params.projectId,
      art.relative_path,
    );

    if (art.is_simulated === 1) {
      // Legacy T06/T07/T08 SimulatedStepDriver artifact: verify on-disk integrity if present + unique SHA-256
      if (!art.sha256 || seenHashes.has(art.sha256)) {
        duplicateDetected = true;
        gateProblems.push(`步骤 ${flowStep.step_id} 模拟参考图存在重复或空 SHA-256`);
        continue;
      }
      let simRealPath: string | null = null;
      if (resolvedTarget && fs.existsSync(resolvedTarget.targetPath)) {
        const lstat = fs.lstatSync(resolvedTarget.targetPath);
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          gateProblems.push(`步骤 ${flowStep.step_id} 模拟产物为非法符号链接`);
          continue;
        }
        simRealPath = fs.realpathSync(resolvedTarget.targetPath);
        const liveSha = crypto.createHash("sha256").update(fs.readFileSync(simRealPath)).digest("hex");
        if (liveSha !== art.sha256) {
          gateProblems.push(`步骤 ${flowStep.step_id} 模拟产物本地文件 SHA-256 不匹配`);
          continue;
        }
      }
      seenHashes.set(art.sha256, {
        stepId: flowStep.step_id,
        itemIndex: flowIdx + 1,
        relativePath: art.relative_path,
      });
      verifiedImages.push({
        stepId: flowStep.step_id,
        artifact: art,
        realPath: simRealPath,
        width: null,
        height: null,
        sha256: art.sha256,
        sizeBytes: Number(art.size_bytes),
      });
    } else if (resolvedTarget) {
      if (!fs.existsSync(resolvedTarget.targetPath)) {
        gateProblems.push(`步骤 ${flowStep.step_id} 参考图在磁盘缺失（${art.relative_path}）`);
        continue;
      }
      const lstat = fs.lstatSync(resolvedTarget.targetPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        gateProblems.push(`步骤 ${flowStep.step_id} 参考图为非法符号链接或非普通文件`);
        continue;
      }
      const realPath = fs.realpathSync(resolvedTarget.targetPath);
      const bytes = fs.readFileSync(realPath);

      const flowStepSpec = safeJsonParse<PlanStepInput>(flowStep.step_spec_json, {
        stepId: flowStep.step_id,
        title: flowStep.title,
        platform: "flow",
        action: "flow:generate_image",
      });

      const liveInspect = inspectFlowImageBytes(bytes, {
        expectedWidth: flowStepSpec.outputWidth ?? null,
        expectedHeight: flowStepSpec.outputHeight ?? null,
        expectedAspectRatio: flowStepSpec.aspectRatio ?? null,
        expectedSha256: art.sha256,
        existingHashes: seenHashes,
      });

      if (liveInspect.duplicateDetected) {
        duplicateDetected = true;
        gateProblems.push(
          `步骤 ${flowStep.step_id} 参考图与 ${liveInspect.duplicateOfStepId ?? "前序步骤"} SHA-256 完全重复（${liveInspect.shortSha256}）`,
        );
        continue;
      }
      if (!liveInspect.ok || !liveInspect.decodable || !liveInspect.dimensionsOk || !liveInspect.digestOk) {
        gateProblems.push(`步骤 ${flowStep.step_id} 实时二进制核验未通过：${liveInspect.summary}`);
        continue;
      }

      seenHashes.set(liveInspect.sha256, {
        stepId: flowStep.step_id,
        itemIndex: flowIdx + 1,
        relativePath: art.relative_path,
      });
      verifiedImages.push({
        stepId: flowStep.step_id,
        artifact: art,
        realPath,
        width: liveInspect.width,
        height: liveInspect.height,
        sha256: liveInspect.sha256,
        sizeBytes: liveInspect.sizeBytes,
      });
    } else {
      gateProblems.push(`步骤 ${flowStep.step_id} 参考图无法定位本地安全文件`);
    }
  }

  if (gateProblems.length > 0 || seenHashes.size < requiredCount) {
    const detail =
      gateProblems.length > 0
        ? gateProblems.join("；")
        : `合格互异参考图仅 ${seenHashes.size}/${requiredCount} 张`;
    const reason = `${requiredCount} 张合格且不重复的参考图门禁未通过（实测互异有效图 ${seenHashes.size}/${requiredCount} 张：${detail}），已硬性拦截 Colab 算力申请（Colab 实例创建数 = 0）。`;
    persistGateState(false, seenHashes.size, duplicateDetected, reason);
    return {
      gated: true,
      passed: false,
      requiredImageCount: requiredCount,
      verifiedUniqueImageCount: seenHashes.size,
      duplicateDetected,
      verifiedImageSha256s: Array.from(seenHashes.keys()),
      code: duplicateDetected ? HUB_ERROR_CODES.POLICY_CONFLICT : HUB_ERROR_CODES.BUDGET_BLOCKED,
      reason,
      nextAction: duplicateDetected
        ? "检测到完全重复的参考图 SHA-256，请替换或单独补生成差异化参考图后再启动 Colab。"
        : "请先通过补下载或补齐缺失的合格参考图，待全部互异参考图通过二进制校验后再启动 Colab。",
      uploads: [],
      datasetManifestRelativePath: null,
    };
  }

  // Gate 4: Verify approved training script live SHA-256 & authorized output directory BEFORE provisioning!
  const workspaceRealPath = params.db.getProjectWorkspaceRealPath(params.projectId);
  const outCheck = validatePlanOutputDir(
    params.outputDir,
    params.policy.outputDirScope,
    workspaceRealPath,
  );
  if (!outCheck.valid) {
    const reason = `Colab 试跑前输出目录核验失败：${outCheck.reason ?? "输出目录越界"}（Colab 实例创建数 = 0）。`;
    persistGateState(false, seenHashes.size, false, reason);
    return {
      gated: true,
      passed: false,
      requiredImageCount: requiredCount,
      verifiedUniqueImageCount: seenHashes.size,
      duplicateDetected: false,
      verifiedImageSha256s: Array.from(seenHashes.keys()),
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      reason,
      nextAction: `请确保输出目录位于当前项目授权范围「${params.policy.outputDirScope}」内。`,
      uploads: [],
      datasetManifestRelativePath: null,
    };
  }

  const scriptId = params.colabSpec.scriptId?.trim() ?? "";
  const approvedScript = params.policy.approvedScripts.find((s) => s.scriptId === scriptId);
  if (!approvedScript) {
    const reason = `Colab 训练检查脚本（${sanitizeDisplayText(
      scriptId || "未指定",
      32,
    )}）未在当前项目核准，已拦截算力申请（Colab 实例创建数 = 0）。`;
    persistGateState(false, seenHashes.size, false, reason);
    return {
      gated: true,
      passed: false,
      requiredImageCount: requiredCount,
      verifiedUniqueImageCount: seenHashes.size,
      duplicateDetected: false,
      verifiedImageSha256s: Array.from(seenHashes.keys()),
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      reason,
      nextAction: "请由本人在右侧栏核准训练检查脚本模板后再启动 Colab。",
      uploads: [],
      datasetManifestRelativePath: null,
    };
  }
  const scriptIntegrity = verifyApprovedScriptIntegrity(approvedScript);
  if (scriptIntegrity.status !== "verified") {
    const reason = `Colab 训练检查脚本「${approvedScript.label}」实时 SHA-256 核验失败：${scriptIntegrity.statusNote}（Colab 实例创建数 = 0）。`;
    persistGateState(false, seenHashes.size, false, reason);
    return {
      gated: true,
      passed: false,
      requiredImageCount: requiredCount,
      verifiedUniqueImageCount: seenHashes.size,
      duplicateDetected: false,
      verifiedImageSha256s: Array.from(seenHashes.keys()),
      code: HUB_ERROR_CODES.SCRIPT_CHANGED,
      reason,
      nextAction: "请本人复查训练检查脚本后重新核准。",
      uploads: [],
      datasetManifestRelativePath: null,
    };
  }

  // =========================================================================
  // ALL 4-IMAGE & SCRIPT GATES PASSED -> Prepare controlled stage uploads!
  // =========================================================================
  const uploads: WorkflowStageUploadItem[] = [];

  // 1) Include upstream verified AI Studio analysis report JSON if present on disk
  const analysisArtifact = artifactRows.find(
    (a) =>
      a.platform === "aistudio" &&
      a.kind === "analysis_report" &&
      a.verification_status !== "failed",
  );
  if (analysisArtifact) {
    const resolvedAnalysis = resolveArtifactTargetPath(
      params.db,
      params.projectId,
      analysisArtifact.relative_path,
    );
    if (resolvedAnalysis && fs.existsSync(resolvedAnalysis.targetPath)) {
      const lstat = fs.lstatSync(resolvedAnalysis.targetPath);
      if (!lstat.isSymbolicLink() && lstat.isFile()) {
        const realPath = fs.realpathSync(resolvedAnalysis.targetPath);
        const bytes = fs.readFileSync(realPath);
        const liveSha = crypto.createHash("sha256").update(bytes).digest("hex");
        if (liveSha === analysisArtifact.sha256) {
          uploads.push({
            realPath,
            fileName: path.basename(analysisArtifact.relative_path) || "analysis-handoff-result.json",
            relativePath: analysisArtifact.relative_path,
            sha256: liveSha,
            kind: "analysis_report",
          });
        }
      }
    }
  }

  // 2) Include all verified unique Flow reference images
  verifiedImages.forEach((img, idx) => {
    if (img.realPath) {
      const ext = path.extname(img.realPath) || ".png";
      uploads.push({
        realPath: img.realPath,
        fileName: `ref-${String(idx + 1).padStart(2, "0")}${ext}`,
        relativePath: img.artifact.relative_path,
        sha256: img.sha256,
        kind: "image",
      });
    }
  });

  // 3) Materialize desensitized dataset check manifest for the Colab trial script
  const normalizedOut = normalizeRelativeDir(params.outputDir);
  const datasetManifestRel = `${normalizedOut}/${params.jobId}/workflow-dataset-manifest.json`;
  const analysisSummaryParsed = safeJsonParse<Record<string, unknown> | null>(
    existingCtx?.analysis_summary_json,
    null,
  );
  const datasetManifestPayload = {
    schemaVersion: 1,
    jobId: params.jobId,
    projectId: params.projectId,
    generatedAt: params.nowIso,
    requiredReferenceImages: requiredCount,
    verifiedUniqueReferenceImages: seenHashes.size,
    analysisArtifactRelativePath: analysisArtifact?.relative_path ?? null,
    analysisSummary: analysisSummaryParsed,
    referenceImages: verifiedImages.map((img, idx) => ({
      index: idx + 1,
      stepId: img.stepId,
      relativePath: img.artifact.relative_path,
      sizeBytes: img.sizeBytes,
      width: img.width,
      height: img.height,
      sha256: img.sha256,
    })),
    approvedScriptId: approvedScript.scriptId,
    approvedScriptSha256: approvedScript.sha256,
  };
  const manifestJsonText = JSON.stringify(datasetManifestPayload, null, 2) + "\n";
  const sensitiveHits = detectSensitivePatterns(manifestJsonText);
  let finalizedDatasetManifestRel: string | null = null;

  if (sensitiveHits.length === 0) {
    const manifestBytes = Buffer.from(manifestJsonText, "utf-8");
    const manifestSha = crypto.createHash("sha256").update(manifestBytes).digest("hex");
    const mat = materializeArtifactAtomically({
      db: params.db,
      projectId: params.projectId,
      relativePath: datasetManifestRel,
      contentBytes: manifestBytes,
      expectedSizeBytes: manifestBytes.byteLength,
      expectedSha256: manifestSha,
    });
    if (mat.ok) {
      finalizedDatasetManifestRel = datasetManifestRel;
      if (mat.targetPath && fs.existsSync(mat.targetPath)) {
        uploads.push({
          realPath: fs.realpathSync(mat.targetPath),
          fileName: "workflow-dataset-manifest.json",
          relativePath: datasetManifestRel,
          sha256: manifestSha,
          kind: "manifest",
        });
      }
    }
  }

  const passReason = `4 图齐备硬门禁通过：全部 ${seenHashes.size}/${requiredCount} 张 Flow 参考图均在磁盘可读、通过二进制可解码性与像素尺寸复核且 SHA-256 互不重复，脚本「${approvedScript.label}」SHA-256 与输出目录核实通过，允许派发 Colab 试跑（携带 ${uploads.length} 份上游核验输入）。`;
  persistGateState(true, seenHashes.size, false, passReason, finalizedDatasetManifestRel);

  return {
    gated: true,
    passed: true,
    requiredImageCount: requiredCount,
    verifiedUniqueImageCount: seenHashes.size,
    duplicateDetected: false,
    verifiedImageSha256s: Array.from(seenHashes.keys()),
    reason: passReason,
    uploads,
    datasetManifestRelativePath: finalizedDatasetManifestRel,
  };
}

/**
 * Counts real Colab runtime creations for a job across both T09 `colab_owned_runtimes`
 * (excluding `not_created`) and T07 `job_runtimes`.
 */
export function countColabInstancesCreatedForJob(params: {
  conn: DatabaseSync;
  jobId: string;
  colabRuntimeLedger?: ColabRuntimeLedger;
}): number {
  const uniqueRuntimeIds = new Set<string>();
  // V26 (#46): Collect runtimeIds explicitly reused via V12 `reuseRuntimeId` so reused
  // manually-launched VMs are NEVER miscounted as newly created instances!
  const reusedRuntimeIds = new Set<string>();
  try {
    const stepRows = params.conn
      .prepare("SELECT step_spec_json FROM job_steps WHERE job_id = ? AND platform = 'colab'")
      .all(params.jobId) as Array<{ step_spec_json: string }>;
    for (const s of stepRows) {
      const spec = safeJsonParse<Partial<PlanStepInput>>(s.step_spec_json, {});
      if (typeof spec.reuseRuntimeId === "string" && spec.reuseRuntimeId.trim().length > 0) {
        reusedRuntimeIds.add(spec.reuseRuntimeId.trim());
      }
    }
  } catch {
    // Ignore when job_steps table is unavailable in isolated unit call
  }

  if (params.colabRuntimeLedger) {
    const ownedRows = params.conn
      .prepare(
        `SELECT runtime_id, status FROM colab_owned_runtimes WHERE job_id = ?`,
      )
      .all(params.jobId) as Array<{ runtime_id: string; status: string }>;
    for (const r of ownedRows) {
      if (r.status !== "not_created" && !reusedRuntimeIds.has(r.runtime_id)) {
        uniqueRuntimeIds.add(r.runtime_id);
      }
    }
  }

  const jobRuntimeRows = params.conn
    .prepare(
      `SELECT runtime_id FROM job_runtimes WHERE job_id = ? AND platform = 'colab'`,
    )
    .all(params.jobId) as Array<{ runtime_id: string }>;
  for (const r of jobRuntimeRows) {
    if (!reusedRuntimeIds.has(r.runtime_id)) {
      uniqueRuntimeIds.add(r.runtime_id);
    }
  }

  return uniqueRuntimeIds.size;
}

/**
 * Builds the live `WorkflowStageContextView` attached to `JobDetailView` for both
 * Agent tool responses and the right-hand side panel.
 */
export function loadWorkflowStageContextView(params: {
  conn: DatabaseSync;
  jobId: string;
  colabRuntimeLedger?: ColabRuntimeLedger;
}): WorkflowStageContextView | null {
  ensureWorkflowSchemaInConn(params.conn);
  const row = readWorkflowStageContextRow(params.conn, params.jobId);
  if (!row) {
    return null;
  }

  const analysisSummary = safeJsonParse<{
    variationCount?: number;
    analysisExecutionOrigin?: ExecutionOrigin | null;
    downgradedToManagementEdition?: boolean;
    downgradeReason?: string | null;
  } | null>(row.analysis_summary_json, null);
  const injectedMap = safeJsonParse<Record<string, string>>(
    row.flow_injected_prompts_json,
    {},
  );

  // Live count of currently verified unique Flow images from job_artifacts (in addition to gate snapshot)
  const verifiedFlowArts = params.conn
    .prepare(
      `SELECT sha256 FROM job_artifacts
       WHERE job_id = ? AND platform = 'flow' AND kind = 'image' AND verification_status != 'failed'`,
    )
    .all(params.jobId) as Array<{ sha256: string }>;
  const liveUniqueCount = new Set(verifiedFlowArts.map((r) => r.sha256).filter(Boolean)).size;
  const colabInstanceCreateCount = countColabInstancesCreatedForJob({
    conn: params.conn,
    jobId: params.jobId,
    colabRuntimeLedger: params.colabRuntimeLedger,
  });
  const gatePassed = Boolean(row.colab_gate_passed);

  return {
    isThreePlatformPipeline: Boolean(row.is_three_platform),
    integrationLevel: row.integration_level,
    integrationLevelLabel: WORKFLOW_INTEGRATION_LEVEL_LABELS[row.integration_level],
    requiredReferenceImages: Number(row.required_reference_images),
    analysisImported: Boolean(row.analysis_source_step_id),
    analysisExecutionOrigin: analysisSummary?.analysisExecutionOrigin ?? null,
    downgradedToManagementEdition: Boolean(analysisSummary?.downgradedToManagementEdition),
    downgradeReason: analysisSummary?.downgradeReason ?? null,
    analysisSourceStepId: row.analysis_source_step_id,
    analysisArtifactRelativePath: row.analysis_artifact_relative_path,
    analysisVariationCount: Number(analysisSummary?.variationCount ?? 0),
    flowPromptsInjectedCount: Object.keys(injectedMap).length,
    verifiedUniqueReferenceImages: gatePassed
      ? Math.max(Number(row.verified_unique_images), liveUniqueCount)
      : liveUniqueCount,
    duplicateReferenceImagesDetected: Boolean(row.duplicate_detected),
    colabGatePassed: gatePassed,
    colabGateStatusLabel: gatePassed
      ? "4 图门禁已通过（允许开启 Colab）"
      : `门禁拦截等待中（已齐 ${liveUniqueCount}/${Number(
          row.required_reference_images,
        )} 张互异图 · Colab 开机 0）`,
    colabGateReason: row.colab_gate_reason,
    colabInstanceCreateCount,
    datasetManifestRelativePath: row.dataset_manifest_relative_path,
    updatedAt: row.updated_at,
  };
}
