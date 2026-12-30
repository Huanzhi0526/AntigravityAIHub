import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ColabRuntimeLedger } from "../adapters/colab/runtime-ledger.js";
import {
  AiStudioStore,
  PURE_PLAYGROUND_URL,
  buildAutoAnalysisArtifactDraft,
  enrichArtifactsWithHandoffs,
  enrichJobDetailWithHandoffs,
  getLocalDateKey,
  issueOneTimeStepPermit,
  prepareWorkflowStepHandoff,
  resolveAndVerifyHandoffTarget,
  shouldStepEnterManualHandoff,
  validateAndClaimHandoffImport,
  validateAndSanitizeImportedAnalysis,
  verifyStepPermitGate,
  type PlaygroundDomObservation,
  type StepPermitAuditEventView,
  type StepPermitGateResult,
  type StepPermitGateStage,
} from "../adapters/aistudio/index.js";
import {
  DEFAULT_FLOW_ASPECT_RATIO,
  DEFAULT_FLOW_IMAGE_MODEL,
  DEFAULT_FLOW_VIDEO_ASPECT_RATIO,
  DEFAULT_FLOW_VIDEO_DURATION_SECONDS,
  DEFAULT_FLOW_VIDEO_INPUT_MODE,
  DEFAULT_FLOW_VIDEO_MODEL,
  DEFAULT_FLOW_VIDEO_RESOLUTION,
  computeFlowVideoSpecKey,
} from "../adapters/flow/constants.js";
import { FlowImageLedger } from "../adapters/flow/image-ledger.js";
import { FlowVideoLedger } from "../adapters/flow/video-ledger.js";
// V17 (#37): Unified Flow recovery summary builder
import { buildFlowRecoverySummaryFromDb } from "../adapters/flow/reconcile-recovery.js";
import {
  DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
  PLATFORM_LABELS,
  UNIT_SCALES,
  assertNotQuoteOnlyExecutionInTx,
  computeBudgetCycleKey,
  computeUnitBudgetAvailability,
  formatMinorUnits,
  normalizeWorkspaceFingerprint,
  resolveAndValidateAttachmentFile,
  toEstimateMinorCeil,
  validatePlanOutputDir,
  verifyApprovedScriptIntegrity,
  type PlanStepInput,
  type PolicyEngine,
  type StoredProjectPolicyState,
} from "../policy/index.js";
import {
  FLOW_CREDIT_POOL_LABELS,
  HUB_ERROR_CODES,
  HUB_SCOPE_MODE_LABELS,
  HubError,
  JOB_STATUS_LABELS,
  JOB_STEP_STATUS_LABELS,
  JOB_TRIGGER_SOURCE_LABELS,
  PLAN_ACTION_LABELS,
  SETTLEMENT_SOURCE_LABELS,
  isGlobalToolboxId,
  sanitizeDisplayText,
  validateProjectId,
  type AiStudioHandoffStepView,
  type AiStudioLocalModelCounter,
  type AiStudioStepPermitView,
  type AiStudioValidatedAnalysisResult,
  type AiStudioVerificationSource,
  type BudgetLedgerBasis,
  type BudgetLedgerEntryType,
  type BudgetLedgerEntryView,
  type HubControlResult as SharedHubControlResult,
  type HubErrorCode,
  type HubScopeMode,
  type JobArtifactKind,
  type JobArtifactView,
  type JobDetailView,
  type JobExecutionMode,
  type JobStatus,
  type JobStepStatus,
  type JobStepView,
  type JobTriggerSource,
  type JobUsageSummaryItem,
  type PlanAction,
  type PlanExecutionTruthSummary,
  type PlanPreviewResult,
  type PlatformId,
  type ProjectAuditEvent,
  type ProjectDispatchControlView,
  type SettlementSource,
  type StepAttemptStatus,
  type StepAttemptView,
  type StepExecutionChannelInfo,
  type StepUnitCostView,
  type SubmissionState,
  type SupervisionStatusSummary,
  type TaskListState,
  type TaskOverviewSummary,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import {
  countDiagnosticsProtectionRecords,
  ensureDiagnosticsSchema,
  findRequestKeyTombstoneInTx,
  hasPreservedJobOwnership,
  listPreservedArtifactsForProject,
  type RequestKeyTombstoneRow,
} from "../diagnostics/schema.js";
import {
  assertNotInMigrationLockdown,
  markPostRollbackReconcileCompleted,
} from "../lifecycle/lockdown.js";
import {
  JobControlController,
  SupervisionGuard,
  buildJobInFlightWarning,
  buildOngoingChargeWarning,
  createDefaultProjectControlView,
  ensureJobOriginMetaSchema,
  getJobOriginMeta,
  resolveProjectScopeMode,
  upsertJobOriginMetaInTx,
  type ActiveStepAbortHandle,
} from "./control.js";
import {
  PLATFORM_OFFICIAL_VERIFY_URLS,
  ReconcileCoordinator,
  computeAttemptRequestFingerprint,
  deriveExpectedRemoteRef,
  ensureReconcileSchema,
  materializeArtifactAtomically,
  recordPreSendAttemptInTx,
  updateReconcileAttemptStateInTx,
  type WorkerReconcileHost,
} from "./reconcile.js";
import {
  buildDefaultStepExecutionChannel,
  comparePlannedAndLiveChannel,
  deriveJobExecutionMode,
  summarizePlanExecutionTruth,
  type StepChannelInspectContext,
  type StepChannelInspector,
} from "./execution-channel.js";
import {
  SubmissionGuardLedger,
  ensureSubmissionGuardSchema,
  transitionSubmissionLifecycleInTx,
} from "./submission-guard.js";
import { SimulatedStepDriver } from "./simulated-driver.js";
import {
  ensureWorkflowSchema,
  evaluateAndPrepareColabUpstreamGate,
  generateAndPersistDeliveryManifest,
  initializeWorkflowStageContextInTx,
  loadPersistedDeliveryManifest,
  loadWorkflowStageContextView,
  markWorkflowDowngradedToManagementInTx,
  propagateAiStudioAnalysisToFlowStepsInTx,
} from "../workflow/index.js";
import type {
  DispatchMode,
  HostExitRecoverySummary,
  HubArtifactsQueryInput,
  HubArtifactsQueryResult,
  HubControlActor,
  HubControlInput,
  HubControlResult,
  HubJobsQueryInput,
  HubJobsQueryResult,
  HubSubmitInput,
  HubSubmitResult,
  ReleaseAttemptResult,
  SettleAttemptResult,
  SimulatedArtifactDraft,
  StartupReconcileSummary,
  StepActualCostItem,
  StepExecutionDriver,
  StepLiveQuote,
  StepSimulationOverride,
  SubmitSimulationOptions,
  SupervisionConfig,
  WorkflowStageUploadItem,
  WorkerStatusProvider,
} from "./types.js";

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

interface UnitNeed {
  platform: PlatformId;
  unitKey: string;
  unitLabel: string;
  scale: number;
  minorUnits: number | null;
  displayValue: string;
  basis: string;
  platformVerifiedAvailableMinor: number | null;
}

interface QuotedStepEvaluation {
  needs: UnitNeed[];
  quoteFailure?: {
    code: HubErrorCode;
    reason: string;
    nextAction: string;
  };
  quoteNote: string;
}

interface StoredJobRow {
  job_id: string;
  project_id: string;
  plan_id: string;
  request_key: string;
  payload_fingerprint: string;
  account_alias: string;
  submitted_policy_version: number;
  effective_policy_version: number;
  control_version: number;
  goal: string;
  output_dir: string;
  status: JobStatus;
  execution_mode: JobExecutionMode;
  pause_requested_at: string | null;
  pause_source: "job" | "project" | "host_exiting" | null;
  pause_reason: string | null;
  cancel_requested_at: string | null;
  cancel_reason: string | null;
  unattended_long_task: number;
  simulation_options_json: string | null;
  blocked_code: HubErrorCode | null;
  blocked_reason: string | null;
  blocked_step_id: string | null;
  next_action: string | null;
  total_steps: number;
  completed_steps: number;
  blocked_steps: number;
  failed_steps: number;
  external_real_calls: number;
  paid_api_fallbacks: number;
  auto_topups: number;
  unauthorized_pool_charges: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

interface StoredStepRow {
  job_id: string;
  step_id: string;
  step_order: number;
  title: string;
  platform: PlatformId;
  action: PlanAction;
  depends_on_json: string;
  step_spec_json: string;
  planned_costs_json: string;
  latest_quoted_costs_json: string;
  actual_costs_json: string;
  status: JobStepStatus;
  attempt_count: number;
  remote_ref: string | null;
  blocked_code: HubErrorCode | null;
  blocked_reason: string | null;
  next_action: string | null;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

interface StoredAttemptRow {
  attempt_id: string;
  job_id: string;
  step_id: string;
  attempt_no: number;
  idempotency_token: string;
  status: StepAttemptStatus;
  submission_state: SubmissionState;
  remote_ref: string | null;
  quoted_costs_json: string;
  actual_costs_json: string;
  error_code: HubErrorCode | null;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
}

interface StoredLedgerRow {
  entry_id: string;
  idempotency_key: string;
  job_id: string;
  step_id: string;
  attempt_id: string;
  project_id: string;
  account_alias: string;
  platform: PlatformId;
  unit_key: string;
  unit_label: string;
  scale: number;
  cycle_key: string;
  entry_type: BudgetLedgerEntryType;
  amount_minor: number;
  reserved_delta_minor: number;
  used_delta_minor: number;
  basis: BudgetLedgerBasis;
  note: string;
  created_at: string;
}

interface StoredArtifactRow {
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

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) {
        out[key] = canonicalizeValue(child);
      }
    }
    return out;
  }
  return value;
}

function computeSubmissionFingerprint(input: HubSubmitInput): string {
  const normalized = canonicalizeValue({
    projectId: input.projectId,
    planId: input.planId.trim(),
    policyVersion: input.policyVersion ?? null,
    ...(input.dispatchMode !== undefined ? { dispatchMode: input.dispatchMode } : {}),
    ...(input.unattendedLongTask !== undefined
      ? { unattendedLongTask: input.unattendedLongTask }
      : {}),
    simulation: input.simulation ?? null,
  });
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function validateRequestKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "请求唯一键（requestKey）必须为 1 至 128 个不含控制字符的字符串。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请为本次提交提供稳定的幂等请求唯一键 requestKey。",
    });
  }
  return trimmed;
}

function parseOffsetCursor(cursor: string | undefined): number {
  if (!cursor) {
    return 0;
  }
  const match = /^offset:(\d+)$/.exec(cursor.trim());
  if (!match) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "分页游标格式非法。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请传入上一次查询返回的 nextCursor，或省略 cursor 从第一页开始查询。",
    });
  }
  const parsed = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100_000) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "分页游标超出允许范围。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请重新从首页查询。",
    });
  }
  return parsed;
}

function encodeOffsetCursor(offset: number): string {
  return `offset:${offset}`;
}

export interface WorkerEngineOptions {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  driver?: StepExecutionDriver;
  channelInspector?: StepChannelInspector;
  colabRuntimeLedger?: ColabRuntimeLedger;
  aiStudioStore?: AiStudioStore;
  clock?: () => Date;
  supervisionConfig?: Partial<SupervisionConfig>;
}

export interface ImportAiStudioHandoffInput {
  projectId: string;
  handoffRef?: string;
  jobId?: string;
  stepId?: string;
  rawResultText?: string;
  importedResult?: Record<string, unknown>;
  continueDownstream?: boolean;
  dispatchMode?: DispatchMode;
}

export interface ImportAiStudioHandoffOutcome {
  idempotent: boolean;
  downstreamTriggered: boolean;
  handoff: AiStudioHandoffStepView;
  validatedResult: AiStudioValidatedAnalysisResult;
  artifact: JobArtifactView | null;
  localCounter: AiStudioLocalModelCounter;
  policyVersionBefore: number;
  policyVersionAfter: number;
  job: JobDetailView;
  message: string;
}

export class WorkerEngine implements WorkerStatusProvider, WorkerReconcileHost {
  readonly db: HubDatabase;
  readonly policyEngine: PolicyEngine;
  readonly driver: StepExecutionDriver;
  readonly channelInspector: StepChannelInspector | null;
  readonly colabRuntimeLedger?: ColabRuntimeLedger;
  readonly aiStudioStore: AiStudioStore | null;
  readonly clock: () => Date;
  readonly supervision: SupervisionGuard;
  readonly control: JobControlController;
  readonly reconciler: ReconcileCoordinator;
  readonly flowImageLedger: FlowImageLedger;
  readonly flowVideoLedger: FlowVideoLedger;
  readonly submissionGuard: SubmissionGuardLedger;
  private readonly activeJobLoops = new Map<string, Promise<void>>();
  private readonly activeStepHandles = new Map<string, ActiveStepAbortHandle>();

  constructor(options: WorkerEngineOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine;
    this.driver = options.driver ?? new SimulatedStepDriver();
    this.channelInspector =
      options.channelInspector ??
      (typeof this.driver.inspectStepChannel === "function"
        ? { inspectStepChannel: (ctx) => this.driver.inspectStepChannel!(ctx) }
        : null);
    this.colabRuntimeLedger = options.colabRuntimeLedger;
    this.aiStudioStore = options.aiStudioStore ?? null;
    this.clock = options.clock ?? policyEngineClockFallback(options.policyEngine);
    this.supervision = new SupervisionGuard(options.supervisionConfig);
    this.control = new JobControlController({
      db: this.db,
      driver: this.driver,
      clock: this.clock,
      supervision: this.supervision,
      callbacks: {
        loadJobDetail: (projectId, jobId) => this.loadJobDetail(projectId, jobId),
        releaseUnsubmittedAttempt: (params) => {
          this.releaseAttemptReservation(params);
        },
        settleAttemptOnce: (params) => {
          this.settleAttemptOnce(params);
        },
        persistAndMaterializeStepArtifacts: (params) =>
          this.reconciler.persistAndMaterializeStepArtifacts(params),
        onHandoffStepCancelled: (projectId, jobId, stepId, reason) => {
          this.aiStudioStore?.markHandoffCancelled(
            projectId,
            jobId,
            stepId,
            reason,
            this.clock().toISOString(),
          );
        },
        onJobFinalized: (projectId, jobId) => {
          this.refreshWorkflowDeliveryManifestIfApplicable(projectId, jobId);
        },
        startOrResumeJobLoop: (jobId, mode) => this.startOrResumeJobLoop(jobId, mode),
        hasActiveJobLoop: (jobId) => this.activeJobLoops.has(jobId),
        getActiveStepHandle: (jobId) => this.activeStepHandles.get(jobId),
        awaitAllActiveLoops: (graceTimeoutMs) => this.awaitAllActiveLoops(graceTimeoutMs),
      },
    });
    ensureReconcileSchema(this.db);
    ensureSubmissionGuardSchema(this.db); // R06 (#54)
    ensureDiagnosticsSchema(this.db);
    ensureWorkflowSchema(this.db);
    ensureJobOriginMetaSchema(this.db.getConnection()); // V07 (#27)
    this.submissionGuard = new SubmissionGuardLedger(this.db);
    this.flowImageLedger = new FlowImageLedger(this.db);
    this.flowVideoLedger = new FlowVideoLedger(this.db);
    this.reconciler = new ReconcileCoordinator(this);
    for (const action of ["reconcile", "retry_unsubmitted", "redownload_artifact"] as const) {
      this.control.registerReservedActionHandler(action, (input) =>
        this.reconciler.handleControl(input),
      );
    }
  }

  private inspectStepChannelInfo(ctx: StepChannelInspectContext): StepExecutionChannelInfo {
    if (this.channelInspector) {
      return this.channelInspector.inspectStepChannel(ctx);
    }
    return buildDefaultStepExecutionChannel(ctx);
  }

  private serializeStepSpecWithChannel(
    spec: PlanStepInput,
    channelInfo?: StepExecutionChannelInfo,
  ): string {
    if (!channelInfo) {
      return JSON.stringify(spec);
    }
    return JSON.stringify({
      ...spec,
      _executionChannelInfo: channelInfo,
    });
  }

  private extractPlannedChannelFromStepSpec(
    rawJson: string,
    fallback?: StepExecutionChannelInfo,
  ): StepExecutionChannelInfo | undefined {
    const parsed = safeJsonParse<Record<string, unknown>>(rawJson, {});
    const candidate = parsed._executionChannelInfo as StepExecutionChannelInfo | undefined;
    if (candidate && typeof candidate === "object" && typeof candidate.channelKind === "string") {
      return candidate;
    }
    return fallback;
  }

  /**
   * Startup reconciliation hook (MUST be invoked before scheduling new work after restart).
   */
  async reconcileOnStartup(
    options: { continueDownstream?: boolean } = {},
  ): Promise<StartupReconcileSummary> {
    const summary = await this.reconciler.reconcileOnStartup(options);
    markPostRollbackReconcileCompleted(this.db, this.clock().toISOString());
    return summary;
  }

  /**
   * Unified control handler supporting all 9 `hub_control` actions (T07 + T08).
   */
  async handleControl(
    input: HubControlInput,
    actor: HubControlActor,
  ): Promise<SharedHubControlResult> {
    return await this.control.executeControl(input, actor);
  }

  /**
   * Direct T08 reconciliation control interface (`reconcile`, `retry_unsubmitted`, `redownload_artifact`).
   */
  async controlJob(input: HubControlInput): Promise<HubControlResult> {
    return this.reconciler.handleControl(input);
  }

  async handleHostExiting(
    reason?: string,
    graceTimeoutMs = 5000,
  ): Promise<HostExitRecoverySummary> {
    const summary = await this.control.handleHostExiting(reason, graceTimeoutMs);
    this.driver.close?.();
    return summary;
  }

  close(): void {
    this.driver.close?.();
  }

  getSupervisionStatus(): SupervisionStatusSummary {
    return this.supervision.getStatus();
  }

  setSupervisionConfig(partial: Partial<SupervisionConfig>): void {
    this.supervision.setConfig(partial);
  }

  getProjectControl(projectId: string | null): ProjectDispatchControlView {
    return this.control.getProjectControl(projectId);
  }

  async awaitJobIdle(jobId: string, timeoutMs = 10_000): Promise<void> {
    const loop = this.activeJobLoops.get(jobId);
    if (!loop) {
      return;
    }
    await Promise.race([
      loop.catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  async awaitAllActiveLoops(graceTimeoutMs = 5000): Promise<void> {
    const pending = [...this.activeJobLoops.values()].map((p) => p.catch(() => undefined));
    if (pending.length === 0) {
      return;
    }
    await Promise.race([
      Promise.allSettled(pending).then(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, graceTimeoutMs)),
    ]);
  }

  async submitPlan(
    rawInput: HubSubmitInput,
    options?: { trustedCallerRole?: "agent" | "panel" },
  ): Promise<HubSubmitResult> {
    // Hard lockdown gate after a failed upgrade migration: NO new submissions permitted
    // until operators reconcile pending tasks and safely roll back to a compatible version.
    assertNotInMigrationLockdown(this.db);

    // V06 (#26): Enforce trusted caller boundary for one-shot manual run authorization.
    // Agents can NEVER grant manualSingleRun=true or widen permissions via this flag.
    const trustedCallerRole: "agent" | "panel" = options?.trustedCallerRole ?? "agent";
    if (rawInput.manualSingleRun === true && trustedCallerRole !== "panel") {
      throw new HubError({
        code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
        message: "单次手动执行授权（manualSingleRun）仅限本人在右侧栏发起，Agent 不可自行授予。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请由本人在右侧栏手动发起单次执行，或通过 hub_policy 发起策略提案等待本人确认。",
      });
    }
    const isManualSingleRun = rawInput.manualSingleRun === true && trustedCallerRole === "panel";

    const projectId = validateProjectId(rawInput.projectId);
    const project = this.db.getProjectById(projectId);
    if (!project) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "指定的项目不存在或尚未登记。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先在右侧栏选择或登记有效项目。",
      });
    }

