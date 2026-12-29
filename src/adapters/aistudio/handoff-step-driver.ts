import crypto from "node:crypto";
import type { PlanStepInput } from "../../policy/types.js";
import {
  AI_STUDIO_BILLING_LABELS,
  AI_STUDIO_VERIFICATION_SOURCE_LABELS,
  EXECUTION_ORIGIN_LABELS,
  HUB_ERROR_CODES,
  HubError,
  METRIC_SOURCE_LABELS,
  SETTLEMENT_SOURCE_LABELS,
  sanitizeDisplayText,
  type AiStudioAttachmentManifestItem,
  type AiStudioHandoffStepView,
  type AiStudioLocalModelCounter,
  type AiStudioStepPermitView,
  type AiStudioValidatedAnalysisResult,
  type HubErrorCode,
  type JobArtifactView,
  type JobDetailView,
} from "../../shared/index.js";
import type { StepSimulationOverride } from "../../worker/types.js";
import { inspectLocalAttachments } from "./attachments.js";
import {
  assertEmbeddedAttributionMatches,
  extractStructuredJsonObject,
  validateAndSanitizeImportedAnalysis,
  type ValidatedImportOutcome,
} from "./result-importer.js";
import {
  PURE_PLAYGROUND_URL,
  assertNoSensitiveLeakage,
  assertPurePlaygroundUrl,
  sanitizeModelName,
} from "./sanitizer.js";
import { AiStudioStore, getLocalDateKey, validateHandoffRef } from "./store.js";

const DEFAULT_REQUIRED_FIELDS: readonly string[] = [
  "characterFeatures",
  "basePrompt",
  "variations",
];

/**
 * Determines whether an `aistudio:analyze` workflow step must safely transition into
 * `waiting_handoff` (local draft preserved, zero external uploads, zero auto web submit,
 * zero paid API fallback) instead of running automated simulated execution.
 *
 * Preserves 100% backward compatibility with legacy T06–T08 simulated autonomy tests
 * that do not configure handoffMode / draftId / promptText / outcome='waiting_handoff'.
 */
export function shouldStepEnterManualHandoff(
  step: PlanStepInput,
  stepOverride?: StepSimulationOverride,
  options?: { autoPlaygroundCapable?: boolean },
): boolean {
  if (step.platform !== "aistudio" || step.action !== "aistudio:analyze") {
    return false;
  }
  if (stepOverride?.outcome === "waiting_handoff") {
    return true;
  }
  if (step.handoffMode === "manual_handoff") {
    return true;
  }
  if (step.executionChannel === "playground_auto" || step.handoffMode === "auto_or_handoff") {
    // Route into AiStudioAutoPlaygroundDriver when registered (which will still safely downgrade to
    // waiting_handoff with 0 submits whenever bridge is absent/disabled or any pre-submit guard trips).
    return !options?.autoPlaygroundCapable;
  }
  if (Boolean(step.draftId) || Boolean(step.promptText)) {
    return true;
  }
  return false;
}

export function buildDefaultAnalysisPrompt(
  stepTitle: string,
  expectedVariationCount: number,
): string {
  const safeTitle = sanitizeDisplayText(stepTitle, 100) || "角色参考图特征分析";
  return [
    `任务：${safeTitle}`,
    `请基于已选定参考图输出严格 JSON 格式结果（仅作数据导入，不包含额外说明）：`,
    `{`,
    `  "characterFeatures": {`,
    `    "summary": "角色整体视觉特征摘要",`,
    `    "outfit": "服装款式、材质与细节描述",`,
    `    "palette": ["主色", "辅色", "点缀色"]`,
    `  },`,
    `  "basePrompt": "统一基础提示词（用于下游参考图一致性）",`,
    `  "variations": [`,
    `    { "title": "构图 1", "compositionPrompt": "差异化构图与镜头描述（共需精确 ${expectedVariationCount} 条）" }`,
    `  ]`,
    `}`,
  ].join("\n");
}

