import crypto from "node:crypto";
import { UNIT_SCALES, toEstimateMinorCeil } from "../policy/index.js";
import { HUB_ERROR_CODES, sanitizeDisplayText } from "../shared/index.js";
import type {
  SimulatedArtifactDraft,
  StepActualCostItem,
  StepExecutionContext,
  StepExecutionDriver,
  StepExecutionOutcome,
  StepLiveQuote,
  StepQuoteContext,
  StepSimulationOverride,
} from "./types.js";

export interface SimulatedStepDriverOptions {
  stepOverrides?: Record<string, StepSimulationOverride>;
  onBeforeQuote?: (ctx: StepQuoteContext) => Promise<void> | void;
  onBeforeExecute?: (ctx: StepExecutionContext) => Promise<void> | void;
  onAfterExecute?: (
    ctx: StepExecutionContext,
    outcome: StepExecutionOutcome,
  ) => Promise<void> | void;
}

export interface SimulatedDriverStats {
  quoteCalls: number;
  executeCalls: number;
  executedSteps: Array<{ jobId: string; stepId: string; attemptId: string }>;
  externalRealCalls: 0;
  paidApiFallbacks: 0;
  autoTopups: 0;
  unauthorizedPoolCharges: 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deterministicSha256(seed: string): string {
  return crypto.createHash("sha256").update(seed).digest("hex");
}

function normalizeRelativeDir(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
}

function buildSimulatedArtifacts(
  ctx: StepExecutionContext,
  remoteRef: string,
): SimulatedArtifactDraft[] {
  const baseDir = `${normalizeRelativeDir(ctx.outputDir)}/${ctx.jobId}/${ctx.stepId}`;

  if (ctx.step.platform === "aistudio") {
    const modelId = ctx.step.modelId ?? "default";
    const relPath = `${baseDir}/analysis-report.json`;
    const seed = `sim-artifact:${ctx.jobId}:${ctx.stepId}:${ctx.attemptId}:aistudio:${modelId}`;
    return [
      {
        kind: "analysis_report",
        title: `AI Studio 模拟分析报告（${modelId}）`,
        relativePath: relPath,
        mimeType: "application/json",
        sizeBytes: 2048,
        sha256: deterministicSha256(seed),
        verificationStatus: "simulated_verified",
        verificationNote: "模拟结构化特征报告校验通过（未访问真实网页或付费 API）",
        remoteRef,
        isSimulated: true,
      },
    ];
  }

  if (ctx.step.platform === "flow") {
    const count = Math.max(1, ctx.step.count ?? 1);
    const isVideo = ctx.step.action === "flow:generate_video";
    const artifacts: SimulatedArtifactDraft[] = [];
    for (let idx = 1; idx <= count; idx += 1) {
      const padded = String(idx).padStart(2, "0");
      const fileName = isVideo ? `flow-video-${padded}.mp4` : `flow-image-${padded}.png`;
      const relPath = `${baseDir}/${fileName}`;
      const itemRef = `${remoteRef}#item-${padded}`;
      const seed = `sim-artifact:${ctx.jobId}:${ctx.stepId}:${ctx.attemptId}:flow:${idx}`;
      artifacts.push({
        kind: isVideo ? "video" : "image",
        title: isVideo
          ? `Flow 模拟生成视频 #${idx}`
          : `Flow 模拟参考图 #${idx}`,
        relativePath: relPath,
        mimeType: isVideo ? "video/mp4" : "image/png",
        sizeBytes: isVideo ? 524_288 : 131_072,
        sha256: deterministicSha256(seed),
        verificationStatus: "simulated_verified",
        verificationNote: isVideo
          ? "模拟视频封装与摘要核验通过（无真实外部生成）"
          : "模拟图像尺寸、可解码性与去重摘要核验通过（无真实外部生成）",
        remoteRef: itemRef,
        isSimulated: true,
      });
    }
    return artifacts;
  }

  if (ctx.step.action === "colab:run_script") {
    const reportPath = `${baseDir}/smoke-train-report.json`;
    const ckptPath = `${baseDir}/checkpoint-smoke.ckpt`;
    return [
      {
        kind: "training_report",
        title: "Colab 模拟试跑报告（仅模拟训练试跑）",
        relativePath: reportPath,
        mimeType: "application/json",
        sizeBytes: 4096,
        sha256: deterministicSha256(`sim-artifact:${ctx.jobId}:${ctx.stepId}:${ctx.attemptId}:report`),
        verificationStatus: "simulated_verified",
        verificationNote: "模拟试跑报告与资源回收核验通过（未创建真实云端算力实例）",
        remoteRef,
        isSimulated: true,
      },
      {
        kind: "checkpoint",
        title: "Colab 模拟检查点",
        relativePath: ckptPath,
        mimeType: "application/octet-stream",
        sizeBytes: 65_536,
        sha256: deterministicSha256(`sim-artifact:${ctx.jobId}:${ctx.stepId}:${ctx.attemptId}:ckpt`),
        verificationStatus: "simulated_verified",
        verificationNote: "模拟检查点 SHA-256 校验通过（未产生云端 CU 扣费）",
        remoteRef,
        isSimulated: true,
      },
    ];
  }

  return [
    {
      kind: "manifest",
      title: "Colab 模拟资源检查摘要",
      relativePath: `${baseDir}/colab-inspect-manifest.json`,
      mimeType: "application/json",
      sizeBytes: 1024,
      sha256: deterministicSha256(`sim-artifact:${ctx.jobId}:${ctx.stepId}:${ctx.attemptId}:inspect`),
      verificationStatus: "simulated_verified",
      verificationNote: "模拟只读检查摘要（无真实 CLI 调用）",
      remoteRef,
      isSimulated: true,
    },
  ];
}

export class SimulatedStepDriver implements StepExecutionDriver {
  readonly mode = "simulated" as const;

