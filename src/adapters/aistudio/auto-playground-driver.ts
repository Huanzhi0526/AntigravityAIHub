import crypto from "node:crypto";
import type { PlanStepInput, PolicyEngine } from "../../policy/index.js";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type AiStudioAutomationCapabilitySummary,
  type AiStudioStepPermitView,
  type AiStudioValidatedAnalysisResult,
  type HubErrorCode,
} from "../../shared/index.js";
import type {
  RemoteAttemptLookupContext,
  RemoteAttemptLookupResult,
  SimulatedArtifactDraft,
  StepExecutionContext,
  StepExecutionDriver,
  StepExecutionOutcome,
  StepLiveQuote,
  StepQuoteContext,
} from "../../worker/types.js";
import { inspectLocalAttachments } from "./attachments.js";
import { buildDefaultAnalysisPrompt } from "./handoff-step-driver.js";
import {
  validateAndSanitizeImportedAnalysis,
  type ValidatedImportOutcome,
} from "./result-importer.js";
import { PURE_PLAYGROUND_URL, assertNoSensitiveLeakage, sanitizeModelName } from "./sanitizer.js";
import {
  issueOneTimeStepPermit,
  verifyStepPermitGate,
  type PlaygroundDomObservation,
} from "./step-permit.js";
import { AiStudioStore, getLocalDateKey } from "./store.js";

export interface PlaygroundBridgeCapabilities {
  connected: boolean;
  permitBindingReliable: boolean;
  antiDuplicateGuardAvailable: boolean;
  description: string;
}

export interface PlaygroundFillAndAttachResult {
  filled: boolean;
  attachedCount: number;
  boundPermitNonce: string | null;
  sessionRef: string | null;
}

export type PlaygroundSubmitAndReadbackResult =
  | {
      status: "completed";
      remoteSessionRef: string;
      rawOutputText: string;
      completedAt: string;
      submitClickCount: number;
    }
  | {
      status: "disconnected_after_submit";
      remoteSessionRef: string | null;
      reason: string;
      submitClickCount: number;
    }
  | {
      status: "aborted_before_submit";
      code: HubErrorCode;
      reason: string;
      submitClickCount: 0;
    };

export type PlaygroundSessionLookupResult =
  | {
      state: "found_output";
      remoteSessionRef: string;
      rawOutputText: string;
      completedAt: string;
    }
  | {
      state: "still_running";
      remoteSessionRef: string;
      note: string;
    }
  | {
      state: "confirmed_not_submitted";
      note: string;
    }
  | {
      state: "unknown";
      remoteSessionRef?: string | null;
      note: string;
    };

/**
 * Pluggable host browser execution bridge for verified normal Playground sessions.
 * NOTE: `liveOnlineVerified` MUST stay `false` unless real online aistudio.google.com
 * has been independently verified under explicit user authorization & test budget.
 */
export interface PlaygroundAutomationBridge {
  readonly id: string;
  readonly kind: "local_mock_chromium" | "host_browser_adapter" | "test_double";
  readonly liveOnlineVerified: false;
  getCapabilities(): PlaygroundBridgeCapabilities;
  observePage(params: {
    permitId: string;
    permitNonce: string;
    stage: "pre_upload" | "pre_submit" | "reconcile";
  }): Promise<PlaygroundDomObservation>;
  fillAndAttach(params: {
    permitId: string;
    permitNonce: string;
    targetModel: string;
    promptText: string;
    attachmentRealPaths: string[];
    attachmentSha256List: string[];
  }): Promise<PlaygroundFillAndAttachResult>;
  submitAndReadback(params: {
    permitId: string;
    permitNonce: string;
    antiDuplicateLockKey: string;
    targetModel: string;
    expectedVariationCount: number;
    onBeforeClickSubmit: () => Promise<void>;
  }): Promise<PlaygroundSubmitAndReadbackResult>;
  lookupExistingSessionResult?(params: {
    permitId: string;
    permitNonce: string | null;
    remoteSessionRef: string | null;
    expectedAccountAlias: string;
    targetModel: string;
  }): Promise<PlaygroundSessionLookupResult>;
}

export interface AutoAnalysisArtifactBuildParams {
  projectId: string;
  jobId: string;
  stepId: string;
  outputDir: string;
  permitId: string;
  draftId: string;
  expectedAccountAlias: string;
  targetModel: string;
  remoteSessionRef: string | null;
  verificationSource: "playground_auto_verified" | "playground_auto_reconciled";
  completedAt: string;
  localCounterDateKey: string;
  localCounterValueAfter: number;
  validated: AiStudioValidatedAnalysisResult;
}

