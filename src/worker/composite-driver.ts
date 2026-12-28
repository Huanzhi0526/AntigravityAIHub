import type { PlanStepInput } from "../policy/index.js";
import type { PlatformId } from "../shared/index.js";
import type {
  RemoteArtifactDownloadContext,
  RemoteArtifactDownloadResult,
  RemoteAttemptLookupContext,
  RemoteAttemptLookupResult,
  RuntimeStopContext,
  RuntimeStopResult,
  StepCancelContext,
  StepCancelResult,
  StepExecutionContext,
  StepExecutionDriver,
  StepExecutionOutcome,
  StepLiveQuote,
  StepQuoteContext,
  StepSimulationOverride,
} from "./types.js";

export type StepRoutePredicate = (params: {
  platform: PlatformId;
  projectId: string;
  step?: PlanStepInput;
  simulationOverride?: StepSimulationOverride;
}) => boolean;

export interface CompositeStepDriverOptions {
  /** Fallback driver (typically SimulatedStepDriver) used for platforms without an active real driver. */
  fallback: StepExecutionDriver;
  /** Platform-specific drivers keyed by PlatformId (e.g. `{ colab: colabShortJobDriver }`). */
  drivers?: Partial<Record<PlatformId, StepExecutionDriver>>;
  /**
   * Optional per-step predicate controlling whether a registered platform driver handles a given step
   * vs falling back to `fallback`. Defaults to `true` whenever a platform driver is registered.
   */
  shouldRoute?: StepRoutePredicate;
}

/**
 * Composable platform-dispatching StepExecutionDriver for WorkerEngine.
 * Routes platform-specific steps (e.g. `step.platform === "colab"` -> `ColabShortJobDriver`)
 * while seamlessly falling back to `SimulatedStepDriver` for other platforms and simulated flows.
 */
export class CompositeStepDriver implements StepExecutionDriver {
  readonly mode: "simulated" | "real";
  private readonly fallback: StepExecutionDriver;
  private readonly drivers: Partial<Record<PlatformId, StepExecutionDriver>>;
  private readonly shouldRoute?: StepRoutePredicate;
  /** Remembers which driver handled a given attemptId / runtimeId so cancel/stop/reconcile/redownload route consistently! */
  private readonly attemptDriverMap = new Map<string, StepExecutionDriver>();
  private readonly runtimeDriverMap = new Map<string, StepExecutionDriver>();

  constructor(options: CompositeStepDriverOptions) {
    this.fallback = options.fallback;
    this.drivers = { ...(options.drivers ?? {}) };
    this.shouldRoute = options.shouldRoute;
    this.mode = options.fallback.mode;
  }

  private pickDriver(params: {
    platform: PlatformId;
    projectId: string;
    step?: PlanStepInput;
    simulationOverride?: StepSimulationOverride;
    attemptId?: string;
    runtimeId?: string;
  }): StepExecutionDriver {
    if (params.runtimeId) {
      const rememberedRt = this.runtimeDriverMap.get(params.runtimeId);
      if (rememberedRt) {
        return rememberedRt;
      }
    }
    if (params.attemptId) {
      const rememberedAtt = this.attemptDriverMap.get(params.attemptId);
      if (rememberedAtt) {
        return rememberedAtt;
      }
    }

    const platformDriver = this.drivers[params.platform];
    if (!platformDriver) {
      return this.fallback;
    }

    if (
      this.shouldRoute &&
      !this.shouldRoute({
        platform: params.platform,
        projectId: params.projectId,
        step: params.step,
        simulationOverride: params.simulationOverride,
      })
    ) {
      return this.fallback;
    }

    return platformDriver;
  }

  resolveStepMode(
    projectId: string,
    step: PlanStepInput,
    simulationOverride?: StepSimulationOverride,
  ): "simulated" | "real" {
    return this.pickDriver({
      platform: step.platform,
      projectId,
      step,
      simulationOverride,
    }).mode;
  }