  readonly stats: SimulatedDriverStats = {
    quoteCalls: 0,
    executeCalls: 0,
    executedSteps: [],
    externalRealCalls: 0,
    paidApiFallbacks: 0,
    autoTopups: 0,
    unauthorizedPoolCharges: 0,
  };

  private readonly defaultOverrides: Record<string, StepSimulationOverride>;
  private readonly onBeforeQuote?: SimulatedStepDriverOptions["onBeforeQuote"];
  private readonly onBeforeExecute?: SimulatedStepDriverOptions["onBeforeExecute"];
  private readonly onAfterExecute?: SimulatedStepDriverOptions["onAfterExecute"];

  constructor(options: SimulatedStepDriverOptions = {}) {
    this.defaultOverrides = { ...(options.stepOverrides ?? {}) };
    this.onBeforeQuote = options.onBeforeQuote;
    this.onBeforeExecute = options.onBeforeExecute;
    this.onAfterExecute = options.onAfterExecute;
  }

  setStepOverride(stepId: string, override: StepSimulationOverride): void {
    this.defaultOverrides[stepId] = { ...override };
  }

  clearStepOverride(stepId: string): void {
    delete this.defaultOverrides[stepId];
  }

  private resolveOverride(
    stepId: string,
    perRequest?: StepSimulationOverride,
  ): StepSimulationOverride | undefined {
    const base = this.defaultOverrides[stepId];
    if (!base && !perRequest) {
      return undefined;
    }
    return { ...(base ?? {}), ...(perRequest ?? {}) };
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    this.stats.quoteCalls += 1;
    if (this.onBeforeQuote) {
      await this.onBeforeQuote(ctx);
    }

    const override = this.resolveOverride(ctx.stepId, ctx.simulationOverride);

    if (ctx.step.platform === "flow") {
      const flowCreditsPerItem =
        override?.liveFlowCreditsPerItem !== undefined
          ? override.liveFlowCreditsPerItem
          : ctx.step.creditsPerItemUpperBound !== undefined
            ? ctx.step.creditsPerItemUpperBound
            : null;

      return {
        known: flowCreditsPerItem !== null,
        flowCreditsPerItem,
        creditPool: override?.liveCreditPool ?? ctx.step.creditPool,
        platformVerifiedAvailableMinor:
          override?.livePlatformVerifiedAvailable !== undefined
            ? toEstimateMinorCeil(override.livePlatformVerifiedAvailable, UNIT_SCALES.flowCredits)
            : null,
        note:
          override?.liveFlowCreditsPerItem !== undefined
            ? `模拟实时核价：单项 ${override.liveFlowCreditsPerItem} 积分`
            : "沿用计划模拟报价上界（零外部查询）",
      };
    }

    if (ctx.step.platform === "colab") {
      if (ctx.step.action === "colab:inspect") {
        return {
          known: true,
          note: "Colab 模拟只读资源检查（0 CU）",
        };
      }
      const rateMajor =
        override?.liveColabCuPerHour !== undefined
          ? override.liveColabCuPerHour
          : ctx.step.cuRateUpperBound !== undefined
            ? ctx.step.cuRateUpperBound
            : null;
      const colabCuPerHourMinor =
        rateMajor !== null && rateMajor > 0
          ? toEstimateMinorCeil(rateMajor, UNIT_SCALES.colabCu)
          : null;

      return {
        known: colabCuPerHourMinor !== null,
        colabCuPerHourMinor,
        platformVerifiedAvailableMinor:
          override?.livePlatformVerifiedAvailable !== undefined
            ? toEstimateMinorCeil(override.livePlatformVerifiedAvailable, UNIT_SCALES.colabCu)
            : null,
        note:
          override?.liveColabCuPerHour !== undefined
            ? `模拟实时费率：${override.liveColabCuPerHour} CU/h`
            : "沿用计划模拟 Colab 费率上界（零外部查询）",
      };
    }

    // AI Studio
    const billingStatus = override?.liveBillingStatus ?? ctx.step.billingStatus ?? "unknown";
    return {
      known: billingStatus === "free_playground_verified",
      billingStatus,
      platformVerifiedAvailableMinor:
        override?.livePlatformVerifiedAvailable !== undefined
          ? toEstimateMinorCeil(
              override.livePlatformVerifiedAvailable,
              UNIT_SCALES.aistudioSubmissions,
            )
          : null,
      note:
        billingStatus === "free_playground_verified"
          ? "模拟核实普通 Playground 非付费会话"
          : billingStatus === "paid_key"
            ? "模拟检测到付费 API Key 风险"
            : "模拟普通 Playground 计费状态未知",
    };
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    this.stats.executeCalls += 1;
    this.stats.executedSteps.push({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
    });

    if (this.onBeforeExecute) {
      await this.onBeforeExecute(ctx);
    }

    const override = this.resolveOverride(ctx.stepId, ctx.simulationOverride);
    const delayMs = override?.delayMs ? Math.max(0, Math.min(2000, Math.floor(override.delayMs))) : 0;
    if (delayMs > 0) {
      await sleep(delayMs);
    }

    const desiredOutcome = override?.outcome ?? "succeed";
    let outcome: StepExecutionOutcome;

    if (desiredOutcome === "fail_before_submit") {
      outcome = {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: sanitizeDisplayText(
          override?.failureReason ?? "模拟派发前本地校验失败（已确认未向外部平台提交，将全额退回预留）。",
          200,
        ),
        nextAction: "确认原因后可安全重新规划或重试，本尝试未发生任何扣费。",
      };
    } else if (desiredOutcome === "unknown_submission") {
      const remoteRef = `sim_${ctx.step.platform}_${ctx.attemptId.slice(-8)}`;
      outcome = {
        outcome: "unknown_submission",
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        reason: sanitizeDisplayText(
          override?.failureReason ?? "模拟提交后断线且未收到远端回执，已进入待对账并冻结在途预留。",
          200,
        ),
        nextAction: "请勿盲目重投，待对账核实原任务结果后再决定补下载或释放。",
        remoteRef,
      };
    } else {
      const remoteRef = `sim_${ctx.step.platform}_${ctx.attemptId.slice(-8)}`;
      const multiplier =
        override?.actualCostMultiplier !== undefined
          ? Math.max(0, Math.min(1, override.actualCostMultiplier))
          : 1;

      const actualCosts: StepActualCostItem[] = ctx.reservedCosts.map((cost) => {
        const reserved = cost.minorUnits ?? 0;
        const actualMinor =
          cost.unitKey === "image_count" ||
          cost.unitKey === "video_count" ||
          cost.unitKey.startsWith("model:")
            ? reserved
            : Math.round(reserved * multiplier);
        return {
          platform: cost.platform,
          unitKey: cost.unitKey,
          actualMinor,
          basis: "actual_simulated",
        };
      });

      const artifacts = buildSimulatedArtifacts(ctx, remoteRef);
      outcome = {
        outcome: "succeeded",
        remoteRef,
        actualCosts,
        artifacts,
        summary: `步骤「${sanitizeDisplayText(ctx.step.title, 80)}」模拟执行完成（产出 ${artifacts.length} 项模拟产物，真实外部调用 0）。`,
      };
    }

    if (this.onAfterExecute) {
      await this.onAfterExecute(ctx, outcome);
    }

    return outcome;
  }
}