export function buildAutoAnalysisArtifactDraft(
  params: AutoAnalysisArtifactBuildParams,
): SimulatedArtifactDraft {
  const normalizedOutDir =
    params.outputDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
  const relativePath = `${normalizedOutDir}/${params.jobId}/${params.stepId}/analysis-auto-result.json`;
  const payloadObj = {
    schemaVersion: 1,
    pureDataOnly: true,
    executionOrigin: "automated" as const,
    verificationSource: params.verificationSource,
    countSource: "local_counter" as const,
    projectId: params.projectId,
    jobId: params.jobId,
    stepId: params.stepId,
    permitId: params.permitId,
    draftId: params.draftId,
    expectedAccountAlias: params.expectedAccountAlias,
    targetModel: params.targetModel,
    remoteSessionRef: params.remoteSessionRef,
    completedAt: params.completedAt,
    localCounterDateKey: params.localCounterDateKey,
    localCounterValueAfter: params.localCounterValueAfter,
    result: params.validated,
  };
  assertNoSensitiveLeakage(payloadObj);

  const bytes = Buffer.from(JSON.stringify(payloadObj, null, 2) + "\n", "utf-8");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const sourceLabel =
    params.verificationSource === "playground_auto_reconciled"
      ? "Playground 失联对账找回（playground_auto_reconciled）"
      : "Playground 自动回读校验（playground_auto_verified）";

  return {
    kind: "analysis_report",
    title: sanitizeDisplayText(
      `AI Studio 自动网页分析结果（${params.targetModel} · ${params.validated.variations.length} 条构图）`,
      120,
    ),
    relativePath,
    mimeType: "application/json",
    sizeBytes: bytes.byteLength,
    sha256,
    verificationStatus: "verified",
    verificationNote: sanitizeDisplayText(
      `自动网页分析（automated）· ${sourceLabel} · 归属/格式/必填项/精确 ${
        params.validated.variations.length
      } 条构图校验通过 · 计数来源：本机计数（local_counter） · 完成时间 ${params.completedAt}${
        params.validated.rejectedPrivilegePatterns.length > 0
          ? ` · 已过滤 ${params.validated.rejectedPrivilegePatterns.length} 项非数据越权指令`
          : ""
      }`,
      200,
    ),
    remoteRef: params.remoteSessionRef ?? params.permitId,
    remoteArtifactRef: params.remoteSessionRef ?? params.permitId,
    contentBytes: bytes,
    isSimulated: false,
  };
}

export interface AiStudioAutoPlaygroundDriverOptions {
  store: AiStudioStore;
  policyEngine: PolicyEngine;
  bridge?: PlaygroundAutomationBridge | null;
  clock?: () => Date;
}

export class AiStudioAutoPlaygroundDriver implements StepExecutionDriver {
  readonly mode = "real" as const;
  private readonly store: AiStudioStore;
  private readonly policyEngine: PolicyEngine;
  private bridge: PlaygroundAutomationBridge | null;
  private readonly clock: () => Date;

  constructor(options: AiStudioAutoPlaygroundDriverOptions) {
    this.store = options.store;
    this.policyEngine = options.policyEngine;
    this.bridge = options.bridge ?? null;
    this.clock = options.clock ?? (() => new Date());
  }

  setBridge(bridge: PlaygroundAutomationBridge | null): void {
    this.bridge = bridge;
  }

  getBridge(): PlaygroundAutomationBridge | null {
    return this.bridge;
  }