  supportsPerImageExpansionForStep(step: PlanStepInput): boolean {
    const platformDriver = this.drivers[step.platform];
    if (
      platformDriver?.supportsPerImageExpansionForStep &&
      (!this.shouldRoute ||
        this.shouldRoute({
          platform: step.platform,
          projectId: "",
          step,
        }))
    ) {
      return platformDriver.supportsPerImageExpansionForStep(step);
    }
    return Boolean(this.fallback.supportsPerImageExpansionForStep?.(step));
  }

  supportsPerVideoExpansionForStep(step: PlanStepInput): boolean {
    const platformDriver = this.drivers[step.platform];
    if (
      platformDriver?.supportsPerVideoExpansionForStep &&
      (!this.shouldRoute ||
        this.shouldRoute({
          platform: step.platform,
          projectId: "",
          step,
        }))
    ) {
      return platformDriver.supportsPerVideoExpansionForStep(step);
    }
    return Boolean(this.fallback.supportsPerVideoExpansionForStep?.(step));
  }

  shouldHandleAiStudioAutoStep(step: PlanStepInput): boolean {
    if (step.platform !== "aistudio") {
      return false;
    }
    const aiDriver = this.drivers.aistudio;
    if (!aiDriver) {
      return false;
    }
    if (
      this.shouldRoute &&
      !this.shouldRoute({
        platform: "aistudio",
        projectId: "",
        step,
      })
    ) {
      return false;
    }
    if (aiDriver.shouldHandleAiStudioAutoStep) {
      return aiDriver.shouldHandleAiStudioAutoStep(step);
    }
    return (
      step.action === "aistudio:analyze" &&
      step.handoffMode !== "manual_handoff" &&
      step.executionChannel !== "simulated" &&
      (step.executionChannel === "playground_auto" || step.handoffMode === "auto_or_handoff")
    );
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    const target = this.pickDriver({
      platform: ctx.step.platform,
      projectId: ctx.projectId,
      step: ctx.step,
      simulationOverride: ctx.simulationOverride,
    });
    return target.quoteStep(ctx);
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    const target = this.pickDriver({
      platform: ctx.step.platform,
      projectId: ctx.projectId,
      step: ctx.step,
      simulationOverride: ctx.simulationOverride,
      attemptId: ctx.attemptId,
    });
    this.attemptDriverMap.set(ctx.attemptId, target);

    const wrappedCtx: StepExecutionContext = {
      ...ctx,
      onSubmitted: (info) => {
        if (info.runtime?.runtimeId) {
          this.runtimeDriverMap.set(info.runtime.runtimeId, target);
        }
        ctx.onSubmitted?.(info);
      },
    };
    return target.executeStep(wrappedCtx);
  }

  async cancelStep(ctx: StepCancelContext): Promise<StepCancelResult> {
    const target = this.pickDriver({
      platform: ctx.step.platform,
      projectId: ctx.projectId,
      step: ctx.step,
      simulationOverride: ctx.simulationOverride,
      attemptId: ctx.attemptId,
    });
    if (target.cancelStep) {
      return target.cancelStep(ctx);
    }
    return {
      attempted: false,
      cancellable: false,
      confirmed: false,
      possibleCharge: true,
      message: `步骤「${ctx.step.title}」当前执行驱动不支持中途取消，已阻止后续步骤，仍可能产生扣用。`,
    };
  }