    const requestKey = validateRequestKey(rawInput.requestKey);
    const planId = rawInput.planId.trim();
    if (!planId || planId.length > 64) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "无效的计划编号（planId）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先通过 hub_plan 生成预检计划，再使用返回的 planId 提交。",
      });
    }

    const normalizedInput: HubSubmitInput = {
      projectId,
      planId,
      ...(rawInput.policyVersion !== undefined ? { policyVersion: rawInput.policyVersion } : {}),
      requestKey,
      ...(rawInput.dispatchMode !== undefined ? { dispatchMode: rawInput.dispatchMode } : {}),
      ...(rawInput.unattendedLongTask !== undefined
        ? { unattendedLongTask: rawInput.unattendedLongTask }
        : {}),
      ...(isManualSingleRun ? { manualSingleRun: true } : {}),
      ...(rawInput.grantId ? { grantId: rawInput.grantId.trim() } : {}),
      ...(rawInput.simulation ? { simulation: rawInput.simulation } : {}),
      ...(rawInput.triggerSource ? { triggerSource: rawInput.triggerSource } : {}),
    };
    const triggerSource: JobTriggerSource = rawInput.triggerSource ?? "agent"; // V07 (#27)
    const scopeMode: HubScopeMode = resolveProjectScopeMode(project, projectId); // V07 (#27)
    const payloadFingerprint = computeSubmissionFingerprint(normalizedInput);

    // Phase 1: Atomic idempotency check (active jobs + cleaned-history tombstones) + supervision/pause checks + job creation in BEGIN IMMEDIATE transaction
    const initOutcome = this.db.runInTransaction<{
      kind:
        | "idempotent_replay"
        | "tombstone_replay"
        | "created_blocked"
        | "created_paused"
        | "created_running";
      jobId: string;
      accountAlias: string;
      outputDir: string;
      tombstone?: RequestKeyTombstoneRow;
    }>((conn) => {
      const existing = conn
        .prepare(
          `SELECT job_id, payload_fingerprint, account_alias, output_dir
           FROM jobs
           WHERE project_id = ? AND request_key = ?`,
        )
        .get(projectId, requestKey) as
        | {
            job_id: string;
            payload_fingerprint: string;
            account_alias: string;
            output_dir: string;
          }
        | undefined;

      if (existing) {
        if (existing.payload_fingerprint !== payloadFingerprint) {
          throw new HubError({
            code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
            message: `请求唯一键「${sanitizeDisplayText(requestKey, 48)}」已被既有任务 ${existing.job_id} 使用，但本次提交的载荷（计划、策略版本或参数）与原请求不一致，已拒绝提交。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "如确需发起不同内容的新任务，请更换新的 requestKey；如需查询原任务请调用 hub_jobs。",
          });
        }
        return {
          kind: "idempotent_replay",
          jobId: existing.job_id,
          accountAlias: existing.account_alias,
          outputDir: existing.output_dir,
        };
      }

      // R06 (#54): Atomic idempotency & double-click / Agent-resend lock inside BEGIN IMMEDIATE
      const lockResult = this.submissionGuard.acquireOrDeduplicateSubmissionInTx(conn, {
        projectId,
        requestKey,
        payloadFingerprint,
        jobId: `job_pending_${crypto.randomBytes(4).toString("hex")}`,
      });
      if (lockResult.deduplicated && lockResult.existingJobId) {
        const existingJobRow = conn
          .prepare(
            `SELECT job_id, account_alias, output_dir FROM jobs WHERE job_id = ? AND project_id = ?`,
          )
          .get(lockResult.existingJobId, projectId) as
          | { job_id: string; account_alias: string; output_dir: string }
          | undefined;
        if (existingJobRow) {
          return {
            kind: "idempotent_replay",
            jobId: existingJobRow.job_id,
            accountAlias: existingJobRow.account_alias,
            outputDir: existingJobRow.output_dir,
          };
        }
      }

      // Check cleaned-history idempotency tombstone BEFORE looking up task_plans (prevents re-execution & double-charge after cleanup/restart!)
      const tombstone = findRequestKeyTombstoneInTx(conn, projectId, requestKey);
      if (tombstone) {
        if (tombstone.payload_fingerprint !== payloadFingerprint) {
          throw new HubError({
            code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
            message: `请求唯一键「${sanitizeDisplayText(requestKey, 48)}」已被历史归档任务 ${tombstone.original_job_id} 占用，但本次提交载荷与原请求不一致，防重墓碑已拒绝提交。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "如需执行不同内容的新任务，请使用新的 requestKey。",
          });
        }
        return {
          kind: "tombstone_replay",
          jobId: tombstone.original_job_id,
          accountAlias: tombstone.account_alias,
          outputDir: tombstone.output_dir,
          tombstone,
        };
      }

      const storedPlan = this.policyEngine.getStoredPlan(projectId, planId);
      if (!storedPlan) {
        throw new HubError({
          code: HUB_ERROR_CODES.PLAN_NOT_FOUND,
          message: `未找到属于当前项目的预检计划 ${sanitizeDisplayText(planId, 48)}（严格项目隔离）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请先在当前项目中调用 hub_plan 生成预检计划后再提交。",
        });
      }

      const now = this.clock();
      const nowIso = now.toISOString();
      const currentPolicy = this.policyEngine.getStoredPolicyState(projectId, now);

      if (
        normalizedInput.policyVersion !== undefined &&
        normalizedInput.policyVersion !== currentPolicy.policyVersion
      ) {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `提交的策略版本 v${normalizedInput.policyVersion} 与当前有效策略版本 v${currentPolicy.policyVersion} 不一致${
            currentPolicy.revokedAt ? "（当前项目授权已被撤销）" : ""
          }，已拒绝使用过期策略版本派发。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请先调用 hub_policy 核对最新策略版本，并重新执行 hub_plan 预检后再提交。",
        });
      }

      const preview = storedPlan.preview;
      const planInput = storedPlan.input;
      // R05 (#53): Hard barrier — quote-only plans (even after setup completes) NEVER execute directly.
      assertNotQuoteOnlyExecutionInTx(conn, projectId, planId);
      if (!planInput) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `计划 ${planId} 缺少原始步骤规格明细，无法执行派发前复核。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请重新执行 hub_plan 生成最新预检计划后再提交。",
        });
      }

      // Reliable supervision & host-exiting gate BEFORE creating/starting any task
      const isUnattendedLongTask = this.supervision.isUnattendedLongTask(
        planInput.steps,
        normalizedInput.unattendedLongTask,
      );
      this.supervision.assertCanDispatch({
        steps: planInput.steps,
        explicitUnattendedLongTask: isUnattendedLongTask,
        actionLabel: "启动任务",
      });

      const stepSpecMap = new Map<string, PlanStepInput>();
      for (const s of planInput.steps) {
        stepSpecMap.set(s.stepId.trim(), s);
      }

      const previewStepMap = new Map(preview.steps.map((s) => [s.stepId, s]));
      const plannedChannelByStep = new Map<string, StepExecutionChannelInfo>();
      const liveChannelList: StepExecutionChannelInfo[] = [];
      let channelMismatchFailure: {
        stepId: string;
        code: HubErrorCode;
        reason: string;
        nextAction: string;
      } | null = null;

      for (const stepId of preview.topologicalOrder) {
        const spec = stepSpecMap.get(stepId);
        if (!spec) continue;
        const plannedInfo =
          preview.executionTruth?.stepChannels[stepId] ??
          previewStepMap.get(stepId)?.executionChannelInfo;
        const liveInfo = this.inspectStepChannelInfo({
          projectId,
          step: spec,
          policy: currentPolicy,
          simulationOverride: normalizedInput.simulation?.stepOverrides?.[stepId],
          ...(spec.billingStatus ? { billingStatus: spec.billingStatus } : {}),
          checkedAt: nowIso,
        });
        liveChannelList.push(liveInfo);
        plannedChannelByStep.set(stepId, plannedInfo ?? liveInfo);

        if (preview.canDispatch && plannedInfo && !channelMismatchFailure) {
          const cmp = comparePlannedAndLiveChannel(plannedInfo, liveInfo);
          if (!cmp.ok) {
            channelMismatchFailure = {
              stepId,
              code: cmp.code,
              reason: cmp.reason,
              nextAction: cmp.nextAction,
            };
          }
        }
      }

      const liveExecutionTruth: PlanExecutionTruthSummary =
        summarizePlanExecutionTruth(liveChannelList);
      const jobId = `job_${crypto.randomBytes(6).toString("hex")}`;
      const accountAlias = currentPolicy.accountAlias ?? "未绑定";
      // V06 (#26): Persist _manualSingleRun flag inside simulation_options_json (no schema bump!)
      const simPayloadToPersist: Record<string, unknown> | null = isManualSingleRun
        ? { ...(normalizedInput.simulation ?? {}), _manualSingleRun: true }
        : normalizedInput.simulation
          ? { ...normalizedInput.simulation }
          : null;
      const simJson = simPayloadToPersist ? JSON.stringify(simPayloadToPersist) : null;
      const effectiveJobExecutionMode: JobExecutionMode = deriveJobExecutionMode(
        liveExecutionTruth,
      );

      // V06 (#26): Detect account switch between plan preview and submission -> ACCOUNT_MISMATCH
      const previewAccountAlias = planInput._previewAccountAlias;
      const previewAccountMismatch =
        previewAccountAlias !== undefined &&
        previewAccountAlias !== null &&
        currentPolicy.accountAlias !== previewAccountAlias;
      if (previewAccountMismatch && !channelMismatchFailure) {
        channelMismatchFailure = {
          stepId: preview.topologicalOrder[0] ?? null!,
          code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
          reason: `预检后绑定账号已切换（预检账号「${previewAccountAlias}」，当前账号「${currentPolicy.accountAlias ?? "未绑定"}」），必须重新核实并重新预检。`,
          nextAction: "请确认目标账号后重新调用 hub_plan 预检再提交。",
        };
      }

      // V06 (#26): For trusted manualSingleRun=true, ONLY bypass Agent-grant allowedPlatforms/allowedActions
      // AUTH_REQUIRED blockers (all budget, account, revoked, cost, path, script & paid-key guards stay strict!).
      const isOnlyAgentGrantBlocker = (b: { code: string; message: string }): boolean => {
        if (b.code !== HUB_ERROR_CODES.AUTH_REQUIRED) return false;
        return (
          b.message.includes("尚未授权启用该平台") ||
          b.message.includes("未在当前项目授权列表中")
        );
      };
      const effectivePlanCanDispatch =
        preview.canDispatch ||
        (isManualSingleRun &&
          currentPolicy.revokedAt === null &&
          Boolean(currentPolicy.accountAlias) &&
          this.policyEngine.hasConfiguredBudget(currentPolicy) &&
          preview.blockers.length > 0 &&
          preview.blockers.every(isOnlyAgentGrantBlocker));

      // R05 (#53): Atomically verify & consume once/standing grant inside BEGIN IMMEDIATE
      if (normalizedInput.grantId && effectivePlanCanDispatch && !channelMismatchFailure) {
        const primaryStepId = preview.topologicalOrder[0];
        const primarySpec = primaryStepId ? stepSpecMap.get(primaryStepId) : undefined;
        const primaryChannelInfo = primaryStepId
          ? (liveChannelList.find((c) => c.stepId === primaryStepId) ??
            plannedChannelByStep.get(primaryStepId))
          : undefined;
        const storedGrant = this.policyEngine.grantManager.getGrant(
          projectId,
          normalizedInput.grantId,
        );
        const matchingUnitCost =
          (storedGrant
            ? preview.costSummaryByUnit.find((u) => u.unitKey === storedGrant.costUnitKey)
            : undefined) ?? preview.costSummaryByUnit[0];
        const primaryUnitCost = matchingUnitCost;
        const allInputFiles = planInput.steps.flatMap((s) => s.inputs ?? []);
        const totalEstDuration = planInput.steps.reduce(
          (sum, s) => sum + (typeof s.maxDurationMinutes === "number" ? s.maxDurationMinutes : 0),
          0,
        );
        const wsFp =
          normalizeWorkspaceFingerprint(planInput.workspaceFingerprint) ??
          normalizeWorkspaceFingerprint(this.db.getProjectWorkspaceRealPath(projectId));
        const grantCheck = this.policyEngine.grantManager.consumeGrantInTx(conn, {
          projectId,
          grantId: normalizedInput.grantId,
          requestKey,
          payloadFingerprint,
          callerRole: trustedCallerRole,
          accountAlias: currentPolicy.accountAlias,
          workspaceFingerprint: wsFp,
          platform: primarySpec?.platform ?? "flow",
          action: primarySpec?.action ?? "flow:generate_image",
          channel:
            primarySpec?.executionChannel ??
            primaryChannelInfo?.channelKind ??
            "simulated",
          filePaths: allInputFiles,
          estimatedCostMinor: primaryUnitCost?.estimatedUpperBoundMinor ?? 0,
          estimatedDurationMinutes: totalEstDuration,
          planId,
          now,
        });
        if (!grantCheck.ok) {
          channelMismatchFailure = {
            stepId: primaryStepId ?? null!,
            code: grantCheck.hubErrorCode,
            reason: `[${grantCheck.code}] ${grantCheck.reason}`,
            nextAction: grantCheck.nextAction,
          };
        }
      }

      // If the plan itself failed preflight OR live channel re-verification failed, persist a zero-spend blocked job
      if (!effectivePlanCanDispatch || channelMismatchFailure) {
        const firstBlocker = isManualSingleRun
          ? preview.blockers.find((b) => !isOnlyAgentGrantBlocker(b)) ?? preview.blockers[0]
          : preview.blockers[0];
        const blockedCode: HubErrorCode = channelMismatchFailure
          ? channelMismatchFailure.code
          : (firstBlocker?.code ?? HUB_ERROR_CODES.BUDGET_BLOCKED);
        const blockedReason = sanitizeDisplayText(
          channelMismatchFailure
            ? channelMismatchFailure.reason
            : (firstBlocker?.message ?? "该预检计划未通过放行校验，已阻断派发。"),
          240,
        );
        const blockedStepId = channelMismatchFailure
          ? channelMismatchFailure.stepId
          : (firstBlocker?.stepId ?? preview.topologicalOrder[0] ?? null);
        const nextAction = sanitizeDisplayText(
          channelMismatchFailure
            ? channelMismatchFailure.nextAction
            : (firstBlocker?.nextAction ?? "请根据阻塞项调整预算或授权后重新预检。"),
          200,
        );

        conn
          .prepare(
            `INSERT INTO jobs (
              job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
              submitted_policy_version, effective_policy_version, control_version, goal, output_dir, status,
              execution_mode, unattended_long_task, simulation_options_json,
              blocked_code, blocked_reason, blocked_step_id, next_action,
              total_steps, completed_steps, blocked_steps, failed_steps,
              external_real_calls, paid_api_fallbacks, auto_topups, unauthorized_pool_charges,
              created_at, started_at, finished_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'blocked', ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 0, 0, 0, 0, 0, ?, ?, ?, ?)`,
          )
          .run(
            jobId,
            projectId,
            planId,
            requestKey,
            payloadFingerprint,
            accountAlias,
            currentPolicy.policyVersion,
            currentPolicy.policyVersion,
            preview.goal,
            preview.outputDir,
            effectiveJobExecutionMode,
            isUnattendedLongTask ? 1 : 0,
            simJson,
            blockedCode,
            blockedReason,
            blockedStepId,
            nextAction,
            preview.topologicalOrder.length,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
          );

        const insertStep = conn.prepare(
          `INSERT INTO job_steps (
            job_id, step_id, step_order, title, platform, action, depends_on_json,
            step_spec_json, planned_costs_json, latest_quoted_costs_json, actual_costs_json,
            status, attempt_count, remote_ref, blocked_code, blocked_reason, next_action,
            started_at, finished_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?, 0, NULL, ?, ?, ?, ?, ?, ?)`,
        );

        preview.topologicalOrder.forEach((stepId, idx) => {
          const spec = stepSpecMap.get(stepId)!;
          const prevStep = previewStepMap.get(stepId);
          const plannedCosts: StepUnitCostView[] = (prevStep?.estimatedCosts ?? []).map((c) => ({
            platform: c.platform,
            unitKey: c.unitKey,
            unitLabel: c.unitLabel,
            scale: c.scale,
            minorUnits: c.minorUnits,
            displayValue: c.displayValue,
            basis: c.formula,
          }));
          const isTargetBlocked = stepId === blockedStepId || idx === 0;
          const stepChannelInfo =
            liveExecutionTruth.stepChannels[stepId] ?? plannedChannelByStep.get(stepId);
          insertStep.run(
            jobId,
            stepId,
            idx,
            sanitizeDisplayText(spec.title, 120),
            spec.platform,
            spec.action,
            JSON.stringify(spec.dependsOn ?? []),
            this.serializeStepSpecWithChannel(spec, stepChannelInfo),
            JSON.stringify(plannedCosts),
            isTargetBlocked ? "blocked" : "skipped_upstream",
            isTargetBlocked ? blockedCode : null,
            isTargetBlocked ? blockedReason : "前置预检未通过，已跳过派发。",
            isTargetBlocked ? nextAction : null,
            nowIso,
            nowIso,
            nowIso,
          );
        });

        this.control.appendJobLogInTx(conn, {
          jobId,
          projectId,
          stepId: blockedStepId,
          level: "warn",
          category: "lifecycle",
          message: `提交预检阶段拦截 [${blockedCode}]：${blockedReason}`,
          createdAt: nowIso,
        });
        this.db.appendProjectEventInTx(
          projectId,
          "job_blocked",
          `任务 ${jobId} 在提交核验阶段被拦截 [${blockedCode}]：${blockedReason}（预留 0，外部调用 0）。`,
          nowIso,
        );
        this.db.bumpStateVersionInTx();

        return {
          kind: "created_blocked",
          jobId,
          accountAlias,
          outputDir: preview.outputDir,
        };
      }

      // Check project-level dispatch pause: if paused, persist job as paused with ZERO steps dispatched!
      const projectCtrl = this.control.ensureProjectControlRowInTx(conn, projectId, nowIso);
      const isProjectPaused = Boolean(projectCtrl.dispatch_paused);

      // If driver requires per-image Flow expansion (T11), split any `flow:generate_image` step with count > 1
      // into independent sequential single-image steps so each image is quoted, capped, generated, & verified individually.
      const expandedEntries: Array<{
        stepId: string;
        spec: PlanStepInput;
        plannedCosts: StepUnitCostView[];
      }> = [];
      const depRewrite = new Map<string, string>();

      for (const stepId of preview.topologicalOrder) {
        const spec = stepSpecMap.get(stepId)!;
        const prevStep = previewStepMap.get(stepId);
        const basePlannedCosts: StepUnitCostView[] = (prevStep?.estimatedCosts ?? []).map((c) => ({
          platform: c.platform,
          unitKey: c.unitKey,
          unitLabel: c.unitLabel,
          scale: c.scale,
          minorUnits: c.minorUnits,
          displayValue: c.displayValue,
          basis: c.formula,
        }));

        const count = spec.count ?? 1;
        if (
          spec.platform === "flow" &&
          spec.action === "flow:generate_image" &&
          count > 1 &&
          this.driver.supportsPerImageExpansionForStep?.(spec)
        ) {
          const perImagePlanned: StepUnitCostView[] = basePlannedCosts.map((c) => {
            if (c.unitKey === "image_count") {
              return { ...c, minorUnits: 1, displayValue: "1 张", basis: "1 张" };
            }
            if (c.unitKey === "flow_credits" && c.minorUnits !== null) {
              const perItem = Math.ceil(c.minorUnits / count);
              return {
                ...c,
                minorUnits: perItem,
                displayValue: formatMinorUnits(perItem, c.scale, c.unitLabel),
                basis: `逐张拆分上界 ${perItem} 积分`,
              };
            }
            return c;
          });

          for (let i = 1; i <= count; i += 1) {
            const childId = `${stepId}#${i}`;
            const childSpec: PlanStepInput = {
              ...spec,
              stepId: childId,
              title: `${spec.title}（第 ${i}/${count} 张）`,
              count: 1,
              flowImageIndex: i,
              flowImageTotal: count,
              flowBatchGroupId: stepId,
              dependsOn: i === 1 ? [...(spec.dependsOn ?? [])] : [`${stepId}#${i - 1}`],
            };
            expandedEntries.push({
              stepId: childId,
              spec: childSpec,
              plannedCosts: perImagePlanned,
            });
          }
          depRewrite.set(stepId, `${stepId}#${count}`);
        } else if (
          spec.platform === "flow" &&
          spec.action === "flow:generate_video" &&
          count > 1 &&
          this.driver.supportsPerVideoExpansionForStep?.(spec)
        ) {
          const perVideoPlanned: StepUnitCostView[] = basePlannedCosts.map((c) => {
            if (c.unitKey === "video_count") {
              return { ...c, minorUnits: 1, displayValue: "1 条", basis: "1 条" };
            }
            if (c.unitKey === "flow_credits" && c.minorUnits !== null) {
              const perItem = Math.ceil(c.minorUnits / count);
              return {
                ...c,
                minorUnits: perItem,
                displayValue: formatMinorUnits(perItem, c.scale, c.unitLabel),
                basis: `逐条视频拆分上界 ${perItem} 积分`,
              };
            }
            return c;
          });

          for (let i = 1; i <= count; i += 1) {
            const childId = `${stepId}#${i}`;
            const childSpec: PlanStepInput = {
              ...spec,
              stepId: childId,
              title: `${spec.title}（第 ${i}/${count} 条）`,
              count: 1,
              flowVideoIndex: i,
              flowVideoTotal: count,
              flowVideoBatchGroupId: stepId,
              dependsOn: i === 1 ? [...(spec.dependsOn ?? [])] : [`${stepId}#${i - 1}`],
            };
            expandedEntries.push({
              stepId: childId,
              spec: childSpec,
              plannedCosts: perVideoPlanned,
            });
          }
          depRewrite.set(stepId, `${stepId}#${count}`);
        } else {
          expandedEntries.push({
            stepId,
            spec: { ...spec },
            plannedCosts: basePlannedCosts,
          });
        }
      }

      if (depRewrite.size > 0) {
        for (const entry of expandedEntries) {
          if (entry.spec.dependsOn && entry.spec.dependsOn.length > 0) {
            entry.spec.dependsOn = entry.spec.dependsOn.map(
              (dep) => depRewrite.get(dep.trim()) ?? dep,
            );
          }
        }
      }

      conn
        .prepare(
          `INSERT INTO jobs (
            job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
            submitted_policy_version, effective_policy_version, control_version, goal, output_dir, status,
            execution_mode, pause_requested_at, pause_source, pause_reason,
            unattended_long_task, simulation_options_json,
            blocked_code, blocked_reason, blocked_step_id, next_action,
            total_steps, completed_steps, blocked_steps, failed_steps,
            external_real_calls, paid_api_fallbacks, auto_topups, unauthorized_pool_charges,
            created_at, started_at, finished_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, 0, 0, 0, 0, 0, 0, 0, ?, ?, NULL, ?)`,
        )
        .run(
          jobId,
          projectId,
          planId,
          requestKey,
          payloadFingerprint,
          accountAlias,
          currentPolicy.policyVersion,
          currentPolicy.policyVersion,
          preview.goal,
          preview.outputDir,
          isProjectPaused ? "paused" : "running",
          effectiveJobExecutionMode,
          isProjectPaused ? nowIso : null,
          isProjectPaused ? "project" : null,
          isProjectPaused
            ? (projectCtrl.pause_reason ?? "当前项目已暂停新派发，待恢复并重核后派发。")
            : null,
          isUnattendedLongTask ? 1 : 0,
          simJson,
          expandedEntries.length,
          nowIso,
          isProjectPaused ? null : nowIso,
          nowIso,
        );

      // V07 (#27): Persist trigger source & scope mode without modifying core schema migrations
      upsertJobOriginMetaInTx(conn, {
        jobId,
        projectId,
        triggerSource,
        scopeMode,
        nowIso,
      });

      const insertStep = conn.prepare(
        `INSERT INTO job_steps (
          job_id, step_id, step_order, title, platform, action, depends_on_json,
          step_spec_json, planned_costs_json, latest_quoted_costs_json, actual_costs_json,
          status, attempt_count, remote_ref, blocked_code, blocked_reason, next_action,
          started_at, finished_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?, 0, NULL, NULL, ?, NULL, NULL, NULL, ?)`,
      );

      expandedEntries.forEach(({ stepId, spec, plannedCosts }, idx) => {
        const parentStepId =
          spec.flowBatchGroupId ?? spec.flowVideoBatchGroupId ?? stepId;
        const baseChannelInfo =
          liveExecutionTruth.stepChannels[parentStepId] ??
          plannedChannelByStep.get(parentStepId);
        const stepChannelInfo: StepExecutionChannelInfo | undefined = baseChannelInfo
          ? { ...baseChannelInfo, stepId }
          : undefined;
        insertStep.run(
          jobId,
          stepId,
          idx,
          sanitizeDisplayText(spec.title, 120),
          spec.platform,
          spec.action,
          JSON.stringify(spec.dependsOn ?? []),
          this.serializeStepSpecWithChannel(spec, stepChannelInfo),
          JSON.stringify(plannedCosts),
          isProjectPaused ? "paused" : "queued",
          isProjectPaused ? "当前项目处于暂停新派发状态，未派发该步骤。" : null,
          nowIso,
        );
        // R06 (#54): Durably commit pre-submit lifecycle record before ANY external call!
        this.submissionGuard.recordPreSubmitCommitmentInTx(conn, {
          jobId,
          stepId,
          projectId,
          requestKey,
          platform: spec.platform,
          submissionPhase: "unsubmitted",
          resourceState: "none",
          evidenceSummary: isProjectPaused
            ? "任务已固化（项目暂停中），明确未提交（unsubmitted）。"
            : "已在发起任何外部提交前持久化固化 jobId 与 requestKey（unsubmitted）。",
          updatedAt: nowIso,
        });
      });

      // Align idempotency lock with actual assigned jobId inside the same transaction
      conn
        .prepare(
          `UPDATE submission_idempotency_locks SET job_id = ? WHERE project_id = ? AND request_key = ?`,
        )
        .run(jobId, projectId, requestKey);

      // Pre-seed Flow per-image ledger entries when Flow image driver is active so waiting images (#4 etc.)
      // are immediately visible with per-item status even before dispatch!
      const flowImageEntries = expandedEntries.filter(
        (e) =>
          e.spec.platform === "flow" &&
          e.spec.action === "flow:generate_image" &&
          Boolean(this.driver.supportsPerImageExpansionForStep?.({ ...e.spec, count: 2 })),
      );
      if (flowImageEntries.length > 0) {
        flowImageEntries.forEach((entry, flowIdx) => {
          this.flowImageLedger.upsertItemInTx(conn, {
            jobId,
            stepId: entry.stepId,
            projectId,
            itemIndex: entry.spec.flowImageIndex ?? flowIdx + 1,
            totalItems: entry.spec.flowImageTotal ?? flowImageEntries.length,
            modelId: entry.spec.modelId ?? DEFAULT_FLOW_IMAGE_MODEL,
            aspectRatio: entry.spec.aspectRatio ?? DEFAULT_FLOW_ASPECT_RATIO,
            expectedWidth: entry.spec.outputWidth ?? null,
            expectedHeight: entry.spec.outputHeight ?? null,
            creditPool: entry.spec.creditPool ?? null,
            chargeBasis: "not_charged",
            chargeEvidence: flowIdx === 0 ? "待核价与预留" : "等待前序图片完成",
            status: flowIdx === 0 && !isProjectPaused ? "queued" : "waiting_upstream",
            nowIso,
          });
        });
      }

      // Pre-seed Flow per-video ledger entries when Flow video driver is active so queued/waiting items
      // immediately surface model/duration/resolution and in-flight risk notes even before dispatch!
      const flowVideoEntries = expandedEntries.filter(
        (e) =>
          e.spec.platform === "flow" &&
          e.spec.action === "flow:generate_video" &&
          Boolean(this.driver.supportsPerVideoExpansionForStep?.({ ...e.spec, count: 2 })),
      );
      if (flowVideoEntries.length > 0) {
        flowVideoEntries.forEach((entry, flowIdx) => {
          this.flowVideoLedger.upsertItemInTx(conn, {
            jobId,
            stepId: entry.stepId,
            projectId,
            itemIndex: entry.spec.flowVideoIndex ?? flowIdx + 1,
            totalItems: entry.spec.flowVideoTotal ?? flowVideoEntries.length,
            modelId: entry.spec.modelId ?? DEFAULT_FLOW_VIDEO_MODEL,
            durationSeconds: entry.spec.durationSeconds ?? DEFAULT_FLOW_VIDEO_DURATION_SECONDS,
            resolution: entry.spec.resolution ?? DEFAULT_FLOW_VIDEO_RESOLUTION,
            aspectRatio: entry.spec.aspectRatio ?? DEFAULT_FLOW_VIDEO_ASPECT_RATIO,
            creditPool: entry.spec.creditPool ?? null,
            chargeBasis: "not_charged",
            chargeEvidence: flowIdx === 0 ? "待针对视频四维参数独立核价" : "等待前序视频完成",
            remoteStage: "not_submitted",
            status: flowIdx === 0 && !isProjectPaused ? "queued" : "waiting_upstream",
            nowIso,
          });
        });
      }

      initializeWorkflowStageContextInTx(conn, {
        jobId,
        projectId,
        steps: expandedEntries.map((e) => e.spec),
        nowIso,
      });

      this.control.appendJobLogInTx(conn, {
        jobId,
        projectId,
        level: isProjectPaused ? "warn" : "info",
        category: "lifecycle",
        message: isProjectPaused
          ? `已登记任务 ${jobId}，但因当前项目处于「暂停新派发」状态未提交任何步骤（预留 0，外部调用 0）；恢复项目派发后将重新核验授权、报价与预算。`
          : `已创建受监管模拟任务 ${jobId}（共 ${expandedEntries.length} 步 · 策略 v${
              currentPolicy.policyVersion
            } · 模式 ${normalizedInput.dispatchMode ?? "sync"}${
              isUnattendedLongTask ? " · 无人值守长任务监管已核验" : ""
            }）。`,
        createdAt: nowIso,
      });

      this.db.appendProjectEventInTx(
        projectId,
        isProjectPaused ? "job_queued_paused" : "job_submitted",
        isProjectPaused
          ? `任务 ${jobId} 已登记为暂停状态（当前项目已暂停新派发，未提交任何步骤）。`
          : `已提交模拟任务 ${jobId}（共 ${expandedEntries.length} 步 · 策略 v${currentPolicy.policyVersion} · 账号 ${accountAlias}）。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();

      return {
        kind: isProjectPaused ? "created_paused" : "created_running",
        jobId,
        accountAlias,
        outputDir: preview.outputDir,
      };
    });

    if (initOutcome.kind === "tombstone_replay" && initOutcome.tombstone) {
      const tomb = initOutcome.tombstone;
      const preservedArtifacts = listPreservedArtifactsForProject(
        this.db.getConnection(),
        projectId,
        tomb.original_job_id,
      );
      const budgetSummary = this.policyEngine.getOverview(projectId).budgets;
      const archivedJob: JobDetailView = {
        jobId: tomb.original_job_id,
        projectId,
        projectAlias: project.alias,
        planId: tomb.original_plan_id,
        requestKey: tomb.request_key,
        accountAlias: tomb.account_alias,
        submittedPolicyVersion: Number(tomb.submitted_policy_version),
        effectivePolicyVersion: Number(tomb.effective_policy_version),
        controlVersion: 1,
        goal: "（原任务已完成并经安全历史清理归档，防重墓碑已拦截重复执行）",
        outputDir: tomb.output_dir,
        status: tomb.original_status,
        statusLabel: `${JOB_STATUS_LABELS[tomb.original_status] ?? tomb.original_status}（已归档）`,
        pauseRequested: false,
        pauseSource: null,
        pauseReason: null,
        cancelRequested: tomb.original_status === "cancelled",
        cancelReason: null,
        unattendedLongTask: false,
        inFlightStepCount: 0,
        inFlightWarning: null,
        blockedCode: null,
        blockedReason: null,
        blockedStepId: null,
        nextAction: "可通过 hub_artifacts 查看保留的本地用户产物，如需重新执行请更换新的 requestKey。",
        totalSteps: Number(tomb.total_steps),
        completedSteps: Number(tomb.completed_steps),
        blockedSteps: Number(tomb.blocked_steps),
        failedSteps: Number(tomb.failed_steps),
        safetyAudit: {
          executionMode: this.driver.mode,
          externalRealCalls: 0,
          paidApiFallbacks: 0,
          autoTopups: 0,
          unauthorizedPoolCharges: 0,
        },
        createdAt: tomb.original_created_at,
        startedAt: tomb.original_created_at,
        finishedAt: tomb.original_finished_at,
        updatedAt: tomb.cleaned_at,
        steps: [],
        logs: [],
        runtimes: [],
        ledgerEntries: [],
        artifacts: preservedArtifacts,
      };
      return {
        job: archivedJob,
        idempotentReplay: true,
        blocked: archivedJob.status === "blocked",
        message: `命中历史清理防重墓碑：请求唯一键（${requestKey}）对应的原任务 ${tomb.original_job_id} 已完结并归档，已阻止重复执行、重复预留与重复扣费（保留本地产物索引 ${preservedArtifacts.length} 份）。`,
        budgetSummary,
      };
    }

    if (initOutcome.kind === "idempotent_replay") {
      const existingJob = this.loadJobDetail(projectId, initOutcome.jobId)!;
      const budgetSummary = this.policyEngine.getOverview(projectId).budgets;
      return {
        job: existingJob,
        idempotentReplay: true,
        blocked: existingJob.status === "blocked",
        message: `检测到相同请求唯一键（${requestKey}）与相同提交载荷，已幂等返回既有任务 ${existingJob.jobId}（状态：${existingJob.statusLabel}，零重复预留与派发）。`,
        budgetSummary,
      };
    }

    if (initOutcome.kind === "created_blocked") {
      const blockedJob = this.loadJobDetail(projectId, initOutcome.jobId)!;
      const budgetSummary = this.policyEngine.getOverview(projectId).budgets;
      return {
        job: blockedJob,
        idempotentReplay: false,
        blocked: true,
        message: `任务 ${blockedJob.jobId} 已被拦截 [${blockedJob.blockedCode}]：${blockedJob.blockedReason}`,
        budgetSummary,
      };
    }

    if (initOutcome.kind === "created_paused") {
      const pausedJob = this.loadJobDetail(projectId, initOutcome.jobId)!;
      const budgetSummary = this.policyEngine.getOverview(projectId).budgets;
      return {
        job: pausedJob,
        idempotentReplay: false,
        blocked: false,
        message: `当前项目已暂停新派发：任务 ${pausedJob.jobId} 已持久化为「已暂停」状态，未提交任何步骤（预留 0，外部调用 0）；恢复派发后将重新核验授权、报价与预算。`,
        budgetSummary,
      };
    }

    // Phase 2: Run unified supervised execution loop (sync awaits completion; async returns immediately with jobId)
    const dispatchMode: DispatchMode = normalizedInput.dispatchMode ?? "sync";
    await this.startOrResumeJobLoop(initOutcome.jobId, dispatchMode);

    const finalJob = this.loadJobDetail(projectId, initOutcome.jobId)!;
    const budgetSummary = this.policyEngine.getOverview(projectId).budgets;
    const modeLabel =
      finalJob.safetyAudit.executionMode === "mixed"
        ? "混合渠道任务"
        : finalJob.safetyAudit.executionMode === "real"
          ? "真实渠道任务"
          : finalJob.safetyAudit.executionMode === "handoff"
            ? "网页接手任务"
            : "模拟任务";
    const message =
      dispatchMode === "async" && finalJob.status === "running"
        ? `已启动受监管异步${modeLabel} ${finalJob.jobId}（共 ${finalJob.totalSteps} 步 · 控制版本 v${finalJob.controlVersion}），可通过对话 hub_control 或右侧栏随时暂停、恢复或取消；关闭侧栏不会取消任务。`
        : finalJob.status === "waiting_handoff"
          ? `任务 ${finalJob.jobId} 已停在「等待网页接手（waiting_handoff）」：已保留本地分析草稿与附件清单（外发上传 0、自动提交 0、付费 API 回退 0），下游依赖步骤保持排队等待；请在普通 Playground 完成后通过 hub_handoff(import_result) 导入结构化结果，或随时取消任务。`
          : finalJob.status === "completed"
            ? `${modeLabel} ${finalJob.jobId} 已在授权预算内完成全部 ${finalJob.completedSteps}/${finalJob.totalSteps} 个步骤（产出 ${finalJob.artifacts.length} 项产物；真实外部调用 ${finalJob.safetyAudit.externalRealCalls}、付费 API 回退 ${finalJob.safetyAudit.paidApiFallbacks}）。`
            : finalJob.status === "paused"
              ? `${modeLabel} ${finalJob.jobId} 已进入暂停状态（控制 v${finalJob.controlVersion}），已完成 ${finalJob.completedSteps}/${finalJob.totalSteps} 步，未派发后续步骤。`
              : finalJob.status === "cancelled"
                ? `${modeLabel} ${finalJob.jobId} 已取消（控制 v${finalJob.controlVersion}），已阻止后续步骤并保留此前完成的 ${finalJob.completedSteps} 步成果。`
                : `${modeLabel} ${finalJob.jobId} 在步骤 ${finalJob.blockedStepId ?? ""} 处停止（${finalJob.statusLabel}${
                    finalJob.blockedCode ? ` · ${finalJob.blockedCode}` : ""
                  }）：${finalJob.blockedReason ?? ""}。已保留前序完成的 ${finalJob.completedSteps} 个步骤成果。`;

    return {
      job: finalJob,
      idempotentReplay: false,
      blocked: finalJob.status === "blocked",
      message,
      budgetSummary,
    };
  }

  private async startOrResumeJobLoop(jobId: string, dispatchMode: DispatchMode): Promise<void> {
    let loopPromise = this.activeJobLoops.get(jobId);
    if (!loopPromise) {
      loopPromise = this.runJobLoop(jobId).finally(() => {
        if (this.activeJobLoops.get(jobId) === loopPromise) {
          this.activeJobLoops.delete(jobId);
        }
      });
      this.activeJobLoops.set(jobId, loopPromise);
    }

    if (dispatchMode === "sync") {
      await loopPromise;
    } else {
      // Yield once so step 1 transitions into active execution / reservation promptly if fast
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  private async runJobLoop(jobId: string): Promise<void> {
    const conn = this.db.getConnection();
    const initialJob = conn
      .prepare("SELECT * FROM jobs WHERE job_id = ?")
      .get(jobId) as StoredJobRow | undefined;
    if (!initialJob) {
      return;
    }

    const projectId = initialJob.project_id;
    const accountAlias = initialJob.account_alias;
    const outputDir = initialJob.output_dir;

    const storedSteps = conn
      .prepare("SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_order ASC")
      .all(jobId) as unknown as StoredStepRow[];

    const completedStepIds = new Set<string>(
      storedSteps.filter((s) => s.status === "completed").map((s) => s.step_id),
    );

    let halted = false;
    let pausedOut = false;
    let haltStatus: JobStatus = "completed";
    let haltCode: HubErrorCode | null = null;
    let haltReason: string | null = null;
    let haltStepId: string | null = null;
    let haltNextAction: string | null = null;

    for (const storedStep of storedSteps) {
      if (storedStep.status === "completed") {
        continue;
      }

      // Refresh live control flags from SQLite before every step!
      const liveControl = this.readJobLiveControlFlags(projectId, jobId);
      if (liveControl.cancelRequested) {
        const nowIso = this.clock().toISOString();
        this.db.runInTransaction((tx) => {
          tx.prepare(
            `UPDATE job_steps
             SET status = 'cancelled',
                 blocked_reason = COALESCE(blocked_reason, ?),
                 finished_at = COALESCE(finished_at, ?),
                 updated_at = ?
             WHERE job_id = ? AND status IN ('queued', 'paused')`,
          ).run(
            `任务已取消，未派发后续步骤 ${storedStep.step_id}。`,
            nowIso,
            nowIso,
            jobId,
          );
          this.db.bumpStateVersionInTx();
        });
        halted = true;
        haltStatus = "cancelled";
        haltReason = liveControl.cancelReason ?? "任务已取消。";
        haltStepId = storedStep.step_id;
        break;
      }

      if (liveControl.pauseRequested || liveControl.projectPaused || this.supervision.isHostExiting()) {
        const nowIso = this.clock().toISOString();
        const pauseSource = this.supervision.isHostExiting()
          ? "host_exiting"
          : liveControl.pauseSource ?? (liveControl.projectPaused ? "project" : "job");
        const pauseReason = this.supervision.isHostExiting()
          ? `宿主退出保护：${this.supervision.getHostExitReason() ?? "宿主正在退出，已立即停止新步骤派发"}`
          : liveControl.pauseReason ??
            (liveControl.projectPaused ? "项目已暂停新派发。" : "任务已暂停后续步骤派发。");

        this.db.runInTransaction((tx) => {
          tx.prepare(
            `UPDATE job_steps
             SET status = 'paused',
                 blocked_reason = ?,
                 updated_at = ?
             WHERE job_id = ? AND status = 'queued'`,
          ).run(`已暂停派发：${pauseReason}`, nowIso, jobId);
          tx.prepare(
            `UPDATE jobs
             SET status = 'paused',
                 pause_requested_at = COALESCE(pause_requested_at, ?),
                 pause_source = COALESCE(pause_source, ?),
                 pause_reason = COALESCE(pause_reason, ?),
                 completed_steps = ?,
                 updated_at = ?
             WHERE job_id = ?`,
          ).run(
            nowIso,
            pauseSource,
            sanitizeDisplayText(pauseReason, 220),
            completedStepIds.size,
            nowIso,
            jobId,
          );
          this.control.appendJobLogInTx(tx, {
            jobId,
            projectId,
            stepId: storedStep.step_id,
            level: "warn",
            category: this.supervision.isHostExiting() ? "supervision" : "control",
            message: `在派发步骤「${storedStep.title}」前检测到暂停/停派标志，已阻止新步骤派发（已完成 ${completedStepIds.size} 步）。`,
            createdAt: nowIso,
          });
          this.db.bumpStateVersionInTx();
        });
        pausedOut = true;
        break;
      }

      // Re-read freshest step_spec_json from SQLite before each step so upstream Stage 1 -> Stage 2
      // prompt propagation (AI Studio auto readback -> Flow #1..#4) takes effect in the SAME job loop!
      const freshStepSpecRow = conn
        .prepare("SELECT step_spec_json FROM job_steps WHERE job_id = ? AND step_id = ?")
        .get(jobId, storedStep.step_id) as { step_spec_json: string } | undefined;
      const spec = safeJsonParse<PlanStepInput>(
        freshStepSpecRow?.step_spec_json ?? storedStep.step_spec_json,
        {
          stepId: storedStep.step_id,
          title: storedStep.title,
          platform: storedStep.platform,
          action: storedStep.action,
        },
      );
      const plannedCosts = safeJsonParse<StepUnitCostView[]>(storedStep.planned_costs_json, []);
      const deps = spec.dependsOn ?? [];
      const depsReady = deps.every((dep) => completedStepIds.has(dep));

      if (halted || !depsReady) {
        const nowIso = this.clock().toISOString();
        const holdForReconcile = halted && haltStatus === "reconciling";
        const holdForHandoff = halted && haltStatus === "waiting_handoff";
        this.db.runInTransaction((tx) => {
          if (holdForReconcile) {
            // Keep downstream steps strictly queued (blocked from dispatch until reconciliation clears!)
            tx.prepare(
              `UPDATE job_steps
               SET status = 'queued',
                   blocked_code = ?,
                   blocked_reason = ?,
                   next_action = ?,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            ).run(
              haltCode ?? HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
              `前序步骤 ${haltStepId ?? ""} 处于待对账/待补取状态，核清前严禁派发下游步骤或申请算力。`,
              "请先完成前序步骤对账核实或原产物补下载后再继续推进。",
              nowIso,
              jobId,
              storedStep.step_id,
            );
          } else if (holdForHandoff) {
            // Keep downstream steps strictly queued until manual Playground handoff result passes validation!
            tx.prepare(
              `UPDATE job_steps
               SET status = 'queued',
                   blocked_code = NULL,
                   blocked_reason = ?,
                   next_action = ?,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            ).run(
              `前序步骤 ${haltStepId ?? ""} 正在等待人工网页接手导入，结果校验通过前严禁提前派发下游步骤。`,
              "请在普通 Playground 完成分析并导入校验合格的结果后自动触发本步骤。",
              nowIso,
              jobId,
              storedStep.step_id,
            );
          } else {
            tx.prepare(
              `UPDATE job_steps
               SET status = 'skipped_upstream',
                   blocked_reason = ?,
                   finished_at = ?,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            ).run(
              halted
                ? `前置步骤 ${haltStepId ?? ""} 未完成（${haltCode ?? "BLOCKED"}），已停止后续派发。`
                : "上游依赖步骤未完成，已跳过派发。",
              nowIso,
              nowIso,
              jobId,
              storedStep.step_id,
            );
          }
          this.db.bumpStateVersionInTx();
        });
        continue;
      }

      const simOptions = liveControl.simulationOptions;
      // V06 (#26): Trusted manualSingleRun flag persisted ONLY by panel submission
      const isJobManualSingleRun = Boolean(
        simOptions && (simOptions as Record<string, unknown>)._manualSingleRun === true,
      );
      const stepOverride: StepSimulationOverride | undefined =
        simOptions?.stepOverrides?.[storedStep.step_id];
      const autoPlaygroundCapable = Boolean(this.driver.shouldHandleAiStudioAutoStep?.(spec));
      const willEnterManualHandoff = shouldStepEnterManualHandoff(spec, stepOverride, {
        autoPlaygroundCapable,
      });

      // 2a-gate. HARD CROSS-STAGE GATE before quoting/reserving/provisioning ANY Colab trial step!
      let colabStageUploads: WorkflowStageUploadItem[] | undefined;
      const currentPolicyForQuote = this.policyEngine.getStoredPolicyState(projectId, this.clock());
      if (spec.platform === "colab" && spec.action === "colab:run_script") {
        const gateNowIso = this.clock().toISOString();
        const gate = evaluateAndPrepareColabUpstreamGate({
          db: this.db,
          projectId,
          jobId,
          colabStepId: storedStep.step_id,
          colabSpec: spec,
          outputDir,
          policy: currentPolicyForQuote,
          nowIso: gateNowIso,
        });
        if (gate.gated && !gate.passed) {
          const gateCode = gate.code ?? HUB_ERROR_CODES.BUDGET_BLOCKED;
          const gateNext =
            gate.nextAction ?? "请先完成全部 4 张合格且互不重复的 Flow 参考图核验后再启动 Colab。";
          this.db.runInTransaction((tx) => {
            tx.prepare(
              `UPDATE job_steps
               SET status = 'blocked',
                   blocked_code = ?,
                   blocked_reason = ?,
                   next_action = ?,
                   finished_at = ?,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            ).run(
              gateCode,
              sanitizeDisplayText(gate.reason, 260),
              sanitizeDisplayText(gateNext, 200),
              gateNowIso,
              gateNowIso,
              jobId,
              storedStep.step_id,
            );
            this.control.appendJobLogInTx(tx, {
              jobId,
              projectId,
              stepId: storedStep.step_id,
              level: "warn",
              category: "step",
              message: `【4 图齐备硬门禁拦截】${gate.reason}`,
              createdAt: gateNowIso,
            });
            this.db.bumpStateVersionInTx();
          });
          halted = true;
          haltStatus = "blocked";
          haltCode = gateCode;
          haltReason = gate.reason;
          haltStepId = storedStep.step_id;
          haltNextAction = gateNext;
          continue;
        }
        if (gate.uploads.length > 0) {
          colabStageUploads = gate.uploads;
          this.db.runInTransaction((tx) => {
            this.control.appendJobLogInTx(tx, {
              jobId,
              projectId,
              stepId: storedStep.step_id,
              level: "info",
              category: "step",
              message: gate.reason,
              createdAt: gateNowIso,
            });
            this.db.bumpStateVersionInTx();
          });
        }
      }

      // 2a. Pre-dispatch live quote lookup (read-only, zero side effects)
      const liveQuote = await this.driver.quoteStep({
        jobId,
        projectId,
        stepId: storedStep.step_id,
        stepOrder: Number(storedStep.step_order),
        step: spec,
        policyVersion: currentPolicyForQuote.policyVersion,
        accountAlias,
        simulationOverride: stepOverride,
      });

      const quoteEval = this.evaluateStepNeeds(spec, liveQuote, currentPolicyForQuote, {
        manualHandoff: willEnterManualHandoff || autoPlaygroundCapable,
      });

      // 2b. Atomic pre-dispatch recheck (incl. pause/cancel/host-exit & execution-channel TOCTOU guard!) + atomic budget reservation
      const plannedChannelForStep = this.extractPlannedChannelFromStepSpec(
        freshStepSpecRow?.step_spec_json ?? storedStep.step_spec_json,
      );
      const reserveDecision = this.recheckAndReserveStepAtomic({
        jobId,
        projectId,
        expectedAccountAlias: accountAlias,
        outputDir,
        step: spec,
        plannedCosts,
        quoteEval,
        plannedChannelInfo: plannedChannelForStep,
        simulationOverride: stepOverride,
        manualSingleRun: isJobManualSingleRun,
      });

      if (!reserveDecision.allowed) {
        if (reserveDecision.controlInterrupted === "paused") {
          pausedOut = true;
          break;
        }
        if (reserveDecision.controlInterrupted === "cancelled") {
          halted = true;
          haltStatus = "cancelled";
          haltReason = reserveDecision.reason;
          haltStepId = storedStep.step_id;
          break;
        }
        halted = true;
        haltStatus = "blocked";
        haltCode = reserveDecision.code;
        haltReason = reserveDecision.reason;
        haltStepId = storedStep.step_id;
        haltNextAction = reserveDecision.nextAction;
        continue;
      }

      // 2b-handoff. Safe AI Studio Manual Web Handoff transition (ZERO external upload, ZERO auto web submit, ZERO paid API fallback!)
      if (willEnterManualHandoff) {
        try {
          const handoff = this.transitionStepToWaitingHandoff({
            projectId,
            jobId,
            stepId: storedStep.step_id,
            attemptId: reserveDecision.attemptId,
            expectedAccountAlias: accountAlias,
            spec,
          });
          halted = true;
          haltStatus = "waiting_handoff";
          haltCode = null;
          haltReason = handoff.handoffReason;
          haltStepId = storedStep.step_id;
          haltNextAction = `请核对期望账号「${handoff.expectedAccountAlias}」与模型「${handoff.targetModel}」，复制提示词打开纯净入口 ${handoff.purePlaygroundUrl} 运行后导入结构化结果（接手凭据：${handoff.handoffRef}）；也可随时取消任务。`;
        } catch (error) {
          const errCode = error instanceof HubError ? error.code : HUB_ERROR_CODES.INTERNAL_ERROR;
          const errMsg = error instanceof Error ? error.message : String(error);
          const errNext =
            error instanceof HubError ? error.nextAction : "请检查草稿与附件状态后重试。";
          try {
            this.releaseAttemptReservation({
              attemptId: reserveDecision.attemptId,
              reason: `进入等待网页接手准备失败（未提交，已退回预留）：${errMsg}`,
              errorCode: errCode,
              nextAction: errNext,
            });
          } catch {
            // Already released idempotently
          }
          halted = true;
          haltStatus = "blocked";
          haltCode = errCode;
          haltReason = errMsg;
          haltStepId = storedStep.step_id;
          haltNextAction = errNext;
        }
        continue;
      }

      // 2c. STRICT PRE-SEND PERSISTENCE before invoking driver.executeStep!
      // Preserves T07 pre-submit cancel semantics when beforeSubmitDelayMs > 0 (submission_state stays 'not_submitted' until onSubmitted),
      // while persisting full reconcile_attempt_records and marking submission_state='unknown' immediately when dispatching directly.
      const preSendNow = this.clock();
      const runStartIso = preSendNow.toISOString();
      const policyForCycle = this.policyEngine.getStoredPolicyState(projectId, preSendNow);
      const reserveCycleKey = computeBudgetCycleKey(
        policyForCycle.timeZone,
        policyForCycle.cycleType,
        preSendNow,
      );
      const expectedRemoteRef = deriveExpectedRemoteRef(spec.platform, reserveDecision.attemptId);
      const requestFingerprint = computeAttemptRequestFingerprint({
        projectId,
        jobId,
        stepId: storedStep.step_id,
        attemptId: reserveDecision.attemptId,
        idempotencyToken: reserveDecision.idempotencyToken,
        accountAlias,
        step: spec,
      });
      const hasPreSubmitWindow =
        Boolean(stepOverride?.beforeSubmitDelayMs && stepOverride.beforeSubmitDelayMs > 0) ||
        autoPlaygroundCapable;
      const initialStepStatus: JobStepStatus = hasPreSubmitWindow ? "running" : "submitting";
      const initialAttemptStatus: StepAttemptStatus = hasPreSubmitWindow ? "running" : "submitting";
      const initialSubmissionState: SubmissionState = hasPreSubmitWindow ? "not_submitted" : "unknown";

      this.db.runInTransaction((tx) => {
        tx.prepare(
          `UPDATE job_steps
           SET status = ?,
               blocked_code = NULL,
               blocked_reason = NULL,
               next_action = NULL,
               started_at = COALESCE(started_at, ?),
               updated_at = ?
           WHERE job_id = ? AND step_id = ?`,
        ).run(initialStepStatus, runStartIso, runStartIso, jobId, storedStep.step_id);
        tx.prepare(
          `UPDATE step_attempts
           SET status = ?,
               submission_state = ?,
               remote_ref = COALESCE(remote_ref, ?)
           WHERE attempt_id = ?`,
        ).run(
          initialAttemptStatus,
          initialSubmissionState,
          hasPreSubmitWindow ? null : expectedRemoteRef,
          reserveDecision.attemptId,
        );
        recordPreSendAttemptInTx(tx, {
          attemptId: reserveDecision.attemptId,
          jobId,
          stepId: storedStep.step_id,
          projectId,
          accountAlias,
          platform: spec.platform,
          idempotencyToken: reserveDecision.idempotencyToken,
          requestFingerprint,
          expectedRemoteRef,
          submittedAt: runStartIso,
          reserveCycleKey,
        });
        transitionSubmissionLifecycleInTx(tx, {
          jobId,
          stepId: storedStep.step_id,
          attemptId: reserveDecision.attemptId,
          submissionPhase: hasPreSubmitWindow ? "unsubmitted" : "outcome_unknown",
          remoteRef: hasPreSubmitWindow ? null : expectedRemoteRef,
          evidenceSummary: hasPreSubmitWindow
            ? "进入提交前窗口（尚未发出请求，unsubmitted）。"
            : "即将发出外部请求（结果暂未确认，outcome_unknown），严禁盲目重投。",
          updatedAt: runStartIso,
        });
        this.control.appendJobLogInTx(tx, {
          jobId,
          projectId,
          stepId: storedStep.step_id,
          level: "info",
          category: "step",
          message: `步骤「${spec.title}」已通过派发前核验与原子预留，开始受监管模拟执行（尝试 #${reserveDecision.attemptNo}）。`,
          createdAt: runStartIso,
        });
        this.db.bumpStateVersionInTx();
      });

      const stepAbortController = new AbortController();
      const abortHandle: ActiveStepAbortHandle = {
        jobId,
        stepId: storedStep.step_id,
        attemptId: reserveDecision.attemptId,
        controller: stepAbortController,
      };
      this.activeStepHandles.set(jobId, abortHandle);

      let execOutcome;
      try {
        // 2d. Execute simulated step with live submission hook, pre-send identifiers, & abort support
        execOutcome = await this.driver.executeStep({
          jobId,
          projectId,
          stepId: storedStep.step_id,
          attemptId: reserveDecision.attemptId,
          attemptNo: reserveDecision.attemptNo,
          idempotencyToken: reserveDecision.idempotencyToken,
          requestFingerprint,
          expectedRemoteRef,
          submittedAt: runStartIso,
          step: spec,
          accountAlias,
          outputDir,
          reservedCosts: reserveDecision.reservedCosts,
          ...(reserveDecision.flowCreditCap !== undefined
            ? { flowCreditCap: reserveDecision.flowCreditCap }
            : {}),
          ...(colabStageUploads && colabStageUploads.length > 0
            ? { workflowStageUploads: colabStageUploads }
            : {}),
          simulationOverride: stepOverride,
          signal: stepAbortController.signal,
          onSubmitted: ({ remoteRef, runtime }) => {
            const subIso = this.clock().toISOString();
            this.db.runInTransaction((tx) => {
              tx.prepare(
                `UPDATE step_attempts
                 SET status = 'running',
                     submission_state = 'submitted',
                     remote_ref = COALESCE(?, remote_ref)
                 WHERE attempt_id = ?`,
              ).run(remoteRef, reserveDecision.attemptId);
              tx.prepare(
                `UPDATE job_steps
                 SET status = 'running',
                     remote_ref = COALESCE(?, remote_ref),
                     updated_at = ?
                 WHERE job_id = ? AND step_id = ?`,
              ).run(remoteRef, subIso, jobId, storedStep.step_id);
              this.control.appendJobLogInTx(tx, {
                jobId,
                projectId,
                stepId: storedStep.step_id,
                level: "info",
                category: "step",
                message: `步骤「${spec.title}」已提交进入在途运行监管（远端引用：${remoteRef}）。`,
                createdAt: subIso,
              });
              if (runtime) {
                const registered = this.control.registerJobRuntimeInTx(tx, {
                  jobId,
                  projectId,
                  stepId: storedStep.step_id,
                  attemptId: reserveDecision.attemptId,
                  platform: spec.platform,
                  info: runtime,
                  nowIso: subIso,
                });
                abortHandle.runtimeId = registered.runtimeId;
              }
              transitionSubmissionLifecycleInTx(tx, {
                jobId,
                stepId: storedStep.step_id,
                attemptId: reserveDecision.attemptId,
                submissionPhase: "accepted",
                ...(runtime ? { resourceState: "active" } : {}),
                remoteRef,
                evidenceSummary: runtime
                  ? `远端已接收（accepted），已启动实例 ${runtime.sessionName}（active）。`
                  : `远端已接收请求（accepted · 引用 ${remoteRef}）。`,
                updatedAt: subIso,
              });
              this.db.bumpStateVersionInTx();
            });
          },
        });
      } finally {
        if (this.activeStepHandles.get(jobId) === abortHandle) {
          this.activeStepHandles.delete(jobId);
        }
      }

      if (execOutcome.externalRealCallsDelta && execOutcome.externalRealCallsDelta > 0) {
        this.db.runInTransaction((tx) => {
          tx.prepare(
            `UPDATE jobs
             SET external_real_calls = external_real_calls + ?,
                 execution_mode = CASE WHEN execution_mode = 'mixed' THEN 'mixed' ELSE 'real' END,
                 updated_at = ?
             WHERE job_id = ?`,
          ).run(
            Math.max(1, Math.floor(execOutcome.externalRealCallsDelta!)),
            this.clock().toISOString(),
            jobId,
          );
          this.db.bumpStateVersionInTx();
        });
      }

      if (execOutcome.outcome === "succeeded") {
        // V10 (#30): Standalone `colab:provision_runtime` stays active until scheduledStopAt / early_stop / expiry / cancel.
        // V12 (#32): Reused manual runtime with `postRunPolicy === "keep_for_user"` stays active under its ORIGINAL scheduledStopAt deadline.
        const keepReusedRuntime =
          Boolean(spec.reuseRuntimeId) &&
          spec.postRunPolicy === "keep_for_user" &&
          !this.supervision.isHostExiting();
        const stopSummary =
          spec.action === "colab:provision_runtime" || keepReusedRuntime
            ? { stoppedCount: 0, pendingReleaseIds: [] as string[] }
            : await this.control.completeScheduledRuntimeStop({
                jobId,
                projectId,
                stepId: storedStep.step_id,
                attemptId: reserveDecision.attemptId,
                mode: this.supervision.isHostExiting() ? "host_exiting" : "scheduled",
                reason: this.supervision.isHostExiting()
                  ? "宿主退出优先完成在途步骤回收与停机确认。"
                  : "步骤执行完成，按计划自动到期回收自建实例（无需人工二次确认）。",
                simulationOverride: stepOverride,
              });

        const artNowIso = this.clock().toISOString();
        const artResult = this.reconciler.persistAndMaterializeStepArtifacts({
          jobId,
          stepId: storedStep.step_id,
          attemptId: reserveDecision.attemptId,
          projectId,
          platform: spec.platform,
          remoteRef: execOutcome.remoteRef,
          artifacts: execOutcome.artifacts,
          writeFailureMode: execOutcome.artifactWriteFailure,
          nowIso: artNowIso,
        });

        // CRITICAL SAFETY GUARD: If runtime release was NOT confirmed, NEVER mark step/job completed!
        if (stopSummary.pendingReleaseIds.length > 0) {
          const pendingMsg = `[RELEASE_PENDING] 步骤「${spec.title}」自建实例（${stopSummary.pendingReleaseIds.join(
            "、",
          )}）停机尚未经后端确认，严禁标记任务已完成或速率归零！请立即前往官方管理页核实释放。`;
          this.db.runInTransaction((tx) => {
            tx.prepare(
              `UPDATE step_attempts
               SET status = 'unknown_submission',
                   submission_state = 'unknown',
                   error_code = ?,
                   error_message = ?,
                   finished_at = ?
               WHERE attempt_id = ?`,
            ).run(
              HUB_ERROR_CODES.RELEASE_PENDING,
              sanitizeDisplayText(pendingMsg, 220),
              artNowIso,
              reserveDecision.attemptId,
            );
            tx.prepare(
              `UPDATE job_steps
               SET status = 'reconciling',
                   blocked_code = ?,
                   blocked_reason = ?,
                   next_action = ?,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            ).run(
              HUB_ERROR_CODES.RELEASE_PENDING,
              sanitizeDisplayText(pendingMsg, 220),
              `请打开官方管理页（${PLATFORM_OFFICIAL_VERIFY_URLS[spec.platform]}）确认释放后再点击「核对原任务」。`,
              artNowIso,
              jobId,
              storedStep.step_id,
            );
            this.control.appendJobLogInTx(tx, {
              jobId,
              projectId,
              stepId: storedStep.step_id,
              level: "error",
              category: "runtime",
              message: pendingMsg,
              createdAt: artNowIso,
            });
            transitionSubmissionLifecycleInTx(tx, {
              jobId,
              stepId: storedStep.step_id,
              attemptId: reserveDecision.attemptId,
              submissionPhase: "outcome_unknown",
              resourceState: "release_pending",
              evidenceSummary: pendingMsg,
              updatedAt: artNowIso,
            });
            this.db.bumpStateVersionInTx();
          });
          halted = true;
          haltStatus = "reconciling";
          haltCode = HUB_ERROR_CODES.RELEASE_PENDING;
          haltReason = pendingMsg;
          haltStepId = storedStep.step_id;
          haltNextAction = `请打开官方管理页（${PLATFORM_OFFICIAL_VERIFY_URLS[spec.platform]}）手动终止并核对释放。`;
          continue;
        }

        const stepStatusAfterSettle: JobStepStatus = artResult.allVerified
          ? "completed"
          : "reconciling";
        const settleSummary = artResult.allVerified
          ? execOutcome.summary
          : `步骤「${spec.title}」远端已完成（${execOutcome.remoteRef}）并单次结算，但本地产物落盘/校验失败：${
              artResult.firstError ?? "请仅补下载原产物"
            }`;

        this.settleAttemptOnce({
          attemptId: reserveDecision.attemptId,
          actualCosts: execOutcome.actualCosts,
          remoteRef: execOutcome.remoteRef,
          summary: settleSummary,
          settlementSource: execOutcome.settlementSource ?? "platform_verified",
          externalBalanceNote: execOutcome.externalBalanceNote ?? null,
          markStepStatus: stepStatusAfterSettle,
          markAttemptStatus: "succeeded",
          errorCode: artResult.allVerified ? null : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          errorMessage: artResult.allVerified ? null : artResult.firstError,
          nextAction: artResult.allVerified
            ? null
            : "已保留原远端产物引用，请调用补下载（redownload_artifact）仅补取原产物，绝不重新生成。",
          skipArtifactInsert: true,
        });

        if (!artResult.allVerified) {
          this.db.runInTransaction((tx) => {
            this.control.appendJobLogInTx(tx, {
              jobId,
              projectId,
              stepId: storedStep.step_id,
              level: "warn",
              category: "step",
              message: settleSummary,
            });
            transitionSubmissionLifecycleInTx(tx, {
              jobId,
              stepId: storedStep.step_id,
              attemptId: reserveDecision.attemptId,
              submissionPhase: "pending_settlement",
              remoteRef: execOutcome.remoteRef,
              evidenceSummary: "远端已完成并单次结算，但本地文件待补取（取回已有文件绝不重新生成）。",
              updatedAt: this.clock().toISOString(),
            });
            this.db.bumpStateVersionInTx();
          });
          halted = true;
          haltStatus = "reconciling";
          haltCode = HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
          haltReason = artResult.firstError ?? "本地产物落盘校验失败，已保留原远端引用等待补下载。";
          haltStepId = storedStep.step_id;
          haltNextAction =
            "请调用 hub_control(action='redownload_artifact') 或点击面板「补下载原产物」，绝不重新生成。";
          continue;
        }

        if (
          spec.platform === "aistudio" &&
          spec.action === "aistudio:analyze" &&
          execOutcome.validatedAnalysisResult
        ) {
          const analysisArtRel =
            artResult.materializedArtifacts[0]?.relativePath ??
            execOutcome.artifacts[0]?.relativePath ??
            "";
          this.propagateAiStudioAutoAnalysisIfApplicable({
            projectId,
            jobId,
            stepId: storedStep.step_id,
            artifactRelativePath: analysisArtRel,
            validatedResult: execOutcome.validatedAnalysisResult,
            nowIso: artNowIso,
          });
        }

        this.db.runInTransaction((tx) => {
          this.control.appendJobLogInTx(tx, {
            jobId,
            projectId,
            stepId: storedStep.step_id,
            level: "info",
            category: "step",
            message: execOutcome.summary,
          });
          tx.prepare(
            `UPDATE jobs SET completed_steps = ?, updated_at = ? WHERE job_id = ?`,
          ).run(completedStepIds.size + 1, this.clock().toISOString(), jobId);
          transitionSubmissionLifecycleInTx(tx, {
            jobId,
            stepId: storedStep.step_id,
            attemptId: reserveDecision.attemptId,
            submissionPhase:
              execOutcome.settlementSource === "estimated" ? "pending_settlement" : "saved",
            remoteRef: execOutcome.remoteRef,
            evidenceSummary:
              execOutcome.settlementSource === "estimated"
                ? "产物已保存，结算为估算口径（pending_settlement），待核验。"
                : `产物已校验保存（saved · 远端引用 ${execOutcome.remoteRef}）。`,
            updatedAt: this.clock().toISOString(),
          });
          this.db.bumpStateVersionInTx();
        });
        completedStepIds.add(storedStep.step_id);
      } else if (execOutcome.outcome === "fallback_to_handoff") {
        // Pre-submit safe abort (submitClickCount === 0, paidApiFallback === 0):
        // Keep existing unsubmitted reservation intact and losslessly downgrade to T13 manual waiting_handoff!
        const fbNowIso = this.clock().toISOString();
        this.db.runInTransaction((tx) => {
          tx.prepare(
            "UPDATE step_attempts SET submission_state = 'not_submitted' WHERE attempt_id = ?",
          ).run(reserveDecision.attemptId);
          updateReconcileAttemptStateInTx(tx, {
            attemptId: reserveDecision.attemptId,
            settlementSource: "not_settled",
            reconcileOutcome: "confirmed_not_submitted",
            reconcileNote: `提交前中止自动分析并无损降级转人工网页接手（自动提交 0 次）：${execOutcome.reason}`,
            nowIso: fbNowIso,
          });
          markWorkflowDowngradedToManagementInTx(tx, {
            jobId,
            projectId,
            reason: `[${execOutcome.code}] ${execOutcome.reason}`,
            nowIso: fbNowIso,
          });
        });

        try {
          const handoff = this.transitionStepToWaitingHandoff({
            projectId,
            jobId,
            stepId: storedStep.step_id,
            attemptId: reserveDecision.attemptId,
            expectedAccountAlias: accountAlias,
            spec,
            fallbackOverride: {
              permitId: execOutcome.permitId,
              code: execOutcome.code,
              reason: execOutcome.reason,
              riskBlockSummaries: execOutcome.riskBlockSummaries,
            },
          });
          halted = true;
          haltStatus = "waiting_handoff";
          haltCode = execOutcome.code;
          haltReason = handoff.handoffReason;
          haltStepId = storedStep.step_id;
          haltNextAction = `自动操作已在提交前安全停止（提交 0 次、付费 API 0 次）并转为人工接手（凭据 ${handoff.handoffRef}）。请使用保留草稿打开纯净入口 ${handoff.purePlaygroundUrl} 手动运行并导入结果继续原工作流。`;
        } catch (error) {
          const errCode = error instanceof HubError ? error.code : HUB_ERROR_CODES.INTERNAL_ERROR;
          const errMsg = error instanceof Error ? error.message : String(error);
          try {
            this.releaseAttemptReservation({
              attemptId: reserveDecision.attemptId,
              reason: `自动降级转人工交接准备失败（未提交，已退回预留）：${errMsg}`,
              errorCode: errCode,
              nextAction: execOutcome.nextAction,
            });
          } catch {
            // Idempotent release
          }
          halted = true;
          haltStatus = "blocked";
          haltCode = errCode;
          haltReason = errMsg;
          haltStepId = storedStep.step_id;
          haltNextAction = execOutcome.nextAction;
        }
      } else if (execOutcome.outcome === "cancelled") {
        // Persist any recovered checkpoints / interrupted delivery report produced before cancellation!
        if (execOutcome.artifacts && execOutcome.artifacts.length > 0) {
          this.reconciler.persistAndMaterializeStepArtifacts({
            jobId,
            stepId: storedStep.step_id,
            attemptId: reserveDecision.attemptId,
            projectId,
            platform: spec.platform,
            remoteRef: execOutcome.remoteRef ?? expectedRemoteRef,
            artifacts: execOutcome.artifacts,
            nowIso: this.clock().toISOString(),
          });
        }
        // Ensure idempotent settlement if driver reported actual partial cost and cancel/early_stop hasn't settled yet
        if (execOutcome.actualCosts && execOutcome.actualCosts.length > 0) {
          try {
            this.settleAttemptOnce({
              attemptId: reserveDecision.attemptId,
              actualCosts: execOutcome.actualCosts,
              remoteRef: execOutcome.remoteRef,
              summary: execOutcome.reason,
              markStepStatus: "cancelled",
              markAttemptStatus: "failed_after_submit",
              errorCode: execOutcome.confirmed ? null : HUB_ERROR_CODES.RELEASE_PENDING,
              errorMessage: execOutcome.reason,
              skipArtifactInsert: true,
            });
          } catch {
            // Already settled idempotently by cancel_job / early_stop_runtime.
          }
        }
        halted = true;
        haltStatus = "cancelled";
        haltReason = execOutcome.reason;
        haltStepId = storedStep.step_id;
      } else if (execOutcome.outcome === "failed_before_submit") {
        // Confirmed NOT submitted -> restore submission_state='not_submitted' and safely release reservation!
        const failIso = this.clock().toISOString();
        this.db.runInTransaction((tx) => {
          tx.prepare("UPDATE step_attempts SET submission_state = 'not_submitted' WHERE attempt_id = ?").run(
            reserveDecision.attemptId,
          );
          updateReconcileAttemptStateInTx(tx, {
            attemptId: reserveDecision.attemptId,
            settlementSource: "not_settled",
            reconcileOutcome: "confirmed_not_submitted",
            reconcileNote: execOutcome.reason,
            nowIso: failIso,
          });
          transitionSubmissionLifecycleInTx(tx, {
            jobId,
            stepId: storedStep.step_id,
            attemptId: reserveDecision.attemptId,
            submissionPhase: "unsubmitted",
            resourceState: "none",
            evidenceSummary: `提交前明确失败（unsubmitted），已允许安全重试：${execOutcome.reason}`,
            updatedAt: failIso,
          });
        });
        try {
          this.releaseAttemptReservation({
            attemptId: reserveDecision.attemptId,
            reason: execOutcome.reason,
            errorCode: execOutcome.code,
            nextAction: execOutcome.nextAction,
          });
        } catch {
          // Already released idempotently.
        }
        const postFailControl = this.readJobLiveControlFlags(projectId, jobId);
        if (postFailControl.cancelRequested) {
          this.db.runInTransaction((tx) => {
            tx.prepare(
              `UPDATE job_steps SET status = 'cancelled', updated_at = ? WHERE job_id = ? AND step_id = ?`,
            ).run(this.clock().toISOString(), jobId, storedStep.step_id);
            this.db.bumpStateVersionInTx();
          });
          halted = true;
          haltStatus = "cancelled";
          haltReason = postFailControl.cancelReason ?? execOutcome.reason;
          haltStepId = storedStep.step_id;
        } else {
          halted = true;
          haltStatus = "blocked";
          haltCode = execOutcome.code;
          haltReason = execOutcome.reason;
          haltStepId = storedStep.step_id;
          haltNextAction = execOutcome.nextAction;
        }
      } else if (execOutcome.outcome === "unknown_submission") {
        const nowIso = this.clock().toISOString();
        const verifyUrl = PLATFORM_OFFICIAL_VERIFY_URLS[spec.platform];
        const nextActionWithUrl = execOutcome.nextAction.includes("http")
          ? execOutcome.nextAction
          : `${execOutcome.nextAction} 官方核对入口：${verifyUrl}`;

        // Preserve any verified artifacts retrieved before a RELEASE_PENDING teardown failure
        if (execOutcome.artifacts && execOutcome.artifacts.length > 0) {
          this.reconciler.persistAndMaterializeStepArtifacts({
            jobId,
            stepId: storedStep.step_id,
            attemptId: reserveDecision.attemptId,
            projectId,
            platform: spec.platform,
            remoteRef: execOutcome.remoteRef ?? expectedRemoteRef,
            artifacts: execOutcome.artifacts,
            nowIso,
          });
        }

        this.db.runInTransaction((tx) => {
          if (execOutcome.code === HUB_ERROR_CODES.RELEASE_PENDING) {
            tx.prepare(
              `UPDATE job_runtimes
               SET status = 'release_pending',
                   stop_confirmed = 0,
                   stop_reason = ?,
                   control_version = control_version + 1,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ? AND attempt_id = ? AND status = 'running'`,
            ).run(
              sanitizeDisplayText(execOutcome.reason, 200),
              nowIso,
              jobId,
              storedStep.step_id,
              reserveDecision.attemptId,
            );
          }
          tx.prepare(
            `UPDATE step_attempts
             SET status = 'unknown_submission',
                 submission_state = 'unknown',
                 remote_ref = COALESCE(?, remote_ref),
                 error_code = ?,
                 error_message = ?,
                 finished_at = ?
             WHERE attempt_id = ?`,
          ).run(
            execOutcome.remoteRef ?? expectedRemoteRef,
            execOutcome.code,
            sanitizeDisplayText(execOutcome.reason, 220),
            nowIso,
            reserveDecision.attemptId,
          );
          tx.prepare(
            `UPDATE job_steps
             SET status = 'reconciling',
                 remote_ref = COALESCE(?, remote_ref),
                 blocked_code = ?,
                 blocked_reason = ?,
                 next_action = ?,
                 finished_at = ?,
                 updated_at = ?
             WHERE job_id = ? AND step_id = ?`,
          ).run(
            execOutcome.remoteRef ?? expectedRemoteRef,
            execOutcome.code,
            sanitizeDisplayText(execOutcome.reason, 220),
            sanitizeDisplayText(nextActionWithUrl, 200),
            nowIso,
            nowIso,
            jobId,
            storedStep.step_id,
          );
          updateReconcileAttemptStateInTx(tx, {
            attemptId: reserveDecision.attemptId,
            settlementSource: "unknown",
            reconcileOutcome: "still_unknown",
            reconcileNote: execOutcome.reason,
            expectedRemoteRef: execOutcome.remoteRef ?? expectedRemoteRef,
            nowIso,
          });
          transitionSubmissionLifecycleInTx(tx, {
            jobId,
            stepId: storedStep.step_id,
            attemptId: reserveDecision.attemptId,
            submissionPhase: "outcome_unknown",
            ...(execOutcome.code === HUB_ERROR_CODES.RELEASE_PENDING
              ? { resourceState: "release_pending" }
              : {}),
            remoteRef: execOutcome.remoteRef ?? expectedRemoteRef,
            evidenceSummary: `结果未明（outcome_unknown），已硬性禁止盲目重投：${execOutcome.reason}`,
            updatedAt: nowIso,
          });
          this.control.appendJobLogInTx(tx, {
            jobId,
            projectId,
            stepId: storedStep.step_id,
            level: execOutcome.code === HUB_ERROR_CODES.RELEASE_PENDING ? "error" : "warn",
            category: execOutcome.code === HUB_ERROR_CODES.RELEASE_PENDING ? "runtime" : "step",
            message: `步骤「${spec.title}」进入待对账 [${execOutcome.code}]：${execOutcome.reason}`,
            createdAt: nowIso,
          });
          this.db.appendProjectEventInTx(
            projectId,
            execOutcome.code === HUB_ERROR_CODES.RELEASE_PENDING
              ? "runtime_release_pending"
              : "step_reconciling",
            `任务 ${jobId} 步骤「${spec.title}」进入待对账 [${execOutcome.code}]，保留在途预留等待核清（官方核对入口：${verifyUrl}）。`,
            nowIso,
          );
          this.db.bumpStateVersionInTx();
        });
        halted = true;
        haltStatus = "reconciling";
        haltCode = execOutcome.code;
        haltReason = execOutcome.reason;
        haltStepId = storedStep.step_id;
        haltNextAction = nextActionWithUrl;
      } else {
        // failed_after_submit -> ensure runtime teardown state is synced, NEVER auto-release budget; settle if actual known
        // V12 (#32): Keep reused manual runtime active when `postRunPolicy === "keep_for_user"` (driver already enforced original scheduledStopAt!)
        const keepReusedOnFail =
          Boolean(spec.reuseRuntimeId) &&
          spec.postRunPolicy === "keep_for_user" &&
          !this.supervision.isHostExiting();
        const failStopSummary = keepReusedOnFail
          ? { stoppedCount: 0, pendingReleaseIds: [] as string[] }
          : await this.control.completeScheduledRuntimeStop({
          jobId,
          projectId,
          stepId: storedStep.step_id,
          attemptId: reserveDecision.attemptId,
          mode: "scheduled",
          reason: `步骤运行失败/超时触发强制回收：${execOutcome.reason}`,
          simulationOverride: stepOverride,
        });
        const nowIso = this.clock().toISOString();
        // Preserve any previously archived checkpoints & interrupted recovery report on bounded teardown!
        if (execOutcome.artifacts && execOutcome.artifacts.length > 0) {
          this.reconciler.persistAndMaterializeStepArtifacts({
            jobId,
            stepId: storedStep.step_id,
            attemptId: reserveDecision.attemptId,
            projectId,
            platform: spec.platform,
            remoteRef: execOutcome.remoteRef ?? expectedRemoteRef,
            artifacts: execOutcome.artifacts,
            nowIso,
          });
        }
        const releasePendingAfterFail = failStopSummary.pendingReleaseIds.length > 0;
        const effectiveFailCode = releasePendingAfterFail
          ? HUB_ERROR_CODES.RELEASE_PENDING
          : execOutcome.code;
        if (!releasePendingAfterFail && execOutcome.actualCosts && execOutcome.actualCosts.length > 0) {
          this.settleAttemptOnce({
            attemptId: reserveDecision.attemptId,
            actualCosts: execOutcome.actualCosts,
            artifacts: [],
            remoteRef: execOutcome.remoteRef ?? null,
            summary: execOutcome.reason,
            markStepStatus: "failed",
            markAttemptStatus: "failed_after_submit",
            errorCode: effectiveFailCode,
            errorMessage: execOutcome.reason,
            nextAction: execOutcome.nextAction,
            skipArtifactInsert: true,
          });
        } else {
          this.db.runInTransaction((tx) => {
            tx.prepare(
              `UPDATE step_attempts
               SET status = ?,
                   submission_state = ?,
                   remote_ref = COALESCE(?, remote_ref),
                   error_code = ?,
                   error_message = ?,
                   finished_at = ?
               WHERE attempt_id = ?`,
            ).run(
              releasePendingAfterFail ? "unknown_submission" : "failed_after_submit",
              releasePendingAfterFail ? "unknown" : "submitted",
              execOutcome.remoteRef ?? null,
              effectiveFailCode,
              sanitizeDisplayText(execOutcome.reason, 220),
              nowIso,
              reserveDecision.attemptId,
            );
            tx.prepare(
              `UPDATE job_steps
               SET status = ?,
                   remote_ref = COALESCE(?, remote_ref),
                   blocked_code = ?,
                   blocked_reason = ?,
                   next_action = ?,
                   finished_at = ?,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            ).run(
              releasePendingAfterFail ? "reconciling" : "failed",
              execOutcome.remoteRef ?? null,
              effectiveFailCode,
              sanitizeDisplayText(execOutcome.reason, 220),
              sanitizeDisplayText(execOutcome.nextAction, 200),
              nowIso,
              nowIso,
              jobId,
              storedStep.step_id,
            );
            this.db.bumpStateVersionInTx();
          });
        }
        this.db.runInTransaction((tx) => {
          this.control.appendJobLogInTx(tx, {
            jobId,
            projectId,
            stepId: storedStep.step_id,
            level: "error",
            category: releasePendingAfterFail ? "runtime" : "step",
            message: execOutcome.reason,
            createdAt: nowIso,
          });
          this.db.bumpStateVersionInTx();
        });
        halted = true;
        haltStatus = releasePendingAfterFail ? "reconciling" : "failed";
        haltCode = effectiveFailCode;
        haltReason = execOutcome.reason;
        haltStepId = storedStep.step_id;
        haltNextAction = execOutcome.nextAction;
      }
    }

    if (pausedOut) {
      return;
    }

    // Phase 3: Finalize job summary atomically
    const finalNowIso = this.clock().toISOString();
    const postLoopControl = this.readJobLiveControlFlags(projectId, jobId);

    this.db.runInTransaction((tx) => {
      const stepRows = tx
        .prepare("SELECT status FROM job_steps WHERE job_id = ?")
        .all(jobId) as Array<{ status: JobStepStatus }>;

      const completedCount = stepRows.filter((r) => r.status === "completed").length;
      const blockedCount = stepRows.filter((r) => r.status === "blocked").length;
      const failedCount = stepRows.filter((r) => r.status === "failed").length;
      const hasReconcilingStep = stepRows.some((r) => r.status === "reconciling");

      let finalStatus: JobStatus = halted ? haltStatus : "completed";
      if (hasReconcilingStep) {
        finalStatus = "reconciling";
      } else if (postLoopControl.cancelRequested) {
        finalStatus = "cancelled";
      }

      tx.prepare(
        `UPDATE jobs
         SET status = ?,
             blocked_code = CASE WHEN ? = 'completed' THEN NULL ELSE COALESCE(?, blocked_code) END,
             blocked_reason = CASE WHEN ? = 'completed' THEN NULL ELSE COALESCE(?, blocked_reason) END,
             blocked_step_id = CASE WHEN ? = 'completed' THEN NULL ELSE COALESCE(?, blocked_step_id) END,
             next_action = CASE WHEN ? = 'completed' THEN NULL ELSE COALESCE(?, next_action) END,
             completed_steps = ?,
             blocked_steps = ?,
             failed_steps = ?,
             finished_at = ?,
             updated_at = ?
         WHERE job_id = ?`,
      ).run(
        finalStatus,
        finalStatus,
        haltCode,
        finalStatus,
        haltReason ? sanitizeDisplayText(haltReason, 240) : null,
        finalStatus,
        haltStepId,
        finalStatus,
        haltNextAction ? sanitizeDisplayText(haltNextAction, 200) : null,
        completedCount,
        blockedCount,
        failedCount,
        finalStatus === "reconciling" || finalStatus === "waiting_handoff" ? null : finalNowIso,
        finalNowIso,
        jobId,
      );

      if (postLoopControl.cancelRequested && !halted) {
        this.control.appendJobLogInTx(tx, {
          jobId,
          projectId,
          level: "warn",
          category: "control",
          message: `在途已提交步骤已完成监管与结算（共完成 ${completedCount} 步），下游步骤均已阻止，任务最终归档为「已取消」。`,
          createdAt: finalNowIso,
        });
      }

      const eventSummary =
        finalStatus === "completed"
          ? `模拟任务 ${jobId} 已在预算内自主完成全部 ${completedCount} 个步骤（真实外部调用 0）。`
          : finalStatus === "waiting_handoff"
            ? `任务 ${jobId} 步骤 ${haltStepId ?? ""} 已进入「等待网页接手」，保留本地分析草稿并暂缓下游派发（外发上传 0、自动提交 0、付费 API 回退 0）。`
            : `模拟任务 ${jobId} 在步骤 ${haltStepId ?? ""} 停止（状态：${JOB_STATUS_LABELS[finalStatus]}${
                haltCode ? ` · ${haltCode}` : ""
              }），已保留前序完成的 ${completedCount} 个步骤成果。`;
      this.db.appendProjectEventInTx(
        projectId,
        finalStatus === "completed"
          ? "job_completed"
          : finalStatus === "waiting_handoff"
            ? "job_waiting_handoff"
            : "job_stopped",
        eventSummary,
        finalNowIso,
      );
      this.db.bumpStateVersionInTx();
    });

    this.refreshWorkflowDeliveryManifestIfApplicable(projectId, jobId);
  }

  private readJobLiveControlFlags(
    projectId: string,
    jobId: string,
  ): {
    pauseRequested: boolean;
    pauseSource: "job" | "project" | "host_exiting" | null;
    pauseReason: string | null;
    cancelRequested: boolean;
    cancelReason: string | null;
    projectPaused: boolean;
    simulationOptions?: SubmitSimulationOptions;
  } {
    const conn = this.db.getConnection();
    const job = conn
      .prepare(
        `SELECT pause_requested_at, pause_source, pause_reason,
                cancel_requested_at, cancel_reason, simulation_options_json
         FROM jobs WHERE job_id = ?`,
      )
      .get(jobId) as
      | {
          pause_requested_at: string | null;
          pause_source: "job" | "project" | "host_exiting" | null;
          pause_reason: string | null;
          cancel_requested_at: string | null;
          cancel_reason: string | null;
          simulation_options_json: string | null;
        }
      | undefined;

    const proj = conn
      .prepare("SELECT dispatch_paused FROM project_dispatch_controls WHERE project_id = ?")
      .get(projectId) as { dispatch_paused: number } | undefined;

    return {
      pauseRequested: Boolean(job?.pause_requested_at),
      pauseSource: job?.pause_source ?? null,
      pauseReason: job?.pause_reason ?? null,
      cancelRequested: Boolean(job?.cancel_requested_at),
      cancelReason: job?.cancel_reason ?? null,
      projectPaused: Boolean(proj?.dispatch_paused),
      simulationOptions: safeJsonParse<SubmitSimulationOptions | undefined>(
        job?.simulation_options_json ?? "",
        undefined,
      ),
    };
  }

  /**
   * Idempotent single-settlement ledger transition (settle once!).
   * Calling this repeatedly for the same attemptId is guaranteed to be a no-op with zero double-charging.
   */
  settleAttemptOnce(params: {
    attemptId: string;
    actualCosts: StepActualCostItem[];
    artifacts?: SimulatedArtifactDraft[];
    remoteRef?: string | null;
    summary?: string;
    settlementSource?: "platform_verified" | "estimated" | "local_counter";
    externalBalanceNote?: string | null;
    markStepStatus?: JobStepStatus;
    markAttemptStatus?: StepAttemptStatus;
    errorCode?: HubErrorCode | null;
    errorMessage?: string | null;
    nextAction?: string | null;
    skipArtifactInsert?: boolean;
  }): SettleAttemptResult {
    const now = this.clock();
    const nowIso = now.toISOString();

    return this.db.runInTransaction((conn) => {
      const attempt = conn
        .prepare("SELECT * FROM step_attempts WHERE attempt_id = ?")
        .get(params.attemptId) as StoredAttemptRow | undefined;

      if (!attempt) {
        throw new HubError({
          code: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: `未找到指定的步骤尝试记录 ${sanitizeDisplayText(params.attemptId, 48)}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请通过 hub_jobs 核对任务与步骤状态。",
        });
      }

      const job = conn
        .prepare("SELECT * FROM jobs WHERE job_id = ?")
        .get(attempt.job_id) as StoredJobRow | undefined;
      if (!job) {
        throw new HubError({
          code: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: `尝试记录 ${attempt.attempt_id} 对应的任务不存在。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请刷新任务列表。",
        });
      }

      const reserveRows = conn
        .prepare(
          `SELECT * FROM budget_ledger_entries
           WHERE attempt_id = ? AND entry_type = 'reserve'
           ORDER BY created_at ASC, entry_id ASC`,
        )
        .all(attempt.attempt_id) as unknown as StoredLedgerRow[];

      // If pre-submission release already happened for this attempt, refuse settlement
      const priorFullRelease = conn
        .prepare(
          `SELECT 1 AS hit FROM budget_ledger_entries
           WHERE attempt_id = ? AND entry_type = 'release' AND basis = 'pre_submission_release'
           LIMIT 1`,
        )
        .get(attempt.attempt_id) as { hit: number } | undefined;

      if (priorFullRelease) {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: "该尝试已确认未提交并完成预留退回，无法再对其执行扣费结算。",
          retryable: false,
          possibleCharge: false,
          nextAction: "如需重新运行，请发起新的尝试。",
        });
      }

      // Check idempotency: if all reserved units are already settled (or step had 0 reserve units and already succeeded)
      const existingSettleRows = conn
        .prepare(
          `SELECT idempotency_key FROM budget_ledger_entries
           WHERE attempt_id = ? AND entry_type = 'settle'`,
        )
        .all(attempt.attempt_id) as Array<{ idempotency_key: string }>;
      const existingSettleKeys = new Set(existingSettleRows.map((r) => r.idempotency_key));

      const inferredSource: SettlementSource =
        params.settlementSource ??
        (params.actualCosts.some(
          (c) =>
            c.basis === "manual_handoff_local_counter" ||
            c.basis === "playground_auto_local_counter",
        )
          ? "local_counter"
          : params.actualCosts.some((c) => c.basis === "estimated_conservative_settle")
            ? "estimated"
            : "platform_verified");

      if (
        (reserveRows.length > 0 && existingSettleKeys.size >= reserveRows.length) ||
        (reserveRows.length === 0 && attempt.status === "succeeded")
      ) {
        return {
          attemptId: attempt.attempt_id,
          alreadySettled: true,
          conservativeHold: false,
          settlementSource: inferredSource,
          settledEntries: [],
        };
      }

      const actualMap = new Map<string, StepActualCostItem>();
      for (const item of params.actualCosts) {
        actualMap.set(`${item.platform}:${item.unitKey}`, item);
      }

      const policy = this.policyEngine.getStoredPolicyState(job.project_id, now);
      const currentCycleKey = computeBudgetCycleKey(policy.timeZone, policy.cycleType, now);

      const settledEntries: BudgetLedgerEntryView[] = [];
      const actualCostViews: StepUnitCostView[] = [];
      let conservativeHold = false;

      for (const resRow of reserveRows) {
        const unitMapKey = `${resRow.platform}:${resRow.unit_key}`;
        const settleIdemKey = `settle:${attempt.attempt_id}:${resRow.platform}:${resRow.unit_key}`;
        if (existingSettleKeys.has(settleIdemKey)) {
          continue;
        }

        const reservedMinor = Number(resRow.amount_minor);
        const actualItem = actualMap.get(unitMapKey);
        const isEstimatedConservative =
          params.settlementSource === "estimated" ||
          actualItem?.basis === "estimated_conservative_settle";
        const actualMinor =
          actualItem && actualItem.actualMinor !== null
            ? actualItem.actualMinor
            : isEstimatedConservative
              ? reservedMinor
              : actualItem
                ? actualItem.actualMinor
                : reservedMinor;

        if (actualMinor === null) {
          // Unknown actual cost without confirmed conservative settlement -> keep conservative reservation frozen!
          conservativeHold = true;
          actualCostViews.push({
            platform: resRow.platform,
            unitKey: resRow.unit_key,
            unitLabel: resRow.unit_label,
            scale: Number(resRow.scale),
            minorUnits: null,
            displayValue: `未知（保留保守预留 ${formatMinorUnits(
              reservedMinor,
              Number(resRow.scale),
              resRow.unit_label,
            )}）`,
            basis: "conservative_hold",
            settlementSource: "unknown",
          });
          continue;
        }

        const safeActualMinor = Math.max(0, Math.round(actualMinor));
        const isAutoLocalCounter = actualItem?.basis === "playground_auto_local_counter";
        const isManualLocalCounter =
          !isAutoLocalCounter &&
          (params.settlementSource === "local_counter" ||
            actualItem?.basis === "manual_handoff_local_counter");
        const isLocalCounter = isAutoLocalCounter || isManualLocalCounter;
        const unitSource: "platform_verified" | "estimated" | "local_counter" = isLocalCounter
          ? "local_counter"
          : isEstimatedConservative
            ? "estimated"
            : "platform_verified";
        const basis: BudgetLedgerBasis = isAutoLocalCounter
          ? "playground_auto_local_counter"
          : isManualLocalCounter
            ? "manual_handoff_local_counter"
            : isEstimatedConservative
              ? "estimated_conservative_settle"
              : actualItem?.basis ?? "actual_verified";
        const reservedConsumed = Math.min(reservedMinor, safeActualMinor);
        const excessMinor = Math.max(0, reservedMinor - safeActualMinor);
        const crossCycleNote =
          resRow.cycle_key !== currentCycleKey
            ? `（跨周期核清：原预留周期 ${resRow.cycle_key} → 核清周期 ${currentCycleKey}，仅结算一次）`
            : "";
        const sourceTag = `【${SETTLEMENT_SOURCE_LABELS[unitSource]}】`;

        const settleEntryId = `led_${crypto.randomBytes(6).toString("hex")}`;
        const settleNote =
          excessMinor > 0
            ? `${sourceTag}步骤完成单次结算（实耗 ${formatMinorUnits(
                safeActualMinor,
                Number(resRow.scale),
                resRow.unit_label,
              )}，低于保守预留 ${formatMinorUnits(
                reservedMinor,
                Number(resRow.scale),
                resRow.unit_label,
              )}，差额将安全退回）${crossCycleNote}。`
            : `${sourceTag}步骤完成单次结算（${formatMinorUnits(
                safeActualMinor,
                Number(resRow.scale),
                resRow.unit_label,
              )}）${crossCycleNote}。`;

        conn
          .prepare(
            `INSERT INTO budget_ledger_entries (
              entry_id, idempotency_key, job_id, step_id, attempt_id, project_id, account_alias,
              platform, unit_key, unit_label, scale, cycle_key, entry_type, amount_minor,
              reserved_delta_minor, used_delta_minor, basis, note, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'settle', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            settleEntryId,
            settleIdemKey,
            job.job_id,
            attempt.step_id,
            attempt.attempt_id,
            job.project_id,
            resRow.account_alias,
            resRow.platform,
            resRow.unit_key,
            resRow.unit_label,
            Number(resRow.scale),
            currentCycleKey,
            safeActualMinor,
            -reservedConsumed,
            safeActualMinor,
            basis,
            settleNote,
            nowIso,
          );

        settledEntries.push({
          entryId: settleEntryId,
          jobId: job.job_id,
          stepId: attempt.step_id,
          attemptId: attempt.attempt_id,
          accountAlias: resRow.account_alias,
          platform: resRow.platform,
          unitKey: resRow.unit_key,
          unitLabel: resRow.unit_label,
          scale: Number(resRow.scale),
          cycleKey: currentCycleKey,
          entryType: "settle",
          amountMinor: safeActualMinor,
          amountDisplay: formatMinorUnits(safeActualMinor, Number(resRow.scale), resRow.unit_label),
          reservedDeltaMinor: -reservedConsumed,
          usedDeltaMinor: safeActualMinor,
          basis,
          note: settleNote,
          createdAt: nowIso,
        });

        if (excessMinor > 0) {
          const excessIdemKey = `excess_release:${attempt.attempt_id}:${resRow.platform}:${resRow.unit_key}`;
          const excessEntryId = `led_${crypto.randomBytes(6).toString("hex")}`;
          const excessNote = `结算差额退回：退回多余保守预留 ${formatMinorUnits(
            excessMinor,
            Number(resRow.scale),
            resRow.unit_label,
          )}${crossCycleNote}。`;

          conn
            .prepare(
              `INSERT INTO budget_ledger_entries (
                entry_id, idempotency_key, job_id, step_id, attempt_id, project_id, account_alias,
                platform, unit_key, unit_label, scale, cycle_key, entry_type, amount_minor,
                reserved_delta_minor, used_delta_minor, basis, note, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'release', ?, ?, 0, 'excess_release_on_settle', ?, ?)`,
            )
            .run(
              excessEntryId,
              excessIdemKey,
              job.job_id,
              attempt.step_id,
              attempt.attempt_id,
              job.project_id,
              resRow.account_alias,
              resRow.platform,
              resRow.unit_key,
              resRow.unit_label,
              Number(resRow.scale),
              currentCycleKey,
              excessMinor,
              -excessMinor,
              excessNote,
              nowIso,
            );

          settledEntries.push({
            entryId: excessEntryId,
            jobId: job.job_id,
            stepId: attempt.step_id,
            attemptId: attempt.attempt_id,
            accountAlias: resRow.account_alias,
            platform: resRow.platform,
            unitKey: resRow.unit_key,
            unitLabel: resRow.unit_label,
            scale: Number(resRow.scale),
            cycleKey: currentCycleKey,
            entryType: "release",
            amountMinor: excessMinor,
            amountDisplay: formatMinorUnits(excessMinor, Number(resRow.scale), resRow.unit_label),
            reservedDeltaMinor: -excessMinor,
            usedDeltaMinor: 0,
            basis: "excess_release_on_settle",
            note: excessNote,
            createdAt: nowIso,
          });
        }

        // Sync account_cycle_budgets & project_budget_usage atomically (net reserved delta = -reservedMinor, used delta = +safeActualMinor)
        this.applyBudgetCounterDeltasInTx(conn, {
          accountAlias: resRow.account_alias,
          projectId: job.project_id,
          platform: resRow.platform,
          unitKey: resRow.unit_key,
          scale: Number(resRow.scale),
          cycleType: policy.cycleType,
          currentCycleKey,
          reservedDeltaMinor: -reservedMinor,
          usedDeltaMinor: safeActualMinor,
          nowIso,
        });

        actualCostViews.push({
          platform: resRow.platform,
          unitKey: resRow.unit_key,
          unitLabel: resRow.unit_label,
          scale: Number(resRow.scale),
          minorUnits: safeActualMinor,
          displayValue: formatMinorUnits(safeActualMinor, Number(resRow.scale), resRow.unit_label),
          basis,
          settlementSource: unitSource,
        });
      }

      // Persist simulated artifacts if not already handled by ReconcileCoordinator atomic materialization
      if (!params.skipArtifactInsert && params.artifacts && params.artifacts.length > 0) {
        const existingArtCount = conn
          .prepare("SELECT COUNT(*) AS cnt FROM job_artifacts WHERE job_id = ? AND step_id = ?")
          .get(job.job_id, attempt.step_id) as { cnt: number };
        if (Number(existingArtCount.cnt) === 0) {
          const insertArt = conn.prepare(
            `INSERT INTO job_artifacts (
              artifact_id, job_id, step_id, project_id, platform, kind, title,
              relative_path, mime_type, size_bytes, sha256, verification_status,
              verification_note, remote_ref, is_simulated, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          const stepRow = conn
            .prepare("SELECT platform FROM job_steps WHERE job_id = ? AND step_id = ?")
            .get(job.job_id, attempt.step_id) as { platform: PlatformId };
          for (const art of params.artifacts) {
            insertArt.run(
              `art_${crypto.randomBytes(6).toString("hex")}`,
              job.job_id,
              attempt.step_id,
              job.project_id,
              stepRow.platform,
              art.kind,
              sanitizeDisplayText(art.title, 120),
              sanitizeDisplayText(art.relativePath, 240),
              sanitizeDisplayText(art.mimeType, 80),
              Math.max(0, Math.floor(art.sizeBytes)),
              art.sha256,
              art.verificationStatus,
              sanitizeDisplayText(art.verificationNote, 200),
              art.remoteRef ?? params.remoteRef ?? null,
              art.isSimulated ? 1 : 0,
              nowIso,
            );
          }
        }
      }

      const nextAttemptStatus: StepAttemptStatus = params.markAttemptStatus ?? "succeeded";
      const nextStepStatus: JobStepStatus = params.markStepStatus ?? "completed";
      const finalSource: SettlementSource = conservativeHold ? "unknown" : inferredSource;

      conn
        .prepare(
          `UPDATE step_attempts
           SET status = ?,
               submission_state = 'submitted',
               remote_ref = COALESCE(?, remote_ref),
               actual_costs_json = ?,
               error_code = ?,
               error_message = ?,
               finished_at = ?
           WHERE attempt_id = ?`,
        )
        .run(
          nextAttemptStatus,
          params.remoteRef ?? null,
          JSON.stringify(actualCostViews),
          params.errorCode ?? null,
          params.errorMessage ? sanitizeDisplayText(params.errorMessage, 220) : null,
          nowIso,
          attempt.attempt_id,
        );

      conn
        .prepare(
          `UPDATE job_steps
           SET status = ?,
               remote_ref = COALESCE(?, remote_ref),
               actual_costs_json = ?,
               blocked_code = ?,
               blocked_reason = ?,
               next_action = ?,
               finished_at = ?,
               updated_at = ?
           WHERE job_id = ? AND step_id = ?`,
        )
        .run(
          nextStepStatus,
          params.remoteRef ?? null,
          JSON.stringify(actualCostViews),
          params.errorCode ?? null,
          params.errorMessage ? sanitizeDisplayText(params.errorMessage, 220) : null,
          params.nextAction ? sanitizeDisplayText(params.nextAction, 200) : null,
          nowIso,
          nowIso,
          job.job_id,
          attempt.step_id,
        );

      updateReconcileAttemptStateInTx(conn, {
        attemptId: attempt.attempt_id,
        settlementSource: finalSource,
        externalBalanceNote: params.externalBalanceNote ?? null,
        expectedRemoteRef: params.remoteRef ?? null,
        nowIso,
      });

      if (params.summary) {
        this.db.appendProjectEventInTx(
          job.project_id,
          nextStepStatus === "completed" ? "step_settled" : "step_failed",
          params.summary,
          nowIso,
        );
      }
      this.db.bumpStateVersionInTx();

      return {
        attemptId: attempt.attempt_id,
        alreadySettled: false,
        conservativeHold,
        settlementSource: finalSource,
        settledEntries,
      };
    });
  }

  /**
   * Release reserved budget ONLY for attempts confirmed NOT submitted (submission_state === 'not_submitted').
   * Refuses releasing submitted or unknown-submission attempts to prevent over-allocation!
   */
  releaseAttemptReservation(params: {
    attemptId: string;
    reason: string;
    errorCode?: HubErrorCode;
    nextAction?: string;
  }): ReleaseAttemptResult {
    const now = this.clock();
    const nowIso = now.toISOString();

    return this.db.runInTransaction((conn) => {
      const attempt = conn
        .prepare("SELECT * FROM step_attempts WHERE attempt_id = ?")
        .get(params.attemptId) as StoredAttemptRow | undefined;

      if (!attempt) {
        throw new HubError({
          code: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: `未找到指定的步骤尝试记录 ${sanitizeDisplayText(params.attemptId, 48)}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请通过 hub_jobs 核对任务记录。",
        });
      }

      if (attempt.submission_state !== "not_submitted") {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `尝试 ${attempt.attempt_id} 的提交状态为「${attempt.submission_state}」（非已确认未提交），严禁退回在途预留。`,
          retryable: false,
          possibleCharge: true,
          nextAction: "请保留预留并通过对账核实远端状态，禁止盲目释放或重投。",
        });
      }

      const job = conn
        .prepare("SELECT * FROM jobs WHERE job_id = ?")
        .get(attempt.job_id) as StoredJobRow | undefined;
      if (!job) {
        throw new HubError({
          code: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: `尝试记录 ${attempt.attempt_id} 对应的任务不存在。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请刷新任务列表。",
        });
      }

      const reserveRows = conn
        .prepare(
          `SELECT * FROM budget_ledger_entries
           WHERE attempt_id = ? AND entry_type = 'reserve'
           ORDER BY created_at ASC, entry_id ASC`,
        )
        .all(attempt.attempt_id) as unknown as StoredLedgerRow[];

      const existingReleaseRows = conn
        .prepare(
          `SELECT idempotency_key FROM budget_ledger_entries
           WHERE attempt_id = ? AND entry_type = 'release'`,
        )
        .all(attempt.attempt_id) as Array<{ idempotency_key: string }>;
      const existingReleaseKeys = new Set(existingReleaseRows.map((r) => r.idempotency_key));

      if (reserveRows.length > 0 && existingReleaseKeys.size >= reserveRows.length) {
        return {
          attemptId: attempt.attempt_id,
          alreadyReleased: true,
          releasedEntries: [],
        };
      }

      const policy = this.policyEngine.getStoredPolicyState(job.project_id, now);
      const currentCycleKey = computeBudgetCycleKey(policy.timeZone, policy.cycleType, now);
      const safeReason = sanitizeDisplayText(params.reason, 220);
      const releasedEntries: BudgetLedgerEntryView[] = [];

      for (const resRow of reserveRows) {
        const releaseIdemKey = `release:${attempt.attempt_id}:${resRow.platform}:${resRow.unit_key}`;
        if (existingReleaseKeys.has(releaseIdemKey)) {
          continue;
        }
        const reservedMinor = Number(resRow.amount_minor);
        const entryId = `led_${crypto.randomBytes(6).toString("hex")}`;
        const note = `已确认未提交，全额退回预留 ${formatMinorUnits(
          reservedMinor,
          Number(resRow.scale),
          resRow.unit_label,
        )}（原因：${safeReason}）。`;

        conn
          .prepare(
            `INSERT INTO budget_ledger_entries (
              entry_id, idempotency_key, job_id, step_id, attempt_id, project_id, account_alias,
              platform, unit_key, unit_label, scale, cycle_key, entry_type, amount_minor,
              reserved_delta_minor, used_delta_minor, basis, note, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'release', ?, ?, 0, 'pre_submission_release', ?, ?)`,
          )
          .run(
            entryId,
            releaseIdemKey,
            job.job_id,
            attempt.step_id,
            attempt.attempt_id,
            job.project_id,
            resRow.account_alias,
            resRow.platform,
            resRow.unit_key,
            resRow.unit_label,
            Number(resRow.scale),
            currentCycleKey,
            reservedMinor,
            -reservedMinor,
            note,
            nowIso,
          );

        this.applyBudgetCounterDeltasInTx(conn, {
          accountAlias: resRow.account_alias,
          projectId: job.project_id,
          platform: resRow.platform,
          unitKey: resRow.unit_key,
          scale: Number(resRow.scale),
          cycleType: policy.cycleType,
          currentCycleKey,
          reservedDeltaMinor: -reservedMinor,
          usedDeltaMinor: 0,
          nowIso,
        });

        releasedEntries.push({
          entryId,
          jobId: job.job_id,
          stepId: attempt.step_id,
          attemptId: attempt.attempt_id,
          accountAlias: resRow.account_alias,
          platform: resRow.platform,
          unitKey: resRow.unit_key,
          unitLabel: resRow.unit_label,
          scale: Number(resRow.scale),
          cycleKey: currentCycleKey,
          entryType: "release",
          amountMinor: reservedMinor,
          amountDisplay: formatMinorUnits(reservedMinor, Number(resRow.scale), resRow.unit_label),
          reservedDeltaMinor: -reservedMinor,
          usedDeltaMinor: 0,
          basis: "pre_submission_release",
          note,
          createdAt: nowIso,
        });
      }

      const errorCode = params.errorCode ?? HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
      const nextAction = sanitizeDisplayText(
        params.nextAction ?? "预留已安全退回，核查原因后可重新预检并提交。",
        200,
      );

      conn
        .prepare(
          `UPDATE step_attempts
           SET status = 'failed_before_submit',
               error_code = ?,
               error_message = ?,
               finished_at = ?
           WHERE attempt_id = ?`,
        )
        .run(errorCode, safeReason, nowIso, attempt.attempt_id);

      conn
        .prepare(
          `UPDATE job_steps
           SET status = 'blocked',
               blocked_code = ?,
               blocked_reason = ?,
               next_action = ?,
               finished_at = ?,
               updated_at = ?
           WHERE job_id = ? AND step_id = ?`,
        )
        .run(errorCode, safeReason, nextAction, nowIso, nowIso, job.job_id, attempt.step_id);

      this.db.appendProjectEventInTx(
        job.project_id,
        "reservation_released",
        `任务 ${job.job_id} 步骤 ${attempt.step_id} 确认未发出，已全额退回预留。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();

      return {
        attemptId: attempt.attempt_id,
        alreadyReleased: false,
        releasedEntries,
      };
    });
  }

  queryJobs(input: HubJobsQueryInput): HubJobsQueryResult {
    const projectId = validateProjectId(input.projectId);
    const project = this.db.getProjectById(projectId);
    if (!project) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "指定的项目不存在或尚未登记。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先选择有效项目后再查询任务。",
      });
    }

    const conn = this.db.getConnection();
    ensureJobOriginMetaSchema(conn); // V07 (#27)
    const budgetSummary = this.policyEngine.getOverview(projectId).budgets;
    const includeAllScopes = input.includeAllScopes === true;
    const appliedFilters = {
      includeAllScopes,
      ...(input.status ? { status: input.status } : {}),
      ...(input.triggerSource ? { triggerSource: input.triggerSource } : {}),
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.scopeMode ? { scopeMode: input.scopeMode } : {}),
    };

    if (input.jobId) {
      const targetJobId = input.jobId.trim();
      let detail = this.loadJobDetail(projectId, targetJobId);
      if (!detail && includeAllScopes) {
        const ownerRow = conn
          .prepare("SELECT project_id FROM jobs WHERE job_id = ?")
          .get(targetJobId) as { project_id: string } | undefined;
        if (ownerRow) {
          detail = this.loadJobDetail(ownerRow.project_id, targetJobId);
          if (detail && ownerRow.project_id !== projectId) {
            detail = this.redactCrossScopeJobDetail(detail);
          }
        }
      }
      if (!detail) {
        throw new HubError({
          code: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: `未在当前项目中找到任务 ${sanitizeDisplayText(input.jobId, 48)}（严格项目隔离）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对 jobId 是否属于当前项目，或省略 jobId 查看当前项目全部任务。",
        });
      }
      return {
        projectId,
        projectAlias: project.alias,
        job: detail,
        jobs: [detail],
        nextCursor: null,
        totalCount: 1,
        unfilteredTotalCount: 1,
        listState: "loaded",
        appliedFilters,
        budgetSummary,
        supervision: this.supervision.getStatus(),
      };
    }

    const offset = parseOffsetCursor(input.cursor);
    const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 10)));

    // V07 (#27): Unfiltered total distinguishes true empty vs zero filter matches
    const unfilteredRow = includeAllScopes
      ? (conn.prepare("SELECT COUNT(*) AS cnt FROM jobs").get() as { cnt: number })
      : (conn
          .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE project_id = ?")
          .get(projectId) as { cnt: number });
    const unfilteredTotalCount = Number(unfilteredRow.cnt);

    const conditions: string[] = [];
    const filterParams: Array<string | number> = [];
    if (!includeAllScopes) {
      conditions.push("j.project_id = ?");
      filterParams.push(projectId);
    }
    if (input.status) {
      conditions.push("j.status = ?");
      filterParams.push(input.status);
    }
    if (input.triggerSource) {
      conditions.push("COALESCE(om.trigger_source, 'agent') = ?");
      filterParams.push(input.triggerSource);
    }
    if (input.platform) {
      conditions.push(
        "EXISTS (SELECT 1 FROM job_steps js WHERE js.job_id = j.job_id AND js.platform = ?)",
      );
      filterParams.push(input.platform);
    }
    if (input.scopeMode) {
      conditions.push(
        `COALESCE(om.scope_mode, CASE
          WHEN j.project_id = 'proj_000000000000' THEN 'global'
          WHEN p.scope_kind = 'workspace' THEN 'workspace_bound'
          ELSE 'legacy_project'
        END) = ?`,
      );
      filterParams.push(input.scopeMode);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const fromClause = `
      FROM jobs j
      LEFT JOIN job_origin_meta om ON om.job_id = j.job_id
      LEFT JOIN projects p ON p.project_id = j.project_id
    `;

    const totalRow = conn
      .prepare(`SELECT COUNT(*) AS cnt ${fromClause} ${whereClause}`)
      .get(...filterParams) as { cnt: number };
    const totalCount = Number(totalRow.cnt);

    const rows = conn
      .prepare(
        `SELECT j.job_id, j.project_id ${fromClause} ${whereClause} ORDER BY j.created_at DESC, j.job_id DESC LIMIT ? OFFSET ?`,
      )
      .all(...filterParams, limit, offset) as Array<{ job_id: string; project_id: string }>;

    const jobs: JobDetailView[] = [];
    for (const row of rows) {
      const detail = this.loadJobDetail(row.project_id, row.job_id);
      if (detail) {
        jobs.push(
          includeAllScopes && row.project_id !== projectId
            ? this.redactCrossScopeJobDetail(detail)
            : detail,
        );
      }
    }

    const nextCursor = offset + jobs.length < totalCount ? encodeOffsetCursor(offset + jobs.length) : null;
    const listState: TaskListState =
      unfilteredTotalCount === 0 ? "empty" : totalCount === 0 ? "no_matches" : "loaded";

    return {
      projectId,
      projectAlias: project.alias,
      jobs,
      nextCursor,
      totalCount,
      unfilteredTotalCount,
      listState,
      appliedFilters,
      budgetSummary,
      supervision: this.supervision.getStatus(),
    };
  }

  // V07 (#27): Prevent leaking private workspace paths across scopes in Global Task Center
  private redactCrossScopeJobDetail(detail: JobDetailView): JobDetailView {
    return {
      ...detail,
      outputDir:
        detail.scopeMode === "workspace_bound" ? "（其他工作区目录，已隔离）" : detail.outputDir,
      runtimes: detail.runtimes.map((rt) => ({
        ...rt,
        unsavedFiles: rt.unsavedFiles.map(() => "（其他工作区文件，已隔离）"),
      })),
    };
  }

  queryArtifacts(input: HubArtifactsQueryInput): HubArtifactsQueryResult {
    const projectId = validateProjectId(input.projectId);
    const project = this.db.getProjectById(projectId);
    if (!project) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "指定的项目不存在或尚未登记。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先选择有效项目后再查询产物清单。",
      });
    }

    const conn = this.db.getConnection();
    const jobId = input.jobId?.trim();
    if (jobId) {
      const ownedInJobs = conn
        .prepare("SELECT 1 AS ok FROM jobs WHERE job_id = ? AND project_id = ?")
        .get(jobId, projectId) as { ok: number } | undefined;
      const ownedInPreserved = ownedInJobs
        ? true
        : hasPreservedJobOwnership(conn, projectId, jobId);
      if (!ownedInPreserved) {
        throw new HubError({
          code: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: `未在当前项目中找到任务 ${sanitizeDisplayText(jobId, 48)}（严格项目隔离）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对 jobId 是否属于当前项目。",
        });
      }
    }

    const offset = parseOffsetCursor(input.cursor);
    const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 20)));

    const whereClause = jobId
      ? "WHERE project_id = ? AND job_id = ?"
      : "WHERE project_id = ?";
    const baseParams = jobId ? [projectId, jobId] : [projectId];

    const activeRows = conn
      .prepare(
        `SELECT * FROM job_artifacts ${whereClause}
         ORDER BY created_at ASC, artifact_id ASC`,
      )
      .all(...baseParams) as unknown as StoredArtifactRow[];

    const handoffEnriched = enrichArtifactsWithHandoffs(
      this.reconciler.enrichArtifactViews(activeRows.map(mapArtifactRow)),
      projectId,
      this.aiStudioStore,
    );
    const activeViews = handoffEnriched.map((art) => {
      if (art.platform !== "flow") {
        return art;
      }
      if (art.kind === "image") {
        const item = this.flowImageLedger.getItem(art.jobId, art.stepId);
        if (!item) {
          return art;
        }
        return {
          ...art,
          width: item.width,
          height: item.height,
          duplicateDetected: item.duplicateDetected,
        };
      }
      if (art.kind === "video") {
        const vItem = this.flowVideoLedger.getItem(art.jobId, art.stepId);
        if (!vItem) {
          return art;
        }
        return {
          ...art,
          containerFormat: vItem.containerFormat,
          durationSeconds: vItem.durationSeconds,
          resolution: vItem.resolution,
        };
      }
      return art;
    });
    const preservedViews = listPreservedArtifactsForProject(conn, projectId, jobId);

    const mergedById = new Map<string, JobArtifactView>();
    for (const art of activeViews) {
      mergedById.set(art.artifactId, art);
    }
    for (const art of preservedViews) {
      if (!mergedById.has(art.artifactId)) {
        mergedById.set(art.artifactId, art);
      }
    }

    const allMerged = Array.from(mergedById.values()).sort((a, b) => {
      const cmp = a.createdAt.localeCompare(b.createdAt);
      return cmp !== 0 ? cmp : a.artifactId.localeCompare(b.artifactId);
    });
    const totalCount = allMerged.length;
    const artifacts = allMerged.slice(offset, offset + limit);
    const nextCursor =
      offset + artifacts.length < totalCount ? encodeOffsetCursor(offset + artifacts.length) : null;

    return {
      projectId,
      projectAlias: project.alias,
      ...(jobId ? { jobId } : {}),
      artifacts,
      nextCursor,
      totalCount,
    };
  }

  getOverview(projectId: string | null, recentEvents: ProjectAuditEvent[]): TaskOverviewSummary {
    const supervision = this.supervision.getStatus();
    if (!projectId) {
      return {
        activeCount: 0,
        pausedCount: 0,
        cancelledCount: 0,
        completedCount: 0,
        blockedCount: 0,
        waitingHandoffCount: 0,
        reconcilingCount: 0,
        inFlightStepCount: 0,
        externalSubmissionCount: 0,
        simulatedStepExecutionCount: 0,
        projectControl: createDefaultProjectControlView(null),
        supervision,
        notice:
          "尚未确认当前项目。为防止跨项目数据泄露，选择具体项目前不会加载或展示任何项目的任务、账本流水或产物。",
        recentJobs: [],
        recentEvents: [],
        preservedArtifactsCount: 0,
        preservedArtifacts: [],
        unreleasedResourceCount: 0,
        idempotencyTombstoneCount: 0,
      };
    }

    const validProjectId = validateProjectId(projectId);
    const isGlobalOverview = isGlobalToolboxId(validProjectId); // V07 (#27)
    const conn = this.db.getConnection();
    const projectControl = this.control.getProjectControl(validProjectId);

    const allScopesRow = conn.prepare("SELECT COUNT(*) AS cnt FROM jobs").get() as { cnt: number };
    const allScopesCount = Number(allScopesRow.cnt);

    const statusRows = isGlobalOverview
      ? (conn
          .prepare(
            `SELECT status, COUNT(*) AS cnt, COALESCE(SUM(external_real_calls), 0) AS real_calls
             FROM jobs
             GROUP BY status`,
          )
          .all() as Array<{ status: JobStatus; cnt: number; real_calls: number }>)
      : (conn
          .prepare(
            `SELECT status, COUNT(*) AS cnt, COALESCE(SUM(external_real_calls), 0) AS real_calls
             FROM jobs
             WHERE project_id = ?
             GROUP BY status`,
          )
          .all(validProjectId) as Array<{ status: JobStatus; cnt: number; real_calls: number }>);

    let activeCount = 0;
    let pausedCount = 0;
    let cancelledCount = 0;
    let completedCount = 0;
    let blockedCount = 0;
    let waitingHandoffCount = 0;
    let reconcilingCount = 0;
    let externalSubmissionCount = 0;

    for (const r of statusRows) {
      const cnt = Number(r.cnt);
      externalSubmissionCount += Number(r.real_calls);
      if (r.status === "running" || r.status === "queued") {
        activeCount += cnt;
      } else if (r.status === "paused") {
        pausedCount += cnt;
      } else if (r.status === "cancelled") {
        cancelledCount += cnt;
      } else if (r.status === "completed") {
        completedCount += cnt;
      } else if (r.status === "blocked") {
        blockedCount += cnt;
      } else if (r.status === "waiting_handoff") {
        waitingHandoffCount += cnt;
      } else if (r.status === "reconciling") {
        reconcilingCount += cnt;
      }
    }

    const inFlightRow = isGlobalOverview
      ? (conn
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM job_steps js
             JOIN jobs j ON j.job_id = js.job_id
             WHERE js.status IN ('submitting', 'running')`,
          )
          .get() as { cnt: number })
      : (conn
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM job_steps js
             JOIN jobs j ON j.job_id = js.job_id
             WHERE j.project_id = ? AND js.status IN ('submitting', 'running')`,
          )
          .get(validProjectId) as { cnt: number });
    const inFlightStepCount = Number(inFlightRow.cnt);

    const simStepRow = isGlobalOverview
      ? (conn
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM step_attempts sa
             JOIN jobs j ON j.job_id = sa.job_id
             WHERE j.execution_mode = 'simulated'
               AND sa.status IN ('succeeded', 'failed_after_submit', 'unknown_submission')`,
          )
          .get() as { cnt: number })
      : (conn
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM step_attempts sa
             JOIN jobs j ON j.job_id = sa.job_id
             WHERE j.project_id = ? AND j.execution_mode = 'simulated'
               AND sa.status IN ('succeeded', 'failed_after_submit', 'unknown_submission')`,
          )
          .get(validProjectId) as { cnt: number });

    const recentJobIds = isGlobalOverview
      ? (conn
          .prepare(
            `SELECT job_id, project_id FROM jobs ORDER BY created_at DESC, job_id DESC LIMIT 20`,
          )
          .all() as Array<{ job_id: string; project_id: string }>)
      : (conn
          .prepare(
            `SELECT job_id, project_id FROM jobs WHERE project_id = ? ORDER BY created_at DESC, job_id DESC LIMIT 8`,
          )
          .all(validProjectId) as Array<{ job_id: string; project_id: string }>);

    const recentJobs: JobDetailView[] = [];
    for (const row of recentJobIds) {
      const detail = this.loadJobDetail(row.project_id, row.job_id);
      if (detail) {
        recentJobs.push(
          isGlobalOverview && row.project_id !== validProjectId
            ? this.redactCrossScopeJobDetail(detail)
            : detail,
        );
      }
    }

    const pausePrefix = projectControl.dispatchPaused
      ? "【本项目已暂停新派发；已在途步骤仍可能产生消耗并继续受监管回收】"
      : "";

    const notice =
      recentJobs.length === 0
        ? `${pausePrefix}已就绪（受控模拟执行模式）：可通过 hub_plan 零消费预检后调用 hub_submit 在预算内自主执行模拟任务，并通过 hub_control 暂停、恢复或取消；真实外部提交次数为 0。`
        : waitingHandoffCount > 0
          ? `${pausePrefix}当前项目有 ${waitingHandoffCount} 项任务正在等待 AI Studio 网页人工接手并导入结果（外发上传 0、自动提交 0），另有执行中 ${activeCount} 项、已完成 ${completedCount} 项（真实外部提交次数：${externalSubmissionCount}）。`
          : blockedCount > 0
            ? `${pausePrefix}当前项目有 ${blockedCount} 项任务被预算/报价/撤权拦截，${pausedCount} 项已暂停，${completedCount} 项模拟任务已完成（真实外部提交次数：${externalSubmissionCount}）。`
            : `${pausePrefix}当前项目执行中 ${activeCount} 项（在途步骤 ${inFlightStepCount}）、已暂停 ${pausedCount} 项、已取消 ${cancelledCount} 项、已完成 ${completedCount} 项、待对账 ${reconcilingCount} 项（真实外部提交次数：${externalSubmissionCount}）。`;

    const protectionCounts = countDiagnosticsProtectionRecords(conn, validProjectId);
    const preservedArtifacts = listPreservedArtifactsForProject(conn, validProjectId).slice(0, 12);

    return {
      activeCount,
      pausedCount,
      cancelledCount,
      completedCount,
      blockedCount,
      waitingHandoffCount,
      reconcilingCount,
      inFlightStepCount,
      externalSubmissionCount,
      simulatedStepExecutionCount: Number(simStepRow.cnt),
      projectControl,
      supervision,
      notice,
      recentJobs,
      recentEvents,
      preservedArtifactsCount: protectionCounts.preservedArtifactsCount,
      preservedArtifacts,
      unreleasedResourceCount: protectionCounts.unreleasedResourceCount,
      idempotencyTombstoneCount: protectionCounts.idempotencyTombstoneCount,
      // V07 (#27)
      listState: recentJobs.length === 0 ? "empty" : "loaded",
      unfilteredTotalCount: isGlobalOverview ? allScopesCount : recentJobs.length,
      allScopesCount,
    };
  }

  private evaluateStepNeeds(
    step: PlanStepInput,
    liveQuote: StepLiveQuote,
    policy: StoredProjectPolicyState,
    options?: { manualHandoff?: boolean },
  ): QuotedStepEvaluation {
    const needs: UnitNeed[] = [];

    if (liveQuote.blockCode) {
      return {
        needs,
        quoteFailure: {
          code: liveQuote.blockCode,
          reason: liveQuote.blockReason ?? liveQuote.note,
          nextAction: liveQuote.blockNextAction ?? "请根据阻塞原因处理后重试。",
        },
        quoteNote: liveQuote.note,
      };
    }

    if (step.platform === "flow" && step.provider !== undefined && step.provider.trim().toLowerCase() !== "flow") {
      return {
        needs,
        quoteFailure: {
          code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
          reason: `步骤「${step.title}」要求切换至非 Flow 渠道（${sanitizeDisplayText(
            step.provider,
            48,
          )}），已硬性拦截（付费 API 回退 = 0）。`,
          nextAction: "仅允许锁定 Flow 会员渠道，禁止切换至 Gemini API 或第三方付费服务。",
        },
        quoteNote: liveQuote.note,
      };
    }

    if (step.platform === "colab") {
      if (step.action === "colab:inspect") {
        return { needs: [], quoteNote: liveQuote.note };
      }

      if (step.maxDurationMinutes === undefined || step.maxDurationMinutes <= 0) {
        return {
          needs: [
            {
              platform: "colab",
              unitKey: "duration_minutes",
              unitLabel: "分钟",
              scale: UNIT_SCALES.colabDurationMinutes,
              minorUnits: null,
              displayValue: "未知（COST_UNKNOWN）",
              basis: "缺少 maxDurationMinutes",
              platformVerifiedAvailableMinor: null,
            },
          ],
          quoteFailure: {
            code: HUB_ERROR_CODES.COST_UNKNOWN,
            reason: `步骤「${step.title}」缺少最长运行分钟数，无法核实 Colab 时长与 CU 上界。`,
            nextAction: "请补充包含回收余量的最长运行分钟数后重新预检。",
          },
          quoteNote: liveQuote.note,
        };
      }

      const durationMinor = toEstimateMinorCeil(
        step.maxDurationMinutes,
        UNIT_SCALES.colabDurationMinutes,
      );
      needs.push({
        platform: "colab",
        unitKey: "duration_minutes",
        unitLabel: "分钟",
        scale: UNIT_SCALES.colabDurationMinutes,
        minorUnits: durationMinor,
        displayValue: formatMinorUnits(durationMinor, UNIT_SCALES.colabDurationMinutes, "分钟"),
        basis: `ceil(${step.maxDurationMinutes} 分钟)`,
        platformVerifiedAvailableMinor: null,
      });

      const liveRateMinor =
        liveQuote.known &&
        liveQuote.colabCuPerHourMinor !== undefined &&
        liveQuote.colabCuPerHourMinor !== null &&
        liveQuote.colabCuPerHourMinor > 0
          ? Math.ceil(liveQuote.colabCuPerHourMinor)
          : null;
      const callerRateMinor =
        step.cuRateUpperBound !== undefined && step.cuRateUpperBound > 0
          ? toEstimateMinorCeil(step.cuRateUpperBound, UNIT_SCALES.colabCu)
          : null;
      const effectiveRateMinor = liveRateMinor ?? callerRateMinor;

      if (!liveQuote.known && liveRateMinor === null && callerRateMinor === null) {
        needs.push({
          platform: "colab",
          unitKey: "cu",
          unitLabel: "CU",
          scale: UNIT_SCALES.colabCu,
          minorUnits: null,
          displayValue: "未知（COST_UNKNOWN）",
          basis: "费率上界未知",
          platformVerifiedAvailableMinor: liveQuote.platformVerifiedAvailableMinor ?? null,
        });
        return {
          needs,
          quoteFailure: {
            code: HUB_ERROR_CODES.COST_UNKNOWN,
            reason: `步骤「${step.title}」派发前核价返回 Colab 费率未知（COST_UNKNOWN），已拦截。`,
            nextAction: "请先核实目标硬件的保守费率上界再提交。",
          },
          quoteNote: liveQuote.note,
        };
      }

      if (effectiveRateMinor === null) {
        needs.push({
          platform: "colab",
          unitKey: "cu",
          unitLabel: "CU",
          scale: UNIT_SCALES.colabCu,
          minorUnits: null,
          displayValue: "未知（COST_UNKNOWN）",
          basis: "费率上界未知",
          platformVerifiedAvailableMinor: liveQuote.platformVerifiedAvailableMinor ?? null,
        });
        return {
          needs,
          quoteFailure: {
            code: HUB_ERROR_CODES.COST_UNKNOWN,
            reason: `步骤「${step.title}」Colab 算力费率未知（COST_UNKNOWN），禁止派发。`,
            nextAction: "请核实硬件费率上界后重新预检。",
          },
          quoteNote: liveQuote.note,
        };
      }

      const cuMinor = Math.ceil((effectiveRateMinor * durationMinor) / 60);
      needs.push({
        platform: "colab",
        unitKey: "cu",
        unitLabel: "CU",
        scale: UNIT_SCALES.colabCu,
        minorUnits: cuMinor,
        displayValue: formatMinorUnits(cuMinor, UNIT_SCALES.colabCu, "CU"),
        basis: `ceil(${formatMinorUnits(effectiveRateMinor, UNIT_SCALES.colabCu, "CU/h")} × ${durationMinor}/60 h)`,
        platformVerifiedAvailableMinor: liveQuote.platformVerifiedAvailableMinor ?? null,
      });

      return { needs, quoteNote: liveQuote.note };
    }

    if (step.platform === "flow") {
      const count = step.count ?? 1;
      const isVideo = step.action === "flow:generate_video";
      const countUnitKey = isVideo ? "video_count" : "image_count";
      const countUnitLabel = isVideo ? "条" : "张";

      needs.push({
        platform: "flow",
        unitKey: countUnitKey,
        unitLabel: countUnitLabel,
        scale: 1,
        minorUnits: count,
        displayValue: `${count} ${countUnitLabel}`,
        basis: `${count} ${countUnitLabel}`,
        platformVerifiedAvailableMinor: null,
      });

      const effectivePool = liveQuote.creditPool ?? step.creditPool ?? policy.flow.allowedCreditPools[0];
      if (effectivePool === "ai_credits") {
        return {
          needs,
          quoteFailure: {
            code: HUB_ERROR_CODES.BUDGET_BLOCKED,
            reason: `步骤「${step.title}」派发前核查发现拟使用未授权的 AI credits 积分池，已严词拦截（禁止跨池补扣）。`,
            nextAction: "仅允许使用已授权的每日或月度 Flow 积分池。",
          },
          quoteNote: liveQuote.note,
        };
      }

      const liveCreditsPerItem =
        liveQuote.known &&
        liveQuote.flowCreditsPerItem !== undefined &&
        liveQuote.flowCreditsPerItem !== null &&
        liveQuote.flowCreditsPerItem >= 0
          ? liveQuote.flowCreditsPerItem
          : null;
      const callerCreditsPerItem =
        step.creditsPerItemUpperBound !== undefined && step.creditsPerItemUpperBound >= 0
          ? step.creditsPerItemUpperBound
          : null;

      // Always prefer liveQuote when known so price spikes (e.g. 2 -> 5) are captured immediately!
      const effectiveCreditsPerItem =
        liveCreditsPerItem !== null ? liveCreditsPerItem : liveQuote.known ? callerCreditsPerItem : null;

      // V15 (#35): Re-verify spec fingerprint, quote expiry, and live price drift for Flow video
      if (isVideo) {
        const nowMs = this.clock().getTime();
        const vidMode =
          step.videoInputMode ??
          (step.startFramePath && step.endFramePath
            ? "first_last_frame"
            : step.referenceAssetPaths && step.referenceAssetPaths.length > 0
              ? "reference_assets"
              : step.startFramePath || (step.inputs && step.inputs.length > 0)
                ? "image_to_video"
                : DEFAULT_FLOW_VIDEO_INPUT_MODE);
        const canonicalSpecKey = computeFlowVideoSpecKey({
          modelId: (step.modelId ?? DEFAULT_FLOW_VIDEO_MODEL).trim().toLowerCase(),
          durationSeconds: step.durationSeconds ?? DEFAULT_FLOW_VIDEO_DURATION_SECONDS,
          resolution: (step.resolution ?? DEFAULT_FLOW_VIDEO_RESOLUTION).trim().toLowerCase(),
          aspectRatio: (step.aspectRatio ?? DEFAULT_FLOW_VIDEO_ASPECT_RATIO).trim(),
          videoInputMode: vidMode,
        });

        if (
          step.quoteSpecFingerprint &&
          step.quoteSpecFingerprint.trim() !== canonicalSpecKey
        ) {
          return {
            needs,
            quoteFailure: {
              code: HUB_ERROR_CODES.COST_UNKNOWN,
              reason: `步骤「${step.title}」报价规格指纹（${sanitizeDisplayText(
                step.quoteSpecFingerprint.trim(),
                96,
              )}）与当前提交规格（${canonicalSpecKey}）不匹配，严禁复用其他规格或图片报价，请重新按规格核价。`,
              nextAction: "请针对当前规格重新调用 hub_plan 按规格核价后再生成。",
            },
            quoteNote: liveQuote.note,
          };
        }

        if (
          liveQuote.quoteSpecFingerprint &&
          liveQuote.quoteSpecFingerprint !== canonicalSpecKey
        ) {
          return {
            needs,
            quoteFailure: {
              code: HUB_ERROR_CODES.COST_UNKNOWN,
              reason: `步骤「${step.title}」实时核价回传规格（${sanitizeDisplayText(
                liveQuote.quoteSpecFingerprint,
                96,
              )}）与提交规格（${canonicalSpecKey}）不一致，已拦截，请重新核价。`,
              nextAction: "请针对当前规格重新核价后再提交。",
            },
            quoteNote: liveQuote.note,
          };
        }

        const expiryToCheck = step.quoteExpiresAt ?? liveQuote.quoteExpiresAt;
        if (expiryToCheck && expiryToCheck.trim() !== "") {
          const expMs = Date.parse(expiryToCheck.trim());
          if (!Number.isFinite(expMs) || expMs <= nowMs) {
            return {
              needs,
              quoteFailure: {
                code: HUB_ERROR_CODES.COST_UNKNOWN,
                reason: `步骤「${step.title}」视频报价已过期失效（${sanitizeDisplayText(
                  expiryToCheck.trim(),
                  40,
                )}），已停止提交并要求重新核价。`,
                nextAction: "请重新点击「按规格核价」（hub_plan）获取最新有效报价。",
              },
              quoteNote: liveQuote.note,
            };
          }
        }

        if (
          liveCreditsPerItem !== null &&
          callerCreditsPerItem !== null &&
          liveCreditsPerItem > callerCreditsPerItem
        ) {
          return {
            needs,
            quoteFailure: {
              code: HUB_ERROR_CODES.BUDGET_BLOCKED,
              reason: `步骤「${step.title}」预估与提交之间发生变价（预估 ${callerCreditsPerItem} 积分/条 -> 实时 ${liveCreditsPerItem} 积分/条），已立即停下并要求重新核价（绝不自动换渠道）。`,
              nextAction: "请核对最新规格报价并重新按规格核价（hub_plan）后再确认生成。",
            },
            quoteNote: liveQuote.note,
          };
        }
      }

      if (effectiveCreditsPerItem === null) {
        needs.push({
          platform: "flow",
          unitKey: "flow_credits",
          unitLabel: "积分",
          scale: UNIT_SCALES.flowCredits,
          minorUnits: null,
          displayValue: "未知（COST_UNKNOWN）",
          basis: "派发前核价未知",
          platformVerifiedAvailableMinor: liveQuote.platformVerifiedAvailableMinor ?? null,
        });
        return {
          needs,
          quoteFailure: {
            code: HUB_ERROR_CODES.COST_UNKNOWN,
            reason: `步骤「${step.title}」派发前实时报价未知（COST_UNKNOWN），禁止派发。`,
            nextAction: "请核实最新单次积分报价后重试。",
          },
          quoteNote: liveQuote.note,
        };
      }

      const totalCreditsMinor = toEstimateMinorCeil(
        effectiveCreditsPerItem * count,
        UNIT_SCALES.flowCredits,
      );
      needs.push({
        platform: "flow",
        unitKey: "flow_credits",
        unitLabel: "积分",
        scale: UNIT_SCALES.flowCredits,
        minorUnits: totalCreditsMinor,
        displayValue: formatMinorUnits(totalCreditsMinor, UNIT_SCALES.flowCredits, "积分"),
        basis: `ceil(${effectiveCreditsPerItem} 积分/项 × ${count} ${countUnitLabel})`,
        platformVerifiedAvailableMinor: liveQuote.platformVerifiedAvailableMinor ?? null,
      });

      return { needs, quoteNote: liveQuote.note };
    }

    // AI Studio
    const modelId = step.modelId ?? "default";
    const submissions = step.submissionCount ?? 1;
    needs.push({
      platform: "aistudio",
      unitKey: `model:${modelId}`,
      unitLabel: `次（${modelId}）`,
      scale: UNIT_SCALES.aistudioSubmissions,
      minorUnits: submissions,
      displayValue: `${submissions} 次（${modelId}）`,
      basis: `模型 ${modelId} 提交 ${submissions} 次`,
      platformVerifiedAvailableMinor: liveQuote.platformVerifiedAvailableMinor ?? null,
    });

    const billingStatus = liveQuote.billingStatus ?? step.billingStatus ?? "unknown";
    if (options?.manualHandoff) {
      // Handoff mode: NEVER auto-upload/auto-submit; preserve draft & transition to waiting_handoff after reserving model slot.
      return {
        needs,
        quoteNote:
          billingStatus === "free_playground_verified"
            ? "将进入人工网页接手（waiting_handoff）保留草稿与附件清单，外发上传 0、自动提交 0。"
            : "网页账号/计费尚未确认或存在计费风险：将安全停在人工网页接手（waiting_handoff）保留草稿，严禁自动上传或回退付费 API。",
      };
    }

    if (billingStatus === "paid_key") {
      return {
        needs,
        quoteFailure: {
          code: HUB_ERROR_CODES.BUDGET_BLOCKED,
          reason: `步骤「${step.title}」派发前检测到付费 API Key 计费风险，已就地拦截（付费 API 回退次数 = 0）。`,
          nextAction: "请切回普通 Playground 非付费会话或改为人工网页接手。",
        },
        quoteNote: liveQuote.note,
      };
    }
    if (billingStatus === "unknown") {
      return {
        needs,
        quoteFailure: {
          code: HUB_ERROR_CODES.COST_UNKNOWN,
          reason: `步骤「${step.title}」派发前无法确认普通 Playground 非付费状态（COST_UNKNOWN），已拦截。`,
          nextAction: "请核实网页账号与非付费状态后重试。",
        },
        quoteNote: liveQuote.note,
      };
    }

    return { needs, quoteNote: liveQuote.note };
  }

  private recheckAndReserveStepAtomic(params: {
    jobId: string;
    projectId: string;
    expectedAccountAlias: string;
    outputDir: string;
    step: PlanStepInput;
    plannedCosts: StepUnitCostView[];
    quoteEval: QuotedStepEvaluation;
    plannedChannelInfo?: StepExecutionChannelInfo;
    simulationOverride?: StepSimulationOverride;
    manualSingleRun?: boolean;
  }):
    | {
        allowed: true;
        attemptId: string;
        attemptNo: number;
        idempotencyToken: string;
        reservedCosts: StepUnitCostView[];
        flowCreditCap?: number;
      }
    | {
        allowed: false;
        controlInterrupted?: "paused" | "cancelled";
        code: HubErrorCode;
        reason: string;
        nextAction: string;
      } {
    const now = this.clock();
    const nowIso = now.toISOString();

    const latestQuotedViews: StepUnitCostView[] = params.quoteEval.needs.map((n) => ({
      platform: n.platform,
      unitKey: n.unitKey,
      unitLabel: n.unitLabel,
      scale: n.scale,
      minorUnits: n.minorUnits,
      displayValue: n.displayValue,
      basis: n.basis,
    }));

    return this.db.runInTransaction((conn) => {
      // 0. Atomic TOCTOU guard: recheck cancel / pause / project pause / hostExiting inside BEGIN IMMEDIATE before reserving!
      const jobCtrl = conn
        .prepare(
          `SELECT pause_requested_at, pause_source, pause_reason, cancel_requested_at, cancel_reason
           FROM jobs WHERE job_id = ?`,
        )
        .get(params.jobId) as
        | {
            pause_requested_at: string | null;
            pause_source: "job" | "project" | "host_exiting" | null;
            pause_reason: string | null;
            cancel_requested_at: string | null;
            cancel_reason: string | null;
          }
        | undefined;
      const projCtrl = conn
        .prepare("SELECT dispatch_paused, pause_reason FROM project_dispatch_controls WHERE project_id = ?")
        .get(params.projectId) as { dispatch_paused: number; pause_reason: string | null } | undefined;

      if (jobCtrl?.cancel_requested_at) {
        const cancelMsg = sanitizeDisplayText(
          jobCtrl.cancel_reason ?? "任务已取消，派发前事务已阻止预留与提交。",
          220,
        );
        conn
          .prepare(
            `UPDATE job_steps
             SET status = 'cancelled', blocked_reason = ?, finished_at = ?, updated_at = ?
             WHERE job_id = ? AND step_id = ?`,
          )
          .run(cancelMsg, nowIso, nowIso, params.jobId, params.step.stepId);
        this.db.bumpStateVersionInTx();
        return {
          allowed: false,
          controlInterrupted: "cancelled" as const,
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          reason: cancelMsg,
          nextAction: "任务已取消，未预留或派发该步骤。",
        };
      }

      if (
        jobCtrl?.pause_requested_at ||
        Boolean(projCtrl?.dispatch_paused) ||
        this.supervision.isHostExiting()
      ) {
        const pauseSource = this.supervision.isHostExiting()
          ? "host_exiting"
          : jobCtrl?.pause_source ?? (projCtrl?.dispatch_paused ? "project" : "job");
        const pauseMsg = sanitizeDisplayText(
          this.supervision.isHostExiting()
            ? `宿主退出保护：${this.supervision.getHostExitReason() ?? "已停止新步骤派发"}`
            : jobCtrl?.pause_reason ?? projCtrl?.pause_reason ?? "已暂停新派发。",
          220,
        );
        conn
          .prepare(
            `UPDATE job_steps SET status = 'paused', blocked_reason = ?, updated_at = ?
             WHERE job_id = ? AND status = 'queued'`,
          )
          .run(pauseMsg, nowIso, params.jobId);
        conn
          .prepare(
            `UPDATE jobs
             SET status = 'paused',
                 pause_requested_at = COALESCE(pause_requested_at, ?),
                 pause_source = COALESCE(pause_source, ?),
                 pause_reason = COALESCE(pause_reason, ?),
                 updated_at = ?
             WHERE job_id = ?`,
          )
          .run(nowIso, pauseSource, pauseMsg, nowIso, params.jobId);
        this.control.appendJobLogInTx(conn, {
          jobId: params.jobId,
          projectId: params.projectId,
          stepId: params.step.stepId,
          level: "warn",
          category: "control",
          message: `派发前原子事务检测到暂停/停派信号，未对步骤「${params.step.title}」执行预留或派发。`,
          createdAt: nowIso,
        });
        this.db.bumpStateVersionInTx();
        return {
          allowed: false,
          controlInterrupted: "paused" as const,
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          reason: pauseMsg,
          nextAction: "解除暂停并通过完整重核后可继续执行。",
        };
      }

      const latestPolicy = this.policyEngine.getStoredPolicyState(params.projectId, now);
      const workspaceRealPath = this.db.getProjectWorkspaceRealPath(params.projectId);

      const recordBlockAndReturn = (
        code: HubErrorCode,
        reason: string,
        nextAction: string,
      ): { allowed: false; code: HubErrorCode; reason: string; nextAction: string } => {
        const safeReason = sanitizeDisplayText(reason, 260);
        const safeNext = sanitizeDisplayText(nextAction, 200);
        conn
          .prepare(
            `UPDATE job_steps
             SET status = 'blocked',
                 latest_quoted_costs_json = ?,
                 blocked_code = ?,
                 blocked_reason = ?,
                 next_action = ?,
                 finished_at = ?,
                 updated_at = ?
             WHERE job_id = ? AND step_id = ?`,
          )
          .run(
            JSON.stringify(latestQuotedViews),
            code,
            safeReason,
            safeNext,
            nowIso,
            nowIso,
            params.jobId,
            params.step.stepId,
          );

        conn
          .prepare(
            `UPDATE jobs SET effective_policy_version = ?, updated_at = ? WHERE job_id = ?`,
          )
          .run(latestPolicy.policyVersion, nowIso, params.jobId);

        this.control.appendJobLogInTx(conn, {
          jobId: params.jobId,
          projectId: params.projectId,
          stepId: params.step.stepId,
          level: "warn",
          category: "step",
          message: `派发前复核拦截 [${code}]：${safeReason}`,
          createdAt: nowIso,
        });
        this.db.appendProjectEventInTx(
          params.projectId,
          "step_blocked",
          `任务 ${params.jobId} 步骤「${params.step.title}」派发前复核拦截 [${code}]：${safeReason}`,
          nowIso,
        );
        this.db.bumpStateVersionInTx();

        return { allowed: false, code, reason: safeReason, nextAction: safeNext };
      };

      // 1. Policy revocation & account change checks
      if (latestPolicy.revokedAt !== null) {
        return recordBlockAndReturn(
          HUB_ERROR_CODES.AUTH_REQUIRED,
          `步骤「${params.step.title}」派发前复核发现当前项目授权已被撤销（策略 v${latestPolicy.policyVersion}），已就地拦截。`,
          "已保留已完成的前序步骤成果；如需恢复执行，请重新发起提案并由本人确认。",
        );
      }

      if (!latestPolicy.accountAlias || latestPolicy.accountAlias !== params.expectedAccountAlias) {
        // V15 (#35): Return explicit ACCOUNT_MISMATCH for Flow video account switches
        const mismatchCode =
          params.step.platform === "flow" && params.step.action === "flow:generate_video"
            ? HUB_ERROR_CODES.ACCOUNT_MISMATCH
            : HUB_ERROR_CODES.AUTH_REQUIRED;
        return recordBlockAndReturn(
          mismatchCode,
          `步骤「${params.step.title}」派发前复核发现绑定账号已变化（原账号「${params.expectedAccountAlias}」，当前「${latestPolicy.accountAlias ?? "未绑定"}」），已拦截。`,
          "请核对项目绑定账号并重新预检后再提交。",
        );
      }

      // V06 (#26): Trusted manualSingleRun bypasses ONLY Agent-grant allowedPlatforms/allowedActions
      // for THIS single submission — policy_policies & policyVersion are NEVER modified!
      if (!params.manualSingleRun && !latestPolicy.allowedPlatforms.includes(params.step.platform)) {
        return recordBlockAndReturn(
          HUB_ERROR_CODES.AUTH_REQUIRED,
          `步骤「${params.step.title}」所需平台 ${PLATFORM_LABELS[params.step.platform]} 已被撤销授权（策略 v${latestPolicy.policyVersion}），已拦截。`,
          "请由本人在右侧栏「预算」页确认重新启用该平台。",
        );
      }

      if (!params.manualSingleRun && !latestPolicy.allowedActions.includes(params.step.action)) {
        return recordBlockAndReturn(
          HUB_ERROR_CODES.AUTH_REQUIRED,
          `步骤「${params.step.title}」动作「${PLAN_ACTION_LABELS[params.step.action]}」已被撤销授权（策略 v${latestPolicy.policyVersion}），已拦截。`,
          "请由本人在右侧栏「预算」页确认恢复该动作授权。",
        );
      }

      // 1b. Strict pre-submit channel re-verification (anti-silent-fallback TOCTOU guard!)
      if (params.plannedChannelInfo) {
        const liveChannelInfo = this.inspectStepChannelInfo({
          projectId: params.projectId,
          step: params.step,
          policy: latestPolicy,
          simulationOverride: params.simulationOverride,
          ...(params.step.billingStatus ? { billingStatus: params.step.billingStatus } : {}),
          checkedAt: nowIso,
        });
        const channelCheck = comparePlannedAndLiveChannel(
          params.plannedChannelInfo,
          liveChannelInfo,
        );
        if (!channelCheck.ok) {
          return recordBlockAndReturn(
            channelCheck.code,
            channelCheck.reason,
            channelCheck.nextAction,
          );
        }
      }

      // 2. Output scope & attachment whitelist & script SHA-256 recheck
      const outputCheck = validatePlanOutputDir(
        params.outputDir,
        latestPolicy.outputDirScope,
        workspaceRealPath,
      );
      if (!outputCheck.valid) {
        return recordBlockAndReturn(
          HUB_ERROR_CODES.PATH_FORBIDDEN,
          `步骤「${params.step.title}」派发前复核发现输出目录越界：${outputCheck.reason ?? "超出允许范围"}`,
          `请将输出目录保持在「${latestPolicy.outputDirScope}」范围内。`,
        );
      }

      for (const rawInputPath of params.step.inputs ?? []) {
        const attCheck = resolveAndValidateAttachmentFile(rawInputPath, latestPolicy.allowedInputDirs);
        if (!attCheck.allowed) {
          return recordBlockAndReturn(
            HUB_ERROR_CODES.PATH_FORBIDDEN,
            `步骤「${params.step.title}」派发前附件复核未通过（${attCheck.label}）：${attCheck.reason}`,
            "请确认允许外发目录未被撤销，且素材为非敏感真实文件。",
          );
        }
      }

      if (params.step.platform === "colab" && params.step.action === "colab:run_script") {
        const scriptId = params.step.scriptId?.trim() ?? "";
        const approved = latestPolicy.approvedScripts.find((s) => s.scriptId === scriptId);
        if (!approved) {
          return recordBlockAndReturn(
            HUB_ERROR_CODES.AUTH_REQUIRED,
            `步骤「${params.step.title}」绑定的脚本模板已被撤销授权，派发前已拦截。`,
            "请由本人在右侧栏重新核准脚本模板。",
          );
        }
        const integrity = verifyApprovedScriptIntegrity(approved);
        if (integrity.status !== "verified") {
          return recordBlockAndReturn(
            HUB_ERROR_CODES.SCRIPT_CHANGED,
            `步骤「${params.step.title}」脚本「${approved.label}」派发前完整性校验失败：${integrity.statusNote}`,
            "请本人复查脚本并重新核准后再执行。",
          );
        }

        const requestedConcurrency = params.step.concurrency ?? 1;
        const activeColabRows = conn
          .prepare(
            `SELECT js.step_spec_json
             FROM job_steps js
             JOIN jobs j ON j.job_id = js.job_id
             WHERE j.account_alias = ?
               AND js.platform = 'colab'
               AND js.action = 'colab:run_script'
               AND js.status IN ('reserved', 'submitting', 'running')`,
          )
          .all(latestPolicy.accountAlias) as Array<{ step_spec_json: string }>;

        const activeRuntimes = activeColabRows.reduce((sum, r) => {
          const parsed = safeJsonParse<Partial<PlanStepInput>>(r.step_spec_json, {});
          return sum + Math.max(1, parsed.concurrency ?? 1);
        }, 0);

        if (
          latestPolicy.colab.maxConcurrentRuntimes === null ||
          activeRuntimes + requestedConcurrency > latestPolicy.colab.maxConcurrentRuntimes
        ) {
          return recordBlockAndReturn(
            HUB_ERROR_CODES.BUDGET_BLOCKED,
            `步骤「${params.step.title}」需要 ${requestedConcurrency} 个 Colab 并发实例，当前同账号活动占用 ${activeRuntimes} 个，超出并发上限（${
              latestPolicy.colab.maxConcurrentRuntimes ?? "未设定"
            }）。`,
            "请等待在途 Colab 实例释放，或由本人在右侧栏核准并发上限。",
          );
        }

        const isCliMode =
          params.step.executionChannel === "colab_cli" ||
          (this.driver.resolveStepMode
            ? this.driver.resolveStepMode(params.projectId, params.step) === "real"
            : this.driver.mode === "real");
        const allowedHardware = latestPolicy.colab.allowedHardware ?? [];
        const minMargin =
          latestPolicy.colab.minReclaimMarginMinutes ?? DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES;

        if (
          isCliMode &&
          params.step.hardware &&
          (allowedHardware.length === 0 || !allowedHardware.includes(params.step.hardware))
        ) {
          return recordBlockAndReturn(
            HUB_ERROR_CODES.AUTH_REQUIRED,
            `步骤「${params.step.title}」请求的 Colab 硬件（${params.step.hardware}）未在当前项目允许硬件白名单内（当前允许：${
              allowedHardware.length > 0 ? allowedHardware.join("、") : "未授权"
            }），派发前已拦截。`,
            "请切回已授权硬件类型或由本人在右侧栏「预算」页确认核准。",
          );
        }
        if (
          params.step.reclaimMarginMinutes !== undefined &&
          params.step.reclaimMarginMinutes < minMargin
        ) {
          return recordBlockAndReturn(
            HUB_ERROR_CODES.BUDGET_BLOCKED,
            `步骤「${params.step.title}」回收余量（${params.step.reclaimMarginMinutes} 分钟）低于最低安全要求（${minMargin} 分钟），派发前已拦截。`,
            `请确保最长占用时长包含不少于 ${minMargin} 分钟的启动、下载与释放余量。`,
          );
        }
      }

      if (params.step.platform === "aistudio" && params.step.draftId && this.aiStudioStore) {
        let foundDraft = null;
        try {
          foundDraft = this.aiStudioStore.getDraft(params.projectId, params.step.draftId, {
            reopenView: false,
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : "草稿标识格式无效";
          return recordBlockAndReturn(
            HUB_ERROR_CODES.DRAFT_NOT_FOUND,
            `步骤「${params.step.title}」绑定的草稿校验失败：${msg}`,
            "请确认 draftId 格式正确且属于当前项目。",
          );
        }
        if (!foundDraft) {
          return recordBlockAndReturn(
            HUB_ERROR_CODES.DRAFT_NOT_FOUND,
            `步骤「${params.step.title}」引用的本地草稿 ${sanitizeDisplayText(
              params.step.draftId,
              48,
            )} 不存在或属于其他项目（严格项目隔离，预留 0）。`,
            "请从当前项目草稿列表中选择有效的 draftId 后重新预检并提交。",
          );
        }
      }

      if (params.step.platform === "flow") {
        const reqPool = params.step.creditPool ?? latestPolicy.flow.allowedCreditPools[0];
        if (!reqPool || reqPool === "ai_credits" || !latestPolicy.flow.allowedCreditPools.includes(reqPool)) {
          return recordBlockAndReturn(
            HUB_ERROR_CODES.BUDGET_BLOCKED,
            `步骤「${params.step.title}」所选 Flow 积分池（${
              reqPool ? FLOW_CREDIT_POOL_LABELS[reqPool] : "未授权"
            }）未在当前项目授权范围内，严禁跨未授权 AI credits 池补扣。`,
            "请在右侧栏「预算」页确认允许支用的 Flow 积分池。",
          );
        }
      }

      // 3. Check quote-level blockers (COST_UNKNOWN, paid_key, unauthorized ai_credits)
      if (params.quoteEval.quoteFailure) {
        return recordBlockAndReturn(
          params.quoteEval.quoteFailure.code,
          params.quoteEval.quoteFailure.reason,
          params.quoteEval.quoteFailure.nextAction,
        );
      }

      // 4. Atomic per-unit budget availability + price spike check (all-or-nothing across all units!)
      const currentCycleKey = computeBudgetCycleKey(
        latestPolicy.timeZone,
        latestPolicy.cycleType,
        now,
      );
      const plannedByUnit = new Map<string, number | null>(
        params.plannedCosts.map((c) => [`${c.platform}:${c.unitKey}`, c.minorUnits]),
      );
      let computedFlowCreditCap: number | undefined;

      for (const need of params.quoteEval.needs) {
        if (need.minorUnits === null) {
          return recordBlockAndReturn(
            HUB_ERROR_CODES.COST_UNKNOWN,
            `步骤「${params.step.title}」在单位 ${PLATFORM_LABELS[need.platform]} · ${need.unitLabel} 上的实时报价未知（COST_UNKNOWN），已拦截。`,
            "请核实价格上界后再重新提交。",
          );
        }

        const requiredMinor = need.minorUnits;
        const tier = this.policyEngine.resolveUnitTier(latestPolicy, need.platform, need.unitKey);
        const counters = this.readCountersInTx(conn, {
          accountAlias: latestPolicy.accountAlias,
          projectId: params.projectId,
          jobId: params.jobId,
          platform: need.platform,
          unitKey: need.unitKey,
          currentCycleKey,
        });

        const adjustedTier = {
          ...tier,
          taskLimitMinor:
            tier.taskLimitMinor !== null
              ? Math.max(0, tier.taskLimitMinor - counters.jobUsedMinor - counters.jobReservedMinor)
              : null,
        };

        const avail = computeUnitBudgetAvailability({
          tier: adjustedTier,
          accountUsedMinor: counters.accountUsedMinor,
          accountReservedMinor: counters.accountReservedMinor,
          projectUsedMinor: counters.projectUsedMinor,
          projectReservedMinor: counters.projectReservedMinor,
          platformVerifiedAvailableMinor: need.platformVerifiedAvailableMinor,
        });

        const plannedMinor = plannedByUnit.get(`${need.platform}:${need.unitKey}`) ?? null;
        const priceSpiked = plannedMinor !== null && requiredMinor > plannedMinor;

        if (!avail.configured) {
          return recordBlockAndReturn(
            HUB_ERROR_CODES.BUDGET_BLOCKED,
            `步骤「${params.step.title}」所需单位 ${PLATFORM_LABELS[need.platform]} · ${need.unitLabel} 尚未设定有效上限，已阻止派发。`,
            "请由本人在右侧栏「预算」页确认设定该单位预算上限。",
          );
        }

        if (priceSpiked && requiredMinor > avail.effectiveAllocatableMinor) {
          const shortfall = requiredMinor - avail.effectiveAllocatableMinor;
          return recordBlockAndReturn(
            HUB_ERROR_CODES.BUDGET_BLOCKED,
            `步骤「${params.step.title}」最新实时报价从 ${formatMinorUnits(
              plannedMinor,
              need.scale,
              need.unitLabel,
            )} 上涨至 ${formatMinorUnits(
              requiredMinor,
              need.scale,
              need.unitLabel,
            )}，超出原授权上界及当前可再分配余额 ${formatMinorUnits(
              avail.effectiveAllocatableMinor,
              need.scale,
              need.unitLabel,
            )}（账号已用 ${formatMinorUnits(
              counters.accountUsedMinor,
              need.scale,
              need.unitLabel,
            )}、在途预留 ${formatMinorUnits(
              counters.accountReservedMinor,
              need.scale,
              need.unitLabel,
            )}，缺口 ${formatMinorUnits(shortfall, need.scale, need.unitLabel)}），已就地拦截。`,
            "请缩小任务规模，或由本人在右侧栏「预算」页核对新报价并确认调整上限后重新预检。",
          );
        }

        if (priceSpiked) {
          return recordBlockAndReturn(
            HUB_ERROR_CODES.BUDGET_BLOCKED,
            `步骤「${params.step.title}」最新实时报价从 ${formatMinorUnits(
              plannedMinor,
              need.scale,
              need.unitLabel,
            )} 上涨至 ${formatMinorUnits(
              requiredMinor,
              need.scale,
              need.unitLabel,
            )}，超出原预检授权估算上界，派发前已就地拦截。`,
            "请确认最新报价后重新执行 hub_plan 预检，绝不按未核准的高价自动扣用。",
          );
        }

        if (requiredMinor > avail.effectiveAllocatableMinor) {
          const shortfall = requiredMinor - avail.effectiveAllocatableMinor;
          const crossDayHint =
            counters.crossDayUnsettledReservedMinor > 0
              ? `（含跨日未决预留 ${formatMinorUnits(
                  counters.crossDayUnsettledReservedMinor,
                  need.scale,
                  need.unitLabel,
                )}）`
              : "";
          return recordBlockAndReturn(
            HUB_ERROR_CODES.BUDGET_BLOCKED,
            `步骤「${params.step.title}」申请 ${PLATFORM_LABELS[need.platform]} · ${formatMinorUnits(
              requiredMinor,
              need.scale,
              need.unitLabel,
            )}，但当前可再分配余额仅为 ${formatMinorUnits(
              avail.effectiveAllocatableMinor,
              need.scale,
              need.unitLabel,
            )}（账号周期上限 ${formatMinorUnits(
              tier.accountCycleLimitMinor,
              need.scale,
              need.unitLabel,
            )}、已用 ${formatMinorUnits(
              counters.accountUsedMinor,
              need.scale,
              need.unitLabel,
            )}、在途预留 ${formatMinorUnits(
              counters.accountReservedMinor,
              need.scale,
              need.unitLabel,
            )}${crossDayHint}、缺口 ${formatMinorUnits(shortfall, need.scale, need.unitLabel)}），已阻止派发（严禁自动充值或回退付费 API）。`,
            "请等待在途预留核清/周期重置、缩小任务规模，或由本人在右侧栏「预算」页核准提额。",
          );
        }

        if (need.platform === "flow" && need.unitKey === "flow_credits") {
          computedFlowCreditCap = Math.max(
            0,
            Math.min(requiredMinor, avail.effectiveAllocatableMinor),
          );
        }
      }

      // 5. All checks passed -> Atomically create attempt & reserve ALL units in the SAME transaction!
      const stepRow = conn
        .prepare("SELECT attempt_count FROM job_steps WHERE job_id = ? AND step_id = ?")
        .get(params.jobId, params.step.stepId) as { attempt_count: number };
      const attemptNo = Number(stepRow.attempt_count) + 1;
      const attemptId = `att_${crypto.randomBytes(6).toString("hex")}`;
      const idempotencyToken = `idem_${params.jobId}_${params.step.stepId}_${attemptNo}_${crypto
        .randomBytes(4)
        .toString("hex")}`;

      conn
        .prepare(
          `INSERT INTO step_attempts (
            attempt_id, job_id, step_id, attempt_no, idempotency_token, status,
            submission_state, remote_ref, quoted_costs_json, actual_costs_json,
            error_code, error_message, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, 'reserved', 'not_submitted', NULL, ?, '[]', NULL, NULL, ?, NULL)`,
        )
        .run(
          attemptId,
          params.jobId,
          params.step.stepId,
          attemptNo,
          idempotencyToken,
          JSON.stringify(latestQuotedViews),
          nowIso,
        );

      for (const need of params.quoteEval.needs) {
        const requiredMinor = need.minorUnits!;
        const entryId = `led_${crypto.randomBytes(6).toString("hex")}`;
        const reserveIdemKey = `reserve:${attemptId}:${need.platform}:${need.unitKey}`;
        const note = `派发前原子预留 ${formatMinorUnits(
          requiredMinor,
          need.scale,
          need.unitLabel,
        )}（${need.basis}）。`;

        conn
          .prepare(
            `INSERT INTO budget_ledger_entries (
              entry_id, idempotency_key, job_id, step_id, attempt_id, project_id, account_alias,
              platform, unit_key, unit_label, scale, cycle_key, entry_type, amount_minor,
              reserved_delta_minor, used_delta_minor, basis, note, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserve', ?, ?, 0, 'upper_bound_reserve', ?, ?)`,
          )
          .run(
            entryId,
            reserveIdemKey,
            params.jobId,
            params.step.stepId,
            attemptId,
            params.projectId,
            latestPolicy.accountAlias,
            need.platform,
            need.unitKey,
            need.unitLabel,
            need.scale,
            currentCycleKey,
            requiredMinor,
            requiredMinor,
            note,
            nowIso,
          );

        this.applyBudgetCounterDeltasInTx(conn, {
          accountAlias: latestPolicy.accountAlias,
          projectId: params.projectId,
          platform: need.platform,
          unitKey: need.unitKey,
          scale: need.scale,
          cycleType: latestPolicy.cycleType,
          currentCycleKey,
          reservedDeltaMinor: requiredMinor,
          usedDeltaMinor: 0,
          nowIso,
        });
      }

      conn
        .prepare(
          `UPDATE job_steps
           SET status = 'reserved',
               attempt_count = ?,
               latest_quoted_costs_json = ?,
               started_at = COALESCE(started_at, ?),
               updated_at = ?
           WHERE job_id = ? AND step_id = ?`,
        )
        .run(
          attemptNo,
          JSON.stringify(latestQuotedViews),
          nowIso,
          nowIso,
          params.jobId,
          params.step.stepId,
        );

      conn
        .prepare(`UPDATE jobs SET effective_policy_version = ?, updated_at = ? WHERE job_id = ?`)
        .run(latestPolicy.policyVersion, nowIso, params.jobId);

      this.db.bumpStateVersionInTx();

      return {
        allowed: true,
        attemptId,
        attemptNo,
        idempotencyToken,
        reservedCosts: latestQuotedViews,
        ...(computedFlowCreditCap !== undefined ? { flowCreditCap: computedFlowCreditCap } : {}),
      };
    });
  }

  private readCountersInTx(
    conn: ReturnType<HubDatabase["getConnection"]>,
    params: {
      accountAlias: string;
      projectId: string;
      jobId: string;
      platform: PlatformId;
      unitKey: string;
      currentCycleKey: string;
    },
  ): {
    accountUsedMinor: number;
    accountReservedMinor: number;
    projectUsedMinor: number;
    projectReservedMinor: number;
    jobUsedMinor: number;
    jobReservedMinor: number;
    crossDayUnsettledReservedMinor: number;
  } {
    const acctRow = conn
      .prepare(
        `SELECT cycle_key, used_minor, reserved_minor
         FROM account_cycle_budgets
         WHERE account_alias = ? AND platform = ? AND unit_key = ?`,
      )
      .get(params.accountAlias, params.platform, params.unitKey) as
      | { cycle_key: string; used_minor: number; reserved_minor: number }
      | undefined;

    const accountUsedMinor = acctRow
      ? acctRow.cycle_key === params.currentCycleKey
        ? Number(acctRow.used_minor)
        : 0
      : 0;
    const accountReservedMinor = acctRow ? Number(acctRow.reserved_minor) : 0;
    const crossDayUnsettledReservedMinor =
      acctRow && acctRow.cycle_key !== params.currentCycleKey && accountReservedMinor > 0
        ? accountReservedMinor
        : 0;

    const projRow = conn
      .prepare(
        `SELECT used_minor, reserved_minor
         FROM project_budget_usage
         WHERE project_id = ? AND platform = ? AND unit_key = ?`,
      )
      .get(params.projectId, params.platform, params.unitKey) as
      | { used_minor: number; reserved_minor: number }
      | undefined;

    const jobLedgerRow = conn
      .prepare(
        `SELECT COALESCE(SUM(used_delta_minor), 0) AS job_used,
                COALESCE(SUM(reserved_delta_minor), 0) AS job_reserved
         FROM budget_ledger_entries
         WHERE job_id = ? AND platform = ? AND unit_key = ?`,
      )
      .get(params.jobId, params.platform, params.unitKey) as {
      job_used: number;
      job_reserved: number;
    };

    return {
      accountUsedMinor,
      accountReservedMinor,
      projectUsedMinor: projRow ? Number(projRow.used_minor) : 0,
      projectReservedMinor: projRow ? Number(projRow.reserved_minor) : 0,
      jobUsedMinor: Math.max(0, Number(jobLedgerRow.job_used)),
      jobReservedMinor: Math.max(0, Number(jobLedgerRow.job_reserved)),
      crossDayUnsettledReservedMinor,
    };
  }

  private applyBudgetCounterDeltasInTx(
    conn: ReturnType<HubDatabase["getConnection"]>,
    params: {
      accountAlias: string;
      projectId: string;
      platform: PlatformId;
      unitKey: string;
      scale: number;
      cycleType: "daily" | "monthly";
      currentCycleKey: string;
      reservedDeltaMinor: number;
      usedDeltaMinor: number;
      nowIso: string;
    },
  ): void {
    // 1. Account-level shared cycle ledger (NEVER overwrites limit_minor!)
    const existingAcct = conn
      .prepare(
        `SELECT cycle_key, limit_minor, used_minor, reserved_minor
         FROM account_cycle_budgets
         WHERE account_alias = ? AND platform = ? AND unit_key = ?`,
      )
      .get(params.accountAlias, params.platform, params.unitKey) as
      | {
          cycle_key: string;
          limit_minor: number | null;
          used_minor: number;
          reserved_minor: number;
        }
      | undefined;

    const baseAcctUsed = existingAcct
      ? existingAcct.cycle_key === params.currentCycleKey
        ? Number(existingAcct.used_minor)
        : 0
      : 0;
    const baseAcctReserved = existingAcct ? Number(existingAcct.reserved_minor) : 0;

    const nextAcctUsed = Math.max(0, baseAcctUsed + params.usedDeltaMinor);
    const nextAcctReserved = Math.max(0, baseAcctReserved + params.reservedDeltaMinor);

    if (existingAcct) {
      conn
        .prepare(
          `UPDATE account_cycle_budgets
           SET cycle_key = ?, used_minor = ?, reserved_minor = ?, updated_at = ?
           WHERE account_alias = ? AND platform = ? AND unit_key = ?`,
        )
        .run(
          params.currentCycleKey,
          nextAcctUsed,
          nextAcctReserved,
          params.nowIso,
          params.accountAlias,
          params.platform,
          params.unitKey,
        );
    } else {
      conn
        .prepare(
          `INSERT INTO account_cycle_budgets (
            account_alias, platform, unit_key, scale, cycle_type, cycle_key, limit_minor,
            used_minor, reserved_minor, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        )
        .run(
          params.accountAlias,
          params.platform,
          params.unitKey,
          params.scale,
          params.cycleType,
          params.currentCycleKey,
          nextAcctUsed,
          nextAcctReserved,
          params.nowIso,
        );
    }

    // 2. Project-level usage ledger
    const existingProj = conn
      .prepare(
        `SELECT used_minor, reserved_minor
         FROM project_budget_usage
         WHERE project_id = ? AND platform = ? AND unit_key = ?`,
      )
      .get(params.projectId, params.platform, params.unitKey) as
      | { used_minor: number; reserved_minor: number }
      | undefined;

    const nextProjUsed = Math.max(
      0,
      (existingProj ? Number(existingProj.used_minor) : 0) + params.usedDeltaMinor,
    );
    const nextProjReserved = Math.max(
      0,
      (existingProj ? Number(existingProj.reserved_minor) : 0) + params.reservedDeltaMinor,
    );

    if (existingProj) {
      conn
        .prepare(
          `UPDATE project_budget_usage
           SET cycle_key = ?, used_minor = ?, reserved_minor = ?, updated_at = ?
           WHERE project_id = ? AND platform = ? AND unit_key = ?`,
        )
        .run(
          params.currentCycleKey,
          nextProjUsed,
          nextProjReserved,
          params.nowIso,
          params.projectId,
          params.platform,
          params.unitKey,
        );
    } else {
      conn
        .prepare(
          `INSERT INTO project_budget_usage (
            project_id, platform, unit_key, scale, cycle_key, used_minor, reserved_minor, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.projectId,
          params.platform,
          params.unitKey,
          params.scale,
          params.currentCycleKey,
          nextProjUsed,
          nextProjReserved,
          params.nowIso,
        );
    }
  }

  loadJobDetail(projectId: string, jobId: string): JobDetailView | null {
    const conn = this.db.getConnection();
    const jobRow = conn
      .prepare("SELECT * FROM jobs WHERE job_id = ? AND project_id = ?")
      .get(jobId, projectId) as StoredJobRow | undefined;

    if (!jobRow) {
      return null;
    }

    const project = this.db.getProjectById(projectId);
    const stepRows = conn
      .prepare("SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_order ASC")
      .all(jobId) as unknown as StoredStepRow[];

    const attemptRows = conn
      .prepare("SELECT * FROM step_attempts WHERE job_id = ? ORDER BY step_id ASC, attempt_no ASC")
      .all(jobId) as unknown as StoredAttemptRow[];

    const attemptsByStep = new Map<string, StepAttemptView[]>();
    for (const att of attemptRows) {
      const list = attemptsByStep.get(att.step_id) ?? [];
      list.push({
        attemptId: att.attempt_id,
        attemptNo: Number(att.attempt_no),
        status: att.status,
        submissionState: att.submission_state,
        remoteRef: att.remote_ref,
        quotedCosts: safeJsonParse<StepUnitCostView[]>(att.quoted_costs_json, []),
        actualCosts: safeJsonParse<StepUnitCostView[]>(att.actual_costs_json, []),
        errorCode: att.error_code,
        errorMessage: att.error_message,
        startedAt: att.started_at,
        finishedAt: att.finished_at,
      });
      attemptsByStep.set(att.step_id, list);
    }

    const storedPlanForJob = this.policyEngine.getStoredPlan(projectId, jobRow.plan_id);
    const planStepChannels = storedPlanForJob?.preview.executionTruth?.stepChannels;

    const steps: JobStepView[] = stepRows.map((s) => {
      const colabRow =
        s.platform === "colab" && this.colabRuntimeLedger
          ? this.colabRuntimeLedger.getByJobAndStep(jobId, s.step_id)
          : null;
      const colabLongJob =
        s.platform === "colab" && this.colabRuntimeLedger
          ? this.colabRuntimeLedger.getLongJobMonitorByJobAndStep(jobId, s.step_id)
          : null;
      const executionChannelInfo = this.extractPlannedChannelFromStepSpec(
        s.step_spec_json,
        planStepChannels?.[s.step_id],
      );
      return {
        stepId: s.step_id,
        stepOrder: Number(s.step_order),
        title: s.title,
        platform: s.platform,
        action: s.action,
        actionLabel: PLAN_ACTION_LABELS[s.action],
        dependsOn: safeJsonParse<string[]>(s.depends_on_json, []),
        status: s.status,
        statusLabel: JOB_STEP_STATUS_LABELS[s.status],
        attemptCount: Number(s.attempt_count),
        plannedCosts: safeJsonParse<StepUnitCostView[]>(s.planned_costs_json, []),
        latestQuotedCosts: safeJsonParse<StepUnitCostView[]>(s.latest_quoted_costs_json, []),
        actualCosts: safeJsonParse<StepUnitCostView[]>(s.actual_costs_json, []),
        remoteRef: s.remote_ref,
        blockedCode: s.blocked_code,
        blockedReason: s.blocked_reason,
        nextAction: s.next_action,
        startedAt: s.started_at,
        finishedAt: s.finished_at,
        attempts: attemptsByStep.get(s.step_id) ?? [],
        ...(executionChannelInfo ? { executionChannelInfo } : {}),
        ...(colabRow && this.colabRuntimeLedger
          ? { colabShortJob: this.colabRuntimeLedger.toStepSummary(colabRow) }
          : {}),
        ...(colabLongJob ? { colabLongJob } : {}),
      };
    });

    const stepChannelInfosForJob = steps
      .map((s) => s.executionChannelInfo)
      .filter((c): c is StepExecutionChannelInfo => Boolean(c));
    const jobExecutionTruth =
      stepChannelInfosForJob.length > 0
        ? summarizePlanExecutionTruth(stepChannelInfosForJob)
        : storedPlanForJob?.preview.executionTruth;

    const ledgerRows = conn
      .prepare(
        `SELECT * FROM budget_ledger_entries
         WHERE job_id = ?
         ORDER BY created_at ASC, entry_id ASC`,
      )
      .all(jobId) as unknown as StoredLedgerRow[];

    const ledgerEntries: BudgetLedgerEntryView[] = ledgerRows.map((l) => ({
      entryId: l.entry_id,
      jobId: l.job_id,
      stepId: l.step_id,
      attemptId: l.attempt_id,
      accountAlias: l.account_alias,
      platform: l.platform,
      unitKey: l.unit_key,
      unitLabel: l.unit_label,
      scale: Number(l.scale),
      cycleKey: l.cycle_key,
      entryType: l.entry_type,
      amountMinor: Number(l.amount_minor),
      amountDisplay: formatMinorUnits(Number(l.amount_minor), Number(l.scale), l.unit_label),
      reservedDeltaMinor: Number(l.reserved_delta_minor),
      usedDeltaMinor: Number(l.used_delta_minor),
      basis: l.basis,
      note: l.note,
      createdAt: l.created_at,
    }));

    const artifactRows = conn
      .prepare(
        `SELECT * FROM job_artifacts
         WHERE job_id = ?
         ORDER BY created_at ASC, artifact_id ASC`,
      )
      .all(jobId) as unknown as StoredArtifactRow[];

    const logs = this.control.loadJobLogs(jobId);
    const runtimes = this.control.loadJobRuntimes(jobId).map((rt) => {
      if (rt.platform !== "colab" || !this.colabRuntimeLedger) {
        return rt;
      }
      const owned = this.colabRuntimeLedger.getByRuntimeId(rt.runtimeId);
      if (!owned) {
        return rt;
      }
      return {
        ...rt,
        endpoint: owned.endpoint,
        releaseEvidence: this.colabRuntimeLedger.getReleaseEvidence(owned),
      };
    });
    const inFlightStepIds = steps
      .filter((s) => s.status === "running" || s.status === "submitting")
      .map((s) => s.stepId);
    const pauseRequested = Boolean(jobRow.pause_requested_at);
    const cancelRequested = Boolean(jobRow.cancel_requested_at);
    const inFlightWarning = buildJobInFlightWarning({
      pauseRequested,
      cancelRequested,
      inFlightStepIds,
      runtimes,
    });

    // V07 (#27): Aggregate origin meta, platforms, per-unit usage summary, ongoing charge warning & clear nextAction
    const originMeta = getJobOriginMeta(conn, jobRow.job_id);
    const triggerSource: JobTriggerSource = originMeta?.triggerSource ?? "agent";
    const scopeMode: HubScopeMode =
      originMeta?.scopeMode ?? resolveProjectScopeMode(project, jobRow.project_id);
    const platforms = Array.from(new Set(steps.map((s) => s.platform))) as PlatformId[];

    const usageMap = new Map<
      string,
      {
        platform: PlatformId;
        unitKey: string;
        unitLabel: string;
        scale: number;
        reservedMinor: number;
        releasedMinor: number;
        settledMinor: number;
        outstandingMinor: number;
        basis: string;
      }
    >();
    for (const entry of ledgerEntries) {
      const key = `${entry.platform}:${entry.unitKey}`;
      const existing = usageMap.get(key) ?? {
        platform: entry.platform,
        unitKey: entry.unitKey,
        unitLabel: entry.unitLabel,
        scale: entry.scale,
        reservedMinor: 0,
        releasedMinor: 0,
        settledMinor: 0,
        outstandingMinor: 0,
        basis: entry.basis,
      };
      if (entry.entryType === "reserve") {
        existing.reservedMinor += entry.amountMinor;
      } else if (entry.entryType === "release") {
        existing.releasedMinor += entry.amountMinor;
      } else if (entry.entryType === "settle") {
        existing.settledMinor += entry.amountMinor;
      }
      existing.outstandingMinor += entry.reservedDeltaMinor;
      existing.basis = entry.basis;
      usageMap.set(key, existing);
    }
    const usageSummary: JobUsageSummaryItem[] = [...usageMap.values()].map((u) => {
      const clampedOut = Math.max(0, u.outstandingMinor);
      return {
        platform: u.platform,
        unitKey: u.unitKey,
        unitLabel: u.unitLabel,
        reservedMinor: u.reservedMinor,
        releasedMinor: u.releasedMinor,
        settledMinor: u.settledMinor,
        outstandingMinor: clampedOut,
        reservedDisplay: formatMinorUnits(u.reservedMinor, u.scale, u.unitLabel),
        releasedDisplay: formatMinorUnits(u.releasedMinor, u.scale, u.unitLabel),
        settledDisplay: formatMinorUnits(u.settledMinor, u.scale, u.unitLabel),
        outstandingDisplay: formatMinorUnits(clampedOut, u.scale, u.unitLabel),
        scale: u.scale,
        basis: u.basis,
      };
    });
    const ongoingChargeWarning = buildOngoingChargeWarning({
      status: jobRow.status,
      pauseRequested,
      cancelRequested,
      inFlightWarning,
      runtimes,
      usageSummary,
    });
    const preservedArtifactsCount = artifactRows.length;
    const defaultNextAction =
      jobRow.status === "paused"
        ? "已暂停后续新派发；确认无阻塞后可恢复任务，或取消任务并核对在途资源。"
        : jobRow.status === "cancelled"
          ? preservedArtifactsCount > 0
            ? `任务已取消，已保留 ${preservedArtifactsCount} 项完成产物；如需重新执行请发起新任务。`
            : "任务已取消，已阻止后续步骤派发。"
          : jobRow.status === "reconciling"
            ? "存在待核对/待释放项；请先核对原远端任务或官方管理页，切勿重复提交。"
            : jobRow.status === "waiting_handoff"
              ? "等待网页接手完成并校验导入结果；下游步骤已安全排队。"
              : jobRow.status === "completed"
                ? preservedArtifactsCount > 0
                  ? `任务已完成，可查看或保存 ${preservedArtifactsCount} 项产物。`
                  : "任务已完成。"
                : jobRow.status === "running" || jobRow.status === "queued"
                  ? "任务受监管运行中；关闭侧栏不会取消任务，可随时暂停后续派发或取消。"
                  : null;

    const enriched = enrichJobDetailWithHandoffs(
      this.reconciler.enrichJobDetailView({
        jobId: jobRow.job_id,
        projectId: jobRow.project_id,
        projectAlias: project?.alias ?? "未知项目",
        planId: jobRow.plan_id,
        requestKey: jobRow.request_key,
        accountAlias: jobRow.account_alias,
        submittedPolicyVersion: Number(jobRow.submitted_policy_version),
        effectivePolicyVersion: Number(jobRow.effective_policy_version),
        controlVersion: Number(jobRow.control_version ?? 1),
        goal: jobRow.goal,
        outputDir: jobRow.output_dir,
        status: jobRow.status,
        statusLabel: JOB_STATUS_LABELS[jobRow.status],
        pauseRequested,
        pauseSource: jobRow.pause_source ?? null,
        pauseReason: jobRow.pause_reason ?? null,
        cancelRequested,
        cancelReason: jobRow.cancel_reason ?? null,
        unattendedLongTask: Boolean(jobRow.unattended_long_task),
        inFlightStepCount: inFlightStepIds.length,
        inFlightWarning,
        blockedCode: jobRow.blocked_code,
        blockedReason: jobRow.blocked_reason,
        blockedStepId: jobRow.blocked_step_id,
        nextAction: jobRow.next_action ?? defaultNextAction,
        totalSteps: Number(jobRow.total_steps),
        completedSteps: Number(jobRow.completed_steps),
        blockedSteps: Number(jobRow.blocked_steps),
        failedSteps: Number(jobRow.failed_steps),
        safetyAudit: {
          executionMode: jobRow.execution_mode,
          externalRealCalls: Number(jobRow.external_real_calls),
          paidApiFallbacks: Number(jobRow.paid_api_fallbacks),
          autoTopups: Number(jobRow.auto_topups),
          unauthorizedPoolCharges: Number(jobRow.unauthorized_pool_charges),
        },
        ...(Boolean(
          safeJsonParse<Record<string, unknown>>(jobRow.simulation_options_json ?? "", {})
            ._manualSingleRun === true,
        )
          ? { manualSingleRun: true }
          : {}),
        createdAt: jobRow.created_at,
        startedAt: jobRow.started_at,
        finishedAt: jobRow.finished_at,
        updatedAt: jobRow.updated_at,
        steps,
        logs,
        runtimes,
        ledgerEntries,
        artifacts: artifactRows.map(mapArtifactRow),
      }),
      this.aiStudioStore,
    );

    const flowImageItems = this.flowImageLedger.listByJob(jobRow.job_id, enriched.steps);
    const flowVideoItems = this.flowVideoLedger.listByJob(jobRow.job_id, enriched.steps);
    // V17 (#37): Compute unified Flow recovery summary identically for Agent & Task Center UI
    const liveProjCtrl = this.control.getProjectControl(projectId);
    const flowRecoverySummary = buildFlowRecoverySummaryFromDb({
      db: this.db,
      projectId,
      jobId: jobRow.job_id,
      steps: enriched.steps,
      flowImageItems,
      flowVideoItems,
      jobPaused: pauseRequested,
      projectPaused: liveProjCtrl.dispatchPaused,
      cancelRequested: Boolean(jobRow.cancel_requested_at),
      hostExiting: this.supervision.isHostExiting(),
    });
    const workflowContext = loadWorkflowStageContextView({
      conn,
      jobId: jobRow.job_id,
      colabRuntimeLedger: this.colabRuntimeLedger,
    });
    const deliveryManifest = loadPersistedDeliveryManifest(this.db, projectId, jobRow.job_id);

    if (flowImageItems.length === 0 && flowVideoItems.length === 0) {
      return this.submissionGuard.enrichJobDetailWithSubmissionGuard({
        ...enriched,
        ...(jobExecutionTruth ? { executionTruth: jobExecutionTruth } : {}),
        ...(workflowContext ? { workflowContext } : {}),
        ...(deliveryManifest ? { deliveryManifest } : {}),
        // V07 (#27)
        triggerSource,
        triggerSourceLabel: JOB_TRIGGER_SOURCE_LABELS[triggerSource],
        scopeMode,
        scopeModeLabel: HUB_SCOPE_MODE_LABELS[scopeMode],
        platforms,
        usageSummary,
        ongoingChargeWarning,
        preservedArtifactsCount,
      });
    }

    const flowImgByStep = new Map(flowImageItems.map((item) => [item.stepId, item]));
    const flowVidByStep = new Map(flowVideoItems.map((item) => [item.stepId, item]));
    const artifactsWithMeta = enriched.artifacts.map((art) => {
      if (art.platform !== "flow") {
        return art;
      }
      if (art.kind === "image") {
        const flowItem = flowImgByStep.get(art.stepId);
        if (!flowItem) {
          return art;
        }
        return {
          ...art,
          width: flowItem.width,
          height: flowItem.height,
          duplicateDetected: flowItem.duplicateDetected,
        };
      }
      if (art.kind === "video") {
        const vItem = flowVidByStep.get(art.stepId);
        if (!vItem) {
          return art;
        }
        return {
          ...art,
          containerFormat: vItem.containerFormat,
          durationSeconds: vItem.durationSeconds,
          resolution: vItem.resolution,
        };
      }
      return art;
    });

    return this.submissionGuard.enrichJobDetailWithSubmissionGuard({
      ...enriched,
      artifacts: artifactsWithMeta,
      ...(jobExecutionTruth ? { executionTruth: jobExecutionTruth } : {}),
      ...(flowImageItems.length > 0 ? { flowImageItems } : {}),
      ...(flowVideoItems.length > 0 ? { flowVideoItems } : {}),
      // V17 (#37)
      ...(flowRecoverySummary ? { flowRecoverySummary } : {}),
      ...(workflowContext ? { workflowContext } : {}),
      ...(deliveryManifest ? { deliveryManifest } : {}),
      // V07 (#27)
      triggerSource,
      triggerSourceLabel: JOB_TRIGGER_SOURCE_LABELS[triggerSource],
      scopeMode,
      scopeModeLabel: HUB_SCOPE_MODE_LABELS[scopeMode],
      platforms,
      usageSummary,
      ongoingChargeWarning,
      preservedArtifactsCount,
    });
  }

  /**
   * Automatically propagates validated AI Studio automated Playground analysis results
   * (4 variations + basePrompt) into downstream queued Flow image steps so a single
   * zero-handoff `hub_submit` seamlessly advances through all three platforms.
   */
  propagateAiStudioAutoAnalysisIfApplicable(params: {
    projectId: string;
    jobId: string;
    stepId: string;
    artifactRelativePath: string;
    validatedResult: AiStudioValidatedAnalysisResult;
    nowIso: string;
  }): void {
    this.db.runInTransaction((tx) => {
      const propagated = propagateAiStudioAnalysisToFlowStepsInTx(tx, {
        projectId: params.projectId,
        jobId: params.jobId,
        sourceStepId: params.stepId,
        analysisArtifactRelativePath: params.artifactRelativePath,
        validatedResult: params.validatedResult,
        executionOrigin: "automated",
        nowIso: params.nowIso,
      });
      if (propagated.injectedStepIds.length > 0) {
        this.control.appendJobLogInTx(tx, {
          jobId: params.jobId,
          projectId: params.projectId,
          stepId: params.stepId,
          level: "info",
          category: "step",
          message: `【自动跨平台传播】已将 AI Studio 自动分析提取的 ${params.validatedResult.variations.length} 条构图差异与统一提示词无缝注入下游 Flow 生图步骤（${propagated.injectedStepIds.join(
            "、",
          )}），零人工接手、零逐步审批自动推进。`,
          createdAt: params.nowIso,
        });
      }
      this.db.bumpStateVersionInTx();
    });
  }

  /**
   * Automatically generates and atomically persists `AIHub/outputs/<jobId>/delivery-manifest.json`
   * when a three-platform / multi-stage workflow reaches a terminal state (`completed`, `blocked`,
   * `failed`, `cancelled`) or `RELEASE_PENDING` checkpoint.
   */
  refreshWorkflowDeliveryManifestIfApplicable(projectId: string, jobId: string): void {
    const conn = this.db.getConnection();
    const jobRow = conn
      .prepare("SELECT status, blocked_code FROM jobs WHERE job_id = ? AND project_id = ?")
      .get(jobId, projectId) as
      | { status: JobStatus; blocked_code: HubErrorCode | null }
      | undefined;
    if (!jobRow) {
      return;
    }

    const isTerminal =
      jobRow.status === "completed" ||
      jobRow.status === "blocked" ||
      jobRow.status === "failed" ||
      jobRow.status === "cancelled";
    const isReleasePendingCheckpoint =
      jobRow.status === "reconciling" && jobRow.blocked_code === HUB_ERROR_CODES.RELEASE_PENDING;

    if (!isTerminal && !isReleasePendingCheckpoint) {
      return;
    }

    const stageCtx = loadWorkflowStageContextView({
      conn,
      jobId,
      colabRuntimeLedger: this.colabRuntimeLedger,
    });
    if (!stageCtx) {
      return;
    }

    const detail = this.loadJobDetail(projectId, jobId);
    if (!detail) {
      return;
    }
    generateAndPersistDeliveryManifest({
      db: this.db,
      job: detail,
      colabRuntimeLedger: this.colabRuntimeLedger,
      nowIso: this.clock().toISOString(),
    });
  }

  private async startOrResumeDownstreamLoop(
    jobId: string,
    dispatchMode: DispatchMode,
  ): Promise<void> {
    let loopPromise = this.activeJobLoops.get(jobId);
    if (!loopPromise) {
      loopPromise = this.resumeDownstreamSteps(jobId).finally(() => {
        if (this.activeJobLoops.get(jobId) === loopPromise) {
          this.activeJobLoops.delete(jobId);
        }
      });
      this.activeJobLoops.set(jobId, loopPromise);
    }

    if (dispatchMode === "sync") {
      await loopPromise;
    } else {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /**
   * Transitions a reserved AI Studio analysis step into `waiting_handoff`, preserving its
   * local draft, pre-checked attachment manifest, and bound `handoffRef` with ZERO external upload,
   * ZERO auto web submission, and ZERO paid API fallback.
   */
  private transitionStepToWaitingHandoff(params: {
    projectId: string;
    jobId: string;
    stepId: string;
    attemptId: string;
    expectedAccountAlias: string;
    spec: PlanStepInput;
    fallbackOverride?: {
      permitId?: string | null;
      code?: HubErrorCode;
      reason: string;
      riskBlockSummaries?: string[];
    };
  }): AiStudioHandoffStepView {
    if (!this.aiStudioStore) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "当前 WorkerEngine 未注入 AiStudioStore，无法持久化网页接手步骤。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请通过标准 HubService 启动或向 WorkerEngine 传入 aiStudioStore 实例。",
      });
    }

    const nowIso = this.clock().toISOString();
    const handoff = prepareWorkflowStepHandoff({
      store: this.aiStudioStore,
      projectId: params.projectId,
      jobId: params.jobId,
      stepId: params.stepId,
      attemptId: params.attemptId,
      expectedAccountAlias: params.expectedAccountAlias,
      step: params.spec,
      nowIso,
      ...(params.fallbackOverride ? { fallbackOverride: params.fallbackOverride } : {}),
    });

    const nextAction = sanitizeDisplayText(
      `请核对期望账号「${handoff.expectedAccountAlias}」与模型「${handoff.targetModel}」，复制提示词打开纯净入口 ${handoff.purePlaygroundUrl} 完成后导入结果（接手凭据：${handoff.handoffRef}）；也可随时取消。`,
      200,
    );

    this.db.runInTransaction((tx) => {
      tx.prepare(
        `UPDATE step_attempts
         SET status = 'waiting_handoff',
             submission_state = 'not_submitted',
             remote_ref = ?,
             error_code = NULL,
             error_message = NULL
         WHERE attempt_id = ?`,
      ).run(handoff.handoffRef, params.attemptId);

      tx.prepare(
        `UPDATE job_steps
         SET status = 'waiting_handoff',
             remote_ref = ?,
             blocked_code = NULL,
             blocked_reason = ?,
             next_action = ?,
             started_at = COALESCE(started_at, ?),
             updated_at = ?
         WHERE job_id = ? AND step_id = ?`,
      ).run(
        handoff.handoffRef,
        sanitizeDisplayText(handoff.handoffReason, 240),
        nextAction,
        nowIso,
        nowIso,
        params.jobId,
        params.stepId,
      );

      this.control.appendJobLogInTx(tx, {
        jobId: params.jobId,
        projectId: params.projectId,
        stepId: params.stepId,
        level: "info",
        category: "handoff",
        message: `步骤「${params.spec.title}」已转为「等待网页接手」（凭据 ${handoff.handoffRef} · 期望账号 ${handoff.expectedAccountAlias} · 模型 ${handoff.targetModel} · 附件 ${handoff.attachments.length} 个 · 外发上传 0 · 自动提交 0 · 付费 API 回退 0）。`,
        createdAt: nowIso,
      });

      this.db.appendProjectEventInTx(
        params.projectId,
        "step_waiting_handoff",
        `任务 ${params.jobId} 步骤「${params.spec.title}」进入等待人工网页接手（${handoff.handoffRef} · 草稿 ${handoff.draftId} · 外发上传 0）。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();
    });

    return handoff;
  }

  /**
   * Imports a manually produced AI Studio Playground structured analysis result for a specific
   * waiting-handoff workflow step:
   *  - Strict 4-layer validation (attribution, JSON structure, required fields & exact variation count,
   *    pure-data anti-privilege-escalation & prompt-injection defense — ZERO policy/budget mutation!)
   *  - Atomic CAS & idempotency guard: duplicate imports do NOT re-increment local_counter,
   *    do NOT create duplicate artifacts, and NEVER trigger downstream steps a second time!
   *  - Explicitly tags step attempt, artifact, ledger & logs as `manual_handoff` + `local_counter`.
   */
  async importAiStudioHandoffResult(
    input: ImportAiStudioHandoffInput,
  ): Promise<ImportAiStudioHandoffOutcome> {
    if (!this.aiStudioStore) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "当前 WorkerEngine 未注入 AiStudioStore，无法导入网页接手结果。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请通过标准 HubService 启动或传入 aiStudioStore 实例。",
      });
    }

    const projectId = validateProjectId(input.projectId);
    const project = this.db.getProjectById(projectId);
    if (!project) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "指定的项目不存在或尚未登记。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先选择有效项目后再导入结果。",
      });
    }

    const now = this.clock();
    const nowIso = now.toISOString();
    const policyVersionBefore = this.policyEngine.getStoredPolicyState(projectId, now).policyVersion;

    // Resolve target handoff first to check job/step status & submissionCount in main SQLite DB
    const targetHandoff = resolveAndVerifyHandoffTarget({
      store: this.aiStudioStore,
      projectId,
      handoffRef: input.handoffRef,
      jobId: input.jobId,
      stepId: input.stepId,
    });

    const conn = this.db.getConnection();
    const jobRow = conn
      .prepare("SELECT * FROM jobs WHERE job_id = ? AND project_id = ?")
      .get(targetHandoff.jobId, projectId) as StoredJobRow | undefined;
    const stepRow = conn
      .prepare("SELECT * FROM job_steps WHERE job_id = ? AND step_id = ?")
      .get(targetHandoff.jobId, targetHandoff.stepId) as StoredStepRow | undefined;

    if (!jobRow || !stepRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
        message: `待接手凭据 ${targetHandoff.handoffRef} 关联的任务或步骤在当前项目中不存在，已拒绝导入。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对当前项目任务列表后再导入。",
      });
    }

    if (jobRow.status === "cancelled" || stepRow.status === "cancelled") {
      this.aiStudioStore.markHandoffCancelled(
        projectId,
        targetHandoff.jobId,
        targetHandoff.stepId,
        "任务已取消",
        nowIso,
      );
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `任务 ${targetHandoff.jobId} 已取消，禁止再导入网页分析结果或推进下游步骤。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "如需重新分析，请重新规划并提交任务。",
      });
    }

    const stepSpec = safeJsonParse<PlanStepInput>(stepRow.step_spec_json, {
      stepId: stepRow.step_id,
      title: stepRow.title,
      platform: "aistudio",
      action: "aistudio:analyze",
    });
    const submissionCount = Math.max(1, stepSpec.submissionCount ?? 1);

    let claimed;
    try {
      claimed = validateAndClaimHandoffImport({
        store: this.aiStudioStore,
        projectId,
        handoffRef: targetHandoff.handoffRef,
        jobId: targetHandoff.jobId,
        stepId: targetHandoff.stepId,
        rawResultText: input.rawResultText,
        importedResult: input.importedResult,
        submissionCount,
        now,
      });
    } catch (error) {
      // Log validation/attribution failure on the job timeline while strictly preserving waiting_handoff!
      const errMsg = error instanceof Error ? error.message : String(error);
      this.db.runInTransaction((tx) => {
        this.control.appendJobLogInTx(tx, {
          jobId: targetHandoff.jobId,
          projectId,
          stepId: targetHandoff.stepId,
          level: "warn",
          category: "handoff",
          message: `网页结果导入未通过校验（保持等待接手，下游未触发）：${sanitizeDisplayText(errMsg, 220)}`,
          createdAt: nowIso,
        });
        this.db.bumpStateVersionInTx();
      });
      throw error;
    }

    // Strict idempotency protection for duplicate import submissions (double click / repeated tool call)
    if (claimed.alreadyImported) {
      const currentJob = this.loadJobDetail(projectId, targetHandoff.jobId)!;
      const existingArtifact =
        currentJob.artifacts.find((a) => a.artifactId === claimed.artifactId) ??
        currentJob.artifacts.find((a) => a.stepId === targetHandoff.stepId) ??
        null;
      const policyVersionAfter = this.policyEngine.getStoredPolicyState(projectId, this.clock()).policyVersion;

      return {
        idempotent: true,
        downstreamTriggered: false,
        handoff: claimed.handoff,
        validatedResult: claimed.validatedResult,
        artifact: existingArtifact,
        localCounter: claimed.localCounter,
        policyVersionBefore,
        policyVersionAfter,
        job: currentJob,
        message: `步骤 ${targetHandoff.stepId}（凭据 ${targetHandoff.handoffRef}）已完成人工导入，本次重复导入已幂等保护：本机计数未重复累加（保持 ${claimed.localCounter.count} 次）、产物未重复生成、下游依赖步骤严格仅触发一次。`,
      };
    }

    // Winning first import: materialize pure-data analysis artifact atomically via .part -> verify -> rename
    const normalizedOutDir = jobRow.output_dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
    const relativePath = `${normalizedOutDir}/${targetHandoff.jobId}/${targetHandoff.stepId}/analysis-handoff-result.json`;
    const artifactPayloadObj = {
      schemaVersion: 1,
      pureDataOnly: true,
      executionOrigin: "manual_handoff",
      countSource: "local_counter",
      projectId,
      jobId: targetHandoff.jobId,
      stepId: targetHandoff.stepId,
      handoffRef: targetHandoff.handoffRef,
      draftId: targetHandoff.draftId,
      expectedAccountAlias: targetHandoff.expectedAccountAlias,
      targetModel: targetHandoff.targetModel,
      importedAt: nowIso,
      localCounterDateKey: claimed.localCounter.dateKey,
      localCounterValueAfterImport: claimed.localCounter.count,
      result: claimed.validatedResult,
    };
    const artifactBytes = Buffer.from(JSON.stringify(artifactPayloadObj, null, 2) + "\n", "utf-8");
    const artifactSha256 = crypto.createHash("sha256").update(artifactBytes).digest("hex");

    const mat = materializeArtifactAtomically({
      db: this.db,
      projectId,
      relativePath,
      contentBytes: artifactBytes,
      expectedSizeBytes: artifactBytes.byteLength,
      expectedSha256: artifactSha256,
    });

    if (!mat.ok) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: `人工导入结果原子落盘失败：${mat.errorMessage ?? "磁盘写入异常"}`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请检查项目输出目录写入权限后重试。",
      });
    }

    const verificationNote = sanitizeDisplayText(
      `人工网页接手导入（manual_handoff）· 归属/格式/必填项/精确 ${
        claimed.validatedResult.variations.length
      } 条构图校验通过 · 计数来源：本机计数（local_counter）${
        claimed.validatedResult.rejectedPrivilegePatterns.length > 0
          ? ` · 已过滤 ${claimed.validatedResult.rejectedPrivilegePatterns.length} 项网页越权指令`
          : ""
      }`,
      200,
    );

    // Persist artifact row with exact claimed.artifactId
    this.db.runInTransaction((tx) => {
      tx.prepare(
        `INSERT INTO job_artifacts (
          artifact_id, job_id, step_id, project_id, platform, kind, title,
          relative_path, mime_type, size_bytes, sha256, verification_status,
          verification_note, remote_ref, is_simulated, created_at
        ) VALUES (?, ?, ?, ?, 'aistudio', 'analysis_report', ?, ?, 'application/json', ?, ?, 'verified', ?, ?, 0, ?)`,
      ).run(
        claimed.artifactId,
        targetHandoff.jobId,
        targetHandoff.stepId,
        projectId,
        sanitizeDisplayText(
          `AI Studio 人工网页导入分析结果（${targetHandoff.targetModel} · ${claimed.validatedResult.variations.length} 条构图）`,
          120,
        ),
        sanitizeDisplayText(relativePath, 240),
        artifactBytes.byteLength,
        artifactSha256,
        verificationNote,
        targetHandoff.handoffRef,
        nowIso,
      );
      this.db.bumpStateVersionInTx();
    });

    // Settle the reserved AI Studio model submission strictly ONCE with `local_counter` source!
    this.settleAttemptOnce({
      attemptId: targetHandoff.attemptId,
      actualCosts: [
        {
          platform: "aistudio",
          unitKey: `model:${targetHandoff.targetModel}`,
          actualMinor: submissionCount,
          basis: "manual_handoff_local_counter",
        },
      ],
      remoteRef: targetHandoff.handoffRef,
      settlementSource: "local_counter",
      markStepStatus: "completed",
      markAttemptStatus: "succeeded",
      errorCode: null,
      errorMessage: null,
      nextAction: null,
      skipArtifactInsert: true,
      summary: `任务 ${targetHandoff.jobId} 步骤「${stepRow.title}」已完成人工网页接手导入（manual_handoff · 计数来源：本机计数 local_counter，${targetHandoff.targetModel} 今日第 ${claimed.localCounter.count} 次）。`,
    });

    this.db.runInTransaction((tx) => {
      const propagated = propagateAiStudioAnalysisToFlowStepsInTx(tx, {
        projectId,
        jobId: targetHandoff.jobId,
        sourceStepId: targetHandoff.stepId,
        analysisArtifactRelativePath: relativePath,
        validatedResult: claimed.validatedResult,
        nowIso,
      });
      this.control.appendJobLogInTx(tx, {
        jobId: targetHandoff.jobId,
        projectId,
        stepId: targetHandoff.stepId,
        level: "info",
        category: "handoff",
        message: `【人工网页接手导入】${claimed.resultSummary}${
          propagated.injectedStepIds.length > 0
            ? ` · 已将 ${claimed.validatedResult.variations.length} 条构图差异与角色特征注入下游 Flow 步骤（${propagated.injectedStepIds.join("、")}）`
            : ""
        } · 计数来源：本机计数（${targetHandoff.targetModel} 今日第 ${claimed.localCounter.count} 次，与平台余额严格区分） · 策略版本保持 v${policyVersionBefore} 零变更。`,
        createdAt: nowIso,
      });
      this.refreshJobSummaryInTx(tx, targetHandoff.jobId, nowIso);
      this.db.bumpStateVersionInTx();
    });

    // Trigger downstream waiting steps EXACTLY ONCE (respecting T07 pause/cancel/host-exiting guards!)
    const liveGuardBeforeDownstream = this.readJobLiveControlFlags(projectId, targetHandoff.jobId);
    let downstreamTriggered = false;
    if (
      input.continueDownstream !== false &&
      !this.supervision.isHostExiting() &&
      !liveGuardBeforeDownstream.projectPaused &&
      !liveGuardBeforeDownstream.pauseRequested &&
      !liveGuardBeforeDownstream.cancelRequested
    ) {
      const queuedDownstream = conn
        .prepare(
          `SELECT COUNT(*) AS cnt FROM job_steps
           WHERE job_id = ? AND status IN ('queued', 'skipped_upstream')`,
        )
        .get(targetHandoff.jobId) as { cnt: number };
      if (Number(queuedDownstream.cnt) > 0) {
        downstreamTriggered = true;
      }
      await this.startOrResumeDownstreamLoop(targetHandoff.jobId, input.dispatchMode ?? "sync");
    } else {
      this.refreshWorkflowDeliveryManifestIfApplicable(projectId, targetHandoff.jobId);
    }

    const policyVersionAfter = this.policyEngine.getStoredPolicyState(projectId, this.clock()).policyVersion;
    const updatedJob = this.loadJobDetail(projectId, targetHandoff.jobId)!;
    const createdArtifact =
      updatedJob.artifacts.find((a) => a.artifactId === claimed.artifactId) ?? null;

    const message = downstreamTriggered
      ? `已通过四重校验并导入人工网页分析结果（manual_handoff · 本机计数 local_counter=${claimed.localCounter.count} 次 · 策略 v${policyVersionAfter} 零变更），已恰好触发一次下游依赖步骤（任务最新状态：${updatedJob.statusLabel}，进度 ${updatedJob.completedSteps}/${updatedJob.totalSteps}）。`
      : `已通过四重校验并导入人工网页分析结果（manual_handoff · 本机计数 local_counter=${claimed.localCounter.count} 次 · 策略 v${policyVersionAfter} 零变更，任务最新状态：${updatedJob.statusLabel}）。`;

    return {
      idempotent: false,
      downstreamTriggered,
      handoff: claimed.handoff,
      validatedResult: claimed.validatedResult,
      artifact: createdArtifact,
      localCounter: claimed.localCounter,
      policyVersionBefore,
      policyVersionAfter,
      job: updatedJob,
      message,
    };
  }

  /**
   * Cancels a waiting-handoff workflow job through the unified JobControlController path,
   * safely releasing the unsubmitted reservation and blocking all downstream steps.
   */
  async cancelAiStudioHandoff(params: {
    projectId: string;
    handoffRef?: string;
    jobId?: string;
    stepId?: string;
    reason?: string;
    actor?: HubControlActor;
  }): Promise<{
    handoff: AiStudioHandoffStepView;
    controlResult: SharedHubControlResult;
  }> {
    if (!this.aiStudioStore) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "当前 WorkerEngine 未注入 AiStudioStore，无法取消待接手任务。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请通过标准 HubService 启动。",
      });
    }

    const projectId = validateProjectId(params.projectId);
    const target = resolveAndVerifyHandoffTarget({
      store: this.aiStudioStore,
      projectId,
      handoffRef: params.handoffRef,
      jobId: params.jobId,
      stepId: params.stepId,
    });

    const jobDetail = this.loadJobDetail(projectId, target.jobId);
    if (!jobDetail) {
      throw new HubError({
        code: HUB_ERROR_CODES.JOB_NOT_FOUND,
        message: `未找到待接手凭据 ${target.handoffRef} 对应的任务 ${target.jobId}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请刷新任务列表。",
      });
    }

    const controlResult = await this.handleControl(
      {
        action: "cancel_job",
        projectId,
        jobId: target.jobId,
        expectedVersion: jobDetail.controlVersion,
        reason: params.reason ?? "用户取消了等待网页接手的 AI Studio 任务，安全释放未提交预留并阻止下游步骤。",
      },
      params.actor ?? "agent",
    );

    const refreshedHandoff =
      this.aiStudioStore.getHandoffByRef(projectId, target.handoffRef) ?? target;
    return { handoff: refreshedHandoff, controlResult };
  }

  // ============================================================================
  // T14: Controlled One-Time Step Permit Protocol for Verified Playground Auto-Analysis
  // ============================================================================

  issueAiStudioAutoPermit(params: {
    projectId: string;
    jobId?: string;
    stepId?: string;
    handoffRef?: string;
  }): {
    permit: AiStudioStepPermitView;
    permitNonce: string;
    antiDuplicateLockKey: string;
    handoff: AiStudioHandoffStepView | null;
    job: JobDetailView;
    message: string;
  } {
    if (!this.aiStudioStore) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "当前 WorkerEngine 未注入 AiStudioStore，无法签发一次性步骤许可。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请通过标准 HubService 启动。",
      });
    }

    const projectId = validateProjectId(params.projectId);
    const now = this.clock();
    const nowIso = now.toISOString();

    let jobId = params.jobId?.trim();
    let stepId = params.stepId?.trim();
    let handoff: AiStudioHandoffStepView | null = null;

    if (params.handoffRef) {
      handoff = resolveAndVerifyHandoffTarget({
        store: this.aiStudioStore,
        projectId,
        handoffRef: params.handoffRef,
        jobId,
        stepId,
      });
      jobId = handoff.jobId;
      stepId = handoff.stepId;
    } else if (jobId && stepId) {
      handoff = this.aiStudioStore.getHandoffByJobStep(projectId, jobId, stepId);
    }

    if (!jobId || !stepId) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "签发一次性步骤许可必须提供 handoffRef，或同时提供 jobId 与 stepId。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先通过 hub_jobs 或 hub_handoff(list_handoffs) 获取目标步骤标识。",
      });
    }

    const conn = this.db.getConnection();
    const jobRow = conn
      .prepare("SELECT * FROM jobs WHERE job_id = ? AND project_id = ?")
      .get(jobId, projectId) as StoredJobRow | undefined;
    const stepRow = conn
      .prepare("SELECT * FROM job_steps WHERE job_id = ? AND step_id = ?")
      .get(jobId, stepId) as StoredStepRow | undefined;

    if (!jobRow || !stepRow || stepRow.platform !== "aistudio") {
      throw new HubError({
        code: HUB_ERROR_CODES.JOB_NOT_FOUND,
        message: `当前项目中未找到对应的 AI Studio 分析步骤（${sanitizeDisplayText(jobId, 48)} / ${sanitizeDisplayText(stepId, 48)}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对当前项目与任务步骤编号。",
      });
    }

    if (
      jobRow.status === "cancelled" ||
      stepRow.status === "cancelled" ||
      stepRow.status === "completed"
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `步骤 ${stepId} 当前状态为「${JOB_STEP_STATUS_LABELS[stepRow.status]}」，不能签发自动运行许可。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对任务状态后再试。",
      });
    }

    const latestAttempt = conn
      .prepare(
        `SELECT * FROM step_attempts
         WHERE job_id = ? AND step_id = ?
         ORDER BY attempt_no DESC
         LIMIT 1`,
      )
      .get(jobId, stepId) as StoredAttemptRow | undefined;

    if (!latestAttempt) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `步骤 ${stepId} 尚未建立原子预算预留尝试，严禁绕过预算预留直接签发许可。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先通过 hub_plan 与 hub_submit 创建已预留步骤。",
      });
    }

    const stepSpec = safeJsonParse<PlanStepInput>(stepRow.step_spec_json, {
      stepId: stepRow.step_id,
      title: stepRow.title,
      platform: "aistudio",
      action: "aistudio:analyze",
    });
    const draftId = handoff?.draftId ?? stepSpec.draftId ?? `draft_step_${stepId}`;
    const targetModel = handoff?.targetModel ?? stepSpec.modelId ?? "gemini-2.5-pro";

    const issued = issueOneTimeStepPermit({
      store: this.aiStudioStore,
      policyEngine: this.policyEngine,
      projectId,
      jobId,
      stepId,
      attemptId: latestAttempt.attempt_id,
      draftId,
      targetModel,
      attachmentPaths: stepSpec.inputs,
      preInspectedAttachments: handoff?.attachments,
      maxSubmissions: 1,
      now,
    });

    this.db.runInTransaction((tx) => {
      this.control.appendJobLogInTx(tx, {
        jobId: jobId!,
        projectId,
        stepId: stepId!,
        level: "info",
        category: "handoff",
        message: `已签发一次性步骤许可 ${issued.permit.permitId}（绑定账号 ${issued.permit.expectedAccountAlias} · 模型 ${issued.permit.targetModel} · 附件 ${issued.permit.boundAttachments.length} 项 · 次数配额 ${issued.permit.maxSubmissions} · 策略 v${issued.permit.policyVersion}）。`,
        createdAt: nowIso,
      });
      this.db.bumpStateVersionInTx();
    });

    const job = this.loadJobDetail(projectId, jobId)!;
    return {
      permit: issued.permit,
      permitNonce: issued.permitNonce,
      antiDuplicateLockKey: issued.antiDuplicateLockKey,
      handoff,
      job,
      message: `已为任务 ${jobId} / 步骤 ${stepId} 签发绑定四要素的一次性步骤许可 ${issued.permit.permitId}（账号 ${issued.permit.expectedAccountAlias} · 模型 ${issued.permit.targetModel} · 附件 ${issued.permit.boundAttachments.length} 项 · 次数配额 1）。请在上传前（pre_upload）和提交前（pre_submit）完成双阶段实时页面复查。`,
    };
  }

  verifyAiStudioAutoPermitGate(params: {
    projectId: string;
    permitId: string;
    permitNonce: string;
    stage: StepPermitGateStage;
    observation: PlaygroundDomObservation;
    autoRunEnabled?: boolean;
  }): {
    gate: StepPermitGateResult;
    handoff: AiStudioHandoffStepView | null;
    job: JobDetailView | null;
    message: string;
  } {
    if (!this.aiStudioStore) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "当前 WorkerEngine 未注入 AiStudioStore。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请通过标准 HubService 启动。",
      });
    }

    const projectId = validateProjectId(params.projectId);
    const now = this.clock();
    const nowIso = now.toISOString();

    const ownership = this.aiStudioStore.checkStepPermitOwnership(params.permitId);
    if (!ownership.exists) {
      throw new HubError({
        code: HUB_ERROR_CODES.PERMIT_INVALID,
        message: `未找到一次性步骤许可 ${sanitizeDisplayText(params.permitId, 48)}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对 permitId。",
      });
    }
    if (ownership.projectId !== projectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
        message: `一次性步骤许可 ${sanitizeDisplayText(params.permitId, 48)} 不属于当前项目，已拒绝访问。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请切换到对应项目后再试。",
      });
    }

    const conn = this.db.getConnection();
    const stepRow = conn
      .prepare("SELECT * FROM job_steps WHERE job_id = ? AND step_id = ?")
      .get(ownership.jobId!, ownership.stepId!) as StoredStepRow | undefined;
    const stepSpec = stepRow
      ? safeJsonParse<PlanStepInput>(stepRow.step_spec_json, {
          stepId: stepRow.step_id,
          title: stepRow.title,
          platform: "aistudio",
          action: "aistudio:analyze",
        })
      : null;

    const gate = verifyStepPermitGate({
      store: this.aiStudioStore,
      policyEngine: this.policyEngine,
      projectId,
      permitId: params.permitId,
      permitNonce: params.permitNonce,
      stage: params.stage,
      observation: params.observation,
      attachmentPaths: stepSpec?.inputs,
      autoRunEnabled: params.autoRunEnabled ?? true,
      requestedSubmissions: stepSpec?.submissionCount ?? 1,
      now,
    });

    let handoff = this.aiStudioStore.getHandoffByJobStep(
      projectId,
      ownership.jobId!,
      ownership.stepId!,
    );

    if (!gate.passed) {
      // Lossless downgrade to T13 manual waiting_handoff (0 submits, 0 paid API fallbacks!)
      const rawPermit = this.aiStudioStore.getStoredStepPermitRaw(projectId, params.permitId);
      if (stepRow && stepSpec && rawPermit) {
        handoff = this.transitionStepToWaitingHandoff({
          projectId,
          jobId: ownership.jobId!,
          stepId: ownership.stepId!,
          attemptId: rawPermit.attempt_id,
          expectedAccountAlias: rawPermit.expected_account_alias,
          spec: stepSpec,
          fallbackOverride: {
            permitId: params.permitId,
            code: gate.code,
            reason: gate.reason,
            riskBlockSummaries: gate.riskBlockSummaries,
          },
        });
        this.db.runInTransaction((tx) => {
          this.refreshJobSummaryInTx(tx, ownership.jobId!, nowIso);
          this.db.bumpStateVersionInTx();
        });
      }
      const job = this.loadJobDetail(projectId, ownership.jobId!);
      return {
        gate,
        handoff,
        job,
        message: `双阶段复查（${params.stage}）已拦截 [${gate.code}]：${gate.reason}（自动提交 0 次、付费 API 回退 0 次，已作废一次性许可并无损保持/降级为人工网页接手）。`,
      };
    }

    this.db.runInTransaction((tx) => {
      this.control.appendJobLogInTx(tx, {
        jobId: ownership.jobId!,
        projectId,
        stepId: ownership.stepId!,
        level: "info",
        category: "handoff",
        message: `一次性许可 ${params.permitId} 通过 ${params.stage} 复查（账号 ${gate.observedAccountAlias} · 模型 ${gate.observedModel} · 计费 free_tier_verified）。`,
        createdAt: nowIso,
      });
      this.db.bumpStateVersionInTx();
    });

    const job = this.loadJobDetail(projectId, ownership.jobId!);
    return {
      gate,
      handoff,
      job,
      message: `一次性许可 ${params.permitId} 已通过 ${params.stage} 阶段实时复查（账号 ${gate.observedAccountAlias} · 模型 ${gate.observedModel} · 非付费状态已核实）。`,
    };
  }

  markAiStudioAutoPermitSubmitting(params: {
    projectId: string;
    permitId: string;
    permitNonce: string;
    antiDuplicateLockKey?: string;
    remoteSessionRef?: string;
  }): {
    permit: AiStudioStepPermitView;
    job: JobDetailView;
    message: string;
  } {
    if (!this.aiStudioStore) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "当前 WorkerEngine 未注入 AiStudioStore。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请通过标准 HubService 启动。",
      });
    }

    const projectId = validateProjectId(params.projectId);
    const now = this.clock();
    const nowIso = now.toISOString();

    const locked = this.aiStudioStore.lockPermitForSubmissionAtomic({
      projectId,
      permitId: params.permitId,
      permitNonce: params.permitNonce,
      antiDuplicateLockKey: params.antiDuplicateLockKey,
      remoteSessionRef: params.remoteSessionRef ?? null,
      nowIso,
    });

    // Atomically mark attempt & step as `submitting` + `submission_state = 'unknown'` and persist reconcile_attempt_records!
    // If process crashes or disconnects after this instant, startup reconcile MUST move to `reconciling` and NEVER resubmit!
    const policyForCycle = this.policyEngine.getStoredPolicyState(projectId, now);
    const reserveCycleKey = computeBudgetCycleKey(
      policyForCycle.timeZone,
      policyForCycle.cycleType,
      now,
    );
    const remoteRef = locked.remoteSessionRef ?? locked.permitId;

    this.db.runInTransaction((tx) => {
      const attemptRow = tx
        .prepare("SELECT * FROM step_attempts WHERE attempt_id = ?")
        .get(locked.attemptId) as StoredAttemptRow | undefined;
      const stepRow = tx
        .prepare("SELECT * FROM job_steps WHERE job_id = ? AND step_id = ?")
        .get(locked.jobId, locked.stepId) as StoredStepRow | undefined;

      tx.prepare(
        `UPDATE step_attempts
         SET status = 'submitting',
             submission_state = 'unknown',
             remote_ref = COALESCE(?, remote_ref)
         WHERE attempt_id = ?`,
      ).run(remoteRef, locked.attemptId);

      tx.prepare(
        `UPDATE job_steps
         SET status = 'submitting',
             remote_ref = COALESCE(?, remote_ref),
             blocked_code = NULL,
             blocked_reason = NULL,
             next_action = NULL,
             started_at = COALESCE(started_at, ?),
             updated_at = ?
         WHERE job_id = ? AND step_id = ?`,
      ).run(remoteRef, nowIso, nowIso, locked.jobId, locked.stepId);

      tx.prepare(
        `UPDATE jobs SET status = 'running', finished_at = NULL, updated_at = ? WHERE job_id = ?`,
      ).run(nowIso, locked.jobId);

      if (attemptRow && stepRow) {
        const spec = safeJsonParse<PlanStepInput>(stepRow.step_spec_json, {
          stepId: stepRow.step_id,
          title: stepRow.title,
          platform: "aistudio",
          action: "aistudio:analyze",
        });
        recordPreSendAttemptInTx(tx, {
          attemptId: locked.attemptId,
          jobId: locked.jobId,
          stepId: locked.stepId,
          projectId,
          accountAlias: locked.expectedAccountAlias,
          platform: "aistudio",
          idempotencyToken: attemptRow.idempotency_token,
          requestFingerprint: computeAttemptRequestFingerprint({
            projectId,
            jobId: locked.jobId,
            stepId: locked.stepId,
            attemptId: locked.attemptId,
            idempotencyToken: attemptRow.idempotency_token,
            accountAlias: locked.expectedAccountAlias,
            step: spec,
          }),
          expectedRemoteRef: remoteRef,
          submittedAt: nowIso,
          reserveCycleKey,
        });
      }

      this.control.appendJobLogInTx(tx, {
        jobId: locked.jobId,
        projectId,
        stepId: locked.stepId,
        level: "info",
        category: "step",
        message: `一次性许可 ${locked.permitId} 已消费单次配额并锁定提交（防重复锁已生效；若此后失联将立即转入 reconciling，严禁重复提交）。`,
        createdAt: nowIso,
      });
      this.db.bumpStateVersionInTx();
    });

    const job = this.loadJobDetail(projectId, locked.jobId)!;
    return {
      permit: locked,
      job,
      message: `一次性步骤许可 ${locked.permitId} 已原子锁定并消费单次配额（1/1），进入提交执行；若提交后失联请切勿重复提交，立即调用 report_auto_disconnect 或核对原页面历史。`,
    };
  }

  reportAiStudioAutoDisconnect(params: {
    projectId: string;
    permitId: string;
    reason?: string;
    remoteSessionRef?: string;
  }): {
    permit: AiStudioStepPermitView;
    job: JobDetailView;
    message: string;
  } {
    if (!this.aiStudioStore) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "当前 WorkerEngine 未注入 AiStudioStore。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请通过标准 HubService 启动。",
      });
    }

    const projectId = validateProjectId(params.projectId);
    const nowIso = this.clock().toISOString();
    const detailReason = sanitizeDisplayText(
      params.reason ??
        "点击提交运行后发生网页断线、超时或回读中断。请求可能已在 Playground 提交，严禁盲目重复提交以免重复扣减每日限额！",
      240,
    );

    const permit = this.aiStudioStore.markPermitReconcilingAtomic({
      projectId,
      permitId: params.permitId,
      code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      reason: detailReason,
      remoteSessionRef: params.remoteSessionRef ?? null,
      nowIso,
    });

    // Ensure any stale T13 waiting_handoff row for this step is NOT left active as waiting_handoff (MUST NOT let user blindly re-submit!)
    this.aiStudioStore.markHandoffCancelled(
      projectId,
      permit.jobId,
      permit.stepId,
      "步骤已进入自动提交后待对账（reconciling），已关闭待接手草稿防盲目重交。",
      nowIso,
    );

    const nextAction = `请求可能已在 Playground 提交，请先在原页面核对生成历史（${PURE_PLAYGROUND_URL}）或回读原结果后调用 hub_handoff(reconcile_auto_result) 完成核清，切勿盲目重复提交！`;

    this.db.runInTransaction((tx) => {
      tx.prepare(
        `UPDATE step_attempts
         SET status = 'unknown_submission',
             submission_state = 'unknown',
             remote_ref = COALESCE(?, remote_ref),
             error_code = ?,
             error_message = ?,
             finished_at = ?
         WHERE attempt_id = ?`,
      ).run(
        permit.remoteSessionRef ?? permit.permitId,
        HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        detailReason,
        nowIso,
        permit.attemptId,
      );

      tx.prepare(
        `UPDATE job_steps
         SET status = 'reconciling',
             remote_ref = COALESCE(?, remote_ref),
             blocked_code = ?,
             blocked_reason = ?,
             next_action = ?,
             updated_at = ?
         WHERE job_id = ? AND step_id = ?`,
      ).run(
        permit.remoteSessionRef ?? permit.permitId,
        HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        detailReason,
        sanitizeDisplayText(nextAction, 200),
        nowIso,
        permit.jobId,
        permit.stepId,
      );

      // Keep downstream steps strictly queued!
      tx.prepare(
        `UPDATE job_steps
         SET status = 'queued',
             blocked_code = ?,
             blocked_reason = ?,
             next_action = ?,
             updated_at = ?
         WHERE job_id = ? AND step_id != ? AND status = 'queued'`,
      ).run(
        HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        `前序 AI Studio 步骤 ${permit.stepId} 已提交失联待对账，核清前严禁派发下游步骤。`,
        "请先从原 Playground 页面核对并回读原结果完成对账。",
        nowIso,
        permit.jobId,
        permit.stepId,
      );

      updateReconcileAttemptStateInTx(tx, {
        attemptId: permit.attemptId,
        settlementSource: "unknown",
        reconcileOutcome: "still_unknown",
        reconcileNote: detailReason,
        expectedRemoteRef: permit.remoteSessionRef ?? permit.permitId,
        nowIso,
      });

      this.control.appendJobLogInTx(tx, {
        jobId: permit.jobId,
        projectId,
        stepId: permit.stepId,
        level: "warn",
        category: "step",
        message: `【防重复提交保护】步骤进入待对账（reconciling / SUBMISSION_UNKNOWN）：${detailReason}`,
        createdAt: nowIso,
      });

      this.db.appendProjectEventInTx(
        projectId,
        "aistudio_auto_reconciling",
        `任务 ${permit.jobId} AI Studio 步骤 ${permit.stepId} 提交后失联转入待对账（保留预留、阻止下游、禁止盲目重交）。`,
        nowIso,
      );
      this.refreshJobSummaryInTx(tx, permit.jobId, nowIso);
      this.db.bumpStateVersionInTx();
    });

    const job = this.loadJobDetail(projectId, permit.jobId)!;
    return {
      permit,
      job,
      message: `步骤 ${permit.stepId} 已转入「待对账（reconciling / SUBMISSION_UNKNOWN）」：保留本次预留、阻止下游步骤；请求可能已在 Playground 提交，请先在原页面核对生成历史或回读原结果，切勿盲目重复提交！`,
    };
  }

  /**
   * Completes an automated Playground readback (`complete_auto_readback`) OR reconciles a
   * disconnected submission from the original Playground session (`reconcile_auto_result`).
   * Runs ironclad 4-layer pure-data validation, atomic artifact write, single settlement,
   * single local_counter increment, explicit `automated` + `playground_auto_verified`/`reconciled`
   * tagging, and strictly-once downstream trigger (respecting T07 pause/cancel guards).
   */
  async completeAiStudioAutoReadback(params: {
    projectId: string;
    permitId: string;
    rawResultText?: string;
    importedResult?: Record<string, unknown>;
    remoteSessionRef?: string;
    completedAt?: string;
    mode: "complete_auto_readback" | "reconcile_auto_result";
    continueDownstream?: boolean;
  }): Promise<{
    idempotent: boolean;
    downstreamTriggered: boolean;
    permit: AiStudioStepPermitView;
    validatedResult: AiStudioValidatedAnalysisResult;
    artifact: JobArtifactView | null;
    localCounter: AiStudioLocalModelCounter;
    policyVersionBefore: number;
    policyVersionAfter: number;
    job: JobDetailView;
    message: string;
  }> {
    if (!this.aiStudioStore) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "当前 WorkerEngine 未注入 AiStudioStore。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请通过标准 HubService 启动。",
      });
    }

    const projectId = validateProjectId(params.projectId);
    const now = this.clock();
    const nowIso = now.toISOString();
    const policyVersionBefore = this.policyEngine.getStoredPolicyState(projectId, now).policyVersion;

    const ownership = this.aiStudioStore.checkStepPermitOwnership(params.permitId);
    if (!ownership.exists) {
      throw new HubError({
        code: HUB_ERROR_CODES.PERMIT_INVALID,
        message: `未找到一次性步骤许可 ${sanitizeDisplayText(params.permitId, 48)}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请核对 permitId。",
      });
    }
    if (ownership.projectId !== projectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
        message: `一次性步骤许可 ${sanitizeDisplayText(params.permitId, 48)} 不属于当前项目（严禁跨项目回读）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请切换到对应项目后再试。",
      });
    }

    const permitBefore = this.aiStudioStore.getStepPermitById(projectId, params.permitId)!;
    const conn = this.db.getConnection();
    const jobRow = conn
      .prepare("SELECT * FROM jobs WHERE job_id = ? AND project_id = ?")
      .get(permitBefore.jobId, projectId) as StoredJobRow | undefined;
    const stepRow = conn
      .prepare("SELECT * FROM job_steps WHERE job_id = ? AND step_id = ?")
      .get(permitBefore.jobId, permitBefore.stepId) as StoredStepRow | undefined;

    if (!jobRow || !stepRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.JOB_NOT_FOUND,
        message: `许可 ${permitBefore.permitId} 关联的任务或步骤不存在。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请刷新任务列表。",
      });
    }

    // Strict idempotency guard for already-completed auto permit!
    if (permitBefore.status === "completed_verified") {
      const currentJob = this.loadJobDetail(projectId, permitBefore.jobId)!;
      const existingArt =
        currentJob.artifacts.find((a) => a.artifactId === permitBefore.resultArtifactId) ??
        currentJob.artifacts.find((a) => a.stepId === permitBefore.stepId) ??
        null;
      const dateKey = permitBefore.localCounterDateKey ?? getLocalDateKey(now);
      const localCounter = this.aiStudioStore.getLocalCounter(
        projectId,
        permitBefore.targetModel,
        dateKey,
      );
      const policyVersionAfter = this.policyEngine.getStoredPolicyState(projectId, this.clock()).policyVersion;

      return {
        idempotent: true,
        downstreamTriggered: false,
        permit: permitBefore,
        validatedResult: {
          schemaVersion: 1,
          pureDataOnly: true,
          characterFeatures: {
            summary: permitBefore.resultSummary ?? "已完成自动网页分析",
            outfit: permitBefore.resultSummary ?? "已完成自动网页分析",
            palette: [],
          },
          basePrompt: "已完成",
          variations: [],
          sanitizedWarnings: [],
          rejectedPrivilegePatterns: [],
          resultSha256: permitBefore.resultSha256 ?? "",
        },
        artifact: existingArt,
        localCounter,
        policyVersionBefore,
        policyVersionAfter,
        job: currentJob,
        message: `一次性许可 ${permitBefore.permitId} 已完成自动回读结算，本次重复调用已幂等保护：本机计数保持 ${localCounter.count} 次、下游步骤未重复触发。`,
      };
    }

    if (permitBefore.status !== "submitting" && permitBefore.status !== "reconciling") {
      throw new HubError({
        code: HUB_ERROR_CODES.PERMIT_INVALID,
        message: `许可 ${permitBefore.permitId} 当前状态为「${permitBefore.statusLabel}」，无法提交自动回读（必须先通过双阶段复查并锁定提交）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先完成双阶段复查与提交锁，或改用人工接手导入。",
      });
    }

    const stepSpec = safeJsonParse<PlanStepInput>(stepRow.step_spec_json, {
      stepId: stepRow.step_id,
      title: stepRow.title,
      platform: "aistudio",
      action: "aistudio:analyze",
    });
    const expectedVariationCount = Math.max(
      1,
      Math.min(20, Math.floor(stepSpec.expectedVariationCount ?? 4)),
    );
    const requiredFields =
      stepSpec.requiredResultFields && stepSpec.requiredResultFields.length > 0
        ? [...stepSpec.requiredResultFields]
        : ["characterFeatures", "basePrompt", "variations"];
    const submissionCount = Math.max(1, stepSpec.submissionCount ?? 1);

    // Run ironclad 4-layer pure-data validation (same engine as T13!)
    let validatedOutcome;
    try {
      validatedOutcome = validateAndSanitizeImportedAnalysis({
        expected: {
          projectId,
          jobId: permitBefore.jobId,
          stepId: permitBefore.stepId,
          handoffRef: permitBefore.permitId,
        },
        expectedVariationCount,
        requiredFields,
        rawResultText: params.rawResultText,
        importedResult: params.importedResult,
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const reason = `自动网页回读结果未通过结构校验（已阻断下游派发，切勿盲目再次提交）：${errMsg}`;
      this.aiStudioStore.markPermitReconcilingAtomic({
        projectId,
        permitId: permitBefore.permitId,
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        reason,
        remoteSessionRef: params.remoteSessionRef ?? permitBefore.remoteSessionRef,
        nowIso,
      });
      this.db.runInTransaction((tx) => {
        tx.prepare(
          `UPDATE job_steps
           SET status = 'reconciling',
               blocked_code = ?,
               blocked_reason = ?,
               next_action = ?,
               updated_at = ?
           WHERE job_id = ? AND step_id = ?`,
        ).run(
          HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          sanitizeDisplayText(reason, 240),
          "已阻断下游 Flow/Colab 步骤，请在原 Playground 会话人工核对完整结构化 JSON 后调用 reconcile_auto_result 核清。",
          nowIso,
          permitBefore.jobId,
          permitBefore.stepId,
        );
        this.control.appendJobLogInTx(tx, {
          jobId: permitBefore.jobId,
          projectId,
          stepId: permitBefore.stepId,
          level: "warn",
          category: "handoff",
          message: reason,
          createdAt: nowIso,
        });
        this.refreshJobSummaryInTx(tx, permitBefore.jobId, nowIso);
        this.db.bumpStateVersionInTx();
      });
      throw error;
    }

    const completedAt = params.completedAt?.trim() || nowIso;
    const verificationSource: Exclude<AiStudioVerificationSource, "manual_handoff"> =
      params.mode === "reconcile_auto_result" || permitBefore.status === "reconciling"
        ? "playground_auto_reconciled"
        : "playground_auto_verified";
    const remoteSessionRef =
      params.remoteSessionRef?.trim() || permitBefore.remoteSessionRef || permitBefore.permitId;
    const artifactId = `art_${crypto.randomBytes(6).toString("hex")}`;
    const dateKey = getLocalDateKey(new Date(completedAt));

    // Close any prior waiting_handoff row cleanly so enrichJobDetailWithHandoffs clearly tags this step as AUTOMATED!
    this.aiStudioStore.markHandoffCancelled(
      projectId,
      permitBefore.jobId,
      permitBefore.stepId,
      "该步骤已通过可核实的 Playground 自动回读完成。",
      nowIso,
    );
    // Remove superseded cancelled waiting_handoff row? No, keep audit intact by deleting ONLY un-imported waiting_handoff for same step?
    // Better: enrichJobDetailWithHandoffs checks if autoPermit.status === 'completed_verified' FIRST when handoff is 'cancelled'!

    const completed = this.aiStudioStore.completeAutoPermitAtomic({
      projectId,
      permitId: permitBefore.permitId,
      verificationSource,
      remoteSessionRef,
      artifactId,
      resultSha256: validatedOutcome.validated.resultSha256,
      resultSummary: validatedOutcome.summary,
      counterDelta: submissionCount,
      dateKey,
      completedAt,
      nowIso,
    });

    if (completed.alreadyCompleted) {
      const currentJob = this.loadJobDetail(projectId, permitBefore.jobId)!;
      const policyVersionAfter = this.policyEngine.getStoredPolicyState(projectId, this.clock()).policyVersion;
      return {
        idempotent: true,
        downstreamTriggered: false,
        permit: completed.permit,
        validatedResult: validatedOutcome.validated,
        artifact: currentJob.artifacts.find((a) => a.stepId === permitBefore.stepId) ?? null,
        localCounter: completed.localCounter,
        policyVersionBefore,
        policyVersionAfter,
        job: currentJob,
        message: `许可 ${permitBefore.permitId} 已完成自动结算（幂等保护，未重复累加或推进）。`,
      };
    }

    const artDraft = buildAutoAnalysisArtifactDraft({
      projectId,
      jobId: permitBefore.jobId,
      stepId: permitBefore.stepId,
      outputDir: jobRow.output_dir,
      permitId: permitBefore.permitId,
      draftId: permitBefore.draftId,
      expectedAccountAlias: permitBefore.expectedAccountAlias,
      targetModel: permitBefore.targetModel,
      remoteSessionRef,
      verificationSource,
      completedAt,
      localCounterDateKey: completed.localCounter.dateKey,
      localCounterValueAfter: completed.localCounter.count,
      validated: validatedOutcome.validated,
    });

    const mat = materializeArtifactAtomically({
      db: this.db,
      projectId,
      relativePath: artDraft.relativePath,
      contentBytes: artDraft.contentBytes!,
      expectedSizeBytes: artDraft.sizeBytes,
      expectedSha256: artDraft.sha256,
    });

    if (!mat.ok) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: `自动分析产物原子落盘失败：${mat.errorMessage ?? "磁盘写入异常"}`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请检查项目输出目录权限后重试。",
      });
    }

    this.db.runInTransaction((tx) => {
      tx.prepare(
        `INSERT INTO job_artifacts (
          artifact_id, job_id, step_id, project_id, platform, kind, title,
          relative_path, mime_type, size_bytes, sha256, verification_status,
          verification_note, remote_ref, is_simulated, created_at
        ) VALUES (?, ?, ?, ?, 'aistudio', 'analysis_report', ?, ?, 'application/json', ?, ?, 'verified', ?, ?, 0, ?)`,
      ).run(
        artifactId,
        permitBefore.jobId,
        permitBefore.stepId,
        projectId,
        artDraft.title,
        artDraft.relativePath,
        artDraft.sizeBytes,
        artDraft.sha256,
        artDraft.verificationNote,
        remoteSessionRef,
        completedAt,
      );
      this.db.bumpStateVersionInTx();
    });

    this.settleAttemptOnce({
      attemptId: permitBefore.attemptId,
      actualCosts: [
        {
          platform: "aistudio",
          unitKey: `model:${permitBefore.targetModel}`,
          actualMinor: submissionCount,
          basis: "playground_auto_local_counter",
        },
      ],
      remoteRef: remoteSessionRef,
      settlementSource: "local_counter",
      markStepStatus: "completed",
      markAttemptStatus: "succeeded",
      errorCode: null,
      errorMessage: null,
      nextAction: null,
      skipArtifactInsert: true,
      summary: `任务 ${permitBefore.jobId} 步骤「${stepRow.title}」已完成 AI Studio 自动网页分析单次结算（executionOrigin=automated · verificationSource=${verificationSource} · 本机计数 ${permitBefore.targetModel} 今日第 ${completed.localCounter.count} 次 · 完成时间 ${completedAt}）。`,
    });

    this.db.runInTransaction((tx) => {
      const propagated = propagateAiStudioAnalysisToFlowStepsInTx(tx, {
        projectId,
        jobId: permitBefore.jobId,
        sourceStepId: permitBefore.stepId,
        analysisArtifactRelativePath: artDraft.relativePath,
        validatedResult: validatedOutcome.validated,
        executionOrigin: "automated",
        nowIso,
      });
      this.control.appendJobLogInTx(tx, {
        jobId: permitBefore.jobId,
        projectId,
        stepId: permitBefore.stepId,
        level: "info",
        category: "step",
        message: `【自动网页分析完成 · ${verificationSource}】${validatedOutcome.summary}${
          propagated.injectedStepIds.length > 0
            ? ` · 已自动向 Flow 下游步骤（${propagated.injectedStepIds.join("、")}）注入结构化提示词`
            : ""
        } · 完成时间 ${completedAt} · 本机计数 ${permitBefore.targetModel} 今日第 ${completed.localCounter.count} 次 · 策略 v${policyVersionBefore} 零变更。`,
        createdAt: nowIso,
      });
      this.refreshJobSummaryInTx(tx, permitBefore.jobId, nowIso);
      this.db.bumpStateVersionInTx();
    });

    // Advance downstream waiting steps ONCE (strictly respecting T07 pause/cancel/host-exiting guards!)
    const liveGuard = this.readJobLiveControlFlags(projectId, permitBefore.jobId);
    let downstreamTriggered = false;
    if (
      params.continueDownstream !== false &&
      !this.supervision.isHostExiting() &&
      !liveGuard.projectPaused &&
      !liveGuard.pauseRequested &&
      !liveGuard.cancelRequested
    ) {
      const queuedDownstream = conn
        .prepare(
          `SELECT COUNT(*) AS cnt FROM job_steps
           WHERE job_id = ? AND status IN ('queued', 'skipped_upstream')`,
        )
        .get(permitBefore.jobId) as { cnt: number };
      if (Number(queuedDownstream.cnt) > 0) {
        downstreamTriggered = true;
      }
      await this.resumeDownstreamSteps(permitBefore.jobId);
    }

    this.refreshWorkflowDeliveryManifestIfApplicable(projectId, permitBefore.jobId);

    const policyVersionAfter = this.policyEngine.getStoredPolicyState(projectId, this.clock()).policyVersion;
    const updatedJob = this.loadJobDetail(projectId, permitBefore.jobId)!;
    const createdArtifact =
      updatedJob.artifacts.find((a) => a.artifactId === artifactId) ?? null;

    const message = downstreamTriggered
      ? `已完成自动网页分析回读四重校验与单次结算（executionOrigin=automated · verificationSource=${verificationSource} · 本机计数 ${permitBefore.targetModel} 今日第 ${completed.localCounter.count} 次 · 完成时间 ${completedAt}），已自动推进下游步骤（最新状态：${updatedJob.statusLabel}，进度 ${updatedJob.completedSteps}/${updatedJob.totalSteps}）。`
      : `已完成自动网页分析回读四重校验与单次结算（executionOrigin=automated · verificationSource=${verificationSource} · 本机计数 ${permitBefore.targetModel} 今日第 ${completed.localCounter.count} 次 · 完成时间 ${completedAt}，任务最新状态：${updatedJob.statusLabel}）。`;

    return {
      idempotent: false,
      downstreamTriggered,
      permit: completed.permit,
      validatedResult: validatedOutcome.validated,
      artifact: createdArtifact,
      localCounter: completed.localCounter,
      policyVersionBefore,
      policyVersionAfter,
      job: updatedJob,
      message,
    };
  }

  listAiStudioAutoPermits(params: {
    projectId: string;
    jobId?: string;
    permitId?: string;
  }): {
    permits: AiStudioStepPermitView[];
    events: StepPermitAuditEventView[];
  } {
    if (!this.aiStudioStore) {
      return { permits: [], events: [] };
    }
    const projectId = validateProjectId(params.projectId);
    if (params.permitId) {
      const ownership = this.aiStudioStore.checkStepPermitOwnership(params.permitId);
      if (ownership.exists && ownership.projectId !== projectId) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
          message: `一次性步骤许可 ${sanitizeDisplayText(params.permitId, 48)} 不属于当前项目。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请切换到对应项目后再查。",
        });
      }
      const permit = this.aiStudioStore.getStepPermitById(projectId, params.permitId);
      const events = permit ? this.aiStudioStore.listPermitEvents(projectId, permit.permitId) : [];
      return { permits: permit ? [permit] : [], events };
    }
    const permits = this.aiStudioStore.listStepPermits(projectId, {
      jobId: params.jobId,
      limit: 20,
    });
    return { permits, events: [] };
  }

  /**
   * Executes a single prepared step with pre-send persistence, atomic budget reservation,
   * atomic artifact materialization (`.part -> verify -> rename`), and single settlement.
   */
  private async executeSinglePreparedStep(params: {
    jobId: string;
    projectId: string;
    accountAlias: string;
    outputDir: string;
    stepId: string;
    stepOrder: number;
    spec: PlanStepInput;
    plannedCosts: StepUnitCostView[];
    stepOverride?: StepSimulationOverride;
  }): Promise<{
    stepCompleted: boolean;
    haltedStatus?: "blocked" | "reconciling" | "failed" | "waiting_handoff" | "cancelled";
    haltedCode?: HubErrorCode;
    haltedReason?: string;
    haltedNextAction?: string;
  }> {
    const autoPlaygroundCapable = Boolean(this.driver.shouldHandleAiStudioAutoStep?.(params.spec));
    const willEnterManualHandoff = shouldStepEnterManualHandoff(params.spec, params.stepOverride, {
      autoPlaygroundCapable,
    });

    // 0. HARD CROSS-STAGE GATE before quoting/reserving/provisioning ANY Colab trial step!
    let colabStageUploads: WorkflowStageUploadItem[] | undefined;
    const nowForQuote = this.clock();
    const currentPolicyForQuote = this.policyEngine.getStoredPolicyState(
      params.projectId,
      nowForQuote,
    );
    if (params.spec.platform === "colab" && params.spec.action === "colab:run_script") {
      const gateNowIso = nowForQuote.toISOString();
      const gate = evaluateAndPrepareColabUpstreamGate({
        db: this.db,
        projectId: params.projectId,
        jobId: params.jobId,
        colabStepId: params.stepId,
        colabSpec: params.spec,
        outputDir: params.outputDir,
        policy: currentPolicyForQuote,
        nowIso: gateNowIso,
      });
      if (gate.gated && !gate.passed) {
        const gateCode = gate.code ?? HUB_ERROR_CODES.BUDGET_BLOCKED;
        const gateNext =
          gate.nextAction ?? "请先完成全部 4 张合格且互不重复的 Flow 参考图核验后再启动 Colab。";
        this.db.runInTransaction((tx) => {
          tx.prepare(
            `UPDATE job_steps
             SET status = 'blocked',
                 blocked_code = ?,
                 blocked_reason = ?,
                 next_action = ?,
                 finished_at = ?,
                 updated_at = ?
             WHERE job_id = ? AND step_id = ?`,
          ).run(
            gateCode,
            sanitizeDisplayText(gate.reason, 260),
            sanitizeDisplayText(gateNext, 200),
            gateNowIso,
            gateNowIso,
            params.jobId,
            params.stepId,
          );
          this.control.appendJobLogInTx(tx, {
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: params.stepId,
            level: "warn",
            category: "step",
            message: `【4 图齐备硬门禁拦截】${gate.reason}`,
            createdAt: gateNowIso,
          });
          this.db.bumpStateVersionInTx();
        });
        return {
          stepCompleted: false,
          haltedStatus: "blocked",
          haltedCode: gateCode,
          haltedReason: gate.reason,
          haltedNextAction: gateNext,
        };
      }
      if (gate.uploads.length > 0) {
        colabStageUploads = gate.uploads;
        this.db.runInTransaction((tx) => {
          this.control.appendJobLogInTx(tx, {
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: params.stepId,
            level: "info",
            category: "step",
            message: gate.reason,
            createdAt: gateNowIso,
          });
          this.db.bumpStateVersionInTx();
        });
      }
    }

    // 1. Pre-dispatch live quote lookup (read-only, zero side effects)
    const liveQuote = await this.driver.quoteStep({
      jobId: params.jobId,
      projectId: params.projectId,
      stepId: params.stepId,
      stepOrder: params.stepOrder,
      step: params.spec,
      policyVersion: currentPolicyForQuote.policyVersion,
      accountAlias: params.accountAlias,
      simulationOverride: params.stepOverride,
    });

    const quoteEval = this.evaluateStepNeeds(params.spec, liveQuote, currentPolicyForQuote, {
      manualHandoff: willEnterManualHandoff || autoPlaygroundCapable,
    });

    // 2. Atomic pre-dispatch recheck + atomic budget reservation in a SINGLE BEGIN IMMEDIATE transaction
    const reserveDecision = this.recheckAndReserveStepAtomic({
      jobId: params.jobId,
      projectId: params.projectId,
      expectedAccountAlias: params.accountAlias,
      outputDir: params.outputDir,
      step: params.spec,
      plannedCosts: params.plannedCosts,
      quoteEval,
    });

    if (!reserveDecision.allowed) {
      return {
        stepCompleted: false,
        haltedStatus: "blocked",
        haltedCode: reserveDecision.code,
        haltedReason: reserveDecision.reason,
        haltedNextAction: reserveDecision.nextAction,
      };
    }

    if (willEnterManualHandoff) {
      const handoff = this.transitionStepToWaitingHandoff({
        projectId: params.projectId,
        jobId: params.jobId,
        stepId: params.stepId,
        attemptId: reserveDecision.attemptId,
        expectedAccountAlias: params.accountAlias,
        spec: params.spec,
      });
      return {
        stepCompleted: false,
        haltedStatus: "waiting_handoff",
        haltedReason: handoff.handoffReason,
        haltedNextAction: `请在普通 Playground 完成后导入结构化结果（接手凭据：${handoff.handoffRef}）。`,
      };
    }

    // 3. STRICT PRE-SEND PERSISTENCE before invoking driver.executeStep!
    // Persist account, stepId, idempotencyToken, requestFingerprint, expectedRemoteRef, submittedAt,
    // reserveCycleKey, and mark submission_state='unknown' so crash/kill mid-flight NEVER blindly resubmits!
    const preSendNow = this.clock();
    const runStartIso = preSendNow.toISOString();
    const policyForCycle = this.policyEngine.getStoredPolicyState(params.projectId, preSendNow);
    const reserveCycleKey = computeBudgetCycleKey(
      policyForCycle.timeZone,
      policyForCycle.cycleType,
      preSendNow,
    );
    const expectedRemoteRef = deriveExpectedRemoteRef(
      params.spec.platform,
      reserveDecision.attemptId,
    );
    const requestFingerprint = computeAttemptRequestFingerprint({
      projectId: params.projectId,
      jobId: params.jobId,
      stepId: params.stepId,
      attemptId: reserveDecision.attemptId,
      idempotencyToken: reserveDecision.idempotencyToken,
      accountAlias: params.accountAlias,
      step: params.spec,
    });

    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE job_steps
           SET status = 'submitting',
               blocked_code = NULL,
               blocked_reason = NULL,
               next_action = NULL,
               started_at = COALESCE(started_at, ?),
               updated_at = ?
           WHERE job_id = ? AND step_id = ?`,
        )
        .run(runStartIso, runStartIso, params.jobId, params.stepId);
      conn
        .prepare(
          `UPDATE step_attempts
           SET status = 'submitting',
               submission_state = 'unknown',
               remote_ref = COALESCE(remote_ref, ?)
           WHERE attempt_id = ?`,
        )
        .run(expectedRemoteRef, reserveDecision.attemptId);
      recordPreSendAttemptInTx(conn, {
        attemptId: reserveDecision.attemptId,
        jobId: params.jobId,
        stepId: params.stepId,
        projectId: params.projectId,
        accountAlias: params.accountAlias,
        platform: params.spec.platform,
        idempotencyToken: reserveDecision.idempotencyToken,
        requestFingerprint,
        expectedRemoteRef,
        submittedAt: runStartIso,
        reserveCycleKey,
      });
      this.db.bumpStateVersionInTx();
    });

    // 4. Execute step through driver with full AbortController & activeStepHandles registration!
    const stepAbortController = new AbortController();
    const abortHandle: ActiveStepAbortHandle = {
      jobId: params.jobId,
      stepId: params.stepId,
      attemptId: reserveDecision.attemptId,
      controller: stepAbortController,
    };
    this.activeStepHandles.set(params.jobId, abortHandle);

    let execOutcome;
    try {
      execOutcome = await this.driver.executeStep({
        jobId: params.jobId,
        projectId: params.projectId,
        stepId: params.stepId,
        attemptId: reserveDecision.attemptId,
        attemptNo: reserveDecision.attemptNo,
        idempotencyToken: reserveDecision.idempotencyToken,
        requestFingerprint,
        expectedRemoteRef,
        submittedAt: runStartIso,
        step: params.spec,
        accountAlias: params.accountAlias,
        outputDir: params.outputDir,
        reservedCosts: reserveDecision.reservedCosts,
        ...(reserveDecision.flowCreditCap !== undefined
          ? { flowCreditCap: reserveDecision.flowCreditCap }
          : {}),
        ...(colabStageUploads && colabStageUploads.length > 0
          ? { workflowStageUploads: colabStageUploads }
          : {}),
        simulationOverride: params.stepOverride,
        signal: stepAbortController.signal,
        onSubmitted: ({ remoteRef, runtime }) => {
          const subIso = this.clock().toISOString();
          this.db.runInTransaction((tx) => {
            tx.prepare(
              `UPDATE step_attempts
               SET status = 'running',
                   submission_state = 'submitted',
                   remote_ref = COALESCE(?, remote_ref)
               WHERE attempt_id = ?`,
            ).run(remoteRef, reserveDecision.attemptId);
            tx.prepare(
              `UPDATE job_steps
               SET status = 'running',
                   remote_ref = COALESCE(?, remote_ref),
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            ).run(remoteRef, subIso, params.jobId, params.stepId);
            if (runtime) {
              const registered = this.control.registerJobRuntimeInTx(tx, {
                jobId: params.jobId,
                projectId: params.projectId,
                stepId: params.stepId,
                attemptId: reserveDecision.attemptId,
                platform: params.spec.platform,
                info: runtime,
                nowIso: subIso,
              });
              abortHandle.runtimeId = registered.runtimeId;
            }
            transitionSubmissionLifecycleInTx(tx, {
              jobId: params.jobId,
              stepId: params.stepId,
              attemptId: reserveDecision.attemptId,
              submissionPhase: "accepted",
              ...(runtime ? { resourceState: "active" } : {}),
              remoteRef,
              evidenceSummary: runtime
                ? `恢复重试远端已接收（accepted），已启动实例 ${runtime.sessionName}（active）。`
                : `恢复重试远端已接收（accepted · 引用 ${remoteRef}）。`,
              updatedAt: subIso,
            });
            this.db.bumpStateVersionInTx();
          });
        },
      });
    } finally {
      if (this.activeStepHandles.get(params.jobId) === abortHandle) {
        this.activeStepHandles.delete(params.jobId);
      }
    }

    if (execOutcome.externalRealCallsDelta && execOutcome.externalRealCallsDelta > 0) {
      this.db.runInTransaction((tx) => {
        tx.prepare(
          `UPDATE jobs
           SET external_real_calls = external_real_calls + ?,
               execution_mode = CASE WHEN execution_mode = 'mixed' THEN 'mixed' ELSE 'real' END,
               updated_at = ?
           WHERE job_id = ?`,
        ).run(
          Math.max(1, Math.floor(execOutcome.externalRealCallsDelta!)),
          this.clock().toISOString(),
          params.jobId,
        );
        this.db.bumpStateVersionInTx();
      });
    }

    if (execOutcome.outcome === "succeeded") {
      // V10 (#30): Standalone `colab:provision_runtime` stays active until scheduledStopAt / early_stop / expiry / cancel.
      // V12 (#32): Keep reused manual runtime active when `postRunPolicy === "keep_for_user"` under original deadline.
      const keepReusedRuntime =
        Boolean(params.spec.reuseRuntimeId) &&
        params.spec.postRunPolicy === "keep_for_user" &&
        !this.supervision.isHostExiting();
      const stopSummary =
        params.spec.action === "colab:provision_runtime" || keepReusedRuntime
          ? { stoppedCount: 0, pendingReleaseIds: [] as string[] }
          : await this.control.completeScheduledRuntimeStop({
              jobId: params.jobId,
              projectId: params.projectId,
              stepId: params.stepId,
              attemptId: reserveDecision.attemptId,
              mode: this.supervision.isHostExiting() ? "host_exiting" : "scheduled",
              reason: "步骤执行完成，按计划回收自建实例并核验释放。",
              simulationOverride: params.stepOverride,
            });
      const nowIso = this.clock().toISOString();
      const artResult = this.reconciler.persistAndMaterializeStepArtifacts({
        jobId: params.jobId,
        stepId: params.stepId,
        attemptId: reserveDecision.attemptId,
        projectId: params.projectId,
        platform: params.spec.platform,
        remoteRef: execOutcome.remoteRef,
        artifacts: execOutcome.artifacts,
        writeFailureMode: execOutcome.artifactWriteFailure,
        nowIso,
      });

      if (stopSummary.pendingReleaseIds.length > 0) {
        const pendingMsg = `[RELEASE_PENDING] 步骤「${params.spec.title}」自建实例（${stopSummary.pendingReleaseIds.join(
          "、",
        )}）停机尚未经后端确认，严禁标记任务已完成或速率归零！请立即前往官方管理页核实释放。`;
        this.db.runInTransaction((tx) => {
          tx.prepare(
            `UPDATE step_attempts
             SET status = 'unknown_submission',
                 submission_state = 'unknown',
                 error_code = ?,
                 error_message = ?,
                 finished_at = ?
             WHERE attempt_id = ?`,
          ).run(
            HUB_ERROR_CODES.RELEASE_PENDING,
            sanitizeDisplayText(pendingMsg, 220),
            nowIso,
            reserveDecision.attemptId,
          );
          tx.prepare(
            `UPDATE job_steps
             SET status = 'reconciling',
                 blocked_code = ?,
                 blocked_reason = ?,
                 next_action = ?,
                 updated_at = ?
             WHERE job_id = ? AND step_id = ?`,
          ).run(
            HUB_ERROR_CODES.RELEASE_PENDING,
            sanitizeDisplayText(pendingMsg, 220),
            `请打开官方管理页（${PLATFORM_OFFICIAL_VERIFY_URLS[params.spec.platform]}）确认释放后再点击「核对原任务」。`,
            nowIso,
            params.jobId,
            params.stepId,
          );
          this.control.appendJobLogInTx(tx, {
            jobId: params.jobId,
            projectId: params.projectId,
            stepId: params.stepId,
            level: "error",
            category: "runtime",
            message: pendingMsg,
            createdAt: nowIso,
          });
          transitionSubmissionLifecycleInTx(tx, {
            jobId: params.jobId,
            stepId: params.stepId,
            attemptId: reserveDecision.attemptId,
            submissionPhase: "outcome_unknown",
            resourceState: "release_pending",
            evidenceSummary: pendingMsg,
            updatedAt: nowIso,
          });
          this.db.bumpStateVersionInTx();
        });
        return {
          stepCompleted: false,
          haltedStatus: "reconciling",
          haltedCode: HUB_ERROR_CODES.RELEASE_PENDING,
          haltedReason: pendingMsg,
          haltedNextAction: `请打开官方管理页（${PLATFORM_OFFICIAL_VERIFY_URLS[params.spec.platform]}）核实释放。`,
        };
      }

      const stepStatusAfterSettle: JobStepStatus = artResult.allVerified
        ? "completed"
        : "reconciling";
      const settleSummary = artResult.allVerified
        ? execOutcome.summary
        : `步骤「${params.spec.title}」远端已完成（${execOutcome.remoteRef}）并单次结算，但本地产物落盘/校验失败：${
            artResult.firstError ?? "请仅补下载原产物"
          }`;

      this.settleAttemptOnce({
        attemptId: reserveDecision.attemptId,
        actualCosts: execOutcome.actualCosts,
        remoteRef: execOutcome.remoteRef,
        summary: settleSummary,
        settlementSource: execOutcome.settlementSource ?? "platform_verified",
        externalBalanceNote: execOutcome.externalBalanceNote ?? null,
        markStepStatus: stepStatusAfterSettle,
        markAttemptStatus: "succeeded",
        errorCode: artResult.allVerified ? null : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        errorMessage: artResult.allVerified ? null : artResult.firstError,
        nextAction: artResult.allVerified
          ? null
          : "已保留原远端产物引用，请调用补下载（redownload_artifact）仅补取原产物，绝不重新生成。",
        skipArtifactInsert: true,
      });

      if (!artResult.allVerified) {
        this.db.runInTransaction((tx) => {
          transitionSubmissionLifecycleInTx(tx, {
            jobId: params.jobId,
            stepId: params.stepId,
            attemptId: reserveDecision.attemptId,
            submissionPhase: "pending_settlement",
            remoteRef: execOutcome.remoteRef,
            evidenceSummary: "恢复重试远端已完成并单次结算，本地文件待补取（零重新生成）。",
            updatedAt: nowIso,
          });
          this.db.bumpStateVersionInTx();
        });
        return {
          stepCompleted: false,
          haltedStatus: "reconciling",
          haltedCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          haltedReason: artResult.firstError ?? "本地产物落盘校验失败，已保留原远端引用等待补下载。",
          haltedNextAction: "请调用 hub_control(action='redownload_artifact') 或点击面板「补下载原产物」，绝不重新生成。",
        };
      }
      this.db.runInTransaction((tx) => {
        transitionSubmissionLifecycleInTx(tx, {
          jobId: params.jobId,
          stepId: params.stepId,
          attemptId: reserveDecision.attemptId,
          submissionPhase:
            execOutcome.settlementSource === "estimated" ? "pending_settlement" : "saved",
          remoteRef: execOutcome.remoteRef,
          evidenceSummary:
            execOutcome.settlementSource === "estimated"
              ? "恢复重试产物已保存，结算为估算口径（pending_settlement）。"
              : `恢复重试产物已校验保存（saved · 远端引用 ${execOutcome.remoteRef}）。`,
          updatedAt: nowIso,
        });
        this.db.bumpStateVersionInTx();
      });
      if (
        params.spec.platform === "aistudio" &&
        params.spec.action === "aistudio:analyze" &&
        execOutcome.validatedAnalysisResult
      ) {
        const analysisArtRel =
          artResult.materializedArtifacts[0]?.relativePath ??
          execOutcome.artifacts[0]?.relativePath ??
          "";
        this.propagateAiStudioAutoAnalysisIfApplicable({
          projectId: params.projectId,
          jobId: params.jobId,
          stepId: params.stepId,
          artifactRelativePath: analysisArtRel,
          validatedResult: execOutcome.validatedAnalysisResult,
          nowIso,
        });
      }
      return { stepCompleted: true };
    }

    if (execOutcome.outcome === "fallback_to_handoff") {
      const fbNowIso = this.clock().toISOString();
      this.db.runInTransaction((tx) => {
        tx.prepare(
          "UPDATE step_attempts SET submission_state = 'not_submitted' WHERE attempt_id = ?",
        ).run(reserveDecision.attemptId);
        updateReconcileAttemptStateInTx(tx, {
          attemptId: reserveDecision.attemptId,
          settlementSource: "not_settled",
          reconcileOutcome: "confirmed_not_submitted",
          reconcileNote: `提交前中止自动分析并无损降级转人工接手：${execOutcome.reason}`,
          nowIso: fbNowIso,
        });
        markWorkflowDowngradedToManagementInTx(tx, {
          jobId: params.jobId,
          projectId: params.projectId,
          reason: `[${execOutcome.code}] ${execOutcome.reason}`,
          nowIso: fbNowIso,
        });
      });
      const handoff = this.transitionStepToWaitingHandoff({
        projectId: params.projectId,
        jobId: params.jobId,
        stepId: params.stepId,
        attemptId: reserveDecision.attemptId,
        expectedAccountAlias: params.accountAlias,
        spec: params.spec,
        fallbackOverride: {
          permitId: execOutcome.permitId,
          code: execOutcome.code,
          reason: execOutcome.reason,
          riskBlockSummaries: execOutcome.riskBlockSummaries,
        },
      });
      return {
        stepCompleted: false,
        haltedStatus: "waiting_handoff",
        haltedCode: execOutcome.code,
        haltedReason: handoff.handoffReason,
        haltedNextAction: `自动运行已在提交前安全停止并转为人工接手（凭据 ${handoff.handoffRef}）。`,
      };
    }

    if (execOutcome.outcome === "failed_before_submit") {
      // Driver explicitly confirmed request NEVER left local host -> restore submission_state='not_submitted' and release!
      const nowIso = this.clock().toISOString();
      this.db.runInTransaction((conn) => {
        conn
          .prepare("UPDATE step_attempts SET submission_state = 'not_submitted' WHERE attempt_id = ?")
          .run(reserveDecision.attemptId);
        updateReconcileAttemptStateInTx(conn, {
          attemptId: reserveDecision.attemptId,
          settlementSource: "not_settled",
          reconcileOutcome: "confirmed_not_submitted",
          reconcileNote: execOutcome.reason,
          nowIso,
        });
        transitionSubmissionLifecycleInTx(conn, {
          jobId: params.jobId,
          stepId: params.stepId,
          attemptId: reserveDecision.attemptId,
          submissionPhase: "unsubmitted",
          resourceState: "none",
          evidenceSummary: `恢复重试在提交前失败（unsubmitted）：${execOutcome.reason}`,
          updatedAt: nowIso,
        });
      });

      this.releaseAttemptReservation({
        attemptId: reserveDecision.attemptId,
        reason: execOutcome.reason,
        errorCode: execOutcome.code,
        nextAction: execOutcome.nextAction,
      });
      return {
        stepCompleted: false,
        haltedStatus: "blocked",
        haltedCode: execOutcome.code,
        haltedReason: execOutcome.reason,
        haltedNextAction: execOutcome.nextAction,
      };
    }

    if (execOutcome.outcome === "unknown_submission") {
      // Submission state UNKNOWN -> KEEP reservation frozen, move to reconciling, display official verify URL!
      const nowIso = this.clock().toISOString();
      const verifyUrl = PLATFORM_OFFICIAL_VERIFY_URLS[params.spec.platform];
      const nextActionWithUrl = execOutcome.nextAction.includes("http")
        ? execOutcome.nextAction
        : `${execOutcome.nextAction} 官方核对入口：${verifyUrl}`;

      if (execOutcome.artifacts && execOutcome.artifacts.length > 0) {
        this.reconciler.persistAndMaterializeStepArtifacts({
          jobId: params.jobId,
          stepId: params.stepId,
          attemptId: reserveDecision.attemptId,
          projectId: params.projectId,
          platform: params.spec.platform,
          remoteRef: execOutcome.remoteRef ?? expectedRemoteRef,
          artifacts: execOutcome.artifacts,
          nowIso,
        });
      }

      this.db.runInTransaction((conn) => {
        if (execOutcome.code === HUB_ERROR_CODES.RELEASE_PENDING) {
          conn
            .prepare(
              `UPDATE job_runtimes
               SET status = 'release_pending',
                   stop_confirmed = 0,
                   stop_reason = ?,
                   control_version = control_version + 1,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ? AND attempt_id = ? AND status = 'running'`,
            )
            .run(
              sanitizeDisplayText(execOutcome.reason, 200),
              nowIso,
              params.jobId,
              params.stepId,
              reserveDecision.attemptId,
            );
        }
        conn
          .prepare(
            `UPDATE step_attempts
             SET status = 'unknown_submission',
                 submission_state = 'unknown',
                 remote_ref = COALESCE(?, remote_ref),
                 error_code = ?,
                 error_message = ?,
                 finished_at = ?
             WHERE attempt_id = ?`,
          )
          .run(
            execOutcome.remoteRef ?? expectedRemoteRef,
            execOutcome.code,
            sanitizeDisplayText(execOutcome.reason, 220),
            nowIso,
            reserveDecision.attemptId,
          );
        conn
          .prepare(
            `UPDATE job_steps
             SET status = 'reconciling',
                 remote_ref = COALESCE(?, remote_ref),
                 blocked_code = ?,
                 blocked_reason = ?,
                 next_action = ?,
                 finished_at = ?,
                 updated_at = ?
             WHERE job_id = ? AND step_id = ?`,
          )
          .run(
            execOutcome.remoteRef ?? expectedRemoteRef,
            execOutcome.code,
            sanitizeDisplayText(execOutcome.reason, 220),
            sanitizeDisplayText(nextActionWithUrl, 200),
            nowIso,
            nowIso,
            params.jobId,
            params.stepId,
          );
        updateReconcileAttemptStateInTx(conn, {
          attemptId: reserveDecision.attemptId,
          settlementSource: "unknown",
          reconcileOutcome: "still_unknown",
          reconcileNote: execOutcome.reason,
          expectedRemoteRef: execOutcome.remoteRef ?? expectedRemoteRef,
          nowIso,
        });
        transitionSubmissionLifecycleInTx(conn, {
          jobId: params.jobId,
          stepId: params.stepId,
          attemptId: reserveDecision.attemptId,
          submissionPhase: "outcome_unknown",
          ...(execOutcome.code === HUB_ERROR_CODES.RELEASE_PENDING
            ? { resourceState: "release_pending" }
            : {}),
          remoteRef: execOutcome.remoteRef ?? expectedRemoteRef,
          evidenceSummary: `恢复重试出现结果未明（outcome_unknown），已硬性禁止再次重投：${execOutcome.reason}`,
          updatedAt: nowIso,
        });
        this.db.appendProjectEventInTx(
          params.projectId,
          "step_reconciling",
          `任务 ${params.jobId} 步骤「${params.spec.title}」进入待对账 [${execOutcome.code}]，保留在途预留等待核清（官方核对入口：${verifyUrl}）。`,
          nowIso,
        );
        this.db.bumpStateVersionInTx();
      });
      return {
        stepCompleted: false,
        haltedStatus: "reconciling",
        haltedCode: execOutcome.code,
        haltedReason: execOutcome.reason,
        haltedNextAction: nextActionWithUrl,
      };
    }

    if (execOutcome.outcome === "cancelled") {
      await this.control.completeScheduledRuntimeStop({
        jobId: params.jobId,
        projectId: params.projectId,
        stepId: params.stepId,
        attemptId: reserveDecision.attemptId,
        mode: "scheduled",
        reason: `步骤取消后核实自建实例停机：${execOutcome.reason}`,
        simulationOverride: params.stepOverride,
      });
      if (execOutcome.actualCosts && execOutcome.actualCosts.length > 0) {
        try {
          this.settleAttemptOnce({
            attemptId: reserveDecision.attemptId,
            actualCosts: execOutcome.actualCosts,
            remoteRef: execOutcome.remoteRef,
            summary: execOutcome.reason,
            markStepStatus: "cancelled",
            markAttemptStatus: "failed_after_submit",
            errorCode: execOutcome.confirmed ? null : HUB_ERROR_CODES.RELEASE_PENDING,
            errorMessage: execOutcome.reason,
          });
        } catch {
          // Already settled idempotently.
        }
      }
      return {
        stepCompleted: false,
        haltedStatus: "cancelled",
        haltedCode: execOutcome.confirmed ? HUB_ERROR_CODES.POLICY_CONFLICT : HUB_ERROR_CODES.RELEASE_PENDING,
        haltedReason: execOutcome.reason,
        haltedNextAction: "步骤已中止并核实资源回收，请核对已发生消耗与保留产物。",
      };
    }

    // failed_after_submit -> ensure runtime teardown state is synced; NEVER auto-release; settle if actual known
    await this.control.completeScheduledRuntimeStop({
      jobId: params.jobId,
      projectId: params.projectId,
      stepId: params.stepId,
      attemptId: reserveDecision.attemptId,
      mode: "scheduled",
      reason: `步骤运行失败/超时触发强制回收：${execOutcome.reason}`,
      simulationOverride: params.stepOverride,
    });
    const nowIso = this.clock().toISOString();
    if (execOutcome.actualCosts && execOutcome.actualCosts.length > 0) {
      this.settleAttemptOnce({
        attemptId: reserveDecision.attemptId,
        actualCosts: execOutcome.actualCosts,
        artifacts: [],
        remoteRef: execOutcome.remoteRef ?? null,
        summary: execOutcome.reason,
        markStepStatus: "failed",
        markAttemptStatus: "failed_after_submit",
        errorCode: execOutcome.code,
        errorMessage: execOutcome.reason,
        nextAction: execOutcome.nextAction,
      });
    } else {
      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `UPDATE step_attempts
             SET status = 'failed_after_submit',
                 submission_state = 'submitted',
                 remote_ref = COALESCE(?, remote_ref),
                 error_code = ?,
                 error_message = ?,
                 finished_at = ?
             WHERE attempt_id = ?`,
          )
          .run(
            execOutcome.remoteRef ?? null,
            execOutcome.code,
            sanitizeDisplayText(execOutcome.reason, 220),
            nowIso,
            reserveDecision.attemptId,
          );
        conn
          .prepare(
            `UPDATE job_steps
             SET status = 'failed',
                 remote_ref = COALESCE(?, remote_ref),
                 blocked_code = ?,
                 blocked_reason = ?,
                 next_action = ?,
                 finished_at = ?,
                 updated_at = ?
             WHERE job_id = ? AND step_id = ?`,
          )
          .run(
            execOutcome.remoteRef ?? null,
            execOutcome.code,
            sanitizeDisplayText(execOutcome.reason, 220),
            sanitizeDisplayText(execOutcome.nextAction, 200),
            nowIso,
            nowIso,
            params.jobId,
            params.stepId,
          );
        this.db.bumpStateVersionInTx();
      });
    }
    return {
      stepCompleted: false,
      haltedStatus: "failed",
      haltedCode: execOutcome.code,
      haltedReason: execOutcome.reason,
      haltedNextAction: execOutcome.nextAction,
    };
  }

  /**
   * Host hook invoked by ReconcileCoordinator.handleRetryUnsubmittedAction
   * ONLY after confirming the previous attempt was NOT submitted.
   */
  async executeStepAttemptForRecovery(params: {
    jobId: string;
    projectId: string;
    stepId: string;
    reason: string;
  }): Promise<{
    stepCompleted: boolean;
    haltedStatus?: "blocked" | "reconciling" | "failed" | "waiting_handoff" | "cancelled";
    haltedCode?: HubErrorCode;
    haltedReason?: string;
    haltedNextAction?: string;
  }> {
    const conn = this.db.getConnection();
    const jobRow = conn
      .prepare("SELECT * FROM jobs WHERE job_id = ? AND project_id = ?")
      .get(params.jobId, params.projectId) as StoredJobRow | undefined;
    const stepRow = conn
      .prepare("SELECT * FROM job_steps WHERE job_id = ? AND step_id = ?")
      .get(params.jobId, params.stepId) as StoredStepRow | undefined;
    if (!jobRow || !stepRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.JOB_NOT_FOUND,
        message: "目标任务或步骤不存在。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请刷新任务列表。",
      });
    }

    const spec = safeJsonParse<PlanStepInput>(stepRow.step_spec_json, {
      stepId: stepRow.step_id,
      title: stepRow.title,
      platform: stepRow.platform,
      action: stepRow.action,
    });
    const plannedCosts = safeJsonParse<StepUnitCostView[]>(stepRow.planned_costs_json, []);
    const nowIso = this.clock().toISOString();

    this.db.runInTransaction((tx) => {
      tx.prepare("UPDATE jobs SET status = 'running', finished_at = NULL, updated_at = ? WHERE job_id = ?").run(
        nowIso,
        params.jobId,
      );
      this.db.appendProjectEventInTx(
        params.projectId,
        "step_retry_unsubmitted",
        `已开始安全重试远端证实未受理的步骤「${stepRow.title}」（原因：${params.reason}）。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();
    });

    return this.executeSinglePreparedStep({
      jobId: jobRow.job_id,
      projectId: jobRow.project_id,
      accountAlias: jobRow.account_alias,
      outputDir: jobRow.output_dir,
      stepId: stepRow.step_id,
      stepOrder: Number(stepRow.step_order),
      spec,
      plannedCosts,
    });
  }

  /**
   * Advances downstream waiting steps (`queued` or `skipped_upstream`) in topological order
   * once upstream reconciling/retryable steps have completed and verified their artifacts.
   * Every downstream step strictly re-runs live quote & atomic pre-dispatch policy/budget recheck!
   */
  async resumeDownstreamSteps(jobId: string): Promise<void> {
    const conn = this.db.getConnection();
    const jobRow = conn.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as
      | StoredJobRow
      | undefined;
    if (!jobRow) {
      return;
    }

    // CRITICAL T07 + T08 linkage guard: NEVER auto-dispatch downstream steps when
    // host is exiting, project dispatch is paused, or this job is paused/cancelled!
    const preGuard = this.readJobLiveControlFlags(jobRow.project_id, jobId);
    if (
      this.supervision.isHostExiting() ||
      preGuard.projectPaused ||
      preGuard.pauseRequested ||
      preGuard.cancelRequested
    ) {
      const nowIso = this.clock().toISOString();
      this.db.runInTransaction((tx) => {
        // V17 (#37): Record explicit continuation guard pause audit before returning
        if (preGuard.projectPaused || preGuard.pauseRequested) {
          this.control.appendJobLogInTx(tx, {
            jobId,
            projectId: jobRow.project_id,
            level: "warn",
            category: "control",
            message: `对账/补下载后已复核暂停状态：${preGuard.projectPaused ? "项目级已暂停新派发" : "任务已手动暂停"}，未自动续派后续子项。`,
            createdAt: nowIso,
          });
        }
        this.refreshJobSummaryInTx(tx, jobId, nowIso);
        this.db.bumpStateVersionInTx();
      });
      return;
    }

    const stepRows = conn
      .prepare("SELECT * FROM job_steps WHERE job_id = ? ORDER BY step_order ASC")
      .all(jobId) as unknown as StoredStepRow[];

    const completedStepIds = new Set(
      stepRows.filter((s) => s.status === "completed").map((s) => s.step_id),
    );
    const hasBlockingStep = stepRows.some(
      (s) =>
        s.status === "reconciling" ||
        s.status === "waiting_handoff" ||
        s.status === "blocked" ||
        s.status === "failed" ||
        s.status === "submitting" ||
        s.status === "running",
    );
    if (hasBlockingStep) {
      const nowIso = this.clock().toISOString();
      this.db.runInTransaction((tx) => {
        this.refreshJobSummaryInTx(tx, jobId, nowIso);
        this.db.bumpStateVersionInTx();
      });
      return;
    }

    const runnableSteps = stepRows.filter(
      (s) => s.status === "queued" || s.status === "skipped_upstream",
    );
    if (runnableSteps.length === 0) {
      const nowIso = this.clock().toISOString();
      this.db.runInTransaction((tx) => {
        this.refreshJobSummaryInTx(tx, jobId, nowIso);
        this.db.bumpStateVersionInTx();
      });
      return;
    }

    const startNowIso = this.clock().toISOString();
    this.db.runInTransaction((tx) => {
      tx.prepare("UPDATE jobs SET status = 'running', finished_at = NULL, updated_at = ? WHERE job_id = ?").run(
        startNowIso,
        jobId,
      );
      this.db.bumpStateVersionInTx();
    });

    let halted = false;
    let haltStatus: "blocked" | "reconciling" | "failed" | "waiting_handoff" | "cancelled" = "blocked";
    let haltCode: HubErrorCode | null = null;
    let haltStepId: string | null = null;
    const savedSimOptions = safeJsonParse<SubmitSimulationOptions | undefined>(
      jobRow.simulation_options_json ?? "",
      undefined,
    );

    for (const s of runnableSteps) {
      // Re-check T07 pause/cancel/host-exiting guard before EVERY downstream step!
      const liveGuard = this.readJobLiveControlFlags(jobRow.project_id, jobId);
      if (
        this.supervision.isHostExiting() ||
        liveGuard.projectPaused ||
        liveGuard.pauseRequested ||
        liveGuard.cancelRequested
      ) {
        break;
      }

      const freshStepRow = conn
        .prepare("SELECT step_spec_json FROM job_steps WHERE job_id = ? AND step_id = ?")
        .get(jobId, s.step_id) as { step_spec_json: string } | undefined;
      const spec = safeJsonParse<PlanStepInput>(freshStepRow?.step_spec_json ?? s.step_spec_json, {
        stepId: s.step_id,
        title: s.title,
        platform: s.platform,
        action: s.action,
      });
      const deps = spec.dependsOn ?? [];
      const depsReady = deps.every((d) => completedStepIds.has(d));

      if (halted || !depsReady) {
        const nowIso = this.clock().toISOString();
        this.db.runInTransaction((tx) => {
          if (halted && (haltStatus === "reconciling" || haltStatus === "waiting_handoff")) {
            tx.prepare(
              `UPDATE job_steps
               SET status = 'queued',
                   blocked_code = ?,
                   blocked_reason = ?,
                   next_action = ?,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            ).run(
              haltStatus === "waiting_handoff"
                ? null
                : (haltCode ?? HUB_ERROR_CODES.SUBMISSION_UNKNOWN),
              haltStatus === "waiting_handoff"
                ? `前序步骤 ${haltStepId ?? ""} 正在等待人工网页接手导入，结果校验通过前严禁提前派发下游步骤。`
                : `前序步骤 ${haltStepId ?? ""} 处于待对账/待补取状态，核清前严禁派发后续步骤。`,
              haltStatus === "waiting_handoff"
                ? "请先在普通 Playground 完成分析并导入校验合格的结果后再继续推进。"
                : "请先完成前序步骤对账核实或原产物补下载。",
              nowIso,
              jobId,
              s.step_id,
            );
          } else {
            tx.prepare(
              `UPDATE job_steps
               SET status = 'skipped_upstream',
                   blocked_reason = ?,
                   finished_at = ?,
                   updated_at = ?
               WHERE job_id = ? AND step_id = ?`,
            ).run(
              halted
                ? `恢复推进期间前置步骤 ${haltStepId ?? ""} 未完成（${haltCode ?? "BLOCKED"}），已停止后续派发。`
                : "上游依赖步骤未完成，已跳过派发。",
              nowIso,
              nowIso,
              jobId,
              s.step_id,
            );
          }
          this.db.bumpStateVersionInTx();
        });
        continue;
      }

      const plannedCosts = safeJsonParse<StepUnitCostView[]>(s.planned_costs_json, []);
      const res = await this.executeSinglePreparedStep({
        jobId: jobRow.job_id,
        projectId: jobRow.project_id,
        accountAlias: jobRow.account_alias,
        outputDir: jobRow.output_dir,
        stepId: s.step_id,
        stepOrder: Number(s.step_order),
        spec,
        plannedCosts,
        stepOverride: savedSimOptions?.stepOverrides?.[s.step_id],
      });

      if (res.stepCompleted) {
        completedStepIds.add(s.step_id);
      } else {
        halted = true;
        haltStatus = res.haltedStatus ?? "blocked";
        haltCode = res.haltedCode ?? HUB_ERROR_CODES.BUDGET_BLOCKED;
        haltStepId = s.step_id;
      }
    }

    const finalNowIso = this.clock().toISOString();
    this.db.runInTransaction((tx) => {
      this.refreshJobSummaryInTx(tx, jobId, finalNowIso);
      this.db.bumpStateVersionInTx();
    });
    this.refreshWorkflowDeliveryManifestIfApplicable(jobRow.project_id, jobId);
  }

  /**
   * Recomputes `jobs` summary status & counters atomically from current `job_steps` states.
   */
  refreshJobSummaryInTx(conn: DatabaseSync, jobId: string, nowIso: string): void {
    const stepRows = conn
      .prepare(
        `SELECT step_id, status, blocked_code, blocked_reason, next_action
         FROM job_steps
         WHERE job_id = ?
         ORDER BY step_order ASC`,
      )
      .all(jobId) as Array<{
      step_id: string;
      status: JobStepStatus;
      blocked_code: HubErrorCode | null;
      blocked_reason: string | null;
      next_action: string | null;
    }>;

    const total = stepRows.length;
    const completedCount = stepRows.filter((r) => r.status === "completed").length;
    const blockedCount = stepRows.filter((r) => r.status === "blocked").length;
    const failedCount = stepRows.filter((r) => r.status === "failed").length;

    const reconcilingStep = stepRows.find((r) => r.status === "reconciling");
    const waitingHandoffStep = stepRows.find((r) => r.status === "waiting_handoff");
    const blockedStep = stepRows.find((r) => r.status === "blocked");
    const failedStep = stepRows.find((r) => r.status === "failed");
    const activeStep = stepRows.find(
      (r) => r.status === "submitting" || r.status === "running" || r.status === "reserved",
    );

    const jobMeta = conn
      .prepare(
        `SELECT project_id, pause_requested_at, pause_source, pause_reason, cancel_requested_at
         FROM jobs WHERE job_id = ?`,
      )
      .get(jobId) as
      | {
          project_id: string;
          pause_requested_at: string | null;
          pause_source: "job" | "project" | "host_exiting" | null;
          pause_reason: string | null;
          cancel_requested_at: string | null;
        }
      | undefined;
    const projectPausedRow = jobMeta
      ? (conn
          .prepare("SELECT dispatch_paused, pause_reason FROM project_dispatch_controls WHERE project_id = ?")
          .get(jobMeta.project_id) as { dispatch_paused: number; pause_reason: string | null } | undefined)
      : undefined;
    const isCancelled = Boolean(jobMeta?.cancel_requested_at);
    const isProjectPaused = Boolean(projectPausedRow && Number(projectPausedRow.dispatch_paused) === 1);
    const isHostExiting = this.supervision.isHostExiting();
    const isPaused = Boolean(jobMeta?.pause_requested_at) || isProjectPaused || isHostExiting;

    let nextStatus: JobStatus = "completed";
    let primaryIssue: typeof reconcilingStep = undefined;

    if (reconcilingStep) {
      nextStatus = "reconciling";
      primaryIssue = reconcilingStep;
    } else if (isCancelled && !activeStep) {
      nextStatus = "cancelled";
    } else if (failedStep) {
      nextStatus = "failed";
      primaryIssue = failedStep;
    } else if (blockedStep) {
      nextStatus = "blocked";
      primaryIssue = blockedStep;
    } else if (waitingHandoffStep) {
      nextStatus = "waiting_handoff";
      primaryIssue = waitingHandoffStep;
    } else if (activeStep) {
      nextStatus = "running";
    } else if (completedCount < total) {
      nextStatus = isPaused ? "paused" : "queued";
    } else {
      nextStatus = "completed";
    }

    const inferredPauseSource: "job" | "project" | "host_exiting" | null =
      nextStatus === "paused"
        ? jobMeta?.pause_source ?? (isHostExiting ? "host_exiting" : isProjectPaused ? "project" : "job")
        : jobMeta?.pause_source ?? null;
    const inferredPauseRequestedAt =
      nextStatus === "paused" ? jobMeta?.pause_requested_at ?? nowIso : jobMeta?.pause_requested_at ?? null;
    const inferredPauseReason =
      nextStatus === "paused"
        ? jobMeta?.pause_reason ??
          (isHostExiting
            ? "宿主正在退出，已停止新派发。"
            : projectPausedRow?.pause_reason ?? "项目级新派发已暂停，对账核清后等待恢复。")
        : jobMeta?.pause_reason ?? null;

    conn
      .prepare(
        `UPDATE jobs
         SET status = ?,
             pause_requested_at = ?,
             pause_source = ?,
             pause_reason = ?,
             blocked_code = ?,
             blocked_reason = ?,
             blocked_step_id = ?,
             next_action = ?,
             completed_steps = ?,
             blocked_steps = ?,
             failed_steps = ?,
             finished_at = ?,
             updated_at = ?
         WHERE job_id = ?`,
      )
      .run(
        nextStatus,
        inferredPauseRequestedAt,
        inferredPauseSource,
        inferredPauseReason,
        primaryIssue?.blocked_code ?? null,
        primaryIssue?.blocked_reason ? sanitizeDisplayText(primaryIssue.blocked_reason, 240) : null,
        primaryIssue?.step_id ?? null,
        primaryIssue?.next_action ? sanitizeDisplayText(primaryIssue.next_action, 200) : null,
        completedCount,
        blockedCount,
        failedCount,
        nextStatus === "reconciling" ||
          nextStatus === "waiting_handoff" ||
          nextStatus === "running" ||
          nextStatus === "queued" ||
          nextStatus === "paused"
          ? null
          : nowIso,
        nowIso,
        jobId,
      );
  }
}

function policyEngineClockFallback(policyEngine: PolicyEngine): () => Date {
  return policyEngine.getClock();
}

function mapArtifactRow(row: StoredArtifactRow): JobArtifactView {
  return {
    artifactId: row.artifact_id,
    jobId: row.job_id,
    stepId: row.step_id,
    projectId: row.project_id,
    platform: row.platform,
    kind: row.kind,
    title: row.title,
    relativePath: row.relative_path,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    verificationStatus: row.verification_status,
    verificationNote: row.verification_note,
    remoteRef: row.remote_ref,
    isSimulated: Boolean(row.is_simulated),
    createdAt: row.created_at,
  };
}
