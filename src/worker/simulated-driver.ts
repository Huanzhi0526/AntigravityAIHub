import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { UNIT_SCALES, toEstimateMinorCeil } from "../policy/index.js";
import { HUB_ERROR_CODES, sanitizeDisplayText } from "../shared/index.js";
import type {
  ArtifactWriteFailureMode,
  ExternalBalanceObservation,
  ExternalDeviceSpendSimulation,
  RemoteArtifactDownloadContext,
  RemoteArtifactDownloadResult,
  RemoteAttemptLookupContext,
  RemoteAttemptLookupResult,
  RuntimeStopContext,
  RuntimeStopResult,
  SimulatedArtifactDraft,
  SimulatedRemoteDisconnectState,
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
  /** Optional local JSON file for persisting simulated remote ledger across killed/restarted server processes (zero external network calls). */
  remoteStorePath?: string;
  onBeforeQuote?: (ctx: StepQuoteContext) => Promise<void> | void;
  onBeforeExecute?: (ctx: StepExecutionContext) => Promise<void> | void;
  onAfterExecute?: (
    ctx: StepExecutionContext,
    outcome: StepExecutionOutcome,
  ) => Promise<void> | void;
  onBeforeLookup?: (ctx: RemoteAttemptLookupContext) => Promise<void> | void;
  onBeforeDownload?: (ctx: RemoteArtifactDownloadContext) => Promise<void> | void;
}