  /**
   * Honest capability snapshot for AI Studio overview & panel display.
   * Defaults to safely DISABLED (`autoRunEnabled: false`, `capabilityStatusLabel: "需网页接手..."`)
   * unless a verified automation bridge with reliable permit binding & anti-duplicate guard is attached.
   */
  getAutomationCapability(projectId: string | null): AiStudioAutomationCapabilitySummary {
    const caps = this.bridge ? this.bridge.getCapabilities() : null;
    const bridgeConnected = Boolean(this.bridge && caps?.connected);
    const permitBindingReliable = Boolean(bridgeConnected && caps?.permitBindingReliable);
    const antiDuplicateGuardAvailable = Boolean(
      bridgeConnected && caps?.antiDuplicateGuardAvailable,
    );
    const autoRunEnabled = Boolean(
      bridgeConnected && permitBindingReliable && antiDuplicateGuardAvailable,
    );

    const recentPermits = projectId ? this.store.listStepPermits(projectId, { limit: 10 }) : [];
    const activePermitsCount = recentPermits.filter(
      (p) =>
        p.status === "issued" ||
        p.status === "pre_upload_verified" ||
        p.status === "pre_submit_verified" ||
        p.status === "submitting",
    ).length;
    const reconcilingPermitsCount = recentPermits.filter((p) => p.status === "reconciling").length;
    const fallbackToHandoffCount = recentPermits.filter(
      (p) => p.status === "fallback_handoff",
    ).length;
    const completedAutoCount = recentPermits.filter(
      (p) => p.status === "completed_verified",
    ).length;

    let disabledReason: string | null = null;
    if (!this.bridge) {
      disabledReason =
        "默认安全关闭：尚未接入经核实的宿主浏览器自动化桥接（真实在线 aistudio.google.com 自动化尚未授权实测，自动步骤将无损回落为人工网页接手）。";
    } else if (!caps?.connected) {
      disabledReason = `宿主浏览器桥接（${this.bridge.id}）当前未连接，自动分析已安全停用并回落人工交接。`;
    } else if (!caps.permitBindingReliable) {
      disabledReason =
        "宿主浏览器当前无法可靠绑定一次性步骤许可，自动分析已安全关闭并回落人工交接。";
    } else if (!caps.antiDuplicateGuardAvailable) {
      disabledReason =
        "宿主浏览器当前无法保证防重复提交锁，自动分析已安全关闭并回落人工交接。";
    }

    const capabilityStatusLabel = autoRunEnabled
      ? "已核实普通会话可自动分析（受控桥接 · 真实在线未实测）"
      : "需网页接手（自动运行默认安全关闭）";

    return {
      autoRunEnabled,
      bridgeConnected,
      bridgeKind: this.bridge ? this.bridge.kind : "none",
      permitBindingReliable,
      antiDuplicateGuardAvailable,
      liveOnlinePlaygroundVerified: false,
      capabilityStatusLabel,
      disabledReason,
      activePermitsCount,
      reconcilingPermitsCount,
      fallbackToHandoffCount,
      completedAutoCount,
      recentPermits,
    };
  }

  /**
   * Determines whether this driver should handle a given `aistudio:analyze` step.
   * Only routes steps explicitly asking for automated/hybrid Playground execution
   * (`handoffMode === "auto_or_handoff"` or `executionChannel === "playground_auto"`).
   * Preserves 100% compatibility with T13 `manual_handoff` steps and T06–T08 simulated steps!
   */
  shouldHandleStep(step: PlanStepInput): boolean {
    if (step.platform !== "aistudio" || step.action !== "aistudio:analyze") {
      return false;
    }
    if (step.handoffMode === "manual_handoff") {
      return false;
    }
    if (step.executionChannel === "simulated") {
      return false;
    }
    return step.executionChannel === "playground_auto" || step.handoffMode === "auto_or_handoff";
  }

  shouldHandleAiStudioAutoStep(step: PlanStepInput): boolean {
    return this.shouldHandleStep(step);
  }