  async stopRuntime(ctx: RuntimeStopContext): Promise<RuntimeStopResult> {
    const inferredPlatform: PlatformId = ctx.runtimeId.startsWith("rt_colab_")
      ? "colab"
      : "colab";
    const remembered =
      this.runtimeDriverMap.get(ctx.runtimeId) ?? this.attemptDriverMap.get(ctx.attemptId);
    const target =
      remembered ??
      (ctx.runtimeId.startsWith("rt_colab_") && this.drivers.colab
        ? this.drivers.colab
        : this.pickDriver({
            platform: inferredPlatform,
            projectId: ctx.projectId,
            simulationOverride: ctx.simulationOverride,
            attemptId: ctx.attemptId,
            runtimeId: ctx.runtimeId,
          }));
    if (target.stopRuntime) {
      return target.stopRuntime(ctx);
    }
    return {
      confirmed: true,
      possibleCharge: false,
      message: `实例 ${ctx.sessionName}（${ctx.runtimeId}）已执行默认停机清理。`,
    };
  }

  async lookupRemoteAttempt(ctx: RemoteAttemptLookupContext): Promise<RemoteAttemptLookupResult> {
    // Route colab:// or rt_colab_ / aihub- records directly to colab driver after restart!
    const isColabCliRef =
      ctx.platform === "colab" &&
      Boolean(
        this.drivers.colab &&
          (ctx.step.executionChannel === "colab_cli" ||
            ctx.remoteRef?.startsWith("aihub-") ||
            ctx.remoteRef?.startsWith("m-s-") ||
            ctx.expectedRemoteRef?.startsWith("aihub-") ||
            !this.shouldRoute ||
            this.shouldRoute({ platform: "colab", projectId: ctx.projectId, step: ctx.step })),
      );
    const isAiStudioAutoRef =
      ctx.platform === "aistudio" &&
      Boolean(
        this.drivers.aistudio &&
          (ctx.step.executionChannel === "playground_auto" ||
            ctx.step.handoffMode === "auto_or_handoff" ||
            ctx.remoteRef?.startsWith("pmt_") ||
            ctx.remoteRef?.startsWith("pg_")),
      );
    const target = isColabCliRef
      ? this.drivers.colab!
      : isAiStudioAutoRef
        ? this.drivers.aistudio!
        : this.pickDriver({
            platform: ctx.platform,
            projectId: ctx.projectId,
            step: ctx.step,
            attemptId: ctx.attemptId,
          });

    if (target.lookupRemoteAttempt) {
      return target.lookupRemoteAttempt(ctx);
    }
    return {
      state: "unknown",
      remoteTaskId: ctx.remoteRef,
      note: "当前执行驱动不支持远端尝试查询。",
    };
  }

  async downloadRemoteArtifact(
    ctx: RemoteArtifactDownloadContext,
  ): Promise<RemoteArtifactDownloadResult> {
    const isColabCliArtifact =
      ctx.platform === "colab" &&
      Boolean(this.drivers.colab && ctx.remoteArtifactRef.startsWith("colab://"));
    const isFlowMediaArtifact =
      ctx.platform === "flow" &&
      (ctx.kind === "image" || ctx.kind === "video") &&
      Boolean(
        this.drivers.flow &&
          (!this.shouldRoute ||
            this.shouldRoute({
              platform: "flow",
              projectId: ctx.projectId,
              step: {
                stepId: ctx.stepId,
                platform: "flow",
                action: ctx.kind === "video" ? "flow:generate_video" : "flow:generate_image",
                title: ctx.title,
              },
            })),
      );
    const target = isColabCliArtifact
      ? this.drivers.colab!
      : isFlowMediaArtifact
        ? this.drivers.flow!
        : this.pickDriver({
            platform: ctx.platform,
            projectId: ctx.projectId,
            attemptId: ctx.attemptId,
          });

    if (target.downloadRemoteArtifact) {
      return target.downloadRemoteArtifact(ctx);
    }
    return {
      ok: false,
      code: "ADAPTER_UNAVAILABLE",
      reason: "当前执行驱动不支持原产物补下载。",
      nextAction: "请到平台官方页面手动核对原产物。",
    };
  }

  close(): void {
    this.fallback.close?.();
    for (const driver of Object.values(this.drivers)) {
      driver?.close?.();
    }
  }
}