export interface SimulatedDriverStats {
  quoteCalls: number;
  executeCalls: number;
  cancelCalls: number;
  stopRuntimeCalls: number;
  lookupCalls: number;
  downloadCalls: number;
  executedSteps: Array<{ jobId: string; stepId: string; attemptId: string }>;
  cancelledAttempts: Array<{ jobId: string; stepId: string; attemptId: string; confirmed: boolean }>;
  stoppedRuntimes: Array<{ runtimeId: string; mode: RuntimeStopContext["mode"]; confirmed: boolean }>;
  lookedUpAttempts: Array<{
    jobId: string;
    stepId: string;
    attemptId: string;
    idempotencyToken: string;
    accountAlias: string;
  }>;
  downloadedRefs: Array<{
    jobId: string;
    stepId: string;
    remoteArtifactRef: string;
  }>;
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

interface StoredSimulatedRemoteArtifact {
  kind: SimulatedArtifactDraft["kind"];
  title: string;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  remoteRef: string;
  remoteArtifactRef: string;
  contentBase64: string;
  isSimulated: boolean;
}

interface StoredSimulatedRemoteRecord {
  idempotencyToken: string;
  jobId: string;
  stepId: string;
  attemptId: string;
  accountAlias: string;
  platform: string;
  remoteTaskId: string;
  submittedAt: string;
  state:
    | "succeeded_verified"
    | "succeeded_estimated"
    | "running_then_succeeded"
    | "not_submitted"
    | "unknown";
  settlementSource: "platform_verified" | "estimated";
  actualCosts: StepActualCostItem[];
  artifacts: StoredSimulatedRemoteArtifact[];
  artifactWriteFailure?: ArtifactWriteFailureMode;
  externalDeviceSpend?: ExternalDeviceSpendSimulation;
  submitCount: number;
  lookupCount: number;
  downloadCount: number;
}

interface SimulatedRemoteStoreFile {
  version: 1;
  records: Record<string, StoredSimulatedRemoteRecord>;
}

function sha256Bytes(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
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

function makeDeterministicPayloadBytes(metadata: Record<string, unknown>): Buffer {
  return Buffer.from(JSON.stringify(metadata, null, 2) + "\n", "utf-8");
}

function buildSimulatedArtifacts(
  ctx: {
    jobId: string;
    stepId: string;
    attemptId: string;
    outputDir: string;
    step: StepExecutionContext["step"];
  },
  remoteRef: string,
): SimulatedArtifactDraft[] {
  const baseDir = `${normalizeRelativeDir(ctx.outputDir)}/${ctx.jobId}/${ctx.stepId}`;

  if (ctx.step.platform === "aistudio") {
    const modelId = ctx.step.modelId ?? "default";
    const relPath = `${baseDir}/analysis-report.json`;
    const itemRef = `${remoteRef}#report`;
    const bytes = makeDeterministicPayloadBytes({
      simulated: true,
      platform: "aistudio",
      modelId,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      remoteArtifactRef: itemRef,
      traits: ["outfit_palette_verified", "composition_slots_4"],
    });
    return [
      {
        kind: "analysis_report",
        title: `AI Studio 模拟分析报告（${modelId}）`,
        relativePath: relPath,
        mimeType: "application/json",
        sizeBytes: bytes.byteLength,
        sha256: sha256Bytes(bytes),
        verificationStatus: "simulated_verified",
        verificationNote: "模拟结构化特征报告校验通过（未访问真实网页或付费 API）",
        remoteRef,
        remoteArtifactRef: itemRef,
        contentBytes: bytes,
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
      const bytes = makeDeterministicPayloadBytes({
        simulated: true,
        platform: "flow",
        mediaKind: isVideo ? "video" : "image",
        itemIndex: idx,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        attemptId: ctx.attemptId,
        remoteArtifactRef: itemRef,
      });
      artifacts.push({
        kind: isVideo ? "video" : "image",
        title: isVideo ? `Flow 模拟生成视频 #${idx}` : `Flow 模拟参考图 #${idx}`,
        relativePath: relPath,
        mimeType: isVideo ? "video/mp4" : "image/png",
        sizeBytes: bytes.byteLength,
        sha256: sha256Bytes(bytes),
        verificationStatus: "simulated_verified",
        verificationNote: isVideo
          ? "模拟视频封装与摘要核验通过（无真实外部生成）"
          : "模拟图像尺寸、可解码性与去重摘要核验通过（无真实外部生成）",
        remoteRef: itemRef,
        remoteArtifactRef: itemRef,
        contentBytes: bytes,
        isSimulated: true,
      });
    }
    return artifacts;
  }

  if (ctx.step.action === "colab:run_script") {
    const reportPath = `${baseDir}/smoke-train-report.json`;
    const ckptPath = `${baseDir}/checkpoint-smoke.ckpt`;
    const reportRef = `${remoteRef}#report`;
    const ckptRef = `${remoteRef}#checkpoint`;
    const reportBytes = makeDeterministicPayloadBytes({
      simulated: true,
      platform: "colab",
      kind: "smoke_training_report",
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      remoteArtifactRef: reportRef,
    });
    const ckptBytes = makeDeterministicPayloadBytes({
      simulated: true,
      platform: "colab",
      kind: "checkpoint",
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      remoteArtifactRef: ckptRef,
    });
    return [
      {
        kind: "training_report",
        title: "Colab 模拟试跑报告（仅模拟训练试跑）",
        relativePath: reportPath,
        mimeType: "application/json",
        sizeBytes: reportBytes.byteLength,
        sha256: sha256Bytes(reportBytes),
        verificationStatus: "simulated_verified",
        verificationNote: "模拟试跑报告与资源回收核验通过（未创建真实云端算力实例）",
        remoteRef: reportRef,
        remoteArtifactRef: reportRef,
        contentBytes: reportBytes,
        isSimulated: true,
      },
      {
        kind: "checkpoint",
        title: "Colab 模拟检查点",
        relativePath: ckptPath,
        mimeType: "application/octet-stream",
        sizeBytes: ckptBytes.byteLength,
        sha256: sha256Bytes(ckptBytes),
        verificationStatus: "simulated_verified",
        verificationNote: "模拟检查点 SHA-256 校验通过（未产生云端 CU 扣费）",
        remoteRef: ckptRef,
        remoteArtifactRef: ckptRef,
        contentBytes: ckptBytes,
        isSimulated: true,
      },
    ];
  }

  const inspectRef = `${remoteRef}#manifest`;
  const inspectBytes = makeDeterministicPayloadBytes({
    simulated: true,
    platform: "colab",
    kind: "inspect_manifest",
    jobId: ctx.jobId,
    stepId: ctx.stepId,
    attemptId: ctx.attemptId,
    remoteArtifactRef: inspectRef,
  });
  return [
    {
      kind: "manifest",
      title: "Colab 模拟资源检查摘要",
      relativePath: `${baseDir}/colab-inspect-manifest.json`,
      mimeType: "application/json",
      sizeBytes: inspectBytes.byteLength,
      sha256: sha256Bytes(inspectBytes),
      verificationStatus: "simulated_verified",
      verificationNote: "模拟只读检查摘要（无真实 CLI 调用）",
      remoteRef: inspectRef,
      remoteArtifactRef: inspectRef,
      contentBytes: inspectBytes,
      isSimulated: true,
    },
  ];
}

function buildExternalBalanceNote(ext: ExternalDeviceSpendSimulation): ExternalBalanceObservation {
  const custom = ext.note ? `${ext.note}；` : "";
  return {
    unitKey: ext.unitKey,
    deltaMinor: ext.deltaMinor,
    observedBalanceMinor: ext.observedBalanceMinor,
    note: sanitizeDisplayText(
      `${custom}检测到账号在外部设备/手动网页产生余额变动（单位 ${ext.unitKey} 减少 ${ext.deltaMinor}，观测总余量 ${ext.observedBalanceMinor}），已按规则隔离，未归因计入本任务消耗账本。`,
      240,
    ),
  };
}

function computeActualCosts(
  reservedCosts: StepExecutionContext["reservedCosts"],
  multiplier: number,
  settlementSource: "platform_verified" | "estimated",
): StepActualCostItem[] {
  const clamped = Math.max(0, Math.min(1, multiplier));
  return reservedCosts.map((cost) => {
    const reserved = cost.minorUnits ?? 0;
    if (settlementSource === "estimated") {
      // No exact per-item platform bill -> conservative upper-bound settlement marked as estimated
      return {
        platform: cost.platform,
        unitKey: cost.unitKey,
        actualMinor: reserved,
        basis: "estimated_conservative_settle",
      };
    }
    const actualMinor =
      cost.unitKey === "image_count" ||
      cost.unitKey === "video_count" ||
      cost.unitKey.startsWith("model:")
        ? reserved
        : Math.round(reserved * clamped);
    return {
      platform: cost.platform,
      unitKey: cost.unitKey,
      actualMinor,
      basis: "actual_verified",
    };
  });
}

function toStoredArtifacts(artifacts: SimulatedArtifactDraft[]): StoredSimulatedRemoteArtifact[] {
  return artifacts.map((art) => ({
    kind: art.kind,
    title: art.title,
    relativePath: art.relativePath,
    mimeType: art.mimeType,
    sizeBytes: art.sizeBytes,
    sha256: art.sha256,
    remoteRef: art.remoteRef ?? "",
    remoteArtifactRef: art.remoteArtifactRef ?? art.remoteRef ?? "",
    contentBase64: Buffer.from(art.contentBytes ?? new Uint8Array()).toString("base64"),
    isSimulated: art.isSimulated,
  }));
}

function fromStoredArtifacts(stored: StoredSimulatedRemoteArtifact[]): SimulatedArtifactDraft[] {
  return stored.map((art) => {
    const bytes = Buffer.from(art.contentBase64, "base64");
    return {
      kind: art.kind,
      title: art.title,
      relativePath: art.relativePath,
      mimeType: art.mimeType,
      sizeBytes: art.sizeBytes,
      sha256: art.sha256,
      verificationStatus: "simulated_verified",
      verificationNote: "已从原远端任务找回并校验原始模拟产物（重投次数 0，重新生成次数 0）",
      remoteRef: art.remoteRef,
      remoteArtifactRef: art.remoteArtifactRef,
      contentBytes: bytes,
      isSimulated: art.isSimulated,
    };
  });
}

export class SimulatedStepDriver implements StepExecutionDriver {
  readonly mode = "simulated" as const;

  readonly stats: SimulatedDriverStats = {
    quoteCalls: 0,
    executeCalls: 0,
    cancelCalls: 0,
    stopRuntimeCalls: 0,
    lookupCalls: 0,
    downloadCalls: 0,
    executedSteps: [],
    cancelledAttempts: [],
    stoppedRuntimes: [],
    lookedUpAttempts: [],
    downloadedRefs: [],
    externalRealCalls: 0,
    paidApiFallbacks: 0,
    autoTopups: 0,
    unauthorizedPoolCharges: 0,
  };

  private readonly defaultOverrides: Record<string, StepSimulationOverride>;
  private readonly remoteStorePath?: string;
  private readonly memoryRemoteRecords = new Map<string, StoredSimulatedRemoteRecord>();
  private readonly onBeforeQuote?: SimulatedStepDriverOptions["onBeforeQuote"];
  private readonly onBeforeExecute?: SimulatedStepDriverOptions["onBeforeExecute"];
  private readonly onAfterExecute?: SimulatedStepDriverOptions["onAfterExecute"];
  private readonly onBeforeLookup?: SimulatedStepDriverOptions["onBeforeLookup"];
  private readonly onBeforeDownload?: SimulatedStepDriverOptions["onBeforeDownload"];

  constructor(options: SimulatedStepDriverOptions = {}) {
    this.defaultOverrides = { ...(options.stepOverrides ?? {}) };
    this.remoteStorePath = options.remoteStorePath;
    this.onBeforeQuote = options.onBeforeQuote;
    this.onBeforeExecute = options.onBeforeExecute;
    this.onAfterExecute = options.onAfterExecute;
    this.onBeforeLookup = options.onBeforeLookup;
    this.onBeforeDownload = options.onBeforeDownload;
  }

  setStepOverride(stepId: string, override: StepSimulationOverride): void {
    this.defaultOverrides[stepId] = { ...override };
  }

  clearStepOverride(stepId: string): void {
    delete this.defaultOverrides[stepId];
  }

  /**
   * Test helper: update simulated remote state for a given idempotencyToken or stepId
   * (e.g., transitioning from "unknown" to "not_submitted" or "succeeded_verified").
   */
  setRemoteRecordState(
    tokenOrStepId: string,
    patch: {
      state: StoredSimulatedRemoteRecord["state"];
      settlementSource?: "platform_verified" | "estimated";
      actualCostMultiplier?: number;
      artifactWriteFailure?: ArtifactWriteFailureMode;
      externalDeviceSpend?: ExternalDeviceSpendSimulation;
    },
  ): void {
    const store = this.loadRemoteStore();
    for (const key of Object.keys(store.records)) {
      const rec = store.records[key]!;
      if (rec.idempotencyToken === tokenOrStepId || rec.stepId === tokenOrStepId) {
        rec.state = patch.state;
        if (patch.settlementSource) {
          rec.settlementSource = patch.settlementSource;
        }
        if (patch.artifactWriteFailure !== undefined) {
          rec.artifactWriteFailure = patch.artifactWriteFailure;
        }
        if (patch.externalDeviceSpend !== undefined) {
          rec.externalDeviceSpend = patch.externalDeviceSpend;
        }
        if (patch.actualCostMultiplier !== undefined) {
          rec.actualCosts = rec.actualCosts.map((c) => {
            if (
              c.unitKey === "image_count" ||
              c.unitKey === "video_count" ||
              c.unitKey.startsWith("model:")
            ) {
              return c;
            }
            const base = c.actualMinor ?? 0;
            return {
              ...c,
              actualMinor: Math.round(base * Math.max(0, Math.min(1, patch.actualCostMultiplier!))),
            };
          });
        }
      }
    }
    this.saveRemoteStore(store);
  }

  private loadRemoteStore(): SimulatedRemoteStoreFile {
    if (!this.remoteStorePath) {
      const records: Record<string, StoredSimulatedRemoteRecord> = {};
      for (const [k, v] of this.memoryRemoteRecords.entries()) {
        records[k] = v;
      }
      return { version: 1, records };
    }
    try {
      if (!fs.existsSync(this.remoteStorePath)) {
        return { version: 1, records: {} };
      }
      const raw = fs.readFileSync(this.remoteStorePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<SimulatedRemoteStoreFile>;
      return {
        version: 1,
        records: parsed.records && typeof parsed.records === "object" ? parsed.records : {},
      };
    } catch {
      return { version: 1, records: {} };
    }
  }

  private saveRemoteStore(store: SimulatedRemoteStoreFile): void {
    if (!this.remoteStorePath) {
      this.memoryRemoteRecords.clear();
      for (const [k, v] of Object.entries(store.records)) {
        this.memoryRemoteRecords.set(k, v);
      }
      return;
    }
    fs.mkdirSync(path.dirname(this.remoteStorePath), { recursive: true });
    const tmpPath = `${this.remoteStorePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), "utf-8");
    fs.renameSync(tmpPath, this.remoteStorePath);
  }

  private upsertRemoteRecord(record: StoredSimulatedRemoteRecord): void {
    const store = this.loadRemoteStore();
    store.records[record.idempotencyToken] = record;
    this.saveRemoteStore(store);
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
    const remoteRef = ctx.expectedRemoteRef ?? `sim_${ctx.step.platform}_${ctx.attemptId.slice(-8)}`;
    const multiplier =
      override?.actualCostMultiplier !== undefined
        ? Math.max(0, Math.min(1, override.actualCostMultiplier))
        : 1;
    const settlementSource: "platform_verified" | "estimated" =
      override?.settlementSource ?? "platform_verified";

    // Notify engine that step has transitioned to in-flight submitted state
    // (NOT for fail_before_submit, and NOT for unknown_submission which simulates lost submission receipt!)
    if (
      desiredOutcome !== "fail_before_submit" &&
      desiredOutcome !== "unknown_submission" &&
      ctx.onSubmitted
    ) {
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

    // Persist simulated remote record BEFORE delayMs so real kill-and-restart tests can observe the remote record!
    if (desiredOutcome === "unknown_submission") {
      const disconnectState: SimulatedRemoteDisconnectState =
        override?.remoteStateAfterDisconnect ?? "unknown";
      const effectiveSource: "platform_verified" | "estimated" =
        disconnectState === "succeeded_estimated"
          ? "estimated"
          : disconnectState === "succeeded_verified"
            ? "platform_verified"
            : settlementSource;
      const remoteArtifacts = buildSimulatedArtifacts(ctx, remoteRef);
      const actualCosts = computeActualCosts(ctx.reservedCosts, multiplier, effectiveSource);

      this.upsertRemoteRecord({
        idempotencyToken: ctx.idempotencyToken,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        attemptId: ctx.attemptId,
        accountAlias: ctx.accountAlias,
        platform: ctx.step.platform,
        remoteTaskId: remoteRef,
        submittedAt: ctx.submittedAt ?? new Date().toISOString(),
        state: disconnectState,
        settlementSource: effectiveSource,
        actualCosts,
        artifacts: toStoredArtifacts(remoteArtifacts),
        artifactWriteFailure: override?.artifactWriteFailure,
        externalDeviceSpend: override?.externalDeviceSpend,
        submitCount: disconnectState === "not_submitted" ? 0 : 1,
        lookupCount: 0,
        downloadCount: 0,
      });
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
      const actualCosts = computeActualCosts(ctx.reservedCosts, multiplier, settlementSource);
      const artifacts = buildSimulatedArtifacts(ctx, remoteRef);

      // Save remote record so future artifact redownloads work strictly from original remoteRef without re-generation
      this.upsertRemoteRecord({
        idempotencyToken: ctx.idempotencyToken,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        attemptId: ctx.attemptId,
        accountAlias: ctx.accountAlias,
        platform: ctx.step.platform,
        remoteTaskId: remoteRef,
        submittedAt: ctx.submittedAt ?? new Date().toISOString(),
        state: settlementSource === "estimated" ? "succeeded_estimated" : "succeeded_verified",
        settlementSource,
        actualCosts,
        artifacts: toStoredArtifacts(artifacts),
        artifactWriteFailure: override?.artifactWriteFailure,
        externalDeviceSpend: override?.externalDeviceSpend,
        submitCount: 1,
        lookupCount: 0,
        downloadCount: 0,
      });

      const externalNote = override?.externalDeviceSpend
        ? buildExternalBalanceNote(override.externalDeviceSpend).note
        : null;

      outcome = {
        outcome: "succeeded",
        remoteRef,
        actualCosts,
        artifacts,
        settlementSource,
        artifactWriteFailure: override?.artifactWriteFailure,
        externalBalanceNote: externalNote,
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

  async lookupRemoteAttempt(ctx: RemoteAttemptLookupContext): Promise<RemoteAttemptLookupResult> {
    this.stats.lookupCalls += 1;
    this.stats.lookedUpAttempts.push({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      idempotencyToken: ctx.idempotencyToken,
      accountAlias: ctx.accountAlias,
    });

    if (this.onBeforeLookup) {
      await this.onBeforeLookup(ctx);
    }

    const store = this.loadRemoteStore();
    // Look up strictly by (accountAlias + idempotencyToken / remoteRef + time window)
    let matched: StoredSimulatedRemoteRecord | undefined = store.records[ctx.idempotencyToken];
    if (!matched) {
      const winStart = Date.parse(ctx.windowStartAt);
      const winEnd = Date.parse(ctx.windowEndAt);
      matched = Object.values(store.records).find((rec) => {
        if (rec.accountAlias !== ctx.accountAlias || rec.platform !== ctx.platform) {
          return false;
        }
        const refMatch =
          (ctx.remoteRef && rec.remoteTaskId === ctx.remoteRef) ||
          (ctx.expectedRemoteRef && rec.remoteTaskId === ctx.expectedRemoteRef);
        if (!refMatch) {
          return false;
        }
        const recTime = Date.parse(rec.submittedAt);
        if (Number.isFinite(winStart) && Number.isFinite(winEnd) && Number.isFinite(recTime)) {
          return recTime >= winStart && recTime <= winEnd;
        }
        return true;
      });
    }

    const simState = ctx.simulation?.remoteState;
    const remoteTaskId =
      matched?.remoteTaskId ??
      ctx.remoteRef ??
      ctx.expectedRemoteRef ??
      `sim_${ctx.platform}_${ctx.attemptId.slice(-8)}`;

    if (matched) {
      matched.lookupCount += 1;
    }

    const effectiveState =
      simState === "running"
        ? "running_once"
        : simState ?? matched?.state ?? "unknown";

    if (effectiveState === "running_then_succeeded" && matched) {
      matched.state = "succeeded_verified";
      this.saveRemoteStore(store);
      return {
        state: "found_running",
        remoteTaskId,
        note: `按账号「${ctx.accountAlias}」与幂等键查到原远端任务 ${remoteTaskId} 正在运行中，等待完成。`,
      };
    }

    if (effectiveState === "running_once") {
      if (matched) this.saveRemoteStore(store);
      return {
        state: "found_running",
        remoteTaskId,
        note: `按账号「${ctx.accountAlias}」与远端编号查到原任务 ${remoteTaskId} 仍在运行中。`,
      };
    }

    if (effectiveState === "not_submitted") {
      if (matched) {
        matched.state = "not_submitted";
        this.saveRemoteStore(store);
      }
      return {
        state: "confirmed_not_submitted",
        note: `按账号「${ctx.accountAlias}」、幂等键与提交时间窗口核查远端记录，已明确证实原请求未被远端受理，未发生扣用。`,
      };
    }

    if (effectiveState === "succeeded_verified" || effectiveState === "succeeded_estimated") {
      const settlementSource: "platform_verified" | "estimated" =
        effectiveState === "succeeded_estimated" ? "estimated" : "platform_verified";
      const multiplier =
        ctx.simulation?.actualCostMultiplier !== undefined
          ? ctx.simulation.actualCostMultiplier
          : 1;
      const artifacts = matched
        ? fromStoredArtifacts(matched.artifacts)
        : buildSimulatedArtifacts(
            {
              jobId: ctx.jobId,
              stepId: ctx.stepId,
              attemptId: ctx.attemptId,
              outputDir: ctx.outputDir,
              step: ctx.step,
            },
            remoteTaskId,
          );
      const actualCosts =
        matched && ctx.simulation?.actualCostMultiplier === undefined && !simState
          ? matched.actualCosts
          : computeActualCosts(ctx.reservedCosts, multiplier, settlementSource);

      const extSim = ctx.simulation?.externalDeviceSpend ?? matched?.externalDeviceSpend;
      const externalBalanceObservation = extSim ? buildExternalBalanceNote(extSim) : undefined;

      // Persist updated record so subsequent artifact redownloads always fetch original payload without regeneration!
      const updatedRecord: StoredSimulatedRemoteRecord = {
        idempotencyToken: ctx.idempotencyToken,
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        attemptId: ctx.attemptId,
        accountAlias: ctx.accountAlias,
        platform: ctx.platform,
        remoteTaskId,
        submittedAt: ctx.submittedAt,
        state: effectiveState,
        settlementSource,
        actualCosts,
        artifacts: toStoredArtifacts(artifacts),
        artifactWriteFailure: ctx.simulation?.artifactWriteFailure ?? matched?.artifactWriteFailure,
        externalDeviceSpend: extSim,
        submitCount: matched?.submitCount ?? 1,
        lookupCount: matched?.lookupCount ?? 1,
        downloadCount: matched?.downloadCount ?? 0,
      };
      store.records[ctx.idempotencyToken] = updatedRecord;
      this.saveRemoteStore(store);

      return {
        state: "found_succeeded",
        remoteTaskId,
        settlementSource,
        actualCosts,
        artifacts,
        artifactWriteFailure: ctx.simulation?.artifactWriteFailure ?? matched?.artifactWriteFailure,
        externalBalanceObservation,
        note:
          settlementSource === "platform_verified"
            ? `已按账号「${ctx.accountAlias}」与原远端编号 ${remoteTaskId} 找回已完成原任务（含平台实测账单凭证，未重新提交）。`
            : `已按账号「${ctx.accountAlias}」与原远端编号 ${remoteTaskId} 找回已完成原任务（远端无精确单项账单，按保守占用估计结算，未重新提交）。`,
      };
    }

    if (matched) {
      this.saveRemoteStore(store);
    }
    return {
      state: "unknown",
      remoteTaskId: matched?.remoteTaskId ?? ctx.remoteRef,
      note: `按账号「${ctx.accountAlias}」、幂等键与提交时间窗口暂无法核实原远端任务状态，保持待对账与预留冻结。`,
    };
  }

  async downloadRemoteArtifact(
    ctx: RemoteArtifactDownloadContext,
  ): Promise<RemoteArtifactDownloadResult> {
    this.stats.downloadCalls += 1;
    this.stats.downloadedRefs.push({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      remoteArtifactRef: ctx.remoteArtifactRef,
    });

    if (this.onBeforeDownload) {
      await this.onBeforeDownload(ctx);
    }

    const store = this.loadRemoteStore();
    for (const rec of Object.values(store.records)) {
      const hit = rec.artifacts.find(
        (a) =>
          a.remoteArtifactRef === ctx.remoteArtifactRef ||
          a.remoteRef === ctx.remoteArtifactRef ||
          (rec.jobId === ctx.jobId && rec.stepId === ctx.stepId && a.relativePath === ctx.relativePath),
      );
      if (hit) {
        rec.downloadCount += 1;
        this.saveRemoteStore(store);
        const bytes = Buffer.from(hit.contentBase64, "base64");
        return {
          ok: true,
          contentBytes: bytes,
          expectedSizeBytes: hit.sizeBytes,
          expectedSha256: hit.sha256,
          artifactWriteFailure: ctx.simulation?.artifactWriteFailure ?? "none",
          note: `已按原远端引用 ${hit.remoteArtifactRef} 拉取原始模拟产物字节（重新生成次数 0）。`,
        };
      }
    }

    // Deterministic fallback for records without persisted store (still strictly download-only, zero regeneration)
    const fallbackBytes = makeDeterministicPayloadBytes({
      simulated: true,
      platform: ctx.platform,
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      remoteArtifactRef: ctx.remoteArtifactRef,
    });
    return {
      ok: true,
      contentBytes: fallbackBytes,
      expectedSizeBytes: fallbackBytes.byteLength,
      expectedSha256: sha256Bytes(fallbackBytes),
      artifactWriteFailure: ctx.simulation?.artifactWriteFailure ?? "none",
      note: `已按原远端引用 ${ctx.remoteArtifactRef} 拉取原始模拟产物（重新生成次数 0）。`,
    };
  }
}
