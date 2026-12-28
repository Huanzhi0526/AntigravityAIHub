import crypto from "node:crypto";
import { UNIT_SCALES, toEstimateMinorCeil } from "../policy/index.js";
import { HUB_ERROR_CODES, sanitizeDisplayText } from "../shared/index.js";
import type {
  RuntimeStopContext,
  RuntimeStopResult,
  SimulatedArtifactDraft,
  SimulatedRuntimeSpawnInfo,
  StepActualCostItem,
  StepCancelContext,
  StepCancelResult,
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
  cancelCalls: number;
  stopRuntimeCalls: number;
  executedSteps: Array<{ jobId: string; stepId: string; attemptId: string }>;
  cancelledAttempts: Array<{ jobId: string; stepId: string; attemptId: string; confirmed: boolean }>;
  stoppedRuntimes: Array<{ runtimeId: string; mode: RuntimeStopContext["mode"]; confirmed: boolean }>;
  externalRealCalls: 0;
  paidApiFallbacks: 0;
  autoTopups: 0;
  unauthorizedPoolCharges: 0;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<"completed" | "aborted"> {
  if (ms <= 0) {
    return Promise.resolve(signal?.aborted ? "aborted" : "completed");
  }
  if (signal?.aborted) {
    return Promise.resolve("aborted");
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve("aborted");
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve("completed");
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function deterministicSha256(seed: string): string {
  return crypto.createHash("sha256").update(seed).digest("hex");
}

function normalizeRelativeDir(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
}

function computeActualCostsWithMultiplier(
  ctx: { reservedCosts: StepExecutionContext["reservedCosts"] },
  multiplier: number,
): StepActualCostItem[] {
  const clamped = Math.max(0, Math.min(1, multiplier));
  return ctx.reservedCosts.map((cost) => {
    const reserved = cost.minorUnits ?? 0;
    const actualMinor =
      cost.unitKey === "image_count" ||
      cost.unitKey === "video_count" ||
      cost.unitKey.startsWith("model:")
        ? clamped === 0
          ? 0
          : reserved
        : Math.round(reserved * clamped);
    return {
      platform: cost.platform,
      unitKey: cost.unitKey,
      actualMinor,
      basis: "actual_simulated",
    };
  });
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
    cancelCalls: 0,
    stopRuntimeCalls: 0,
    executedSteps: [],
    cancelledAttempts: [],
    stoppedRuntimes: [],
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
    const beforeSubmitDelayMs = override?.beforeSubmitDelayMs
      ? Math.max(0, Math.min(30_000, Math.floor(override.beforeSubmitDelayMs)))
      : 0;

    if (beforeSubmitDelayMs > 0) {
      const preWait = await sleepAbortable(beforeSubmitDelayMs, ctx.signal);
      if (preWait === "aborted") {
        const outcome: StepExecutionOutcome = {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          reason: "在尚未向远端提交前已被取消，未发生远端提交，将全额退回预留。",
          nextAction: "已安全终止并退回预留。",
        };
        if (this.onAfterExecute) {
          await this.onAfterExecute(ctx, outcome);
        }
        return outcome;
      }
    }

    const desiredOutcome = override?.outcome ?? "succeed";
    const remoteRef = `sim_${ctx.step.platform}_${ctx.attemptId.slice(-8)}`;

    // Notify engine that step has transitioned to in-flight submitted state (except fail_before_submit)
    if (desiredOutcome !== "fail_before_submit" && ctx.onSubmitted) {
      const shouldSpawnRuntime =
        override?.spawnsRuntime !== undefined
          ? override.spawnsRuntime
          : ctx.step.platform === "colab" && ctx.step.action === "colab:run_script";

      let runtime: SimulatedRuntimeSpawnInfo | undefined;
      if (shouldSpawnRuntime) {
        const ownership = override?.runtimeOwnership ?? "hub_owned";
        const hardware = ctx.step.hardware ?? "t4";
        const durationMin = Math.max(1, ctx.step.maxDurationMinutes ?? 20);
        const scheduledStopAt = new Date(Date.now() + durationMin * 60_000).toISOString();
        runtime = {
          runtimeId: `rt_sim_${ctx.attemptId.slice(-8)}`,
          sessionName: sanitizeDisplayText(
            override?.runtimeSessionName ?? `hub-${ctx.jobId.slice(-6)}-${ctx.stepId}`,
            64,
          ),
          hardware,
          ownership,
          ownershipReason:
            ownership === "hub_owned"
              ? `由任务 ${ctx.jobId}（尝试 ${ctx.attemptId}）创建并绑定唯一自建标识，允许受控回收。`
              : ownership === "external_owned"
                ? "检测到该实例由外部会话/手动创建，非本 Hub 任务自建，严禁停机。"
                : "无法核实实例归属，按安全红线禁止停机。",
          unsavedFiles: (
            override?.unsavedFiles ?? [
              `${ctx.stepId}-checkpoint-latest.pt`,
              "training-metrics-buffer.json",
            ]
          ).map((f) => sanitizeDisplayText(f, 80)),
          checkpointNote: sanitizeDisplayText(
            override?.checkpointNote ?? "存在尚未回传至本地项目目录的检查点与运行缓冲日志。",
            160,
          ),
          scheduledStopAt,
        };
      }

      ctx.onSubmitted({ remoteRef, runtime });
    }

    const delayMs = override?.delayMs
      ? Math.max(0, Math.min(60_000, Math.floor(override.delayMs)))
      : 0;
    if (delayMs > 0) {
      const waited = await sleepAbortable(delayMs, ctx.signal);
      if (waited === "aborted") {
        const abortReasonObj = ctx.signal?.reason as
          | {
              kind?: "cancelled" | "early_stopped";
              reason?: string;
              confirmed?: boolean;
              possibleCharge?: boolean;
              actualCosts?: StepActualCostItem[];
            }
          | undefined;
        const cancelMultiplier = override?.cancelActualCostMultiplier ?? 0.5;
        const outcome: StepExecutionOutcome = {
          outcome: "cancelled",
          remoteRef,
          confirmed: abortReasonObj?.confirmed ?? true,
          possibleCharge: abortReasonObj?.possibleCharge ?? true,
          actualCosts:
            abortReasonObj?.actualCosts ??
            computeActualCostsWithMultiplier(ctx, cancelMultiplier),
          reason: sanitizeDisplayText(
            abortReasonObj?.reason ?? "已收到终止指令并中止模拟运行步骤。",
            200,
          ),
        };
        if (this.onAfterExecute) {
          await this.onAfterExecute(ctx, outcome);
        }
        return outcome;
      }
    }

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
      const multiplier =
        override?.actualCostMultiplier !== undefined
          ? Math.max(0, Math.min(1, override.actualCostMultiplier))
          : 1;

      const actualCosts = computeActualCostsWithMultiplier(ctx, multiplier);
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

  async cancelStep(ctx: StepCancelContext): Promise<StepCancelResult> {
    this.stats.cancelCalls += 1;
    const override = this.resolveOverride(ctx.stepId, ctx.simulationOverride);

    // By default: Colab runs are cancellable; already-submitted Flow/AI Studio generations are non-cancellable unless explicitly overridden.
    const defaultCancellable = ctx.step.platform === "colab";
    const cancellable = override?.cancellable ?? defaultCancellable;
    const confirmed = cancellable ? (override?.cancelConfirmed ?? true) : false;

    this.stats.cancelledAttempts.push({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      confirmed,
    });

    if (!cancellable) {
      return {
        attempted: true,
        cancellable: false,
        confirmed: false,
        possibleCharge: true,
        message: `步骤「${sanitizeDisplayText(ctx.step.title, 80)}」已提交至远端且平台不支持中途终止，已阻止所有后续依赖步骤，但该已提交操作无法中断、仍可能产生扣用；将继续监管并核对已发生消耗。`,
      };
    }

    if (!confirmed) {
      return {
        attempted: true,
        cancellable: true,
        confirmed: false,
        possibleCharge: true,
        message: `已对步骤「${sanitizeDisplayText(ctx.step.title, 80)}」发起远端取消请求，但尚未收到远端停止确认，已转入待释放/待核实状态（仍可能继续扣用）。`,
      };
    }

    const cancelMultiplier = override?.cancelActualCostMultiplier ?? 0.5;
    return {
      attempted: true,
      cancellable: true,
      confirmed: true,
      possibleCharge: cancelMultiplier > 0,
      actualCosts: computeActualCostsWithMultiplier(ctx, cancelMultiplier),
      message: `已向远端发起终止并确认停止步骤「${sanitizeDisplayText(ctx.step.title, 80)}」（已按已发生部分核对结算，后续依赖步骤已全部阻止）。`,
    };
  }

  async stopRuntime(ctx: RuntimeStopContext): Promise<RuntimeStopResult> {
    this.stats.stopRuntimeCalls += 1;
    const override = this.resolveOverride(ctx.stepId, ctx.simulationOverride);
    const confirmed = override?.stopConfirmed ?? true;

    this.stats.stoppedRuntimes.push({
      runtimeId: ctx.runtimeId,
      mode: ctx.mode,
      confirmed,
    });

    if (!confirmed) {
      return {
        confirmed: false,
        possibleCharge: true,
        message: `已向自建模拟实例 ${ctx.sessionName}（${ctx.runtimeId}）发送停机请求，但未收到远端停机确认，已标为「待释放核实」（仍可能继续计费，请手动核对官方页面）。`,
      };
    }

    const stoppedAt = new Date().toISOString();
    const modeLabel =
      ctx.mode === "scheduled"
        ? "按计划自动到期回收（无需人工二次确认）"
        : ctx.mode === "host_exiting"
          ? "宿主退出优先回收"
          : "用户确认后手动提前停机";

    return {
      confirmed: true,
      possibleCharge: false,
      stoppedAt,
      message: `自建模拟实例 ${ctx.sessionName}（${ctx.runtimeId} · ${ctx.hardware}）已通过「${modeLabel}」确认停止。`,
    };
  }
}