  resolveStepMode(_projectId: string, step: PlanStepInput): "simulated" | "real" {
    return this.shouldHandleStep(step) ? "real" : "simulated";
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    const projectState = this.store.getProjectState(ctx.projectId);
    const obs = projectState?.observation ?? null;
    const billingStatus =
      obs?.billingState === "free_tier_verified"
        ? "free_playground_verified"
        : obs?.billingState === "paid_key_detected"
          ? "paid_key"
          : (ctx.step.billingStatus ?? "unknown");

    return {
      known: true,
      billingStatus,
      note: this.bridge
        ? "AI Studio 受控自动分析：已注册可插拔桥接，将在上传前与提交前执行双阶段实时页面复查；任意风险命中自动无损降级为人工网页接手。"
        : "AI Studio 自动运行默认安全关闭：未接入已核实宿主浏览器桥接，执行阶段将无损降级为人工网页接手（自动提交 0 次）。",
    };
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    const now = this.clock();
    const nowIso = now.toISOString();
    const spec = ctx.step;
    const targetModel =
      sanitizeModelName(spec.modelId) ??
      this.store.getProjectState(ctx.projectId)?.observation?.selectedModel ??
      "gemini-2.5-pro";
    const expectedVariationCount = Math.max(
      1,
      Math.min(20, Math.floor(spec.expectedVariationCount ?? 4)),
    );
    const requiredFields =
      spec.requiredResultFields && spec.requiredResultFields.length > 0
        ? [...spec.requiredResultFields]
        : ["characterFeatures", "basePrompt", "variations"];

    // 1. Ensure a project-scoped local draft exists BEFORE touching any browser so fallback is ALWAYS lossless!
    const resolvedDraft = this.ensureDraftForStep(ctx.projectId, spec, targetModel, expectedVariationCount);

    // 2. Check bridge availability & capabilities BEFORE issuing/running anything
    const capSummary = this.getAutomationCapability(ctx.projectId);
    if (!this.bridge || !capSummary.autoRunEnabled) {
      return {
        outcome: "fallback_to_handoff",
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        reason:
          capSummary.disabledReason ??
          "当前未启用经核实的 AI Studio 自动浏览器能力，已立即停止自动操作（自动提交 0 次、付费 API 回退 0 次）并无损转为人工网页接手。",
        nextAction: `已保留本地草稿（${resolvedDraft.draftId}）与预检附件清单，请复制提示词打开纯净入口 ${PURE_PLAYGROUND_URL} 手动运行并导入结果。`,
        riskBlockSummaries: [
          capSummary.disabledReason ?? "AI Studio 自动运行能力未核实/默认关闭，已安全回落人工交接。",
        ],
      };
    }

    // 3. Issue 4-element-bound One-Time Step Permit (account + model + attachment SHA-256s + single-use nonce quota)
    let issued;
    try {
      issued = issueOneTimeStepPermit({
        store: this.store,
        policyEngine: this.policyEngine,
        projectId: ctx.projectId,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        attemptId: ctx.attemptId,
        draftId: resolvedDraft.draftId,
        targetModel,
        attachmentPaths: spec.inputs,
        preInspectedAttachments: resolvedDraft.attachments,
        maxSubmissions: 1,
        now,
      });
    } catch (error) {
      const code = error instanceof HubError ? error.code : HUB_ERROR_CODES.PERMIT_INVALID;
      const reason = error instanceof Error ? error.message : String(error);
      const nextAction =
        error instanceof HubError
          ? error.nextAction
          : "已保留本地草稿并降级为人工网页接手，请核对策略与附件后手动运行。";
      return {
        outcome: "fallback_to_handoff",
        code,
        reason: `一次性步骤许可签发未通过（自动提交 0 次、付费 API 回退 0 次）：${reason}`,
        nextAction,
        riskBlockSummaries: [`许可签发拦截 [${code}]：${reason}`],
      };
    }

    const { permit, permitNonce, antiDuplicateLockKey } = issued;

    // 4. STAGE 1 GATE — PRE-UPLOAD mandatory re-verification!
    let preUploadObs: PlaygroundDomObservation;
    try {
      preUploadObs = await this.bridge.observePage({
        permitId: permit.permitId,
        permitNonce,
        stage: "pre_upload",
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.store.revokePermitForHandoffFallbackAtomic({
        projectId: ctx.projectId,
        permitId: permit.permitId,
        code: HUB_ERROR_CODES.PAGE_STRUCTURE_CHANGED,
        reason: `上传前无法读取页面状态（${msg}），已作废许可并无损转为人工网页接手。`,
        nowIso: this.clock().toISOString(),
      });
      return {
        outcome: "fallback_to_handoff",
        code: HUB_ERROR_CODES.PAGE_STRUCTURE_CHANGED,
        reason: `上传前观测页面失败（${msg}），已中止自动操作（上传 0 次、提交 0 次）并降级为人工交接。`,
        nextAction: `请使用保留的本地草稿（${resolvedDraft.draftId}）打开纯净入口 ${PURE_PLAYGROUND_URL} 手动运行并导入结果。`,
        permitId: permit.permitId,
        riskBlockSummaries: [`上传前页面观测失败：${msg}`],
      };
    }

    const preUploadGate = verifyStepPermitGate({
      store: this.store,
      policyEngine: this.policyEngine,
      projectId: ctx.projectId,
      permitId: permit.permitId,
      permitNonce,
      stage: "pre_upload",
      observation: preUploadObs,
      attachmentPaths: spec.inputs,
      autoRunEnabled: this.getAutomationCapability(ctx.projectId).autoRunEnabled,
      requestedSubmissions: spec.submissionCount ?? 1,
      now: this.clock(),
    });

    if (!preUploadGate.passed) {
      return {
        outcome: "fallback_to_handoff",
        code: preUploadGate.code,
        reason: preUploadGate.reason,
        nextAction: preUploadGate.nextAction,
        permitId: permit.permitId,
        riskBlockSummaries: preUploadGate.riskBlockSummaries,
      };
    }

    // 5. Fill prompt, select target model, bind one-time nonce, & attach verified local files (ZERO submit clicks yet!)
    let fillRes;
    try {
      fillRes = await this.bridge.fillAndAttach({
        permitId: permit.permitId,
        permitNonce,
        targetModel,
        promptText: resolvedDraft.promptText,
        attachmentRealPaths: [...(spec.inputs ?? [])],
        attachmentSha256List: permit.boundAttachments.map((a) => a.sha256),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.store.revokePermitForHandoffFallbackAtomic({
        projectId: ctx.projectId,
        permitId: permit.permitId,
        code: HUB_ERROR_CODES.PAGE_STRUCTURE_CHANGED,
        reason: `网页填表/挂载附件阶段失败（${msg}），未点击提交（提交次数 0），已作废许可并降级为人工接手。`,
        nowIso: this.clock().toISOString(),
      });
      return {
        outcome: "fallback_to_handoff",
        code: HUB_ERROR_CODES.PAGE_STRUCTURE_CHANGED,
        reason: `网页填表或附件挂载异常（${msg}），已在点击提交前中止（自动提交 0 次）并降级为人工接手。`,
        nextAction: `已保留本地草稿与附件清单，请手动打开纯净普通 Playground 完成后导入结果。`,
        permitId: permit.permitId,
        riskBlockSummaries: [`填表/挂载阶段异常：${msg}`],
      };
    }

    if (!fillRes.filled || (fillRes.boundPermitNonce && fillRes.boundPermitNonce !== permitNonce)) {
      const detail = !fillRes.filled
        ? "浏览器未能完成提示词填表或附件挂载"
        : "浏览器未能可靠绑定本次一次性步骤许可令牌";
      this.store.revokePermitForHandoffFallbackAtomic({
        projectId: ctx.projectId,
        permitId: permit.permitId,
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        reason: `${detail}，已在点击提交前中止（自动提交 0 次）并无损降级为人工接手。`,
        nowIso: this.clock().toISOString(),
      });
      return {
        outcome: "fallback_to_handoff",
        code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
        reason: `${detail}，已在点击提交前停止自动操作（自动提交 0 次）并转为人工接手。`,
        nextAction: "请使用保留的本地草稿手动运行并导入结果。",
        permitId: permit.permitId,
        riskBlockSummaries: [detail],
      };
    }

    // 6. STAGE 2 GATE — PRE-SUBMIT mandatory re-verification right before clicking Run!
    let preSubmitObs: PlaygroundDomObservation;
    try {
      preSubmitObs = await this.bridge.observePage({
        permitId: permit.permitId,
        permitNonce,
        stage: "pre_submit",
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.store.revokePermitForHandoffFallbackAtomic({
        projectId: ctx.projectId,
        permitId: permit.permitId,
        code: HUB_ERROR_CODES.PAGE_STRUCTURE_CHANGED,
        reason: `提交前二次复查无法读取页面状态（${msg}），未点击提交（提交次数 0），已作废许可并转为人工接手。`,
        nowIso: this.clock().toISOString(),
      });
      return {
        outcome: "fallback_to_handoff",
        code: HUB_ERROR_CODES.PAGE_STRUCTURE_CHANGED,
        reason: `提交前页面复查失败（${msg}），已在点击提交前中止（自动提交 0 次）并降级为人工接手。`,
        nextAction: "已保留本地草稿，请在普通 Playground 手动确认并运行后导入。",
        permitId: permit.permitId,
        riskBlockSummaries: [`提交前页面复查失败：${msg}`],
      };
    }

    const preSubmitGate = verifyStepPermitGate({
      store: this.store,
      policyEngine: this.policyEngine,
      projectId: ctx.projectId,
      permitId: permit.permitId,
      permitNonce,
      stage: "pre_submit",
      observation: {
        ...preSubmitObs,
        boundPermitNonce: preSubmitObs.boundPermitNonce ?? fillRes.boundPermitNonce,
      },
      attachmentPaths: spec.inputs,
      autoRunEnabled: this.getAutomationCapability(ctx.projectId).autoRunEnabled,
      requestedSubmissions: spec.submissionCount ?? 1,
      now: this.clock(),
    });

    if (!preSubmitGate.passed) {
      return {
        outcome: "fallback_to_handoff",
        code: preSubmitGate.code,
        reason: preSubmitGate.reason,
        nextAction: preSubmitGate.nextAction,
        permitId: permit.permitId,
        riskBlockSummaries: preSubmitGate.riskBlockSummaries,
      };
    }

    // 7. IRREVERSIBLE SUBMIT & READBACK under atomic anti-duplicate lock!
    let enteredSubmitting = false;
    let submitResult: PlaygroundSubmitAndReadbackResult;
    try {
      submitResult = await this.bridge.submitAndReadback({
        permitId: permit.permitId,
        permitNonce,
        antiDuplicateLockKey,
        targetModel,
        expectedVariationCount,
        onBeforeClickSubmit: async () => {
          const lockNowIso = this.clock().toISOString();
          this.store.lockPermitForSubmissionAtomic({
            projectId: ctx.projectId,
            permitId: permit.permitId,
            permitNonce,
            antiDuplicateLockKey,
            remoteSessionRef: fillRes.sessionRef ?? preSubmitObs.sessionRef ?? null,
            nowIso: lockNowIso,
          });
          enteredSubmitting = true;
          ctx.onSubmitted?.({
            remoteRef: fillRes.sessionRef ?? permit.permitId,
          });
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!enteredSubmitting) {
        this.store.revokePermitForHandoffFallbackAtomic({
          projectId: ctx.projectId,
          permitId: permit.permitId,
          code: HUB_ERROR_CODES.PAGE_STRUCTURE_CHANGED,
          reason: `点击提交前执行器异常（${msg}），提交次数 0，已作废许可并降级为人工接手。`,
          nowIso: this.clock().toISOString(),
        });
        return {
          outcome: "fallback_to_handoff",
          code: HUB_ERROR_CODES.PAGE_STRUCTURE_CHANGED,
          reason: `提交前执行器异常（${msg}，自动提交 0 次），已无损降级为人工网页接手。`,
          nextAction: "请使用保留的本地草稿手动运行并导入结果。",
          permitId: permit.permitId,
        };
      }

      // CRITICAL: Already entered submitting -> MUST transition to `reconciling` (NEVER downgrade to waiting_handoff!)
      const reconcileReason = `请求可能已在 Playground 提交后失联或超时（${msg}）。严禁盲目重复提交以免重复扣减每日限额！请先在原 Playground 页面核对生成历史或回读原结果。`;
      this.store.markPermitReconcilingAtomic({
        projectId: ctx.projectId,
        permitId: permit.permitId,
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        reason: reconcileReason,
        remoteSessionRef: fillRes.sessionRef ?? null,
        nowIso: this.clock().toISOString(),
      });
      return {
        outcome: "unknown_submission",
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        reason: reconcileReason,
        nextAction: `请先在原 Playground 页面核对生成历史（${PURE_PLAYGROUND_URL}），找回原输出后执行对账核清（reconcile / reconcile_auto_result），切勿盲目重复提交！`,
        remoteRef: fillRes.sessionRef ?? permit.permitId,
      };
    }

    if (submitResult.status === "aborted_before_submit") {
      if (!enteredSubmitting) {
        this.store.revokePermitForHandoffFallbackAtomic({
          projectId: ctx.projectId,
          permitId: permit.permitId,
          code: submitResult.code,
          reason: submitResult.reason,
          nowIso: this.clock().toISOString(),
        });
        return {
          outcome: "fallback_to_handoff",
          code: submitResult.code,
          reason: submitResult.reason,
          nextAction: "已保留本地草稿与预检附件清单，请通过纯净入口手动完成后导入结果。",
          permitId: permit.permitId,
          riskBlockSummaries: [submitResult.reason],
        };
      }
      // Safety net if lock was somehow acquired before abort
      const reason = `提交临界点状态不明（${submitResult.reason}），已转入待对账防止重复提交。`;
      this.store.markPermitReconcilingAtomic({
        projectId: ctx.projectId,
        permitId: permit.permitId,
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        reason,
        nowIso: this.clock().toISOString(),
      });
      return {
        outcome: "unknown_submission",
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        reason,
        nextAction: `请先在原 Playground 页面核对历史（${PURE_PLAYGROUND_URL}），切勿盲目重复提交。`,
        remoteRef: permit.permitId,
      };
    }

    if (submitResult.status === "disconnected_after_submit") {
      const reason = `请求可能已在 Playground 提交后失联（${submitResult.reason}）。严禁退回重填或盲目重复提交，请先在原页面核对生成历史或回读原结果！`;
      this.store.markPermitReconcilingAtomic({
        projectId: ctx.projectId,
        permitId: permit.permitId,
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        reason,
        remoteSessionRef: submitResult.remoteSessionRef ?? fillRes.sessionRef ?? null,
        nowIso: this.clock().toISOString(),
      });
      return {
        outcome: "unknown_submission",
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        reason,
        nextAction: `请先在原 Playground 页面核对生成历史（${PURE_PLAYGROUND_URL}），找回原结果后通过 hub_control(reconcile) 或 hub_handoff(reconcile_auto_result) 完成核清，切勿盲目重复提交！`,
        remoteRef: submitResult.remoteSessionRef ?? fillRes.sessionRef ?? permit.permitId,
      };
    }

    // 8. Automatic readback received -> MUST pass ironclad 4-layer pure-data validation before advancing downstream!
    let validatedOutcome: ValidatedImportOutcome;
    try {
      validatedOutcome = validateAndSanitizeImportedAnalysis({
        expected: {
          projectId: ctx.projectId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          handoffRef: permit.permitId,
        },
        expectedVariationCount,
        requiredFields,
        rawResultText: submitResult.rawOutputText,
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const reason = `Playground 已提交并收到回读，但输出未通过结构校验（已阻断下游派发，严禁盲目重复提交）：${errMsg}`;
      this.store.markPermitReconcilingAtomic({
        projectId: ctx.projectId,
        permitId: permit.permitId,
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        reason,
        remoteSessionRef: submitResult.remoteSessionRef,
        nowIso: this.clock().toISOString(),
      });
      return {
        outcome: "unknown_submission",
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        reason,
        nextAction: `已阻断下游 Flow/Colab 步骤，切勿盲目再次提交；请在原 Playground 会话人工核对完整结构化 JSON 后调用 hub_handoff(reconcile_auto_result) 核清继续。`,
        remoteRef: submitResult.remoteSessionRef,
      };
    }

    const completedAt = submitResult.completedAt || this.clock().toISOString();
    const dateKey = getLocalDateKey(new Date(completedAt));
    const submissionCount = Math.max(1, spec.submissionCount ?? 1);
    const artifactIdPlaceholder = `art_${crypto.randomBytes(6).toString("hex")}`;

    // Atomically complete permit & increment per-model local_counter ONCE!
    const completed = this.store.completeAutoPermitAtomic({
      projectId: ctx.projectId,
      permitId: permit.permitId,
      verificationSource: "playground_auto_verified",
      remoteSessionRef: submitResult.remoteSessionRef,
      artifactId: artifactIdPlaceholder,
      resultSha256: validatedOutcome.validated.resultSha256,
      resultSummary: validatedOutcome.summary,
      counterDelta: submissionCount,
      dateKey,
      completedAt,
      nowIso: this.clock().toISOString(),
    });

    const artifactDraft = buildAutoAnalysisArtifactDraft({
      projectId: ctx.projectId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      outputDir: ctx.outputDir,
      permitId: permit.permitId,
      draftId: resolvedDraft.draftId,
      expectedAccountAlias: permit.expectedAccountAlias,
      targetModel,
      remoteSessionRef: submitResult.remoteSessionRef,
      verificationSource: "playground_auto_verified",
      completedAt,
      localCounterDateKey: completed.localCounter.dateKey,
      localCounterValueAfter: completed.localCounter.count,
      validated: validatedOutcome.validated,
    });

    return {
      outcome: "succeeded",
      remoteRef: submitResult.remoteSessionRef,
      settlementSource: "local_counter",
      actualCosts: [
        {
          platform: "aistudio",
          unitKey: `model:${targetModel}`,
          actualMinor: submissionCount,
          basis: "playground_auto_local_counter",
        },
      ],
      artifacts: [artifactDraft],
      validatedAnalysisResult: validatedOutcome.validated,
      summary: `AI Studio 已通过双阶段核验完成自动网页分析（executionOrigin=automated · verificationSource=playground_auto_verified · 模型 ${targetModel} 本机今日第 ${completed.localCounter.count} 次 · 完成时间 ${completedAt} · 构图 ${validatedOutcome.validated.variations.length}/${expectedVariationCount} 条）。`,
      externalRealCallsDelta: this.bridge.kind === "local_mock_chromium" ? 0 : 0,
    };
  }

  /**
   * Read-only reconciliation lookup after disconnect/restart.
   * NEVER clicks submit again! Only reads back existing Playground session output, validates structure,
   * increments local_counter once, and returns `found_succeeded` for single settlement & downstream resume.
   */
  async lookupRemoteAttempt(ctx: RemoteAttemptLookupContext): Promise<RemoteAttemptLookupResult> {
    const permit =
      this.store.getStepPermitByAttempt(ctx.attemptId) ??
      this.store.getLatestStepPermitForJobStep(ctx.projectId, ctx.jobId, ctx.stepId);

    if (!permit) {
      return {
        state: "unknown",
        remoteTaskId: ctx.remoteRef,
        note: "未找到对应的 AI Studio 一次性步骤许可记录，请先在原 Playground 页面核对历史，切勿盲目重复提交。",
      };
    }

    if (permit.status === "completed_verified") {
      return {
        state: "unknown",
        remoteTaskId: permit.remoteSessionRef ?? permit.permitId,
        note: `许可 ${permit.permitId} 已核清完成，无需重复提交。`,
      };
    }

    if (!this.bridge || !this.bridge.lookupExistingSessionResult) {
      return {
        state: "unknown",
        remoteTaskId: permit.remoteSessionRef ?? permit.permitId,
        note: `当前未连接可回读原会话的宿主浏览器桥接。请求可能已在 Playground 提交（许可 ${permit.permitId}），请先在原页面核对生成历史或调用 hub_handoff(reconcile_auto_result) 提交原页面结果，切勿盲目重复提交！`,
      };
    }

    const rawRow = this.store.getStoredStepPermitRaw(ctx.projectId, permit.permitId);
    const lookup = await this.bridge.lookupExistingSessionResult({
      permitId: permit.permitId,
      permitNonce: rawRow?.permit_nonce ?? null,
      remoteSessionRef: permit.remoteSessionRef ?? ctx.remoteRef,
      expectedAccountAlias: permit.expectedAccountAlias,
      targetModel: permit.targetModel,
    });

    if (lookup.state === "still_running") {
      return {
        state: "found_running",
        remoteTaskId: lookup.remoteSessionRef,
        note: lookup.note,
      };
    }

    if (lookup.state === "confirmed_not_submitted") {
      return {
        state: "confirmed_not_submitted",
        note: lookup.note,
      };
    }

    if (lookup.state === "unknown") {
      return {
        state: "unknown",
        remoteTaskId: lookup.remoteSessionRef ?? permit.remoteSessionRef ?? permit.permitId,
        note: `${lookup.note}（严禁盲目重复提交，请先在原 Playground 页面核对历史或通过 reconcile_auto_result 核清。）`,
      };
    }

    // Found existing output from original session -> run ironclad 4-layer validation!
    const expectedVariationCount = Math.max(
      1,
      Math.min(20, Math.floor(ctx.step.expectedVariationCount ?? 4)),
    );
    const requiredFields =
      ctx.step.requiredResultFields && ctx.step.requiredResultFields.length > 0
        ? [...ctx.step.requiredResultFields]
        : ["characterFeatures", "basePrompt", "variations"];

    let validatedOutcome: ValidatedImportOutcome;
    try {
      validatedOutcome = validateAndSanitizeImportedAnalysis({
        expected: {
          projectId: ctx.projectId,
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          handoffRef: permit.permitId,
        },
        expectedVariationCount,
        requiredFields,
        rawResultText: lookup.rawOutputText,
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.store.markPermitReconcilingAtomic({
        projectId: ctx.projectId,
        permitId: permit.permitId,
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        reason: `从原 Playground 会话找回的输出未通过四重结构校验（未推进下游）：${errMsg}`,
        remoteSessionRef: lookup.remoteSessionRef,
        nowIso: this.clock().toISOString(),
      });
      return {
        state: "unknown",
        remoteTaskId: lookup.remoteSessionRef,
        note: `已从原会话找回文本但未通过结构校验（未推进下游，严禁盲目重交）：${errMsg}`,
      };
    }

    const completedAt = lookup.completedAt || this.clock().toISOString();
    const dateKey = getLocalDateKey(new Date(completedAt));
    const submissionCount = Math.max(1, ctx.step.submissionCount ?? 1);
    const artifactIdPlaceholder = `art_${crypto.randomBytes(6).toString("hex")}`;

    const completed = this.store.completeAutoPermitAtomic({
      projectId: ctx.projectId,
      permitId: permit.permitId,
      verificationSource: "playground_auto_reconciled",
      remoteSessionRef: lookup.remoteSessionRef,
      artifactId: artifactIdPlaceholder,
      resultSha256: validatedOutcome.validated.resultSha256,
      resultSummary: validatedOutcome.summary,
      counterDelta: submissionCount,
      dateKey,
      completedAt,
      nowIso: this.clock().toISOString(),
    });

    const artifactDraft = buildAutoAnalysisArtifactDraft({
      projectId: ctx.projectId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      outputDir: ctx.outputDir,
      permitId: permit.permitId,
      draftId: permit.draftId,
      expectedAccountAlias: permit.expectedAccountAlias,
      targetModel: permit.targetModel,
      remoteSessionRef: lookup.remoteSessionRef,
      verificationSource: "playground_auto_reconciled",
      completedAt,
      localCounterDateKey: completed.localCounter.dateKey,
      localCounterValueAfter: completed.localCounter.count,
      validated: validatedOutcome.validated,
    });

    return {
      state: "found_succeeded",
      remoteTaskId: lookup.remoteSessionRef,
      settlementSource: "local_counter",
      actualCosts: [
        {
          platform: "aistudio",
          unitKey: `model:${permit.targetModel}`,
          actualMinor: submissionCount,
          basis: "playground_auto_local_counter",
        },
      ],
      artifacts: [artifactDraft],
      validatedAnalysisResult: validatedOutcome.validated,
      note: `已从原 Playground 会话找回并校验原输出结果（零重复提交 · verificationSource=playground_auto_reconciled · 本机计数 ${permit.targetModel} 今日第 ${completed.localCounter.count} 次 · 完成时间 ${completedAt}）。`,
    };
  }

  private ensureDraftForStep(
    projectId: string,
    step: PlanStepInput,
    targetModel: string,
    expectedVariationCount: number,
  ) {
    if (step.draftId) {
      const existing = this.store.getDraft(projectId, step.draftId, { reopenView: false });
      if (!existing) {
        throw new HubError({
          code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
          message: `当前项目中未找到步骤绑定的本地草稿 ${sanitizeDisplayText(step.draftId, 48)}（严格项目隔离）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请确认草稿属于当前项目后再提交工作流。",
        });
      }
      return existing;
    }

    const promptText =
      step.promptText?.trim() || buildDefaultAnalysisPrompt(step.title, expectedVariationCount);
    const attachments =
      step.inputs && step.inputs.length > 0 ? inspectLocalAttachments(step.inputs) : [];
    return this.store.saveDraft(projectId, {
      title: sanitizeDisplayText(step.title, 120) || "AI Studio 自动分析草稿",
      targetModel,
      promptText,
      attachments,
    });
  }
}