export interface PrepareWorkflowHandoffParams {
  store: AiStudioStore;
  projectId: string;
  jobId: string;
  stepId: string;
  attemptId: string;
  expectedAccountAlias: string;
  step: PlanStepInput;
  nowIso: string;
  fallbackOverride?: {
    permitId?: string | null;
    code?: HubErrorCode;
    reason: string;
    riskBlockSummaries?: string[];
  };
}

export function prepareWorkflowStepHandoff(
  params: PrepareWorkflowHandoffParams,
): AiStudioHandoffStepView {
  const { store, projectId, jobId, stepId, attemptId, step, nowIso } = params;
  const projectState = store.getProjectState(projectId);
  const obs = projectState?.observation ?? null;

  const targetModel =
    sanitizeModelName(step.modelId) ??
    obs?.selectedModel ??
    "gemini-2.5-pro";
  const expectedVariationCount = Math.max(
    1,
    Math.min(20, Math.floor(step.expectedVariationCount ?? 4)),
  );
  const requiredFields =
    step.requiredResultFields && step.requiredResultFields.length > 0
      ? [...step.requiredResultFields]
      : [...DEFAULT_REQUIRED_FIELDS];

  // Resolve or create the project-scoped local draft (zero upload, zero run)
  let draftId: string;
  let draftTitle: string;
  let promptText: string;
  let promptPreview: string;
  let promptSha256: string;
  let attachments: AiStudioAttachmentManifestItem[];

  if (step.draftId) {
    const existingDraft = store.getDraft(projectId, step.draftId, { reopenView: false });
    if (!existingDraft) {
      throw new HubError({
        code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
        message: `当前项目中未找到步骤绑定的本地草稿 ${sanitizeDisplayText(step.draftId, 48)}（严格项目隔离）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认草稿属于当前项目后再规划并提交工作流。",
      });
    }
    draftId = existingDraft.draftId;
    draftTitle = existingDraft.title;
    promptText = step.promptText?.trim() ? step.promptText : existingDraft.promptText;
    promptPreview = existingDraft.promptPreview;
    promptSha256 = existingDraft.promptSha256;

    // Merge pre-checked step.inputs (if provided) with existing draft attachments (strictly local-only!)
    const extraAttachments =
      step.inputs && step.inputs.length > 0 ? inspectLocalAttachments(step.inputs) : [];
    const byFp = new Map<string, AiStudioAttachmentManifestItem>();
    for (const att of existingDraft.attachments) {
      byFp.set(att.pathFingerprint, att);
    }
    for (const att of extraAttachments) {
      byFp.set(att.pathFingerprint, att);
    }
    attachments = Array.from(byFp.values());
  } else {
    const rawPrompt =
      step.promptText?.trim() || buildDefaultAnalysisPrompt(step.title, expectedVariationCount);
    const inspected =
      step.inputs && step.inputs.length > 0 ? inspectLocalAttachments(step.inputs) : [];
    const saved = store.saveDraft(projectId, {
      title: sanitizeDisplayText(step.title, 120) || "AI Studio 分析草稿",
      targetModel,
      promptText: rawPrompt,
      attachments: inspected,
    });
    draftId = saved.draftId;
    draftTitle = saved.title;
    promptText = saved.promptText;
    promptPreview = saved.promptPreview;
    promptSha256 = saved.promptSha256;
    attachments = saved.attachments;
  }

  // Evaluate live billing/account state from AiStudioStore + step spec (Fail-Closed!)
  const observedAccountAlias = obs?.accountAlias ?? "未核实（待在网页确认）";
  const effectiveBillingState =
    step.billingStatus === "paid_key" || obs?.billingState === "paid_key_detected"
      ? "paid_key_detected"
      : obs?.billingState === "free_tier_verified" && step.billingStatus !== "unknown"
        ? "free_tier_verified"
        : "billing_unknown";
  const billingStateLabel = AI_STUDIO_BILLING_LABELS[effectiveBillingState];

  const riskBlockSummaries: string[] = [];
  if (obs && obs.riskBlocks.length > 0) {
    for (const block of obs.riskBlocks) {
      riskBlockSummaries.push(`${block.title}：${block.reason}`);
    }
  } else if (!obs) {
    riskBlockSummaries.push(
      "尚未同步普通 Playground 页面核验：当前账号与非付费状态未确认，严禁自动上传或自动提交。",
    );
  }
  if (step.billingStatus === "paid_key" && !riskBlockSummaries.some((s) => s.includes("付费"))) {
    riskBlockSummaries.push(
      "检测到付费 Key / 付费项目计费风险：已阻止自动提交且严禁回退开发者付费 API。",
    );
  }
  if (
    obs?.observedAccountAlias &&
    params.expectedAccountAlias &&
    obs.observedAccountAlias !== params.expectedAccountAlias &&
    !riskBlockSummaries.some((s) => s.includes("账号"))
  ) {
    riskBlockSummaries.push(
      `网页观测账号（${obs.observedAccountAlias}）与本项目期望账号（${params.expectedAccountAlias}）不一致。`,
    );
  }

  let handoffReason: string;
  if (params.fallbackOverride) {
    const codeTag = params.fallbackOverride.code ? `[${params.fallbackOverride.code}] ` : "";
    handoffReason = `自动运行已在提交前安全中止并无损降级为人工网页接手（自动提交 0 次、付费 API 回退 0 次）：${codeTag}${params.fallbackOverride.reason}`;
    for (const extra of params.fallbackOverride.riskBlockSummaries ?? []) {
      if (extra && !riskBlockSummaries.includes(extra)) {
        riskBlockSummaries.push(extra);
      }
    }
  } else if (effectiveBillingState === "paid_key_detected") {
    handoffReason =
      "检测到付费 Key / 付费项目风险且浏览器自动运行未开放：已保留本地草稿并停在「等待网页接手」，严禁自动上传附件、自动提交或回退开发者付费 API。请本人切换到非付费普通 Playground 完成后再导入结果。";
  } else if (obs?.surfaceVerificationState === "specialized_tool_verified") {
    // V18 (#38): Verified specialized tool page always routes cleanly to manual web handoff (0 auto-submit)
    handoffReason =
      "已核实为非付费专用工具页，按安全边界不执行自动提交（自动提交 0 次、付费 API 回退 0 次）：请复制提示词打开净化后的专用工具入口手动运行，完成后导入结构化结果以触发后续步骤。";
  } else if (effectiveBillingState === "billing_unknown" || !obs || obs.riskBlocks.length > 0) {
    handoffReason =
      "当前普通 Playground 账号或非付费计费状态尚未确认（且自动网页提交未开放）：已保留本地草稿并进入「等待网页接手」，外发上传 0 次、自动提交 0 次、付费 API 回退 0 次。请核对账号与非付费状态后在普通 Playground 手动运行并回填结果。";
  } else {
    handoffReason =
      "当前阶段默认保持人工网页接手（自动运行未启用）：已将分析草稿与已预检附件清单转为「等待网页接手」，请复制提示词打开纯净普通 Playground 运行，完成后导入结构化 JSON 以触发后续依赖步骤。";
  }

  assertPurePlaygroundUrl(PURE_PLAYGROUND_URL);
  const handoff = store.createOrGetHandoffStep({
    projectId,
    jobId,
    stepId,
    attemptId,
    draftId,
    draftTitle,
    expectedAccountAlias: params.expectedAccountAlias || "未绑定",
    observedAccountAlias,
    targetModel,
    billingState: effectiveBillingState,
    billingStateLabel,
    handoffReason,
    riskBlockSummaries,
    promptText,
    promptPreview,
    promptSha256,
    attachments,
    purePlaygroundUrl: PURE_PLAYGROUND_URL,
    expectedVariationCount,
    requiredFields,
    nowIso,
  });

  if (params.fallbackOverride?.permitId) {
    store.attachFallbackHandoffRef(
      projectId,
      params.fallbackOverride.permitId,
      handoff.handoffRef,
      nowIso,
    );
  }

  const enrichedHandoff: AiStudioHandoffStepView = {
    ...handoff,
    verificationSource: "manual_handoff",
    verificationSourceLabel: AI_STUDIO_VERIFICATION_SOURCE_LABELS.manual_handoff,
    ...(params.fallbackOverride?.permitId
      ? {
          fallbackFromAutoPermitId: params.fallbackOverride.permitId,
          fallbackReasonCode: params.fallbackOverride.code ?? null,
        }
      : {}),
  };

  assertNoSensitiveLeakage(enrichedHandoff);
  return enrichedHandoff;
}

export interface ResolveHandoffTargetParams {
  store: AiStudioStore;
  projectId: string;
  handoffRef?: string;
  jobId?: string;
  stepId?: string;
}

/**
 * Layer-1 strict attribution verification before reading or importing any handoff step.
 * Prevents cross-project theft, wrong-job imports, or importing into non-handoff steps.
 */
export function resolveAndVerifyHandoffTarget(
  params: ResolveHandoffTargetParams,
): AiStudioHandoffStepView {
  const { store, projectId } = params;
  const rawRef = params.handoffRef?.trim();
  const rawJobId = params.jobId?.trim();
  const rawStepId = params.stepId?.trim();

  if (!rawRef && !(rawJobId && rawStepId)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "请提供待接手凭据引用（handoffRef），或同时提供 jobId 与 stepId。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先通过 hub_handoff(list_handoffs) 或 hub_jobs 确认目标待接手步骤标识。",
    });
  }

  if (rawRef) {
    const validatedRef = validateHandoffRef(rawRef);
    const ownership = store.checkHandoffRefOwnership(validatedRef);
    if (!ownership.exists) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_NOT_FOUND,
        message: `未找到接手凭据 ${validatedRef} 对应的待接手步骤。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请刷新任务列表确认正确的 handoffRef。",
      });
    }
    if (ownership.projectId !== projectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
        message: `接手凭据 ${validatedRef} 不属于当前项目（严禁跨项目读取或导入网页结果）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先切换到该任务所属项目后再执行操作。",
      });
    }
    if (rawJobId && ownership.jobId !== rawJobId) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
        message: `接手凭据 ${validatedRef} 归属与传入的 jobId（${sanitizeDisplayText(
          rawJobId,
          48,
        )}）不匹配，已拒绝导入（下游未触发）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对目标任务编号与接手凭据后再导入。",
      });
    }
    if (rawStepId && ownership.stepId !== rawStepId) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
        message: `接手凭据 ${validatedRef} 归属与传入的 stepId（${sanitizeDisplayText(
          rawStepId,
          48,
        )}）不匹配，已拒绝导入（下游未触发）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对目标步骤编号与接手凭据后再导入。",
      });
    }

    const handoff = store.getHandoffByRef(projectId, validatedRef);
    if (!handoff) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_NOT_FOUND,
        message: `当前项目中未找到接手凭据 ${validatedRef}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认项目选择正确后重试。",
      });
    }
    return handoff;
  }

  // Lookup by (projectId, jobId, stepId)
  const handoff = store.getHandoffByJobStep(projectId, rawJobId!, rawStepId!);
  if (!handoff) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
      message: `当前项目中未找到任务 ${sanitizeDisplayText(
        rawJobId!,
        48,
      )} / 步骤 ${sanitizeDisplayText(
        rawStepId!,
        48,
      )} 的待接手记录（可能属于其他项目、任务编号错误或该步骤并非 AI Studio 网页接手步骤），已拒绝导入。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请核对当前项目内的等待网页接手任务后再重新导入。",
    });
  }

  return handoff;
}

export interface ValidateAndClaimHandoffImportParams {
  store: AiStudioStore;
  projectId: string;
  handoffRef?: string;
  jobId?: string;
  stepId?: string;
  rawResultText?: string;
  importedResult?: Record<string, unknown>;
  submissionCount?: number;
  now: Date;
}

export interface ValidateAndClaimHandoffImportResult {
  alreadyImported: boolean;
  handoff: AiStudioHandoffStepView;
  validatedResult: AiStudioValidatedAnalysisResult;
  resultSummary: string;
  artifactId: string;
  localCounter: AiStudioLocalModelCounter;
}

/**
 * Performs attribution check -> idempotency short-circuit -> 4-layer validation -> atomic CAS claim
 * + local_counter increment! Guarantees strictly-once import & downstream trigger.
 */
export function validateAndClaimHandoffImport(
  params: ValidateAndClaimHandoffImportParams,
): ValidateAndClaimHandoffImportResult {
  const nowIso = params.now.toISOString();
  const handoff = resolveAndVerifyHandoffTarget({
    store: params.store,
    projectId: params.projectId,
    handoffRef: params.handoffRef,
    jobId: params.jobId,
    stepId: params.stepId,
  });

  if (handoff.status === "cancelled") {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: `待接手步骤 ${handoff.jobId} / ${handoff.stepId} 所属任务已取消，无法导入结果或触发下游步骤。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "如需重新分析，请重新规划并提交任务。",
    });
  }

  // Idempotent repeat import protection BEFORE validation mutates counters or triggers downstream!
  // V18 (#38): Still verify embedded attribution if caller provided JSON with a mismatched jobId/stepId/projectId/handoffRef.
  if (handoff.status === "imported") {
    if (params.importedResult !== undefined || (params.rawResultText && params.rawResultText.trim().length > 0)) {
      try {
        const candidateObj = extractStructuredJsonObject({
          rawResultText: params.rawResultText,
          importedResult: params.importedResult,
        });
        assertEmbeddedAttributionMatches(candidateObj, {
          projectId: handoff.projectId,
          jobId: handoff.jobId,
          stepId: handoff.stepId,
          handoffRef: handoff.handoffRef,
        });
      } catch (err) {
        if (err instanceof HubError && err.code === HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH) {
          throw err;
        }
      }
    }
    const existingResult = params.store.getValidatedResultForHandoff(
      params.projectId,
      handoff.handoffRef,
    );
    const dateKey = handoff.localCounterDateKey ?? getLocalDateKey(params.now);
    const claimed = params.store.claimHandoffImportAtomic({
      projectId: params.projectId,
      handoffRef: handoff.handoffRef,
      jobId: handoff.jobId,
      stepId: handoff.stepId,
      validatedResult: existingResult ?? {
        schemaVersion: 1,
        pureDataOnly: true,
        characterFeatures: {
          summary: handoff.importedResultSummary ?? "已完成人工导入",
          outfit: handoff.importedResultSummary ?? "已完成人工导入",
          palette: [],
        },
        basePrompt: "已导入",
        variations: [],
        sanitizedWarnings: [],
        rejectedPrivilegePatterns: [],
        resultSha256: handoff.importedResultSha256 ?? "",
      },
      resultSummary: handoff.importedResultSummary ?? "已完成人工导入",
      artifactId: handoff.importedArtifactId ?? `art_${crypto.randomBytes(6).toString("hex")}`,
      counterDelta: params.submissionCount ?? 1,
      dateKey,
      nowIso,
    });

    return {
      alreadyImported: true,
      handoff: claimed.handoff,
      validatedResult: claimed.validatedResult,
      resultSummary: claimed.handoff.importedResultSummary ?? "已完成人工导入（幂等保护）",
      artifactId: claimed.handoff.importedArtifactId ?? "",
      localCounter: claimed.localCounter,
    };
  }

  // Run ironclad 4-layer validation (attribution, JSON structure, required fields & count, pure-data anti-injection)
  let outcome: ValidatedImportOutcome;
  try {
    outcome = validateAndSanitizeImportedAnalysis({
      expected: {
        projectId: handoff.projectId,
        jobId: handoff.jobId,
        stepId: handoff.stepId,
        handoffRef: handoff.handoffRef,
      },
      expectedVariationCount: handoff.expectedVariationCount,
      requiredFields: handoff.requiredFields,
      rawResultText: params.rawResultText,
      importedResult: params.importedResult,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    params.store.recordHandoffValidationFailure(
      params.projectId,
      handoff.handoffRef,
      msg,
      nowIso,
    );
    throw error;
  }

  const artifactId = `art_${crypto.randomBytes(6).toString("hex")}`;
  const dateKey = getLocalDateKey(params.now);

  // Atomic CAS waiting_handoff -> imported + local_counter increment!
  const claimed = params.store.claimHandoffImportAtomic({
    projectId: params.projectId,
    handoffRef: handoff.handoffRef,
    jobId: handoff.jobId,
    stepId: handoff.stepId,
    validatedResult: outcome.validated,
    resultSummary: outcome.summary,
    artifactId,
    counterDelta: params.submissionCount ?? 1,
    dateKey,
    nowIso,
  });

  return {
    alreadyImported: claimed.alreadyImported,
    handoff: claimed.handoff,
    validatedResult: claimed.validatedResult,
    resultSummary: outcome.summary,
    artifactId: claimed.handoff.importedArtifactId ?? artifactId,
    localCounter: claimed.localCounter,
  };
}

/**
 * Enriches a JobDetailView with AI Studio handoff & auto-permit details, executionOrigin badges
 * (`manual_handoff` vs `automated`), verificationSource (`playground_auto_verified` / `playground_auto_reconciled`
 * / `manual_handoff`), completedAt timestamps, and countSource (`local_counter`).
 */
export function enrichJobDetailWithHandoffs(
  detail: JobDetailView,
  store?: AiStudioStore | null,
): JobDetailView {
  const handoffs = store ? store.listHandoffsForJob(detail.projectId, detail.jobId) : [];
  const permits = store ? store.listStepPermitsForJob(detail.projectId, detail.jobId) : [];

  const handoffByStep = new Map<string, AiStudioHandoffStepView>();
  for (const h of handoffs) {
    handoffByStep.set(h.stepId, h);
  }

  // Latest permit per stepId (listStepPermitsForJob is ordered updated_at DESC, created_at DESC)
  const permitByStep = new Map<string, AiStudioStepPermitView>();
  for (const p of permits) {
    if (!permitByStep.has(p.stepId)) {
      permitByStep.set(p.stepId, p);
    }
  }

  const enrichedSteps = detail.steps.map((step) => {
    const rawHandoff = handoffByStep.get(step.stepId) ?? null;
    const autoPermit = permitByStep.get(step.stepId) ?? null;
    const autoPermitOwnsExecution = Boolean(
      autoPermit &&
        (autoPermit.status === "completed_verified" ||
          autoPermit.status === "submitting" ||
          autoPermit.status === "reconciling") &&
        rawHandoff?.status !== "imported",
    );

    if (rawHandoff && !autoPermitOwnsExecution) {
      const handoff: AiStudioHandoffStepView = {
        ...rawHandoff,
        verificationSource: "manual_handoff",
        verificationSourceLabel: AI_STUDIO_VERIFICATION_SOURCE_LABELS.manual_handoff,
        ...(autoPermit && autoPermit.status === "fallback_handoff"
          ? {
              fallbackFromAutoPermitId: autoPermit.permitId,
              fallbackReasonCode: autoPermit.fallbackReasonCode,
            }
          : {}),
      };
      const enrichedAttempts = step.attempts.map((att) => ({
        ...att,
        executionOrigin: "manual_handoff" as const,
        executionOriginLabel: EXECUTION_ORIGIN_LABELS.manual_handoff,
        verificationSource: "manual_handoff" as const,
        verificationSourceLabel: AI_STUDIO_VERIFICATION_SOURCE_LABELS.manual_handoff,
        countSource: "local_counter" as const,
        countSourceLabel: METRIC_SOURCE_LABELS.local_counter,
        ...(handoff.importedAt ? { completedAt: handoff.importedAt } : {}),
        ...(handoff.status === "imported"
          ? {
              settlementSource: "local_counter" as const,
              settlementSourceLabel: SETTLEMENT_SOURCE_LABELS.local_counter,
            }
          : {}),
      }));
      return {
        ...step,
        attempts: enrichedAttempts,
        executionOrigin: "manual_handoff" as const,
        executionOriginLabel: EXECUTION_ORIGIN_LABELS.manual_handoff,
        verificationSource: "manual_handoff" as const,
        verificationSourceLabel: AI_STUDIO_VERIFICATION_SOURCE_LABELS.manual_handoff,
        countSource: "local_counter" as const,
        countSourceLabel: METRIC_SOURCE_LABELS.local_counter,
        completedAt: handoff.importedAt ?? step.finishedAt,
        ...(handoff.status === "imported"
          ? {
              settlementSource: "local_counter" as const,
              settlementSourceLabel: SETTLEMENT_SOURCE_LABELS.local_counter,
            }
          : {}),
        handoff,
        autoPermit,
      };
    }

    if (autoPermit) {
      const vSource =
        autoPermit.verificationSource ??
        (autoPermit.status === "completed_verified" ? "playground_auto_verified" : undefined);
      const vSourceLabel = vSource ? AI_STUDIO_VERIFICATION_SOURCE_LABELS[vSource] : undefined;
      const enrichedAttempts = step.attempts.map((att) => ({
        ...att,
        executionOrigin: "automated" as const,
        executionOriginLabel: "自动网页分析",
        ...(vSource ? { verificationSource: vSource, verificationSourceLabel: vSourceLabel } : {}),
        countSource: "local_counter" as const,
        countSourceLabel: METRIC_SOURCE_LABELS.local_counter,
        ...(autoPermit.completedAt ? { completedAt: autoPermit.completedAt } : {}),
        ...(autoPermit.status === "completed_verified"
          ? {
              settlementSource: "local_counter" as const,
              settlementSourceLabel: SETTLEMENT_SOURCE_LABELS.local_counter,
            }
          : {}),
      }));
      return {
        ...step,
        attempts: enrichedAttempts,
        executionOrigin: "automated" as const,
        executionOriginLabel: "自动网页分析",
        ...(vSource ? { verificationSource: vSource, verificationSourceLabel: vSourceLabel } : {}),
        countSource: "local_counter" as const,
        countSourceLabel: METRIC_SOURCE_LABELS.local_counter,
        completedAt: autoPermit.completedAt ?? step.finishedAt,
        ...(autoPermit.status === "completed_verified"
          ? {
              settlementSource: "local_counter" as const,
              settlementSourceLabel: SETTLEMENT_SOURCE_LABELS.local_counter,
            }
          : {}),
        handoff: null,
        autoPermit,
      };
    }

    const enrichedAttempts = step.attempts.map((att) => ({
      ...att,
      executionOrigin: "automated" as const,
      executionOriginLabel: EXECUTION_ORIGIN_LABELS.automated,
    }));
    return {
      ...step,
      attempts: enrichedAttempts,
      executionOrigin: "automated" as const,
      executionOriginLabel: EXECUTION_ORIGIN_LABELS.automated,
      handoff: null,
      autoPermit: null,
    };
  });

  const enrichedArtifacts = detail.artifacts.map((art) => {
    const handoff = handoffByStep.get(art.stepId);
    const permit = permitByStep.get(art.stepId);
    if (permit && permit.status === "completed_verified" && handoff?.status !== "imported") {
      const vSource = permit.verificationSource ?? "playground_auto_verified";
      return {
        ...art,
        executionOrigin: "automated" as const,
        executionOriginLabel: "自动网页分析",
        verificationSource: vSource,
        verificationSourceLabel: AI_STUDIO_VERIFICATION_SOURCE_LABELS[vSource],
        countSource: "local_counter" as const,
        countSourceLabel: METRIC_SOURCE_LABELS.local_counter,
        completedAt: permit.completedAt ?? art.createdAt,
      };
    }
    if (handoff && handoff.status === "imported") {
      return {
        ...art,
        executionOrigin: "manual_handoff" as const,
        executionOriginLabel: EXECUTION_ORIGIN_LABELS.manual_handoff,
        verificationSource: "manual_handoff" as const,
        verificationSourceLabel: AI_STUDIO_VERIFICATION_SOURCE_LABELS.manual_handoff,
        countSource: "local_counter" as const,
        countSourceLabel: METRIC_SOURCE_LABELS.local_counter,
        completedAt: handoff.importedAt ?? art.createdAt,
      };
    }
    return {
      ...art,
      executionOrigin: "automated" as const,
      executionOriginLabel: EXECUTION_ORIGIN_LABELS.automated,
    };
  });

  const waitingHandoffSteps = enrichedSteps
    .map((s) => s.handoff)
    .filter((h): h is AiStudioHandoffStepView => Boolean(h && h.status === "waiting_handoff"));

  return {
    ...detail,
    steps: enrichedSteps,
    artifacts: enrichedArtifacts,
    waitingHandoffSteps,
  };
}

export function enrichArtifactsWithHandoffs(
  artifacts: JobArtifactView[],
  projectId: string,
  store?: AiStudioStore | null,
): JobArtifactView[] {
  if (artifacts.length === 0) {
    return artifacts;
  }
  const handoffs = store ? store.listHandoffs(projectId) : [];
  const permits = store ? store.listStepPermits(projectId, { limit: 50 }) : [];
  const handoffMap = new Map(handoffs.map((h) => [`${h.jobId}::${h.stepId}`, h]));
  const permitMap = new Map<string, AiStudioStepPermitView>();
  for (const p of permits) {
    const key = `${p.jobId}::${p.stepId}`;
    if (!permitMap.has(key)) {
      permitMap.set(key, p);
    }
  }

  return artifacts.map((art) => {
    const key = `${art.jobId}::${art.stepId}`;
    const handoff = handoffMap.get(key);
    const permit = permitMap.get(key);
    if (permit && permit.status === "completed_verified" && handoff?.status !== "imported") {
      const vSource = permit.verificationSource ?? "playground_auto_verified";
      return {
        ...art,
        executionOrigin: "automated" as const,
        executionOriginLabel: "自动网页分析",
        verificationSource: vSource,
        verificationSourceLabel: AI_STUDIO_VERIFICATION_SOURCE_LABELS[vSource],
        countSource: "local_counter" as const,
        countSourceLabel: METRIC_SOURCE_LABELS.local_counter,
        completedAt: permit.completedAt ?? art.createdAt,
      };
    }
    if (handoff && handoff.status === "imported") {
      return {
        ...art,
        executionOrigin: "manual_handoff" as const,
        executionOriginLabel: EXECUTION_ORIGIN_LABELS.manual_handoff,
        verificationSource: "manual_handoff" as const,
        verificationSourceLabel: AI_STUDIO_VERIFICATION_SOURCE_LABELS.manual_handoff,
        countSource: "local_counter" as const,
        countSourceLabel: METRIC_SOURCE_LABELS.local_counter,
        completedAt: handoff.importedAt ?? art.createdAt,
      };
    }
    return {
      ...art,
      executionOrigin: "automated" as const,
      executionOriginLabel: EXECUTION_ORIGIN_LABELS.automated,
    };
  });
}
