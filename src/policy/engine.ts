import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ALLOWED_FLOW_ASPECT_RATIOS,
  ALLOWED_FLOW_IMAGE_MODELS,
  normalizeFlowImageModelAlias,
  ALLOWED_FLOW_VIDEO_ASPECT_RATIOS,
  ALLOWED_FLOW_VIDEO_DURATIONS_SECONDS,
  ALLOWED_FLOW_VIDEO_MODELS,
  ALLOWED_FLOW_VIDEO_RESOLUTIONS,
  DEFAULT_FLOW_VIDEO_ASPECT_RATIO,
  DEFAULT_FLOW_VIDEO_DURATION_SECONDS,
  DEFAULT_FLOW_VIDEO_INPUT_MODE,
  DEFAULT_FLOW_VIDEO_MODEL,
  DEFAULT_FLOW_VIDEO_RESOLUTION,
  FLOW_VIDEO_INPUT_MODES,
  FLOW_VIDEO_MAX_REFERENCE_ASSETS,
  FLOW_VIDEO_SUPPORTED_IMAGE_EXTENSIONS,
  checkFlowVideoSpecCompatibility,
  computeFlowVideoSpecKey,
  type FlowVideoInputMode,
} from "../adapters/flow/constants.js";
import {
  buildDefaultStepExecutionChannel,
  summarizePlanExecutionTruth,
  type StepChannelInspector,
} from "../worker/execution-channel.js";
import {
  BUDGET_BOTTLENECK_LABELS,
  FLOW_CREDIT_POOL_LABELS,
  HUB_ERROR_CODES,
  HubError,
  PLAN_ACTION_LABELS,
  isGlobalToolboxId,
  sanitizeDisplayText,
  validateProjectId,
  type BudgetBottleneckSource,
  type BudgetCycleType,
  type ColabHardware,
  type HubErrorCode,
  type PendingPolicyProposalView,
  type PlanAction,
  type PlanBlocker,
  type PlanPreviewResult,
  type PlanStepCostEstimate,
  type PlanStepInputCheck,
  type PlanStepPreview,
  type PlanStepScriptCheck,
  type PlanUnitBudgetCheck,
  type PlatformId,
  type PolicyBudgetSlot,
  type PolicyChangeHistoryEntry,
  type PolicyDiffItem,
  type PolicyOverviewSummary,
  type PolicyProposalStatus,
  type PolicyUnitBudgetView,
  type SanitizedAllowedDir,
  type SanitizedApprovedScript,
  type StepExecutionChannelInfo,
} from "../shared/index.js";
import {
  buildThreePlatformStopConditions,
  detectThreePlatformPlanPreview,
} from "../workflow/plan-detector.js";
import type { HubDatabase } from "../storage/index.js";
import {
  computePolicyDiff,
  computeUnitBudgetAvailability,
  formatMinorUnits,
  formatShortfallHintDisplay,
  isTierConfigured,
  mergeTierLimits,
  toEstimateMinorCeil,
  toLimitMinorUnits,
} from "./budget-math.js";
import { DefaultReadOnlyQuoteProvider } from "./quote.js";
import {
  AuthorizationGrantManager,
  ensureAuthorizationGrantsSchema,
  getPlanExecutionGateInTx,
  markPlanQuoteOnlyInTx,
  normalizeWorkspaceFingerprint,
} from "./grant-continuation.js";
import {
  assertNoPromptInjection,
  assertNoSpoofedConfirmationKeys,
  computeBudgetCycleKey,
  isRelativeSubpathInside,
  normalizeAndValidateOutputDirScope,
  resolveAndHashScriptFile,
  resolveAndValidateAttachmentFile,
  resolveAndValidateInputDir,
  sanitizeAccountAlias,
  validatePlanOutputDir,
  validateTimeZone,
  verifyApprovedScriptIntegrity,
} from "./security.js";
import {
  ACTION_PLATFORM_MAP,
  ALLOWED_PLAN_ACTIONS,
  DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
  PLATFORM_LABELS,
  UNIT_SCALES,
  createDefaultPolicyState,
  createEmptyTierLimits,
  isColabLongJobStep,
  type AiStudioPolicyConfig,
  type ColabPolicyConfig,
  type ConfirmPolicyInput,
  type ConfirmPolicyResult,
  type FlowPolicyConfig,
  type HubPlanInput,
  type HubPolicyActionResult,
  type HubPolicyRequestInput,
  type PlanQuoteProvider,
  type PolicyChangesInput,
  type PolicyProvider,
  type StoredAllowedDir,
  type StoredApprovedScript,
  type StoredProjectPolicyState,
  type TierLimitsMinor,
} from "./types.js";

const PROPOSAL_TTL_MS = 30 * 60 * 1000;
const PLATFORM_ORDER: readonly PlatformId[] = ["colab", "flow", "aistudio"];
const ALLOWED_FLOW_MODEL_SET = new Set<string>(ALLOWED_FLOW_IMAGE_MODELS);
const ALLOWED_FLOW_ASPECT_SET = new Set<string>(ALLOWED_FLOW_ASPECT_RATIOS);
const ALLOWED_FLOW_VIDEO_MODEL_SET = new Set<string>(ALLOWED_FLOW_VIDEO_MODELS);
const ALLOWED_FLOW_VIDEO_DURATION_SET = new Set<number>(ALLOWED_FLOW_VIDEO_DURATIONS_SECONDS);
const ALLOWED_FLOW_VIDEO_RESOLUTION_SET = new Set<string>(ALLOWED_FLOW_VIDEO_RESOLUTIONS);
const ALLOWED_FLOW_VIDEO_ASPECT_SET = new Set<string>(ALLOWED_FLOW_VIDEO_ASPECT_RATIOS);
// V15 (#35)
const FLOW_VIDEO_INPUT_MODE_SET = new Set<string>(FLOW_VIDEO_INPUT_MODES);
const FLOW_VIDEO_IMAGE_EXT_SET = new Set<string>(FLOW_VIDEO_SUPPORTED_IMAGE_EXTENSIONS);

function resolveVideoInputModeForPolicy(step: HubPlanInput["steps"][number]): FlowVideoInputMode {
  if (step.videoInputMode) return step.videoInputMode;
  if (step.startFramePath && step.endFramePath) return "first_last_frame";
  if (step.referenceAssetPaths && step.referenceAssetPaths.length > 0) return "reference_assets";
  if (step.startFramePath || (step.inputs && step.inputs.length > 0)) return "image_to_video";
  return DEFAULT_FLOW_VIDEO_INPUT_MODE;
}

function checkImageMagicHeader(realPath: string): { ok: true } | { ok: false; reason: string } {
  const ext = path.extname(realPath).toLowerCase();
  if (!FLOW_VIDEO_IMAGE_EXT_SET.has(ext)) {
    return {
      ok: false,
      reason: `文件格式「${ext || "无扩展名"}」不受支持（仅支持 ${FLOW_VIDEO_SUPPORTED_IMAGE_EXTENSIONS.join(" / ")}）。`,
    };
  }
  try {
    const fd = fs.openSync(realPath, "r");
    try {
      const header = Buffer.alloc(12);
      const n = fs.readSync(fd, header, 0, 12, 0);
      const isPng = n >= 8 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47;
      const isJpeg = n >= 4 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
      const isWebp =
        n >= 12 &&
        header.subarray(0, 4).toString("ascii") === "RIFF" &&
        header.subarray(8, 12).toString("ascii") === "WEBP";
      if (!isPng && !isJpeg && !isWebp) {
        return { ok: false, reason: "文件头不是有效的 PNG / JPEG / WebP 图片。" };
      }
      return { ok: true };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { ok: false, reason: "图片文件不存在或不可读。" };
  }
}
const PAID_OR_NON_FLOW_MODEL_RE = /(?:gemini|openai|dall[-_]?e|gpt[-_]?image|midjourney|vertex|paid|api[-_]?key|elevenlabs|sora|runway|kling|luma|pika)/i;

function expandFlowMediaStepsIfRequested(
  rawSteps: readonly HubPlanInput["steps"][number][],
  globalExpandImage: boolean,
  globalExpandVideo: boolean,
): HubPlanInput["steps"] {
  const rewriteMap = new Map<string, string>();
  const expanded: HubPlanInput["steps"] = [];

  for (const step of rawSteps) {
    const count = step.count ?? 1;
    const shouldExpandImg =
      step.platform === "flow" &&
      step.action === "flow:generate_image" &&
      Number.isInteger(count) &&
      count > 1 &&
      (globalExpandImage || step.expandPerImage === true);
    const shouldExpandVid =
      step.platform === "flow" &&
      step.action === "flow:generate_video" &&
      Number.isInteger(count) &&
      count > 1 &&
      (globalExpandVideo || step.expandPerVideo === true);

    if (!shouldExpandImg && !shouldExpandVid) {
      expanded.push({ ...step });
      continue;
    }

    const baseId = step.stepId.trim();
    if (shouldExpandImg) {
      for (let idx = 1; idx <= count; idx += 1) {
        const childId = `${baseId}__img_${idx}`;
        expanded.push({
          ...step,
          stepId: childId,
          title: `${step.title}（第 ${idx}/${count} 张）`,
          count: 1,
          expandPerImage: false,
          flowImageIndex: idx,
          flowImageTotal: count,
          flowBatchGroupId: baseId,
          dependsOn: idx === 1 ? [...(step.dependsOn ?? [])] : [`${baseId}__img_${idx - 1}`],
        });
      }
      rewriteMap.set(baseId, `${baseId}__img_${count}`);
    } else {
      for (let idx = 1; idx <= count; idx += 1) {
        const childId = `${baseId}__vid_${idx}`;
        expanded.push({
          ...step,
          stepId: childId,
          title: `${step.title}（第 ${idx}/${count} 条）`,
          count: 1,
          expandPerVideo: false,
          flowVideoIndex: idx,
          flowVideoTotal: count,
          flowVideoBatchGroupId: baseId,
          dependsOn: idx === 1 ? [...(step.dependsOn ?? [])] : [`${baseId}__vid_${idx - 1}`],
        });
      }
      rewriteMap.set(baseId, `${baseId}__vid_${count}`);
    }
  }

  if (rewriteMap.size === 0) {
    return expanded;
  }

  return expanded.map((step) => {
    if (!step.dependsOn || step.dependsOn.length === 0) {
      return step;
    }
    const rewritten = step.dependsOn.map((dep) => rewriteMap.get(dep.trim()) ?? dep);
    return { ...step, dependsOn: rewritten };
  });
}

interface UsageCounters {
  accountUsedMinor: number;
  accountReservedMinor: number;
  projectUsedMinor: number;
  projectReservedMinor: number;
  // V06 (#26): track cross-day unsettled reservations explicitly
  crossDayUnsettledReservedMinor: number;
  crossDayCycleKey: string | null;
}

interface UnitSpec {
  platform: PlatformId;
  unitKey: string;
  unitLabel: string;
  scale: number;
  minorUnitLabel: string;
  tier: TierLimitsMinor;
  poolNote?: string;
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sortUniquePlatforms(platforms: readonly PlatformId[]): PlatformId[] {
  const set = new Set(platforms);
  return PLATFORM_ORDER.filter((p) => set.has(p));
}

function sortUniqueActions(actions: readonly PlanAction[]): PlanAction[] {
  const set = new Set(actions);
  return ALLOWED_PLAN_ACTIONS.filter((a) => set.has(a));
}

const COLAB_HARDWARE_ORDER = ["cpu", "t4", "l4", "a100", "v100", "tpu"] as const;

function sortUniqueColabHardware(
  hardwareList: readonly ("cpu" | "t4" | "l4" | "a100" | "v100" | "tpu" | "unknown")[],
): Array<"cpu" | "t4" | "l4" | "a100" | "v100" | "tpu"> {
  const set = new Set(hardwareList);
  return COLAB_HARDWARE_ORDER.filter((hw) => set.has(hw));
}

function sortUniquePools(
  pools: readonly ("daily_flow_credits" | "monthly_flow_credits")[],
): Array<"daily_flow_credits" | "monthly_flow_credits"> {
  const order: Array<"daily_flow_credits" | "monthly_flow_credits"> = [
    "daily_flow_credits",
    "monthly_flow_credits",
  ];
  const set = new Set(pools);
  return order.filter((p) => set.has(p));
}

function sanitizeModelId(rawModelId: string): string {
  assertNoPromptInjection(rawModelId, "AI Studio 模型标识");
  const trimmed = rawModelId.trim();
  if (!trimmed || trimmed.length > 64 || !/^[A-Za-z0-9._:-]+$/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "AI Studio 模型标识仅允许字母、数字、点、横线、下划线与冒号（1–64 字符）。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供有效的模型标识，例如 gemini-2.5-pro 或 default。",
    });
  }
  return trimmed;
}

function timingSafeEqualText(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export type ColabEligibilityChecker = (input: {
  projectId: string;
  requiredAction: "colab:provision_runtime" | "colab:run_script";
  requestedHardware?: ColabHardware;
  legacyWindowsBooleanFlag: boolean;
}) => {
  canLaunchNormal: boolean;
  blockingCode: HubErrorCode | null;
  blockingReason: string | null;
  nextAction: string;
};

export interface PolicyEngineOptions {
  db: HubDatabase;
  quoteProvider?: PlanQuoteProvider;
  channelInspector?: StepChannelInspector;
  colabEligibilityChecker?: ColabEligibilityChecker;
  clock?: () => Date;
}

export class PolicyEngine implements PolicyProvider {
  private readonly db: HubDatabase;
  private readonly quoteProvider: PlanQuoteProvider;
  private channelInspector?: StepChannelInspector;
  private colabEligibilityChecker?: ColabEligibilityChecker;
  private readonly clock: () => Date;
  readonly grantManager: AuthorizationGrantManager;

  constructor(options: PolicyEngineOptions) {
    this.db = options.db;
    this.quoteProvider = options.quoteProvider ?? new DefaultReadOnlyQuoteProvider();
    this.channelInspector = options.channelInspector;
    this.colabEligibilityChecker = options.colabEligibilityChecker;
    this.clock = options.clock ?? (() => new Date());
    ensureAuthorizationGrantsSchema(this.db);
    this.grantManager = new AuthorizationGrantManager({
      db: this.db,
      clock: this.clock,
    });
  }

  setColabEligibilityChecker(checker: ColabEligibilityChecker | undefined): void {
    this.colabEligibilityChecker = checker;
  }

  setChannelInspector(inspector: StepChannelInspector | undefined): void {
    this.channelInspector = inspector;
  }

  getChannelInspector(): StepChannelInspector | undefined {
    return this.channelInspector;
  }

  getOverview(projectId: string | null): PolicyOverviewSummary {
    const now = this.clock();
    if (!projectId) {
      return this.buildUnselectedOverview(now);
    }

    const validProjectId = validateProjectId(projectId);
    const project = this.db.getProjectById(validProjectId);
    if (!project) {
      return this.buildUnselectedOverview(now);
    }

    const state = this.loadProjectPolicyState(validProjectId, now);
    return this.buildPolicyOverview(state, now);
  }

  handlePolicyRequest(
    rawInput: HubPolicyRequestInput,
    actor: "agent" | "panel",
  ): HubPolicyActionResult {
    assertNoSpoofedConfirmationKeys(rawInput);

    const action = rawInput.action ?? "get";
    if (!rawInput.projectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_REQUIRED,
        message: "尚未确认当前项目，无法读取或变更项目授权与预算策略。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先在右侧栏选择项目，或传入有效的 projectId。",
      });
    }

    const projectId = validateProjectId(rawInput.projectId);
    const project = this.db.getProjectById(projectId);
    if (!project) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "指定的项目不存在或尚未登记。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先登记或选择有效的项目。",
      });
    }

    const now = this.clock();
    const nowIso = now.toISOString();
    const current = this.loadProjectPolicyState(projectId, now);

    if (action === "get") {
      const overview = this.buildPolicyOverview(current, now);
      return {
        projectId,
        projectAlias: project.alias,
        action: "get",
        status: "read",
        applied: false,
        policyVersion: current.policyVersion,
        message: `已读取项目「${project.alias}」当前策略（版本 v${current.policyVersion}）。`,
        diffs: [],
        policy: overview,
      };
    }

    assertNoPromptInjection(rawInput.reason, "变更说明");
    const reason = rawInput.reason
      ? sanitizeDisplayText(rawInput.reason, 200)
      : action === "revoke"
        ? "用户或会话请求撤销当前项目授权"
        : "策略变更申请";

    if (action === "revoke") {
      const revokedState = this.buildRevokedState(current, nowIso);
      const diffResult = computePolicyDiff(current, revokedState, isRelativeSubpathInside);
      const nextVersion = current.policyVersion + 1;
      revokedState.policyVersion = nextVersion;

      this.db.runInTransaction(() => {
        this.persistPolicyStateInTx(revokedState, current.accountAlias, now, false);
        this.supersedePendingProposalsInTx(projectId, nowIso);
        this.insertChangeHistoryInTx({
          projectId,
          policyVersion: nextVersion,
          changeKind: "revoked",
          actor,
          proposalId: null,
          summary: `已立即撤销项目「${project.alias}」授权（策略版本 v${nextVersion}）。原因：${reason}`,
          diffs: diffResult.diffs,
          createdAt: nowIso,
        });
        this.db.appendProjectEventInTx(
          projectId,
          "policy_revoked",
          `已立即撤销项目授权并阻断新派发（策略版本 v${nextVersion}）。`,
          nowIso,
        );
        this.db.bumpStateVersionInTx();
      });
      // R05 (#53): Immediately revoke all active/pending authorization grants on policy revoke.
      this.grantManager.revokeAllProjectGrants(projectId, reason, actor);

      const overview = this.buildPolicyOverview(revokedState, now);
      return {
        projectId,
        projectAlias: project.alias,
        action: "revoke",
        status: "revoked",
        applied: true,
        policyVersion: nextVersion,
        message: `已立即撤销项目「${project.alias}」的授权（策略版本 v${nextVersion}），所有新派发已阻断。`,
        diffs: diffResult.diffs,
        policy: overview,
      };
    }

    if (!rawInput.changes || typeof rawInput.changes !== "object") {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `执行 ${action} 操作时必须提供结构化的 changes 变更内容。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请指定要调整的预算上限、账号、平台、目录或脚本模板变更项。",
      });
    }

    const workspaceRealPath = this.db.getProjectWorkspaceRealPath(projectId);
    const candidate = this.buildCandidatePolicyState(
      current,
      rawInput.changes,
      workspaceRealPath,
      nowIso,
    );

    const diffResult = computePolicyDiff(current, candidate, isRelativeSubpathInside);

    // Restoring a revoked policy is always widening even if numeric values match
    let classification = diffResult.classification;
    const diffs = [...diffResult.diffs];
    if (current.revokedAt !== null && candidate.revokedAt === null && classification !== "widening") {
      classification = "widening";
      diffs.push({
        field: "revokedAt",
        label: "恢复已撤销的项目授权",
        before: "已撤销",
        after: "恢复有效",
        riskLevel: "widening",
      });
    }

    if (classification === "no_change") {
      const overview = this.buildPolicyOverview(current, now);
      return {
        projectId,
        projectAlias: project.alias,
        action,
        status: "no_change",
        applied: false,
        policyVersion: current.policyVersion,
        message: "提交的变更与当前策略一致，无实际差异，未变更策略版本。",
        diffs: [],
        policy: overview,
      };
    }

    if (classification === "tightening") {
      const nextVersion = current.policyVersion + 1;
      candidate.policyVersion = nextVersion;

      this.db.runInTransaction(() => {
        this.persistPolicyStateInTx(candidate, current.accountAlias, now, true, current);
        this.supersedePendingProposalsInTx(projectId, nowIso);
        this.insertChangeHistoryInTx({
          projectId,
          policyVersion: nextVersion,
          changeKind: "tightened",
          actor,
          proposalId: null,
          summary: `已立即收紧策略（策略版本 v${nextVersion}，共 ${diffs.length} 项收紧）。原因：${reason}`,
          diffs,
          createdAt: nowIso,
        });
        this.db.appendProjectEventInTx(
          projectId,
          "policy_tightened",
          `已立即收紧项目授权/预算上限（策略版本 v${nextVersion}）。`,
          nowIso,
        );
        this.db.bumpStateVersionInTx();
      });

      const refreshed = this.loadProjectPolicyState(projectId, now);
      const overview = this.buildPolicyOverview(refreshed, now);
      return {
        projectId,
        projectAlias: project.alias,
        action,
        status: "applied_tightening",
        applied: true,
        policyVersion: nextVersion,
        message: `已立即应用收紧变更（策略版本 v${nextVersion}，共 ${diffs.length} 项收紧）。`,
        diffs,
        policy: overview,
      };
    }

    // Widening change!
    if (action === "tighten") {
      throw new HubError({
        code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
        message:
          "tighten 仅允许收紧上限或缩减权限；检测到放宽权限、提额、换号或新增外发范围，已拒绝直接生效。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请改用 action='propose' 生成待核准提案，并由本人在右侧栏「预算」页确认生效。",
      });
    }

    // Create pending proposal (NEVER apply directly!)
    const proposalId = `prop_${crypto.randomBytes(6).toString("hex")}`;
    const challengeToken = `chk_${crypto.randomBytes(12).toString("hex")}`;
    const expiresAt = new Date(now.getTime() + PROPOSAL_TTL_MS).toISOString();
    const diffHash = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          projectId,
          basePolicyVersion: current.policyVersion,
          diffs,
        }),
      )
      .digest("hex");

    const cycleKeyForProposal = computeBudgetCycleKey(current.timeZone, current.cycleType, now);
    const inFlightReservedSummary = this.buildInFlightReservedSummary(current, now);
    const scopeLabel = isGlobalToolboxId(projectId)
      ? "全局工具箱"
      : `工作区/项目 · ${project.alias}`;

    const proposal: PendingPolicyProposalView = {
      proposalId,
      projectId,
      basePolicyVersion: current.policyVersion,
      challengeToken,
      diffHash,
      classification: "widening",
      reason,
      createdBy: actor,
      status: "pending",
      diffs,
      createdAt: nowIso,
      expiresAt,
      resolvedAt: null,
      // V06 (#26)
      scopeLabel,
      cycleKey: cycleKeyForProposal,
      cycleType: current.cycleType,
      inFlightReservedSummary,
    };

    this.db.runInTransaction(() => {
      this.db
        .getConnection()
        .prepare(
          `INSERT INTO policy_proposals (
            proposal_id, project_id, base_policy_version, challenge_token, diff_hash,
            classification, reason, created_by, status, diff_json, proposed_state_json,
            created_at, expires_at, resolved_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, NULL)`,
        )
        .run(
          proposalId,
          projectId,
          current.policyVersion,
          challengeToken,
          diffHash,
          "widening",
          reason,
          actor,
          JSON.stringify(diffs),
          JSON.stringify(candidate),
          nowIso,
          expiresAt,
        );

      this.db.appendProjectEventInTx(
        projectId,
        "policy_proposal_created",
        `已生成待本人核准的策略提案 ${proposalId}（涉及 ${diffs.length} 项变更，尚未生效）。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();
    });

    const overview = this.buildPolicyOverview(current, now);
    return {
      projectId,
      projectAlias: project.alias,
      action: "propose",
      status: "pending_confirmation",
      applied: false,
      policyVersion: current.policyVersion,
      message: `涉及放宽权限、提额、换号或新增外发范围，已生成待本人核准提案 ${proposalId}（尚未生效）。请本人在右侧栏「预算」页核对差异后确认。`,
      diffs,
      proposal,
      policy: overview,
    };
  }

  confirmPolicyProposal(input: ConfirmPolicyInput): ConfirmPolicyResult {
    const projectId = validateProjectId(input.projectId);
    const project = this.db.getProjectById(projectId);
    if (!project) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "指定的项目不存在。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先在右侧栏选择有效项目。",
      });
    }

    const now = this.clock();
    const nowIso = now.toISOString();
    const conn = this.db.getConnection();

    const row = conn
      .prepare(
        `SELECT proposal_id, project_id, base_policy_version, challenge_token, diff_hash,
                classification, reason, created_by, status, diff_json, proposed_state_json,
                created_at, expires_at, resolved_at
         FROM policy_proposals
         WHERE proposal_id = ?`,
      )
      .get(input.proposalId) as
      | {
          proposal_id: string;
          project_id: string;
          base_policy_version: number;
          challenge_token: string;
          diff_hash: string;
          classification: "widening" | "tightening";
          reason: string;
          created_by: "agent" | "panel";
          status: PolicyProposalStatus;
          diff_json: string;
          proposed_state_json: string;
          created_at: string;
          expires_at: string;
          resolved_at: string | null;
        }
      | undefined;

    if (!row || row.project_id !== projectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "未找到属于当前项目的待核准策略提案。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请刷新右侧栏核对待确认提案列表。",
      });
    }

    if (row.status !== "pending") {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `该提案当前状态为「${row.status}」，无法重复确认或修改（一次性核准防重）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "如需再次调整策略，请重新发起新的变更提案。",
      });
    }

    if (now.getTime() > Date.parse(row.expires_at)) {
      this.db.runInTransaction(() => {
        conn
          .prepare("UPDATE policy_proposals SET status = 'expired', resolved_at = ? WHERE proposal_id = ?")
          .run(nowIso, row.proposal_id);
        this.db.bumpStateVersionInTx();
      });
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "该策略变更提案已过期失效，无法确认生效。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请重新发起提案并在有效期内完成确认。",
      });
    }

    const current = this.loadProjectPolicyState(projectId, now);
    if (
      current.policyVersion !== Number(row.base_policy_version) ||
      current.policyVersion !== input.basePolicyVersion
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `策略版本已变化（当前 v${current.policyVersion}，提案基准 v${row.base_policy_version}，提交基准 v${input.basePolicyVersion}），已阻止过期提案生效。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请刷新当前策略并基于最新版本号重新生成提案。",
      });
    }

    const diffs = safeJsonParse<PolicyDiffItem[]>(row.diff_json, []);

    if (input.decision === "reject") {
      this.db.runInTransaction(() => {
        conn
          .prepare("UPDATE policy_proposals SET status = 'rejected', resolved_at = ? WHERE proposal_id = ?")
          .run(nowIso, row.proposal_id);
        this.insertChangeHistoryInTx({
          projectId,
          policyVersion: current.policyVersion,
          changeKind: "proposal_rejected",
          actor: "human_panel",
          proposalId: row.proposal_id,
          summary: `本人已拒绝并作废提案 ${row.proposal_id}（保持策略版本 v${current.policyVersion}）。`,
          diffs,
          createdAt: nowIso,
        });
        this.db.appendProjectEventInTx(
          projectId,
          "policy_proposal_rejected",
          `已拒绝策略变更提案 ${row.proposal_id}，当前策略保持 v${current.policyVersion}。`,
          nowIso,
        );
        this.db.bumpStateVersionInTx();
      });

      const resolvedProposal: PendingPolicyProposalView = {
        proposalId: row.proposal_id,
        projectId: row.project_id,
        basePolicyVersion: Number(row.base_policy_version),
        challengeToken: row.challenge_token,
        diffHash: row.diff_hash,
        classification: row.classification,
        reason: row.reason,
        createdBy: row.created_by,
        status: "rejected",
        diffs,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        resolvedAt: nowIso,
      };
      const overview = this.buildPolicyOverview(current, now);
      return {
        projectId,
        projectAlias: project.alias,
        decision: "reject",
        applied: false,
        policyVersion: current.policyVersion,
        message: `已拒绝并作废提案 ${row.proposal_id}，原策略 v${current.policyVersion} 未改变。`,
        proposal: resolvedProposal,
        policy: overview,
      };
    }

    // Approve path: verify challenge token & re-validate paths/scripts against TOCTOU
    if (!input.challengeToken || !timingSafeEqualText(input.challengeToken, row.challenge_token)) {
      throw new HubError({
        code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
        message: "提案一次性核准令牌（challengeToken）缺失或不匹配，已拒绝生效。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请直接从右侧栏「预算」页的待核准提案卡片点击本人确认按钮。",
      });
    }

    const proposedState = safeJsonParse<StoredProjectPolicyState | null>(
      row.proposed_state_json,
      null,
    );
    if (!proposedState || proposedState.projectId !== projectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: "提案持久化载荷损坏或项目不匹配，已阻止生效。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请作废该提案并重新发起。",
      });
    }

    // Re-check diffHash & physical paths/scripts at confirmation time (TOCTOU defense)
    const expectedDiffHash = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          projectId,
          basePolicyVersion: current.policyVersion,
          diffs,
        }),
      )
      .digest("hex");
    if (!timingSafeEqualText(expectedDiffHash, row.diff_hash)) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "提案差异摘要校验不一致，已阻止生效。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请重新发起提案核对。",
      });
    }

    const workspaceRealPath = this.db.getProjectWorkspaceRealPath(projectId);
    normalizeAndValidateOutputDirScope(proposedState.outputDirScope, workspaceRealPath);
    for (const dir of proposedState.allowedInputDirs) {
      const rechecked = resolveAndValidateInputDir(dir.realPath, dir.label, workspaceRealPath, nowIso);
      if (rechecked.dirId !== dir.dirId) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `授权目录「${dir.label}」在确认前发生了路径变化，已拒绝生效。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请核查本地目录后重新生成提案。",
        });
      }
    }
    for (const script of proposedState.approvedScripts) {
      const check = verifyApprovedScriptIntegrity(script);
      if (check.status !== "verified") {
        throw new HubError({
          code: HUB_ERROR_CODES.SCRIPT_CHANGED,
          message: `脚本模板「${script.label}」在等待确认期间已变化或缺失（${check.statusNote}），已阻止生效。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请重新审阅脚本内容并生成新的核准提案。",
        });
      }
    }

    const nextVersion = current.policyVersion + 1;
    proposedState.policyVersion = nextVersion;
    proposedState.updatedAt = nowIso;

    this.db.runInTransaction(() => {
      this.persistPolicyStateInTx(proposedState, current.accountAlias, now, true, current);
      conn
        .prepare("UPDATE policy_proposals SET status = 'approved', resolved_at = ? WHERE proposal_id = ?")
        .run(nowIso, row.proposal_id);
      conn
        .prepare(
          "UPDATE policy_proposals SET status = 'superseded', resolved_at = ? WHERE project_id = ? AND status = 'pending' AND proposal_id != ?",
        )
        .run(nowIso, projectId, row.proposal_id);
      this.insertChangeHistoryInTx({
        projectId,
        policyVersion: nextVersion,
        changeKind: "proposal_approved",
        actor: "human_panel",
        proposalId: row.proposal_id,
        summary: `本人已核对并确认生效提案 ${row.proposal_id}（策略版本 v${nextVersion}，共 ${diffs.length} 项变更）。`,
        diffs,
        createdAt: nowIso,
      });
      this.db.appendProjectEventInTx(
        projectId,
        "policy_confirmed",
        `本人已确认策略变更提案 ${row.proposal_id}，策略升级至 v${nextVersion}。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();
    });

    const resolvedProposal: PendingPolicyProposalView = {
      proposalId: row.proposal_id,
      projectId: row.project_id,
      basePolicyVersion: Number(row.base_policy_version),
      challengeToken: row.challenge_token,
      diffHash: row.diff_hash,
      classification: row.classification,
      reason: row.reason,
      createdBy: row.created_by,
      status: "approved",
      diffs,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      resolvedAt: nowIso,
    };

    const refreshed = this.loadProjectPolicyState(projectId, now);
    const overview = this.buildPolicyOverview(refreshed, now);
    return {
      projectId,
      projectAlias: project.alias,
      decision: "approve",
      applied: true,
      policyVersion: nextVersion,
      message: `本人已确认生效提案 ${row.proposal_id}，当前策略版本升级至 v${nextVersion}。`,
      proposal: resolvedProposal,
      policy: overview,
    };
  }

  async previewPlan(input: HubPlanInput): Promise<PlanPreviewResult> {
    const projectId = validateProjectId(input.projectId);
    const project = this.db.getProjectById(projectId);
    if (!project) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "指定的项目不存在或尚未登记。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先登记或选择有效的项目后再运行零消费预检。",
      });
    }

    if (!input.steps || input.steps.length === 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "任务预检至少需要包含 1 个步骤。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请提供步骤列表（steps）以生成依赖拓扑与上界估算。",
      });
    }

    const goal = sanitizeDisplayText(input.goal, 400);
    if (!goal) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "任务目标（goal）不能为空。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请简述本次计划的目标。",
      });
    }

    // 1. Optionally expand multi-image / multi-video Flow requests into independent steps, then sort DAG
    const effectiveSteps = expandFlowMediaStepsIfRequested(
      input.steps,
      input.expandPerImage === true,
      input.expandPerVideo === true,
    );
    const { topologicalOrder, edges, stepMap } = this.sortStepDag(effectiveSteps);

    const now = this.clock();
    const nowIso = now.toISOString();
    const policy = this.loadProjectPolicyState(projectId, now);
    const workspaceRealPath = this.db.getProjectWorkspaceRealPath(projectId);
    const budgetConfigured = this.hasAnyConfiguredBudget(policy);

    const globalBlockers: PlanBlocker[] = [];
    const unknownItems: string[] = [];

    if (policy.revokedAt !== null) {
      globalBlockers.push({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "当前项目授权已被撤销，仅允许保存预检草稿，不可派发。",
        nextAction: "如需恢复执行，请发起新提案并由本人在右侧栏「预算」页确认。",
      });
    }

    if (!policy.accountAlias) {
      globalBlockers.push({
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "当前项目尚未绑定账号别名，无法确认扣用归属，不可派发。",
        nextAction: "请先在右侧栏「预算」页发起并本人确认绑定账号别名。",
      });
    }

    if (!budgetConfigured) {
      globalBlockers.push({
        code: HUB_ERROR_CODES.BUDGET_BLOCKED,
        message: "当前项目尚未设定任何平台预算上限（已保存零消费草稿与估算，禁止派发）。",
        nextAction: "请先通过 hub_policy 发起预算提案，并由本人在右侧栏「预算」页确认生效。",
      });
    }

    const outputValidation = validatePlanOutputDir(
      input.outputDir,
      policy.outputDirScope,
      workspaceRealPath,
    );
    if (!outputValidation.valid) {
      globalBlockers.push({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: outputValidation.reason ?? "输出目录超出当前项目已授权输出范围。",
        nextAction: `请将 outputDir 限定在当前项目安全输出子目录「${policy.outputDirScope}」内。`,
      });
    }

    // Per-unit accumulators (strictly keyed by `${platform}:${unitKey}`, NEVER mixed across units!)
    const unitAccMap = new Map<
      string,
      {
        platform: PlatformId;
        unitKey: string;
        unitLabel: string;
        scale: number;
        totalMinor: number;
        unknownCost: boolean;
        platformVerifiedAvailableMinor: number | null;
      }
    >();

    const recordUnitEstimate = (params: {
      platform: PlatformId;
      unitKey: string;
      unitLabel: string;
      scale: number;
      minorUnits: number | null;
      platformVerifiedAvailableMinor?: number | null;
    }) => {
      const mapKey = `${params.platform}:${params.unitKey}`;
      const existing = unitAccMap.get(mapKey);
      if (!existing) {
        unitAccMap.set(mapKey, {
          platform: params.platform,
          unitKey: params.unitKey,
          unitLabel: params.unitLabel,
          scale: params.scale,
          totalMinor: params.minorUnits ?? 0,
          unknownCost: params.minorUnits === null,
          platformVerifiedAvailableMinor: params.platformVerifiedAvailableMinor ?? null,
        });
      } else {
        if (params.minorUnits === null) {
          existing.unknownCost = true;
        } else {
          existing.totalMinor += params.minorUnits;
        }
        if (
          params.platformVerifiedAvailableMinor !== undefined &&
          params.platformVerifiedAvailableMinor !== null
        ) {
          existing.platformVerifiedAvailableMinor =
            existing.platformVerifiedAvailableMinor === null
              ? params.platformVerifiedAvailableMinor
              : Math.min(existing.platformVerifiedAvailableMinor, params.platformVerifiedAvailableMinor);
        }
      }
    };

    const stepPreviews: PlanStepPreview[] = [];
    const stepChannelInfos: StepExecutionChannelInfo[] = [];
    const usedPlatforms = new Set<PlatformId>();

    for (const stepId of topologicalOrder) {
      const step = stepMap.get(stepId)!;
      usedPlatforms.add(step.platform);

      if (ACTION_PLATFORM_MAP[step.action] !== step.platform) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `步骤「${step.stepId}」的动作 ${step.action} 与平台 ${step.platform} 不匹配。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请确保每个步骤的 platform 与 action 归属一致。",
        });
      }

      const stepBlockers: PlanBlocker[] = [];
      const estimatedCosts: PlanStepCostEstimate[] = [];
      const inputChecks: PlanStepInputCheck[] = [];
      let scriptCheck: PlanStepScriptCheck | undefined;

      if (!policy.allowedPlatforms.includes(step.platform)) {
        stepBlockers.push({
          code: HUB_ERROR_CODES.AUTH_REQUIRED,
          stepId,
          message: `步骤「${step.title}」需要 ${PLATFORM_LABELS[step.platform]}，但当前项目尚未授权启用该平台。`,
          nextAction: "请由本人在右侧栏「预算」页核准启用该平台。",
        });
      }

      if (!policy.allowedActions.includes(step.action)) {
        stepBlockers.push({
          code: HUB_ERROR_CODES.AUTH_REQUIRED,
          stepId,
          message: `步骤「${step.title}」请求的动作「${PLAN_ACTION_LABELS[step.action]}」未在当前项目授权列表中。`,
          nextAction: "请由本人在右侧栏「预算」页核准该动作。",
        });
      }

      // Validate attachments via realpathSync + sensitive file denylist
      for (const rawInputPath of step.inputs ?? []) {
        const check = resolveAndValidateAttachmentFile(rawInputPath, policy.allowedInputDirs);
        inputChecks.push({
          label: check.label,
          allowed: check.allowed,
          reason: check.reason,
        });
        if (!check.allowed) {
          stepBlockers.push({
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            stepId,
            message: `步骤「${step.title}」附件「${check.label}」未通过授权目录校验：${check.reason}`,
            nextAction: "请仅引用当前项目已授权目录中的非敏感真实文件。",
          });
        }
      }

      // Read-only quote lookup (zero external mutation side effects!)
      const quote = await this.quoteProvider.getStepQuote({
        projectId,
        platform: step.platform,
        action: step.action,
        modelId: step.modelId,
        hardware: step.hardware,
        // V10 (#30)
        highMem: step.highMem,
        count: step.count,
        maxDurationMinutes: step.maxDurationMinutes,
        creditPool: step.creditPool,
        durationSeconds: step.durationSeconds,
        resolution: step.resolution,
        aspectRatio: step.aspectRatio,
        // V15 (#35)
        videoInputMode:
          step.platform === "flow" && step.action === "flow:generate_video"
            ? resolveVideoInputModeForPolicy(step)
            : undefined,
      });

      if (step.platform === "colab") {
        if (step.action === "colab:run_script") {
          const requestedScriptId = step.scriptId?.trim() ?? "";
          if (!requestedScriptId) {
            scriptCheck = {
              scriptId: "missing",
              label: "未指定脚本模板",
              status: "unapproved",
              reason: "Colab 运行步骤必须绑定已核准的 scriptId。",
            };
            stepBlockers.push({
              code: HUB_ERROR_CODES.AUTH_REQUIRED,
              stepId,
              message: `步骤「${step.title}」未绑定已核准的脚本模板（scriptId）。`,
              nextAction: "请先登记并本人核准可运行脚本模板，并在步骤中引用其 scriptId。",
            });
          } else {
            const approved = policy.approvedScripts.find((s) => s.scriptId === requestedScriptId);
            if (!approved) {
              scriptCheck = {
                scriptId: requestedScriptId,
                label: "未在当前项目核准列表",
                status: "unapproved",
                reason: "脚本模板未在当前项目授权，或属于其他项目（严格项目隔离）。",
              };
              stepBlockers.push({
                code: HUB_ERROR_CODES.AUTH_REQUIRED,
                stepId,
                message: `步骤「${step.title}」引用的脚本 ${sanitizeDisplayText(requestedScriptId, 32)} 未在当前项目核准。`,
                nextAction: "请先为当前项目发起脚本核准提案并由本人确认。",
              });
            } else {
              const integrity = verifyApprovedScriptIntegrity(approved);
              scriptCheck = {
                scriptId: approved.scriptId,
                label: approved.label,
                status: integrity.status,
                expectedSha256: approved.sha256,
                actualSha256: integrity.actualSha256,
                reason: integrity.statusNote,
              };
              if (integrity.status !== "verified") {
                stepBlockers.push({
                  code: HUB_ERROR_CODES.SCRIPT_CHANGED,
                  stepId,
                  message: `步骤「${step.title}」脚本「${approved.label}」校验失败：${integrity.statusNote}`,
                  nextAction: "脚本内容已变更或文件缺失，请本人复查脚本后重新发起核准提案。",
                });
              }
            }
          }

          const concurrency = step.concurrency ?? 1;
          if (
            policy.colab.maxConcurrentRuntimes === null ||
            concurrency > policy.colab.maxConcurrentRuntimes
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.BUDGET_BLOCKED,
              stepId,
              message: `步骤「${step.title}」需占用 ${concurrency} 个并发 Colab 实例，超出当前上限（${
                policy.colab.maxConcurrentRuntimes === null
                  ? "未设定"
                  : `${policy.colab.maxConcurrentRuntimes} 个`
              }）。`,
              nextAction: "请降低并发需求，或由本人在右侧栏确认并发实例上限。",
            });
          }

          const isLongColabJob = isColabLongJobStep(step);
          // V12 (#32): Reusing a manual runtime routes through controlled CLI gates
          const reuseRuntimeId = step.reuseRuntimeId?.trim();
          const isCliControlled =
            step.executionChannel === "colab_cli" || isLongColabJob || Boolean(reuseRuntimeId);
          const allowedHardware = policy.colab.allowedHardware ?? [];
          const minReclaimMargin =
            policy.colab.minReclaimMarginMinutes ?? DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES;

          // V12 (#32): Pre-plan validation when reusing an active manual Colab runtime (zero new VM provision!)
          if (reuseRuntimeId) {
            let stdRow:
              | {
                  runtime_id: string;
                  project_id: string;
                  session_name: string;
                  hardware: string;
                  ownership: string;
                  status: string;
                  scheduled_stop_at: string;
                  reclaim_margin_minutes: number;
                }
              | undefined;
            try {
              stdRow = this.db
                .getConnection()
                .prepare(
                  `SELECT runtime_id, project_id, session_name, hardware, ownership, status, scheduled_stop_at, reclaim_margin_minutes
                   FROM colab_standalone_runtimes WHERE runtime_id = ?`,
                )
                .get(reuseRuntimeId) as typeof stdRow;
            } catch {
              stdRow = undefined;
            }
            if (!stdRow) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
                stepId,
                message: `步骤「${step.title}」指定的手动实例 ${sanitizeDisplayText(reuseRuntimeId, 64)} 不存在（禁止静默新开实例）。`,
                nextAction: "请刷新 Colab 状态并选择运行中的 Hub 自建实例。",
              });
            } else if (stdRow.project_id !== projectId || stdRow.ownership !== "hub_owned") {
              stepBlockers.push({
                code: HUB_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
                stepId,
                message: `步骤「${step.title}」指定的实例 ${sanitizeDisplayText(stdRow.session_name, 64)} 不属于当前项目或非 hub_owned。`,
                nextAction: "仅允许复用当前项目的 Hub 自建实例。",
              });
            } else if (stdRow.status !== "active") {
              stepBlockers.push({
                code: HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
                stepId,
                message: `步骤「${step.title}」指定的实例 ${sanitizeDisplayText(stdRow.session_name, 64)} 当前状态为「${stdRow.status}」，并非运行中（禁止偷偷新开实例）。`,
                nextAction: "请手动启动新实例，或先核实待释放实例状态。",
              });
            } else {
              if (step.hardware && step.hardware !== stdRow.hardware) {
                stepBlockers.push({
                  code: HUB_ERROR_CODES.AUTH_REQUIRED,
                  stepId,
                  message: `步骤「${step.title}」硬件要求（${step.hardware}）与目标实例（${stdRow.hardware}）不匹配。`,
                  nextAction: "请将步骤硬件改为与目标实例一致，或手动启动匹配规格的新实例。",
                });
              }
              const deadlineMs = Date.parse(stdRow.scheduled_stop_at);
              const strictMargin = Math.max(minReclaimMargin, Number(stdRow.reclaim_margin_minutes ?? 0));
              const remainingMin = Number.isFinite(deadlineMs)
                ? (deadlineMs - this.clock().getTime()) / 60_000
                : -1;
              if (remainingMin <= strictMargin) {
                stepBlockers.push({
                  code: HUB_ERROR_CODES.BUDGET_BLOCKED,
                  stepId,
                  message: `步骤「${step.title}」目标实例距原回收期限（${stdRow.scheduled_stop_at}）剩余不足 ${strictMargin} 分钟回收余量（绝不延长原期限）。`,
                  nextAction: "请先释放当前实例，或重新评估时长并手动开机。",
                });
              } else if (
                step.scriptTimeoutMinutes !== undefined &&
                remainingMin < step.scriptTimeoutMinutes + strictMargin
              ) {
                stepBlockers.push({
                  code: HUB_ERROR_CODES.BUDGET_BLOCKED,
                  stepId,
                  message: `步骤「${step.title}」脚本超时 ${step.scriptTimeoutMinutes} 分钟 + 回收余量 ${strictMargin} 分钟超出目标实例原回收期限（${stdRow.scheduled_stop_at}）剩余时长。`,
                  nextAction: "请缩短 scriptTimeoutMinutes，原回收期限不可被保留选项延长。",
                });
              }
            }
          }

          if (isLongColabJob && step.requiredInputsCount !== undefined) {
            const providedCount = step.inputs?.length ?? 0;
            if (providedCount < step.requiredInputsCount) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.POLICY_CONFLICT,
                stepId,
                message: `步骤「${step.title}」要求至少 ${step.requiredInputsCount} 份已就绪输入素材，当前仅提供 ${providedCount} 份；素材未齐前严禁提前开启云端算力实例。`,
                nextAction: "请等待全部上游/本地素材齐全并可读后再重新预检与启动。",
              });
            }
          }

          if (isCliControlled) {
            if (this.colabEligibilityChecker) {
              const elig = this.colabEligibilityChecker({
                projectId,
                requiredAction: "colab:run_script",
                requestedHardware: step.hardware,
                legacyWindowsBooleanFlag: Boolean(policy.colab.windowsExecutionVerified),
              });
              if (!elig.canLaunchNormal) {
                stepBlockers.push({
                  code: elig.blockingCode ?? HUB_ERROR_CODES.READ_ONLY_BLOCKED,
                  stepId,
                  message:
                    elig.blockingReason ??
                    `步骤「${step.title}」当前不具备普通 Colab 开机资格，已拦截自动创建算力实例。`,
                  nextAction: elig.nextAction,
                });
              }
            } else if (!policy.colab.windowsExecutionVerified) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
                stepId,
                message: `步骤「${step.title}」请求通过本机 Colab CLI 执行，但当前项目尚未完成 Windows 执行渠道核验授权（windowsExecutionVerified=false），当前明确保留「仅只读（readonly）」级别，已拦截自动创建算力实例。`,
                nextAction:
                  "请保持只读模式，或在右侧栏「预算」页由本人确认最小测试预算、允许硬件与 windowsExecutionVerified 后，使用受监督最小校准验证入口执行短任务。",
              });
            }
          }

          if (step.hardware === "unknown" || (isCliControlled && !step.hardware)) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.AUTH_REQUIRED,
              stepId,
              message: `步骤「${step.title}」未指定合法的 Colab 硬件类型（当前：${step.hardware ?? "未指定"}），禁止向 Colab 申请未核实硬件。`,
              nextAction: "请明确指定允许的硬件类型（如 cpu 或 t4）并在项目策略中核准。",
            });
          } else if (
            step.hardware &&
            (isCliControlled || allowedHardware.length > 0) &&
            !allowedHardware.includes(step.hardware)
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.AUTH_REQUIRED,
              stepId,
              message: `步骤「${step.title}」请求的 Colab 硬件类型（${step.hardware}）不在当前项目允许硬件白名单内（当前允许：${
                allowedHardware.length > 0 ? allowedHardware.join("、") : "未授权"
              }）。`,
              nextAction: "请切换为已授权硬件类型，或由本人在右侧栏「预算」页核准允许硬件列表。",
            });
          }

          const provisionMargin = isLongColabJob ? (step.provisionMarginMinutes ?? 1) : 0;
          const downloadMargin = isLongColabJob ? (step.downloadMarginMinutes ?? 1) : 0;
          const effectiveReclaimMargin = step.reclaimMarginMinutes ?? minReclaimMargin;
          const totalLifecycleOverhead = provisionMargin + downloadMargin + effectiveReclaimMargin;

          if (
            step.reclaimMarginMinutes !== undefined &&
            step.reclaimMarginMinutes < minReclaimMargin
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.BUDGET_BLOCKED,
              stepId,
              message: `步骤「${step.title}」指定的回收余量（${step.reclaimMarginMinutes} 分钟）低于最低安全要求（${minReclaimMargin} 分钟），无法覆盖启动、下载与停机释放余量，已拦截。`,
              nextAction: `请确保 Colab 最长运行时长中至少预留 ${minReclaimMargin} 分钟回收余量。`,
            });
          } else if (
            isLongColabJob &&
            step.maxDurationMinutes !== undefined &&
            step.maxDurationMinutes <= totalLifecycleOverhead
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.BUDGET_BLOCKED,
              stepId,
              message: `步骤「${step.title}」全周期时长（${step.maxDurationMinutes} 分钟）不足以覆盖启动（${provisionMargin} 分钟）+ 检查点下载（${downloadMargin} 分钟）+ 回收余量（${effectiveReclaimMargin} 分钟）合计 ${totalLifecycleOverhead} 分钟，缺少有效运行窗口，已拦截。`,
              nextAction: `请将 maxDurationMinutes 提高至大于 ${totalLifecycleOverhead} 分钟，确保完整覆盖启动、运行、下载与回收余量。`,
            });
          } else if (
            isLongColabJob &&
            step.scriptTimeoutMinutes !== undefined &&
            step.maxDurationMinutes !== undefined &&
            step.scriptTimeoutMinutes + totalLifecycleOverhead > step.maxDurationMinutes
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.BUDGET_BLOCKED,
              stepId,
              message: `步骤「${step.title}」启动（${provisionMargin}m）+ 运行（${step.scriptTimeoutMinutes}m）+ 检查点下载（${downloadMargin}m）+ 回收余量（${effectiveReclaimMargin}m）合计超过最长占用时长 ${step.maxDurationMinutes} 分钟，已拦截。`,
              nextAction: "请增大 maxDurationMinutes 或缩短运行窗口，确保预算覆盖全周期并保留回收余量。",
            });
          } else if (
            isCliControlled &&
            step.maxDurationMinutes !== undefined &&
            step.maxDurationMinutes <= minReclaimMargin
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.BUDGET_BLOCKED,
              stepId,
              message: `步骤「${step.title}」的最长运行时长（${step.maxDurationMinutes} 分钟）不足以覆盖最低回收余量（${minReclaimMargin} 分钟），已拦截。`,
              nextAction: `请将 maxDurationMinutes 提高至大于 ${minReclaimMargin} 分钟并确保预算充足。`,
            });
          } else if (
            step.scriptTimeoutMinutes !== undefined &&
            step.maxDurationMinutes !== undefined &&
            step.maxDurationMinutes - step.scriptTimeoutMinutes < minReclaimMargin
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.BUDGET_BLOCKED,
              stepId,
              message: `步骤「${step.title}」最长运行时长（${step.maxDurationMinutes} 分钟）减去脚本超时（${step.scriptTimeoutMinutes} 分钟）后剩余回收余量不足 ${minReclaimMargin} 分钟，已拦截。`,
              nextAction: `请缩短 scriptTimeoutMinutes 或提高 maxDurationMinutes 以保留不少于 ${minReclaimMargin} 分钟的下载与停机余量。`,
            });
          }

          if (step.maxDurationMinutes === undefined || step.maxDurationMinutes <= 0) {
            unknownItems.push(`步骤「${step.title}」未提供最长运行分钟数，无法估算 Colab 时长与 CU 上界。`);
            estimatedCosts.push({
              platform: "colab",
              unitKey: "duration_minutes",
              unitLabel: "分钟",
              scale: UNIT_SCALES.colabDurationMinutes,
              minorUnits: null,
              displayValue: "未知（COST_UNKNOWN）",
              source: "unknown",
              formula: "缺少 maxDurationMinutes",
            });
            recordUnitEstimate({
              platform: "colab",
              unitKey: "duration_minutes",
              unitLabel: "分钟",
              scale: UNIT_SCALES.colabDurationMinutes,
              minorUnits: null,
            });
            stepBlockers.push({
              code: HUB_ERROR_CODES.COST_UNKNOWN,
              stepId,
              message: `步骤「${step.title}」缺少最长运行分钟数（maxDurationMinutes），无法确定成本上界。`,
              nextAction: "请补充包含启动、运行、下载与回收余量在内的最长运行分钟数。",
            });
          } else {
            const durationMinor = toEstimateMinorCeil(
              step.maxDurationMinutes,
              UNIT_SCALES.colabDurationMinutes,
            );
            estimatedCosts.push({
              platform: "colab",
              unitKey: "duration_minutes",
              unitLabel: "分钟",
              scale: UNIT_SCALES.colabDurationMinutes,
              minorUnits: durationMinor,
              displayValue: formatMinorUnits(durationMinor, UNIT_SCALES.colabDurationMinutes, "分钟"),
              source: "caller_upper_bound",
              formula: `ceil(${step.maxDurationMinutes} 分钟)`,
            });
            recordUnitEstimate({
              platform: "colab",
              unitKey: "duration_minutes",
              unitLabel: "分钟",
              scale: UNIT_SCALES.colabDurationMinutes,
              minorUnits: durationMinor,
            });

            // Compute CU upper bound = ceil(rateMinorPerHour * durationMinutes / 60)
            const quoteRateMinor =
              quote.known &&
              quote.colabCuPerHourMinor !== undefined &&
              quote.colabCuPerHourMinor !== null &&
              quote.colabCuPerHourMinor > 0
                ? Math.ceil(quote.colabCuPerHourMinor)
                : null;
            const callerRateMinor =
              step.cuRateUpperBound !== undefined && step.cuRateUpperBound > 0
                ? toEstimateMinorCeil(step.cuRateUpperBound, UNIT_SCALES.colabCu)
                : null;

            const effectiveRateMinor =
              quoteRateMinor !== null && callerRateMinor !== null
                ? Math.max(quoteRateMinor, callerRateMinor)
                : (quoteRateMinor ?? callerRateMinor);

            if (effectiveRateMinor === null) {
              unknownItems.push(
                `步骤「${step.title}」Colab 算力费率上界未知（COST_UNKNOWN），无法核算 CU 上界。`,
              );
              estimatedCosts.push({
                platform: "colab",
                unitKey: "cu",
                unitLabel: "CU",
                scale: UNIT_SCALES.colabCu,
                minorUnits: null,
                displayValue: "未知（COST_UNKNOWN）",
                source: "unknown",
                formula: "费率上界未知",
              });
              recordUnitEstimate({
                platform: "colab",
                unitKey: "cu",
                unitLabel: "CU",
                scale: UNIT_SCALES.colabCu,
                minorUnits: null,
                platformVerifiedAvailableMinor: quote.platformVerifiedAvailableMinor,
              });
              stepBlockers.push({
                code: HUB_ERROR_CODES.COST_UNKNOWN,
                stepId,
                message: `步骤「${step.title}」Colab 费率上界未知（COST_UNKNOWN），禁止无人值守派发。`,
                nextAction: "请先获取已核实的硬件费率上界，或通过受监督校准任务测定后再规划。",
              });
            } else {
              const cuMinor = Math.ceil((effectiveRateMinor * durationMinor) / 60);
              const rateDisplay = formatMinorUnits(effectiveRateMinor, UNIT_SCALES.colabCu, "CU/h");
              const runWindowMin = Math.max(0, durationMinor - totalLifecycleOverhead);
              const cuFormula = isLongColabJob
                ? `全周期 ceil(${rateDisplay} × ${durationMinor}/60 h)（启动 ${provisionMargin}m + 运行 ≤${runWindowMin}m + 下载 ${downloadMargin}m + 回收 ${effectiveReclaimMargin}m）`
                : `ceil(${rateDisplay} × ${durationMinor}/60 h)`;
              estimatedCosts.push({
                platform: "colab",
                unitKey: "cu",
                unitLabel: "CU",
                scale: UNIT_SCALES.colabCu,
                minorUnits: cuMinor,
                displayValue: formatMinorUnits(cuMinor, UNIT_SCALES.colabCu, "CU"),
                source: quoteRateMinor !== null ? "quote_verified" : "caller_upper_bound",
                formula: cuFormula,
              });
              recordUnitEstimate({
                platform: "colab",
                unitKey: "cu",
                unitLabel: "CU",
                scale: UNIT_SCALES.colabCu,
                minorUnits: cuMinor,
                platformVerifiedAvailableMinor: quote.platformVerifiedAvailableMinor,
              });
            }
          }
        } else if (step.action === "colab:provision_runtime") {
          // V10 (#30): Standalone script-less Colab runtime provisioning (NO scriptId required!)
          const concurrency = step.concurrency ?? 1;
          if (
            policy.colab.maxConcurrentRuntimes === null ||
            concurrency > policy.colab.maxConcurrentRuntimes
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.BUDGET_BLOCKED,
              stepId,
              message: `步骤「${step.title}」需占用 ${concurrency} 个并发 Colab 实例，超出当前上限（${
                policy.colab.maxConcurrentRuntimes === null
                  ? "未设定"
                  : `${policy.colab.maxConcurrentRuntimes} 个`
              }）。`,
              nextAction: "请降低并发需求，或由本人在「设置 → 预算」确认并发实例上限。",
            });
          }

          const isCliControlled = step.executionChannel !== "simulated";
          const allowedHardware = policy.colab.allowedHardware ?? [];
          const minReclaimMargin =
            policy.colab.minReclaimMarginMinutes ?? DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES;

          if (isCliControlled) {
            if (this.colabEligibilityChecker) {
              const elig = this.colabEligibilityChecker({
                projectId,
                requiredAction: "colab:provision_runtime",
                requestedHardware: step.hardware,
                legacyWindowsBooleanFlag: Boolean(policy.colab.windowsExecutionVerified),
              });
              if (!elig.canLaunchNormal) {
                stepBlockers.push({
                  code: elig.blockingCode ?? HUB_ERROR_CODES.READ_ONLY_BLOCKED,
                  stepId,
                  message:
                    elig.blockingReason ??
                    `步骤「${step.title}」当前不具备普通 Colab 开机资格，已拦截独立开机。`,
                  nextAction: elig.nextAction,
                });
              }
            } else if (!policy.colab.windowsExecutionVerified) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
                stepId,
                message: `步骤「${step.title}」请求独立启动 Colab 运行时，但当前 Windows 执行渠道尚未核验（windowsExecutionVerified=false），当前保持只读并已拦截真实开机。`,
                nextAction:
                  "请保持只读模式，或在当前任务面板由本人确认允许硬件、最小预算与 windowsExecutionVerified 后先执行受监督最小校准验证。",
              });
            }
          }

          if (step.hardware === "v100") {
            stepBlockers.push({
              code: HUB_ERROR_CODES.CHANNEL_UNAVAILABLE,
              stepId,
              message: `步骤「${step.title}」请求 V100 硬件，但当前 google-colab-cli 不支持 V100 参数，已拦截防止隐式回退至 A100。`,
              nextAction: "请选择当前 CLI 支持的硬件（cpu / t4 / l4 / a100 / tpu）。",
            });
          } else if (!step.hardware || step.hardware === "unknown") {
            stepBlockers.push({
              code: HUB_ERROR_CODES.AUTH_REQUIRED,
              stepId,
              message: `步骤「${step.title}」未指定合法的 Colab 硬件类型（当前：${step.hardware ?? "未指定"}）。`,
              nextAction: "请明确指定受支持的硬件类型（cpu / t4 / l4 / a100 / tpu）。",
            });
          } else if (
            isCliControlled &&
            (allowedHardware.length === 0 || !allowedHardware.includes(step.hardware))
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.AUTH_REQUIRED,
              stepId,
              message: `步骤「${step.title}」请求的硬件（${step.hardware}）不在当前允许硬件白名单内（当前允许：${
                allowedHardware.length > 0 ? allowedHardware.join("、") : "未授权"
              }）。`,
              nextAction: "请切换为已授权硬件，或在「设置 → 预算」中核准该硬件。",
            });
          }

          if (step.highMem && step.hardware === "tpu") {
            stepBlockers.push({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              stepId,
              message: `步骤「${step.title}」TPU 运行时不支持高内存（--high-mem）选项。`,
              nextAction: "请取消勾选高内存，或切换为 CPU / T4 / L4 / A100。",
            });
          }

          const effectiveReclaimMargin = step.reclaimMarginMinutes ?? minReclaimMargin;
          if (effectiveReclaimMargin < minReclaimMargin) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.BUDGET_BLOCKED,
              stepId,
              message: `步骤「${step.title}」回收余量（${effectiveReclaimMargin} 分钟）低于最低安全要求（${minReclaimMargin} 分钟）。`,
              nextAction: `请保留至少 ${minReclaimMargin} 分钟回收余量。`,
            });
          } else if (
            step.maxDurationMinutes !== undefined &&
            step.maxDurationMinutes <= effectiveReclaimMargin
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.BUDGET_BLOCKED,
              stepId,
              message: `步骤「${step.title}」最长运行时长（${step.maxDurationMinutes} 分钟）必须大于回收余量（${effectiveReclaimMargin} 分钟）。`,
              nextAction: `请增大 maxDurationMinutes，确保保留不少于 ${effectiveReclaimMargin} 分钟回收余量。`,
            });
          }

          if (step.maxDurationMinutes === undefined || step.maxDurationMinutes <= 0) {
            unknownItems.push(`步骤「${step.title}」未提供最长运行分钟数，无法估算时长与 CU 上界。`);
            estimatedCosts.push({
              platform: "colab",
              unitKey: "duration_minutes",
              unitLabel: "分钟",
              scale: UNIT_SCALES.colabDurationMinutes,
              minorUnits: null,
              displayValue: "未知（COST_UNKNOWN）",
              source: "unknown",
              formula: "缺少 maxDurationMinutes",
            });
            recordUnitEstimate({
              platform: "colab",
              unitKey: "duration_minutes",
              unitLabel: "分钟",
              scale: UNIT_SCALES.colabDurationMinutes,
              minorUnits: null,
            });
            stepBlockers.push({
              code: HUB_ERROR_CODES.COST_UNKNOWN,
              stepId,
              message: `步骤「${step.title}」缺少最长运行分钟数（maxDurationMinutes）。`,
              nextAction: "请补充包含回收余量在内的最长运行分钟数。",
            });
          } else {
            const durationMinor = toEstimateMinorCeil(
              step.maxDurationMinutes,
              UNIT_SCALES.colabDurationMinutes,
            );
            estimatedCosts.push({
              platform: "colab",
              unitKey: "duration_minutes",
              unitLabel: "分钟",
              scale: UNIT_SCALES.colabDurationMinutes,
              minorUnits: durationMinor,
              displayValue: formatMinorUnits(durationMinor, UNIT_SCALES.colabDurationMinutes, "分钟"),
              source: "caller_upper_bound",
              formula: `ceil(${step.maxDurationMinutes} 分钟)（含回收余量 ${effectiveReclaimMargin} 分钟）`,
            });
            recordUnitEstimate({
              platform: "colab",
              unitKey: "duration_minutes",
              unitLabel: "分钟",
              scale: UNIT_SCALES.colabDurationMinutes,
              minorUnits: durationMinor,
            });

            const quoteRateMinor =
              quote.known &&
              quote.colabCuPerHourMinor !== undefined &&
              quote.colabCuPerHourMinor !== null &&
              quote.colabCuPerHourMinor > 0
                ? Math.ceil(quote.colabCuPerHourMinor)
                : null;
            const callerRateMinor =
              step.cuRateUpperBound !== undefined && step.cuRateUpperBound > 0
                ? toEstimateMinorCeil(step.cuRateUpperBound, UNIT_SCALES.colabCu)
                : null;
            const effectiveRateMinor =
              quoteRateMinor !== null && callerRateMinor !== null
                ? Math.max(quoteRateMinor, callerRateMinor)
                : (quoteRateMinor ?? callerRateMinor);

            if (effectiveRateMinor === null) {
              unknownItems.push(`步骤「${step.title}」Colab 独立开机费率上界未知（COST_UNKNOWN）。`);
              estimatedCosts.push({
                platform: "colab",
                unitKey: "cu",
                unitLabel: "CU",
                scale: UNIT_SCALES.colabCu,
                minorUnits: null,
                displayValue: "未知（COST_UNKNOWN）",
                source: "unknown",
                formula: "费率上界未知",
              });
              recordUnitEstimate({
                platform: "colab",
                unitKey: "cu",
                unitLabel: "CU",
                scale: UNIT_SCALES.colabCu,
                minorUnits: null,
                platformVerifiedAvailableMinor: quote.platformVerifiedAvailableMinor,
              });
              stepBlockers.push({
                code: HUB_ERROR_CODES.COST_UNKNOWN,
                stepId,
                message: `步骤「${step.title}」Colab 独立开机费率上界未知（COST_UNKNOWN）。`,
                nextAction: "请选择支持并有保守费率上界的硬件规格。",
              });
            } else {
              const cuMinor = Math.ceil((effectiveRateMinor * durationMinor) / 60);
              const rateDisplay = formatMinorUnits(effectiveRateMinor, UNIT_SCALES.colabCu, "CU/h");
              estimatedCosts.push({
                platform: "colab",
                unitKey: "cu",
                unitLabel: "CU",
                scale: UNIT_SCALES.colabCu,
                minorUnits: cuMinor,
                displayValue: formatMinorUnits(cuMinor, UNIT_SCALES.colabCu, "CU"),
                source: quoteRateMinor !== null ? "quote_verified" : "caller_upper_bound",
                formula: `ceil(${rateDisplay} × ${durationMinor}/60 h)${step.highMem ? " · 高内存上界" : ""}`,
              });
              recordUnitEstimate({
                platform: "colab",
                unitKey: "cu",
                unitLabel: "CU",
                scale: UNIT_SCALES.colabCu,
                minorUnits: cuMinor,
                platformVerifiedAvailableMinor: quote.platformVerifiedAvailableMinor,
              });
            }
          }
        }
      } else if (step.platform === "flow") {
        const count = step.count ?? 1;
        if (!Number.isInteger(count) || count < 1) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: `步骤「${step.title}」的生成数量必须为正整数。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请指定不少于 1 的整数数量。",
          });
        }

        // Hard Flow-only channel lock & allowed image model / aspect / dimension whitelists
        if (step.provider !== undefined && step.provider.trim().toLowerCase() !== "flow") {
          stepBlockers.push({
            code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
            stepId,
            message: `步骤「${step.title}」请求切换至非 Flow 渠道（${sanitizeDisplayText(
              step.provider,
              48,
            )}），已硬性拦截（仅允许 Flow 渠道，付费 API 回退 = 0）。`,
            nextAction: "请移除非 Flow 提供方配置，仅通过 Google Flow 会员渠道执行。",
          });
        }

        if (step.action === "flow:generate_image") {
          if (step.modelId !== undefined) {
            // V13 (#33): Normalize UI/Agent model aliases ("Nano Banana" -> "nano-banana", etc.)
            const normalizedModel = normalizeFlowImageModelAlias(step.modelId);
            if (!ALLOWED_FLOW_MODEL_SET.has(normalizedModel)) {
              const isPaidLike = PAID_OR_NON_FLOW_MODEL_RE.test(normalizedModel);
              stepBlockers.push({
                code: isPaidLike ? HUB_ERROR_CODES.BILLING_RISK_BLOCKED : HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: isPaidLike
                  ? `步骤「${step.title}」指定的模型「${sanitizeDisplayText(
                      step.modelId,
                      64,
                    )}」属于非 Flow / 疑似付费 API 模型，已硬性拦截（付费 API 回退 = 0）。`
                  : `步骤「${step.title}」指定的图片模型「${sanitizeDisplayText(
                      step.modelId,
                      64,
                    )}」不在允许的 Flow 图片模型白名单内（允许：${ALLOWED_FLOW_IMAGE_MODELS.join("、")}）。`,
                nextAction: `请选用允许的 Flow 图片模型（如 ${ALLOWED_FLOW_IMAGE_MODELS.slice(0, 4).join(" / ")}）。`,
              });
            }
          }

          if (step.aspectRatio !== undefined) {
            const normalizedRatio = step.aspectRatio.trim();
            if (!ALLOWED_FLOW_ASPECT_SET.has(normalizedRatio)) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: `步骤「${step.title}」指定的输出宽高比「${sanitizeDisplayText(
                  step.aspectRatio,
                  24,
                )}」不在 Flow 白名单内（允许：${ALLOWED_FLOW_ASPECT_RATIOS.join("、")}）。`,
                nextAction: "请调整为支持的 Flow 图片宽高比（如 1:1、3:4、16:9）。",
              });
            }
          }

          if (
            (step.outputWidth !== undefined &&
              (!Number.isInteger(step.outputWidth) || step.outputWidth < 16 || step.outputWidth > 4096)) ||
            (step.outputHeight !== undefined &&
              (!Number.isInteger(step.outputHeight) || step.outputHeight < 16 || step.outputHeight > 4096))
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              stepId,
              message: `步骤「${step.title}」的输出像素宽高超出允许范围（需为 16 至 4096 的整数）。`,
              nextAction: "请提供合法的输出像素尺寸或仅指定白名单宽高比。",
            });
          }
        }

        if (step.action === "flow:generate_video") {
          if (step.modelId !== undefined) {
            const normalizedModel = step.modelId.trim().toLowerCase();
            if (ALLOWED_FLOW_MODEL_SET.has(normalizedModel)) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.POLICY_CONFLICT,
                stepId,
                message: `步骤「${step.title}」将图片模型「${sanitizeDisplayText(
                  step.modelId,
                  64,
                )}」用于视频生成：严禁复用图片模型或图片报价来执行 Flow 视频任务。`,
                nextAction: `请选用允许的 Flow 视频模型（${ALLOWED_FLOW_VIDEO_MODELS.join(" / ")}）并独立核价。`,
              });
            } else if (!ALLOWED_FLOW_VIDEO_MODEL_SET.has(normalizedModel)) {
              const isPaidLike = PAID_OR_NON_FLOW_MODEL_RE.test(normalizedModel);
              stepBlockers.push({
                code: isPaidLike ? HUB_ERROR_CODES.BILLING_RISK_BLOCKED : HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: isPaidLike
                  ? `步骤「${step.title}」指定的视频模型「${sanitizeDisplayText(
                      step.modelId,
                      64,
                    )}」属于非 Flow / 疑似付费 API 模型，已硬性拦截（付费 API 回退 = 0）。`
                  : `步骤「${step.title}」指定的视频模型「${sanitizeDisplayText(
                      step.modelId,
                      64,
                    )}」不在允许的 Flow 视频模型白名单内（允许：${ALLOWED_FLOW_VIDEO_MODELS.join("、")}）。`,
                nextAction: `请选用允许的 Flow 视频模型（如 ${ALLOWED_FLOW_VIDEO_MODELS.slice(0, 4).join(" / ")}）。`,
              });
            }
          }

          if (
            step.durationSeconds !== undefined &&
            (!Number.isInteger(step.durationSeconds) ||
              !ALLOWED_FLOW_VIDEO_DURATION_SET.has(step.durationSeconds))
          ) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              stepId,
              message: `步骤「${step.title}」指定的视频时长（${String(
                step.durationSeconds,
              )}s）不在 Flow 白名单内（允许：${ALLOWED_FLOW_VIDEO_DURATIONS_SECONDS.map(
                (d) => `${d}s`,
              ).join("、")}）。`,
              nextAction: "请选择允许的视频时长（4s、5s 或 8s）并重新核价。",
            });
          }

          if (step.resolution !== undefined) {
            const normRes = step.resolution.trim().toLowerCase();
            if (!ALLOWED_FLOW_VIDEO_RESOLUTION_SET.has(normRes)) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: `步骤「${step.title}」指定的视频分辨率「${sanitizeDisplayText(
                  step.resolution,
                  24,
                )}」不在 Flow 白名单内（允许：${ALLOWED_FLOW_VIDEO_RESOLUTIONS.join("、")}）。`,
                nextAction: "请选择允许的视频分辨率（720p 或 1080p）并重新核价。",
              });
            }
          }

          if (step.aspectRatio !== undefined) {
            const normAspect = step.aspectRatio.trim();
            if (!ALLOWED_FLOW_VIDEO_ASPECT_SET.has(normAspect)) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: `步骤「${step.title}」指定的视频宽高比「${sanitizeDisplayText(
                  step.aspectRatio,
                  24,
                )}」不在 Flow 视频白名单内（允许：${ALLOWED_FLOW_VIDEO_ASPECT_RATIOS.join("、")}）。`,
                nextAction: "请选择支持的 Flow 视频宽高比（16:9、9:16 或 1:1）。",
              });
            }
          }

          // V15 (#35): Four video input modes, compatibility matrix, authorized image validation & spec-bound quote checks
          const vidModel = (step.modelId ?? DEFAULT_FLOW_VIDEO_MODEL).trim().toLowerCase();
          const vidDuration = step.durationSeconds ?? DEFAULT_FLOW_VIDEO_DURATION_SECONDS;
          const vidRes = (step.resolution ?? DEFAULT_FLOW_VIDEO_RESOLUTION).trim().toLowerCase();
          const vidAspect = (step.aspectRatio ?? DEFAULT_FLOW_VIDEO_ASPECT_RATIO).trim();
          const vidMode = resolveVideoInputModeForPolicy(step);

          if (!FLOW_VIDEO_INPUT_MODE_SET.has(vidMode)) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              stepId,
              message: `步骤「${step.title}」的视频输入模式「${sanitizeDisplayText(
                String(vidMode),
                32,
              )}」不受支持。`,
              nextAction: "请选择 text_to_video / image_to_video / first_last_frame / reference_assets。",
            });
          } else if (
            ALLOWED_FLOW_VIDEO_MODEL_SET.has(vidModel) &&
            ALLOWED_FLOW_VIDEO_DURATION_SET.has(vidDuration) &&
            ALLOWED_FLOW_VIDEO_RESOLUTION_SET.has(vidRes) &&
            ALLOWED_FLOW_VIDEO_ASPECT_SET.has(vidAspect)
          ) {
            const compat = checkFlowVideoSpecCompatibility({
              modelId: vidModel,
              durationSeconds: vidDuration,
              resolution: vidRes,
              aspectRatio: vidAspect,
              videoInputMode: vidMode,
            });
            if (!compat.ok) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: `步骤「${step.title}」视频规格不兼容：${compat.reason}`,
                nextAction: compat.nextAction,
              });
            }
          }

          // Validate mode-specific image file inputs
          const checkSingleVideoImage = (rawPath: string, roleLabel: string): void => {
            const authCheck = resolveAndValidateAttachmentFile(rawPath, policy.allowedInputDirs);
            inputChecks.push({
              label: authCheck.label,
              allowed: authCheck.allowed,
              reason: authCheck.reason,
            });
            if (!authCheck.allowed) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.PATH_FORBIDDEN,
                stepId,
                message: `步骤「${step.title}」${roleLabel}「${authCheck.label}」未通过授权目录校验：${authCheck.reason}`,
                nextAction: "请仅引用当前项目已授权目录中的非敏感图片文件。",
              });
              return;
            }
            const realPath = fs.realpathSync(rawPath.trim());
            const imgCheck = checkImageMagicHeader(realPath);
            if (!imgCheck.ok) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: `步骤「${step.title}」${roleLabel}「${authCheck.label}」无效：${imgCheck.reason}`,
                nextAction: "请提供可读的 PNG / JPEG / WebP 图片文件。",
              });
            }
          };

          if (vidMode === "text_to_video") {
            if (
              step.startFramePath?.trim() ||
              step.endFramePath?.trim() ||
              (step.referenceAssetPaths && step.referenceAssetPaths.length > 0)
            ) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: `步骤「${step.title}」选择「文字生成」模式，但传入了首帧/尾帧/参考图文件，输入与模式不兼容。`,
                nextAction: "请移除图片附件，或切换至对应视觉输入模式。",
              });
            }
          } else if (vidMode === "image_to_video") {
            const sourcePath = step.startFramePath?.trim() || step.inputs?.[0]?.trim();
            if (!sourcePath) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: `步骤「${step.title}」选择「图片生视频」模式，但缺少 1 张已授权图片文件。`,
                nextAction: "请提供 startFramePath 或 inputs[0] 后重新核价。",
              });
            } else if (step.startFramePath?.trim()) {
              checkSingleVideoImage(step.startFramePath.trim(), "首帧图片");
            }
            if (step.endFramePath?.trim()) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: `步骤「${step.title}」选择「图片生视频」模式，但传入了尾帧；如需首尾帧过渡请切换为 first_last_frame。`,
                nextAction: "请移除 endFramePath 或切换至首尾帧过渡模式。",
              });
            }
          } else if (vidMode === "first_last_frame") {
            const startPath = step.startFramePath?.trim() || step.inputs?.[0]?.trim();
            const endPath = step.endFramePath?.trim() || step.inputs?.[1]?.trim();
            if (!startPath || !endPath) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: `步骤「${step.title}」选择「首尾帧过渡」模式，必须同时提供首帧与尾帧图片（当前${
                  !startPath ? "缺少首帧" : "缺少尾帧"
                }）。`,
                nextAction: "请补齐 startFramePath 与 endFramePath 后重新核价。",
              });
            }
            if (step.startFramePath?.trim()) {
              checkSingleVideoImage(step.startFramePath.trim(), "首帧图片");
            }
            if (step.endFramePath?.trim()) {
              checkSingleVideoImage(step.endFramePath.trim(), "尾帧图片");
            }
          } else if (vidMode === "reference_assets") {
            const refs = (
              step.referenceAssetPaths && step.referenceAssetPaths.length > 0
                ? step.referenceAssetPaths
                : (step.inputs ?? [])
            )
              .map((p) => p.trim())
              .filter(Boolean);
            if (refs.length === 0) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: `步骤「${step.title}」选择「角色/素材参考」模式，但未提供参考图片（需 1–${FLOW_VIDEO_MAX_REFERENCE_ASSETS} 张）。`,
                nextAction: `请提供 1–${FLOW_VIDEO_MAX_REFERENCE_ASSETS} 张已授权参考图。`,
              });
            } else if (refs.length > FLOW_VIDEO_MAX_REFERENCE_ASSETS) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.INVALID_INPUT,
                stepId,
                message: `步骤「${step.title}」提供了 ${refs.length} 张参考图，超出上限（最多 ${FLOW_VIDEO_MAX_REFERENCE_ASSETS} 张）。`,
                nextAction: `请精简至 1–${FLOW_VIDEO_MAX_REFERENCE_ASSETS} 张参考图。`,
              });
            }
            if (step.referenceAssetPaths && step.referenceAssetPaths.length > 0) {
              for (const refPath of step.referenceAssetPaths) {
                checkSingleVideoImage(refPath, "参考素材");
              }
            }
          }

          // Canonical specKey anti-reuse check (NEVER reuse image quote or another video spec quote!)
          const canonicalSpecKey = computeFlowVideoSpecKey({
            modelId: vidModel,
            durationSeconds: vidDuration,
            resolution: vidRes,
            aspectRatio: vidAspect,
            videoInputMode: vidMode,
          });
          if (step.quoteSpecFingerprint !== undefined && step.quoteSpecFingerprint.trim() !== "") {
            if (step.quoteSpecFingerprint.trim() !== canonicalSpecKey) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.COST_UNKNOWN,
                stepId,
                message: `步骤「${step.title}」报价规格指纹不匹配（传入：${sanitizeDisplayText(
                  step.quoteSpecFingerprint.trim(),
                  96,
                )}，当前：${canonicalSpecKey}），严禁复用图片或其他规格报价！`,
                nextAction: "请针对当前确切规格重新按规格核价。",
              });
            }
          }
          if (quote.quoteSpecFingerprint && quote.quoteSpecFingerprint !== canonicalSpecKey) {
            stepBlockers.push({
              code: HUB_ERROR_CODES.COST_UNKNOWN,
              stepId,
              message: `步骤「${step.title}」核价服务返回的规格（${sanitizeDisplayText(
                quote.quoteSpecFingerprint,
                96,
              )}）与当前请求（${canonicalSpecKey}）不一致，已拦截。`,
              nextAction: "请重新按规格核价后再提交。",
            });
          }
          if (step.quoteExpiresAt !== undefined && step.quoteExpiresAt.trim() !== "") {
            const expMs = Date.parse(step.quoteExpiresAt.trim());
            if (!Number.isFinite(expMs) || expMs <= now.getTime()) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.COST_UNKNOWN,
                stepId,
                message: `步骤「${step.title}」视频报价已过期失效（${sanitizeDisplayText(
                  step.quoteExpiresAt.trim(),
                  40,
                )}），必须重新核价！`,
                nextAction: "请重新点击「按规格核价」获取有效报价。",
              });
            }
          }
          if (quote.quoteExpiresAt !== undefined && quote.quoteExpiresAt.trim() !== "") {
            const expMs = Date.parse(quote.quoteExpiresAt.trim());
            if (!Number.isFinite(expMs) || expMs <= now.getTime()) {
              stepBlockers.push({
                code: HUB_ERROR_CODES.COST_UNKNOWN,
                stepId,
                message: `步骤「${step.title}」核价服务返回的报价已过期（${sanitizeDisplayText(
                  quote.quoteExpiresAt.trim(),
                  40,
                )}），请重新核价。`,
                nextAction: "请重新调用 hub_plan 获取有效报价。",
              });
            }
          }
        }

        const isVideo = step.action === "flow:generate_video";
        const countUnitKey = isVideo ? "video_count" : "image_count";
        const countUnitLabel = isVideo ? "条" : "张";

        estimatedCosts.push({
          platform: "flow",
          unitKey: countUnitKey,
          unitLabel: countUnitLabel,
          scale: 1,
          minorUnits: count,
          displayValue: `${count} ${countUnitLabel}`,
          source: "caller_upper_bound",
          formula: `${count} ${countUnitLabel}`,
        });
        recordUnitEstimate({
          platform: "flow",
          unitKey: countUnitKey,
          unitLabel: countUnitLabel,
          scale: 1,
          minorUnits: count,
        });

        // R14 (#62): Verified 0-credit Flow image path (official rule: https://support.google.com/flow/answer/16729550?hl=en)
        // MUST NOT apply to video and MUST still reject explicit `ai_credits`.
        const imageZeroCreditVerified =
          !isVideo &&
          (step.zeroCreditVerified === true ||
            (quote.known && quote.zeroCreditVerified === true && quote.mediaType !== "video"));

        const requestedPool = step.creditPool ?? quote.creditPool ?? policy.flow.allowedCreditPools[0];
        if (requestedPool === "ai_credits") {
          stepBlockers.push({
            code: HUB_ERROR_CODES.BUDGET_BLOCKED,
            stepId,
            message: `步骤「${step.title}」试图使用未授权的 AI credits 积分池，已严词拦截。`,
            nextAction: "仅允许使用本人核准的每日或月度 Flow 积分池，禁止跨池补扣。",
          });
        } else if (
          !imageZeroCreditVerified &&
          (!requestedPool || !policy.flow.allowedCreditPools.includes(requestedPool))
        ) {
          stepBlockers.push({
            code: HUB_ERROR_CODES.BUDGET_BLOCKED,
            stepId,
            message: `步骤「${step.title}」对应的 Flow 积分池（${
              requestedPool ? FLOW_CREDIT_POOL_LABELS[requestedPool] : "未指定"
            }）尚未获得本人授权。`,
            nextAction: "请先在右侧栏「预算」页确认允许支用的 Flow 积分池（每日或月度 Flow 积分）。",
          });
        }

        const quoteCreditsPerItem =
          quote.known &&
          quote.flowCreditsPerItem !== undefined &&
          quote.flowCreditsPerItem !== null &&
          quote.flowCreditsPerItem >= 0
            ? quote.flowCreditsPerItem
            : null;
        const callerCreditsPerItem =
          step.creditsPerItemUpperBound !== undefined && step.creditsPerItemUpperBound >= 0
            ? step.creditsPerItemUpperBound
            : null;

        const effectiveCreditsPerItem = imageZeroCreditVerified
          ? 0
          : quoteCreditsPerItem !== null && callerCreditsPerItem !== null
            ? Math.max(quoteCreditsPerItem, callerCreditsPerItem)
            : (quoteCreditsPerItem ?? callerCreditsPerItem);

        // HARD GUARD (T12): NEVER allow reusing image 0-credit observation for Flow video without explicit video verification!
        const invalidZeroForVideo =
          isVideo &&
          effectiveCreditsPerItem === 0 &&
          !(quote.known && quote.mediaType === "video" && quote.videoQuoteVerified === true);

        if (effectiveCreditsPerItem === null || invalidZeroForVideo) {
          const unknownMsg = invalidZeroForVideo
            ? `步骤「${step.title}」Flow 视频报价为 0 积分且未通过独立视频核价确认，严禁复用图片的 0 积分观测作为视频报价（COST_UNKNOWN）。`
            : `步骤「${step.title}」Flow ${isVideo ? "视频" : "单项"}积分报价上界未知（COST_UNKNOWN），无法核算积分消耗。`;
          unknownItems.push(unknownMsg);
          estimatedCosts.push({
            platform: "flow",
            unitKey: "flow_credits",
            unitLabel: "积分",
            scale: UNIT_SCALES.flowCredits,
            minorUnits: null,
            displayValue: "未知（COST_UNKNOWN）",
            source: "unknown",
            formula: invalidZeroForVideo ? "禁止复用图片 0 积分观测" : "单项积分报价未知",
          });
          recordUnitEstimate({
            platform: "flow",
            unitKey: "flow_credits",
            unitLabel: "积分",
            scale: UNIT_SCALES.flowCredits,
            minorUnits: null,
            platformVerifiedAvailableMinor: quote.platformVerifiedAvailableMinor,
          });
          stepBlockers.push({
            code: HUB_ERROR_CODES.COST_UNKNOWN,
            stepId,
            message: unknownMsg,
            nextAction: invalidZeroForVideo
              ? "请针对视频的模型、时长、分辨率与数量独立核实真实视频报价上界后再预检。"
              : "请先完成核价或提供可执行的单次积分硬上界后再预检。",
          });
        } else {
          const totalCreditsMinor = toEstimateMinorCeil(
            effectiveCreditsPerItem * count,
            UNIT_SCALES.flowCredits,
          );
          estimatedCosts.push({
            platform: "flow",
            unitKey: "flow_credits",
            unitLabel: "积分",
            scale: UNIT_SCALES.flowCredits,
            minorUnits: totalCreditsMinor,
            displayValue: imageZeroCreditVerified
              ? "0 积分（按模型限次）"
              : formatMinorUnits(totalCreditsMinor, UNIT_SCALES.flowCredits, "积分"),
            source: imageZeroCreditVerified
              ? "quote_verified"
              : quoteCreditsPerItem !== null
                ? "quote_verified"
                : "caller_upper_bound",
            formula: imageZeroCreditVerified
              ? "已核实官方零积分图片路径（不要求视频报价或积分池）"
              : `ceil(${effectiveCreditsPerItem} 积分/项 × ${count} ${countUnitLabel})`,
          });
          if (!imageZeroCreditVerified) {
            recordUnitEstimate({
              platform: "flow",
              unitKey: "flow_credits",
              unitLabel: "积分",
              scale: UNIT_SCALES.flowCredits,
              minorUnits: totalCreditsMinor,
              platformVerifiedAvailableMinor: quote.platformVerifiedAvailableMinor,
            });
          }
        }
      } else if (step.platform === "aistudio") {
        const modelId = sanitizeModelId(step.modelId ?? "default");
        const submissions = step.submissionCount ?? 1;
        if (!Number.isInteger(submissions) || submissions < 1) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: `步骤「${step.title}」的提交次数必须为正整数。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请设置不少于 1 的整数提交次数。",
          });
        }

        if (
          step.expectedVariationCount !== undefined &&
          (!Number.isInteger(step.expectedVariationCount) ||
            step.expectedVariationCount < 1 ||
            step.expectedVariationCount > 20)
        ) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: `步骤「${step.title}」的期望构图条目数（expectedVariationCount）必须为 1 至 20 的整数。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请将 expectedVariationCount 设为 1 至 20 之间的整数（默认 4）。",
          });
        }

        const isWebHandoffStep =
          step.handoffMode === "manual_handoff" ||
          step.handoffMode === "auto_or_handoff" ||
          step.executionChannel === "playground_auto" ||
          Boolean(step.draftId) ||
          Boolean(step.promptText);

        const effectiveBillingStatus = step.billingStatus ?? quote.billingStatus ?? "unknown";
        if (isWebHandoffStep) {
          if (effectiveBillingStatus === "paid_key") {
            unknownItems.push(
              `步骤「${step.title}」检测到付费 Key 风险：提交前将严格阻断自动运行并无损降级为等待网页接手（waiting_handoff）保留本地草稿，严禁自动上传/提交或回退开发者付费 API。`,
            );
          } else if (effectiveBillingStatus === "unknown") {
            unknownItems.push(
              `步骤「${step.title}」AI Studio（${modelId}）计费状态尚未核实：若上传/提交前复查未证实 free_tier_verified，将无损降级为等待网页接手（waiting_handoff）保留本地草稿，严禁自动上传/提交。`,
            );
          }
        } else if (effectiveBillingStatus === "paid_key") {
          stepBlockers.push({
            code: HUB_ERROR_CODES.BUDGET_BLOCKED,
            stepId,
            message: `步骤「${step.title}」检测到付费 API Key / 计费风险，已阻断，禁止切换到开发者付费 API。`,
            nextAction: "请切回未绑定付费项目的普通 Playground 会话，或改用本地草稿人工接手。",
          });
        } else if (effectiveBillingStatus === "unknown") {
          unknownItems.push(
            `步骤「${step.title}」AI Studio（${modelId}）普通 Playground 非付费状态尚未核实。`,
          );
          stepBlockers.push({
            code: HUB_ERROR_CODES.COST_UNKNOWN,
            stepId,
            message: `步骤「${step.title}」AI Studio 非付费状态未知（COST_UNKNOWN），不可自动提交。`,
            nextAction: "请先核实当前普通 Playground 网页账号与非付费状态，或保存草稿后在网页手动完成。",
          });
        }

        const unitKey = `model:${modelId}`;
        estimatedCosts.push({
          platform: "aistudio",
          unitKey,
          unitLabel: `次（${modelId}）`,
          scale: UNIT_SCALES.aistudioSubmissions,
          minorUnits: submissions,
          displayValue: `${submissions} 次（${modelId}）`,
          source: "caller_upper_bound",
          formula: isWebHandoffStep
            ? `模型 ${modelId} 人工网页接手导入计次 ${submissions} 次（本机计数）`
            : `模型 ${modelId} 提交 ${submissions} 次`,
        });
        recordUnitEstimate({
          platform: "aistudio",
          unitKey,
          unitLabel: `次（${modelId}）`,
          scale: UNIT_SCALES.aistudioSubmissions,
          minorUnits: submissions,
          platformVerifiedAvailableMinor: quote.platformVerifiedAvailableMinor,
        });
      }

      const billingStatusForChannel =
        step.platform === "aistudio"
          ? (step.billingStatus ?? quote.billingStatus ?? "unknown")
          : undefined;
      const inspectCtx = {
        projectId,
        step,
        policy,
        ...(billingStatusForChannel !== undefined ? { billingStatus: billingStatusForChannel } : {}),
        checkedAt: nowIso,
      };
      const executionChannelInfo = this.channelInspector
        ? this.channelInspector.inspectStepChannel(inspectCtx)
        : buildDefaultStepExecutionChannel(inspectCtx);
      stepChannelInfos.push(executionChannelInfo);

      if (
        executionChannelInfo.blockingCode &&
        !stepBlockers.some((b) => b.code === executionChannelInfo.blockingCode)
      ) {
        stepBlockers.push({
          code: executionChannelInfo.blockingCode,
          stepId,
          message:
            executionChannelInfo.blockingReason ??
            `步骤「${step.title}」执行渠道当前受阻 [${executionChannelInfo.blockingCode}]。`,
          nextAction:
            executionChannelInfo.blockingCode === HUB_ERROR_CODES.BILLING_RISK_BLOCKED
              ? "请切回非付费会员入口或改用人工接手/本地草稿，禁止回退开发者付费 API。"
              : executionChannelInfo.blockingCode === HUB_ERROR_CODES.ACCOUNT_MISMATCH
                ? "请核对当前绑定账号与网页/CLI 登录身份一致后重新预检。"
                : "请检查该平台执行渠道状态或重新规划，禁止静默降级为模拟。",
        });
      }

      stepPreviews.push({
        stepId,
        title: sanitizeDisplayText(step.title, 120),
        platform: step.platform,
        action: step.action,
        actionLabel: PLAN_ACTION_LABELS[step.action],
        dependsOn: [...(step.dependsOn ?? [])],
        estimatedCosts,
        inputChecks,
        ...(scriptCheck ? { scriptCheck } : {}),
        executionChannelInfo,
        blockers: stepBlockers,
      });
    }

    // Check aggregated costs per independent unit against 4-tier limits + safetyMargin
    const cycleKey = computeBudgetCycleKey(policy.timeZone, policy.cycleType, now);
    const costSummaryByUnit: PlanUnitBudgetCheck[] = [];
    const budgetBlockers: PlanBlocker[] = [];

    for (const acc of unitAccMap.values()) {
      const tier = this.resolveTierForUnit(policy, acc.platform, acc.unitKey);
      const usage = this.getUsageCounters(policy, acc.platform, acc.unitKey, cycleKey);
      const availability = computeUnitBudgetAvailability({
        tier,
        accountUsedMinor: usage.accountUsedMinor,
        accountReservedMinor: usage.accountReservedMinor,
        projectUsedMinor: usage.projectUsedMinor,
        projectReservedMinor: usage.projectReservedMinor,
        platformVerifiedAvailableMinor: acc.platformVerifiedAvailableMinor,
      });

      const estimatedUpperBoundMinor = acc.unknownCost ? null : acc.totalMinor;
      let withinBudget = false;
      let shortfallMinor = 0;
      let effectiveBottleneck: BudgetBottleneckSource = availability.effectiveBottleneck;
      let shortfallSuggestions: string[] | undefined;

      // V06 (#26): surface cross-day unsettled reservations requiring re-verification
      if (usage.crossDayUnsettledReservedMinor > 0) {
        unknownItems.push(
          `${PLATFORM_LABELS[acc.platform]} · ${acc.unitLabel} 存在跨周期（${
            usage.crossDayCycleKey ?? "上一周期"
          }）未决在途预留 ${formatMinorUnits(
            usage.crossDayUnsettledReservedMinor,
            acc.scale,
            acc.unitLabel,
          )}，已结转扣减可用额度并须重新核实。`,
        );
      }

      if (!availability.configured) {
        withinBudget = false;
        shortfallMinor = estimatedUpperBoundMinor ?? 0;
        effectiveBottleneck = "unconfigured";
        shortfallSuggestions = ["调整上限", "减少用量"];
        if (budgetConfigured) {
          // Only add unit-specific missing limit blocker if global "no budget configured at all" wasn't already added
          budgetBlockers.push({
            code: HUB_ERROR_CODES.BUDGET_BLOCKED,
            message: `${PLATFORM_LABELS[acc.platform]} · ${acc.unitLabel} 尚未设定预算上限，不可派发。`,
            nextAction: "请先通过提案由本人在右侧栏「预算」页设定该单位的上限。",
          });
        }
      } else if (acc.unknownCost || estimatedUpperBoundMinor === null) {
        withinBudget = false;
        shortfallMinor = 0;
      } else if (estimatedUpperBoundMinor > availability.effectiveAllocatableMinor) {
        withinBudget = false;
        shortfallMinor = estimatedUpperBoundMinor - availability.effectiveAllocatableMinor;
        shortfallSuggestions = ["减少用量", "调整上限"];
        if (
          tier.safetyMarginMinor > 0 &&
          estimatedUpperBoundMinor <= availability.minApplicableRemainingMinor
        ) {
          effectiveBottleneck = "safety_margin";
        }
        const hintText = formatShortfallHintDisplay(shortfallMinor, acc.scale, acc.unitLabel);
        budgetBlockers.push({
          code: HUB_ERROR_CODES.BUDGET_BLOCKED,
          message: `${PLATFORM_LABELS[acc.platform]} · ${acc.unitLabel} 预估上界 ${formatMinorUnits(
            estimatedUpperBoundMinor,
            acc.scale,
            acc.unitLabel,
          )} 超出当前可再分配量 ${formatMinorUnits(
            availability.effectiveAllocatableMinor,
            acc.scale,
            acc.unitLabel,
          )}（${hintText}，限制来源：${BUDGET_BOTTLENECK_LABELS[effectiveBottleneck]}）。`,
          nextAction: "请减少用量，或在右侧栏「预算」页调整上限并由本人确认生效。",
        });
      } else {
        withinBudget = true;
        shortfallMinor = 0;
      }

      costSummaryByUnit.push({
        platform: acc.platform,
        platformLabel: PLATFORM_LABELS[acc.platform],
        unitKey: acc.unitKey,
        unitLabel: acc.unitLabel,
        scale: acc.scale,
        estimatedUpperBoundMinor,
        estimatedUpperBoundDisplay:
          estimatedUpperBoundMinor === null
            ? "未知（COST_UNKNOWN）"
            : formatMinorUnits(estimatedUpperBoundMinor, acc.scale, acc.unitLabel),
        unknownCost: acc.unknownCost,
        accountCycleRemainingMinor: availability.accountCycleRemainingMinor,
        projectRemainingMinor: availability.projectRemainingMinor,
        taskLimitMinor: availability.taskLimitMinor,
        platformVerifiedAvailableMinor: availability.platformVerifiedAvailableMinor,
        safetyMarginMinor: tier.safetyMarginMinor,
        effectiveAllocatableMinor: availability.effectiveAllocatableMinor,
        effectiveAllocatableDisplay: availability.configured
          ? formatMinorUnits(availability.effectiveAllocatableMinor, acc.scale, acc.unitLabel)
          : "未设定",
        withinBudget,
        shortfallMinor,
        shortfallDisplay:
          shortfallMinor > 0 ? formatMinorUnits(shortfallMinor, acc.scale, acc.unitLabel) : "0",
        // V06 (#26)
        effectiveBottleneck,
        effectiveBottleneckLabel: BUDGET_BOTTLENECK_LABELS[effectiveBottleneck],
        ...(shortfallMinor > 0
          ? { shortfallHintDisplay: formatShortfallHintDisplay(shortfallMinor, acc.scale, acc.unitLabel) }
          : {}),
        ...(shortfallSuggestions ? { shortfallSuggestions } : {}),
        ...(usage.crossDayUnsettledReservedMinor > 0
          ? { crossDayUnsettledReservedMinor: usage.crossDayUnsettledReservedMinor }
          : {}),
      });
    }

    const allBlockers: PlanBlocker[] = [
      ...globalBlockers,
      ...stepPreviews.flatMap((s) => s.blockers),
      ...budgetBlockers,
    ];

    const executionTruth = summarizePlanExecutionTruth(stepChannelInfos);
    const workflowSummary = detectThreePlatformPlanPreview(effectiveSteps);
    const baseStopConditions = this.buildStopConditions(usedPlatforms, policy, input.stopConditions);
    const stopConditions = workflowSummary
      ? [...baseStopConditions, ...buildThreePlatformStopConditions(workflowSummary)]
      : baseStopConditions;
    const canDispatch = allBlockers.length === 0;
    const planId = `plan_${crypto.randomBytes(6).toString("hex")}`;

    const isQuoteOnly = input.quoteOnly === true || input.awaitingSetup === true;
    const workspaceFingerprint = normalizeWorkspaceFingerprint(input.workspaceFingerprint);
    const planResult: PlanPreviewResult = {
      planId,
      projectId,
      projectAlias: project.alias,
      policyVersion: policy.policyVersion,
      goal,
      outputDir: outputValidation.normalized,
      createdAt: nowIso,
      canDispatch: isQuoteOnly ? false : canDispatch,
      topologicalOrder,
      edges,
      steps: stepPreviews,
      costSummaryByUnit,
      unknownItems,
      stopConditions: isQuoteOnly
        ? [
            ...stopConditions,
            "仅预估保护（quoteOnly=true）：完成安装/登录/连接准备后仍停在预估，绝不自动提交。",
          ]
        : stopConditions,
      blockers: isQuoteOnly
        ? [
            ...allBlockers,
            {
              code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
              message:
                "当前计划为仅预估模式（QUOTE_ONLY_PLAN_LOCKED）：完成安装或连接准备后仍停留在预估，绝不自动开始提交。",
              nextAction: "确认预估结果后，请重新发起明确的执行计划并完成本人授权核查。",
            },
          ]
        : allBlockers,
      zeroSpendAudit: {
        jobCreated: false,
        reservedDelta: 0,
        externalGenerateCalls: 0,
        externalUploadCalls: 0,
        externalRuntimeCreateCalls: 0,
        uploads: 0,
        reservations: 0,
        realSubmissions: 0,
        jobsCreated: 0,
        externalCalls: 0,
      },
      executionTruth,
      ...(workflowSummary ? { workflowSummary } : {}),
      ...(isQuoteOnly ? { quoteOnly: true } : {}),
      ...(input.awaitingSetup === true ? { awaitingSetup: true } : {}),
      ...(workspaceFingerprint ? { workspaceFingerprint } : {}),
    };

    // Persist zero-spend draft plan ONLY (NO job created, NO reservation mutated!)
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO task_plans (
            plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, plan_input_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          planId,
          projectId,
          policy.policyVersion,
          goal,
          outputValidation.normalized,
          planResult.canDispatch ? 1 : 0,
          JSON.stringify(planResult),
          JSON.stringify({
            projectId,
            goal,
            outputDir: input.outputDir,
            steps: effectiveSteps,
            stopConditions: input.stopConditions,
            ...(input.expandPerImage !== undefined ? { expandPerImage: input.expandPerImage } : {}),
            ...(input.quoteOnly !== undefined ? { quoteOnly: input.quoteOnly } : {}),
            ...(input.awaitingSetup !== undefined ? { awaitingSetup: input.awaitingSetup } : {}),
            ...(workspaceFingerprint ? { workspaceFingerprint } : {}),
            // V06 (#26): record previewed account alias for drift protection at submit time
            _previewAccountAlias: policy.accountAlias,
          }),
          nowIso,
        );

      if (isQuoteOnly || workspaceFingerprint) {
        const primaryUnit = costSummaryByUnit[0];
        markPlanQuoteOnlyInTx(conn, {
          projectId,
          planId,
          quoteOnly: isQuoteOnly,
          awaitingSetup: input.awaitingSetup === true,
          accountAlias: policy.accountAlias,
          workspaceFingerprint,
          quotedTotalMinor: primaryUnit ? primaryUnit.estimatedUpperBoundMinor : null,
          costUnitKey: primaryUnit ? primaryUnit.unitKey : null,
          nowIso,
        });
      }

      this.db.appendProjectEventInTx(
        projectId,
        "plan_previewed",
        `已生成零消费预检计划 ${planId}（策略 v${policy.policyVersion} · ${
          isQuoteOnly
            ? "仅预估锁定（不自动提交）"
            : planResult.canDispatch
              ? "核验通过可派发"
              : `已拦截（${allBlockers.length} 项阻塞）`
        } · 预留 0）。`,
        nowIso,
      );
      this.db.bumpStateVersionInTx();
    });

    return planResult;
  }

  getClock(): () => Date {
    return this.clock;
  }

  getStoredPolicyState(projectId: string, now?: Date): StoredProjectPolicyState {
    const validProjectId = validateProjectId(projectId);
    return this.loadProjectPolicyState(validProjectId, now ?? this.clock());
  }

  resolveUnitTier(
    policy: StoredProjectPolicyState,
    platform: PlatformId,
    unitKey: string,
  ): TierLimitsMinor {
    return this.resolveTierForUnit(policy, platform, unitKey);
  }

  hasConfiguredBudget(policy: StoredProjectPolicyState): boolean {
    return this.hasAnyConfiguredBudget(policy);
  }

  getStoredPlan(
    projectId: string,
    planId: string,
  ): { preview: PlanPreviewResult; input: (HubPlanInput & { _previewAccountAlias?: string | null }) | null } | null {
    const validProjectId = validateProjectId(projectId);
    const trimmedPlanId = planId.trim();
    if (!trimmedPlanId) {
      return null;
    }
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT plan_json, plan_input_json FROM task_plans WHERE plan_id = ? AND project_id = ?`,
      )
      .get(trimmedPlanId, validProjectId) as
      | { plan_json: string; plan_input_json: string | null }
      | undefined;
    if (!row) {
      return null;
    }
    const preview = safeJsonParse<PlanPreviewResult | null>(row.plan_json, null);
    if (!preview || preview.projectId !== validProjectId) {
      return null;
    }
    const input = row.plan_input_json
      ? safeJsonParse<HubPlanInput | null>(row.plan_input_json, null)
      : null;
    return { preview, input };
  }

  /**
   * Deterministic test/ledger helper to record settled/reserved usage counters for a unit
   * (used by T05 multi-tier budget math & shared-account cross-project accounting tests,
   * and ready for T06 worker settlement integration).
   */
  recordUsageSnapshotForTesting(params: {
    projectId: string;
    platform: PlatformId;
    unitKey: string;
    scale: number;
    accountUsedMinor?: number;
    accountReservedMinor?: number;
    projectUsedMinor?: number;
    projectReservedMinor?: number;
    cycleKeyOverride?: string;
  }): void {
    const projectId = validateProjectId(params.projectId);
    const now = this.clock();
    const nowIso = now.toISOString();
    const policy = this.loadProjectPolicyState(projectId, now);
    const cycleKey =
      params.cycleKeyOverride ?? computeBudgetCycleKey(policy.timeZone, policy.cycleType, now);

    this.db.runInTransaction(() => {
      const conn = this.db.getConnection();
      if (policy.accountAlias && (params.accountUsedMinor !== undefined || params.accountReservedMinor !== undefined)) {
        const existing = conn
          .prepare(
            "SELECT limit_minor, used_minor, reserved_minor FROM account_cycle_budgets WHERE account_alias = ? AND platform = ? AND unit_key = ?",
          )
          .get(policy.accountAlias, params.platform, params.unitKey) as
          | { limit_minor: number | null; used_minor: number; reserved_minor: number }
          | undefined;

        conn
          .prepare(
            `INSERT INTO account_cycle_budgets (
              account_alias, platform, unit_key, scale, cycle_type, cycle_key, limit_minor, used_minor, reserved_minor, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(account_alias, platform, unit_key) DO UPDATE SET
              cycle_key = excluded.cycle_key,
              used_minor = excluded.used_minor,
              reserved_minor = excluded.reserved_minor,
              updated_at = excluded.updated_at`,
          )
          .run(
            policy.accountAlias,
            params.platform,
            params.unitKey,
            params.scale,
            policy.cycleType,
            cycleKey,
            existing?.limit_minor ?? null,
            params.accountUsedMinor ?? existing?.used_minor ?? 0,
            params.accountReservedMinor ?? existing?.reserved_minor ?? 0,
            nowIso,
          );
      }

      if (params.projectUsedMinor !== undefined || params.projectReservedMinor !== undefined) {
        const existingProj = conn
          .prepare(
            "SELECT used_minor, reserved_minor FROM project_budget_usage WHERE project_id = ? AND platform = ? AND unit_key = ?",
          )
          .get(projectId, params.platform, params.unitKey) as
          | { used_minor: number; reserved_minor: number }
          | undefined;

        conn
          .prepare(
            `INSERT INTO project_budget_usage (
              project_id, platform, unit_key, scale, cycle_key, used_minor, reserved_minor, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(project_id, platform, unit_key) DO UPDATE SET
              cycle_key = excluded.cycle_key,
              used_minor = excluded.used_minor,
              reserved_minor = excluded.reserved_minor,
              updated_at = excluded.updated_at`,
          )
          .run(
            projectId,
            params.platform,
            params.unitKey,
            params.scale,
            cycleKey,
            params.projectUsedMinor ?? existingProj?.used_minor ?? 0,
            params.projectReservedMinor ?? existingProj?.reserved_minor ?? 0,
            nowIso,
          );
      }
      this.db.bumpStateVersionInTx();
    });
  }

  getTotalReservedAcrossAllUnits(projectId: string): number {
    const validProjectId = validateProjectId(projectId);
    const conn = this.db.getConnection();
    const policy = this.loadProjectPolicyState(validProjectId, this.clock());
    const projRow = conn
      .prepare("SELECT COALESCE(SUM(reserved_minor), 0) AS total FROM project_budget_usage WHERE project_id = ?")
      .get(validProjectId) as { total: number };
    let acctTotal = 0;
    if (policy.accountAlias) {
      const acctRow = conn
        .prepare("SELECT COALESCE(SUM(reserved_minor), 0) AS total FROM account_cycle_budgets WHERE account_alias = ?")
        .get(policy.accountAlias) as { total: number };
      acctTotal = Number(acctRow.total);
    }
    return Number(projRow.total) + acctTotal;
  }

  private sortStepDag(steps: HubPlanInput["steps"]): {
    topologicalOrder: string[];
    edges: Array<{ from: string; to: string }>;
    stepMap: Map<string, HubPlanInput["steps"][number]>;
  } {
    const stepMap = new Map<string, HubPlanInput["steps"][number]>();
    for (const step of steps) {
      const id = step.stepId.trim();
      if (!id || id.length > 64) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "步骤 stepId 不能为空或超过 64 个字符。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请为每个步骤提供唯一且简短的 stepId。",
        });
      }
      if (stepMap.has(id)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `存在重复的步骤标识 stepId：「${sanitizeDisplayText(id, 48)}」。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请确保计划内每个步骤的 stepId 唯一。",
        });
      }
      stepMap.set(id, { ...step, stepId: id });
    }

    const inDegree = new Map<string, number>();
    const outgoing = new Map<string, string[]>();
    const edges: Array<{ from: string; to: string }> = [];

    for (const id of stepMap.keys()) {
      inDegree.set(id, 0);
      outgoing.set(id, []);
    }

    for (const [id, step] of stepMap) {
      const uniqueDeps = new Set(step.dependsOn ?? []);
      for (const dep of uniqueDeps) {
        if (!stepMap.has(dep)) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: `步骤「${id}」依赖了不存在的步骤「${sanitizeDisplayText(dep, 48)}」。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请检查 dependsOn 中的前置 stepId。",
          });
        }
        if (dep === id) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: `步骤「${id}」不能依赖自身（循环依赖）。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请移除自环依赖。",
          });
        }
        outgoing.get(dep)!.push(id);
        inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
        edges.push({ from: dep, to: id });
      }
    }

    const queue: string[] = [];
    for (const [id, deg] of inDegree) {
      if (deg === 0) {
        queue.push(id);
      }
    }

    const topologicalOrder: string[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      topologicalOrder.push(current);
      for (const next of outgoing.get(current) ?? []) {
        const nextDeg = (inDegree.get(next) ?? 1) - 1;
        inDegree.set(next, nextDeg);
        if (nextDeg === 0) {
          queue.push(next);
        }
      }
    }

    if (topologicalOrder.length !== stepMap.size) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "任务步骤依赖存在环路（非 DAG），无法规划执行顺序。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请调整步骤 dependsOn 关系以消除循环依赖。",
      });
    }

    return { topologicalOrder, edges, stepMap };
  }

  private buildStopConditions(
    usedPlatforms: ReadonlySet<PlatformId>,
    policy: StoredProjectPolicyState,
    customConditions?: readonly string[],
  ): string[] {
    const conditions: string[] = [
      "任意步骤最新报价高于估算上界或费率/计费状态未知（COST_UNKNOWN）时立即停止派发。",
      "账号周期余量、项目余量、单任务上限或安全余量不足时立即停止，严禁自动切换至开发者付费 API、自动充值或跨未授权积分池补扣。",
      "若脚本模板 SHA-256 摘要发生变更、输出目录越界或附件未通过真实路径白名单校验，立即拦截。",
      "任一步骤失败、取消或提交后失联进入待对账时，立即阻止所有下游依赖步骤继续派发。",
    ];

    if (usedPlatforms.has("colab")) {
      conditions.push(
        "Colab 实例达到最长运行分钟数或剩余 CU 逼近安全余量时提前保存检查点并释放自建实例（绝不误停非本任务实例）。",
      );
      if (!policy.colab.allowMixedBalancePool) {
        conditions.push(
          "Colab 账户余额可能混合多种赠额来源，派发前须明确本人已允许支用混合总余额池份额。",
        );
      }
    }
    if (usedPlatforms.has("flow")) {
      conditions.push(
        "Flow 仅允许从已核准的 Flow 积分池扣用并逐项核价；触发登录验证或风控时暂停后续生成并保留已完成产物。",
      );
    }
    if (usedPlatforms.has("aistudio")) {
      conditions.push(
        "AI Studio 若检测到付费 Key、账号切换或页面不可控时立即停止自动提交，保留本地草稿并转为人工网页接手。",
      );
    }

    for (const raw of customConditions ?? []) {
      const safe = sanitizeDisplayText(raw, 160);
      if (safe && !conditions.includes(safe)) {
        conditions.push(safe);
      }
    }

    return conditions;
  }

  private resolveTierForUnit(
    policy: StoredProjectPolicyState,
    platform: PlatformId,
    unitKey: string,
  ): TierLimitsMinor {
    if (platform === "colab") {
      if (unitKey === "cu") return policy.colab.cu;
      if (unitKey === "duration_minutes") return policy.colab.durationMinutes;
    } else if (platform === "flow") {
      if (unitKey === "flow_credits") return policy.flow.flowCredits;
      if (unitKey === "image_count") return policy.flow.imageCount;
      if (unitKey === "video_count") return policy.flow.videoCount;
    } else if (platform === "aistudio" && unitKey.startsWith("model:")) {
      const modelId = unitKey.slice("model:".length);
      return (
        policy.aistudio.modelLimits[modelId] ??
        policy.aistudio.modelLimits.default ??
        createEmptyTierLimits()
      );
    }
    return createEmptyTierLimits();
  }

  private buildCandidatePolicyState(
    current: StoredProjectPolicyState,
    changes: PolicyChangesInput,
    workspaceRealPath: string | null,
    nowIso: string,
  ): StoredProjectPolicyState {
    const next: StoredProjectPolicyState = {
      ...current,
      allowedPlatforms: [...current.allowedPlatforms],
      allowedActions: [...current.allowedActions],
      colab: {
        cu: { ...current.colab.cu },
        durationMinutes: { ...current.colab.durationMinutes },
        maxConcurrentRuntimes: current.colab.maxConcurrentRuntimes,
        allowMixedBalancePool: current.colab.allowMixedBalancePool,
        allowedHardware: [...(current.colab.allowedHardware ?? [])],
        windowsExecutionVerified: Boolean(current.colab.windowsExecutionVerified),
        minReclaimMarginMinutes:
          current.colab.minReclaimMarginMinutes ?? DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
      },
      flow: {
        flowCredits: { ...current.flow.flowCredits },
        imageCount: { ...current.flow.imageCount },
        videoCount: { ...current.flow.videoCount },
        allowedCreditPools: [...current.flow.allowedCreditPools],
        allowUnauthorizedAiCredits: false,
      },
      aistudio: {
        modelLimits: Object.fromEntries(
          Object.entries(current.aistudio.modelLimits).map(([k, v]) => [k, { ...v }]),
        ),
        requireNonPaidPlayground: true,
      },
      allowedInputDirs: current.allowedInputDirs.map((d) => ({ ...d })),
      approvedScripts: current.approvedScripts.map((s) => ({ ...s })),
      updatedAt: nowIso,
    };

    if (changes.accountAlias !== undefined) {
      next.accountAlias =
        changes.accountAlias === null ? null : sanitizeAccountAlias(changes.accountAlias);
    }

    if (changes.timeZone !== undefined) {
      next.timeZone = validateTimeZone(changes.timeZone);
    }

    if (changes.cycleType !== undefined) {
      next.cycleType = changes.cycleType;
    }

    if (changes.outputDirScope !== undefined) {
      next.outputDirScope = normalizeAndValidateOutputDirScope(
        changes.outputDirScope,
        workspaceRealPath,
      );
    }

    if (changes.allowedPlatforms !== undefined) {
      next.allowedPlatforms = sortUniquePlatforms(changes.allowedPlatforms);
      if (changes.allowedActions === undefined) {
        const platSet = new Set(next.allowedPlatforms);
        next.allowedActions = next.allowedActions.filter((a) => platSet.has(ACTION_PLATFORM_MAP[a]));
      }
    }

    if (changes.allowedActions !== undefined) {
      next.allowedActions = sortUniqueActions(changes.allowedActions);
    }

    if (changes.removeAllowedInputDirIds && changes.removeAllowedInputDirIds.length > 0) {
      const removeSet = new Set(changes.removeAllowedInputDirIds);
      next.allowedInputDirs = next.allowedInputDirs.filter((d) => !removeSet.has(d.dirId));
    }

    if (changes.addAllowedInputDirs && changes.addAllowedInputDirs.length > 0) {
      for (const item of changes.addAllowedInputDirs) {
        const validated = resolveAndValidateInputDir(
          item.path,
          item.label,
          workspaceRealPath,
          nowIso,
        );
        const existingIdx = next.allowedInputDirs.findIndex((d) => d.dirId === validated.dirId);
        if (existingIdx >= 0) {
          next.allowedInputDirs[existingIdx] = validated;
        } else {
          next.allowedInputDirs.push(validated);
        }
      }
    }

    if (changes.removeApprovedScriptIds && changes.removeApprovedScriptIds.length > 0) {
      const removeSet = new Set(changes.removeApprovedScriptIds);
      next.approvedScripts = next.approvedScripts.filter((s) => !removeSet.has(s.scriptId));
    }

    if (changes.addApprovedScripts && changes.addApprovedScripts.length > 0) {
      for (const item of changes.addApprovedScripts) {
        const platform = item.platform ?? "colab";
        const validated = resolveAndHashScriptFile(
          item.path,
          item.label,
          platform,
          workspaceRealPath,
          nowIso,
        );
        const existingIdx = next.approvedScripts.findIndex(
          (s) => s.scriptId === validated.scriptId,
        );
        if (existingIdx >= 0) {
          next.approvedScripts[existingIdx] = validated;
        } else {
          next.approvedScripts.push(validated);
        }
      }
    }

    if (changes.colab) {
      next.colab.cu = mergeTierLimits(
        next.colab.cu,
        changes.colab.cu,
        UNIT_SCALES.colabCu,
        "Colab CU",
      );
      next.colab.durationMinutes = mergeTierLimits(
        next.colab.durationMinutes,
        changes.colab.durationMinutes,
        UNIT_SCALES.colabDurationMinutes,
        "Colab 最长运行分钟",
      );
      if (changes.colab.maxConcurrentRuntimes !== undefined) {
        next.colab.maxConcurrentRuntimes =
          changes.colab.maxConcurrentRuntimes === null
            ? null
            : toLimitMinorUnits(changes.colab.maxConcurrentRuntimes, 1, "Colab 并发实例上限");
      }
      if (changes.colab.allowMixedBalancePool !== undefined) {
        next.colab.allowMixedBalancePool = changes.colab.allowMixedBalancePool;
      } else if (changes.colab.cu && isTierConfigured(next.colab.cu)) {
        next.colab.allowMixedBalancePool = true;
      }
      if (changes.colab.allowedHardware !== undefined) {
        next.colab.allowedHardware = sortUniqueColabHardware(changes.colab.allowedHardware);
      }
      if (changes.colab.windowsExecutionVerified !== undefined) {
        next.colab.windowsExecutionVerified = Boolean(changes.colab.windowsExecutionVerified);
      }
      if (changes.colab.minReclaimMarginMinutes !== undefined) {
        next.colab.minReclaimMarginMinutes = toLimitMinorUnits(
          changes.colab.minReclaimMarginMinutes,
          1,
          "Colab 最低回收余量（分钟）",
        );
      }
    }

    if (changes.flow) {
      next.flow.flowCredits = mergeTierLimits(
        next.flow.flowCredits,
        changes.flow.flowCredits,
        UNIT_SCALES.flowCredits,
        "Flow 积分",
      );
      next.flow.imageCount = mergeTierLimits(
        next.flow.imageCount,
        changes.flow.imageCount,
        UNIT_SCALES.flowImageCount,
        "Flow 图片张数",
      );
      next.flow.videoCount = mergeTierLimits(
        next.flow.videoCount,
        changes.flow.videoCount,
        UNIT_SCALES.flowVideoCount,
        "Flow 视频条数",
      );
      if (changes.flow.allowedCreditPools !== undefined) {
        next.flow.allowedCreditPools = sortUniquePools(changes.flow.allowedCreditPools);
      }
    }

    if (changes.aistudio?.modelLimits) {
      for (const [rawModelId, tierPatch] of Object.entries(changes.aistudio.modelLimits)) {
        const modelId = sanitizeModelId(rawModelId);
        const existingTier = next.aistudio.modelLimits[modelId] ?? createEmptyTierLimits();
        next.aistudio.modelLimits[modelId] = mergeTierLimits(
          existingTier,
          tierPatch,
          UNIT_SCALES.aistudioSubmissions,
          `AI Studio ${modelId}`,
        );
      }
    }

    // If re-enabling permissions/budgets after a revoke, clear revokedAt
    if (
      next.revokedAt !== null &&
      (next.allowedPlatforms.length > 0 || next.allowedActions.length > 0)
    ) {
      next.revokedAt = null;
    }

    return next;
  }

  private buildRevokedState(
    current: StoredProjectPolicyState,
    nowIso: string,
  ): StoredProjectPolicyState {
    const zeroTier = (tier: TierLimitsMinor): TierLimitsMinor => ({
      accountCycleLimitMinor: tier.accountCycleLimitMinor,
      projectLimitMinor: tier.projectLimitMinor !== null ? 0 : null,
      taskLimitMinor: tier.taskLimitMinor !== null ? 0 : null,
      safetyMarginMinor: tier.safetyMarginMinor,
    });

    const zeroedModels: Record<string, TierLimitsMinor> = {};
    for (const [modelId, tier] of Object.entries(current.aistudio.modelLimits)) {
      zeroedModels[modelId] = zeroTier(tier);
    }

    return {
      ...current,
      allowedPlatforms: [],
      allowedActions: [],
      colab: {
        cu: zeroTier(current.colab.cu),
        durationMinutes: zeroTier(current.colab.durationMinutes),
        maxConcurrentRuntimes: current.colab.maxConcurrentRuntimes !== null ? 0 : null,
        allowMixedBalancePool: false,
        allowedHardware: [],
        windowsExecutionVerified: false,
        minReclaimMarginMinutes:
          current.colab.minReclaimMarginMinutes ?? DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
      },
      flow: {
        flowCredits: zeroTier(current.flow.flowCredits),
        imageCount: zeroTier(current.flow.imageCount),
        videoCount: zeroTier(current.flow.videoCount),
        allowedCreditPools: [],
        allowUnauthorizedAiCredits: false,
      },
      aistudio: {
        modelLimits: zeroedModels,
        requireNonPaidPlayground: true,
      },
      revokedAt: nowIso,
      updatedAt: nowIso,
    };
  }

  private loadProjectPolicyState(projectId: string, now: Date): StoredProjectPolicyState {
    const conn = this.db.getConnection();
    const row = conn
      .prepare(
        `SELECT project_id, policy_version, account_alias, time_zone, cycle_type, output_dir_scope,
                allowed_platforms_json, allowed_actions_json, colab_config_json, flow_config_json,
                aistudio_config_json, revoked_at, updated_at
         FROM project_policies
         WHERE project_id = ?`,
      )
      .get(projectId) as
      | {
          project_id: string;
          policy_version: number;
          account_alias: string | null;
          time_zone: string;
          cycle_type: BudgetCycleType;
          output_dir_scope: string;
          allowed_platforms_json: string;
          allowed_actions_json: string;
          colab_config_json: string;
          flow_config_json: string;
          aistudio_config_json: string;
          revoked_at: string | null;
          updated_at: string;
        }
      | undefined;

    const defaults = createDefaultPolicyState(projectId, now.toISOString());
    if (!row) {
      return defaults;
    }

    const colabRaw = safeJsonParse<Partial<ColabPolicyConfig>>(row.colab_config_json, {});
    const flowRaw = safeJsonParse<Partial<FlowPolicyConfig>>(row.flow_config_json, {});
    const aiRaw = safeJsonParse<Partial<AiStudioPolicyConfig>>(row.aistudio_config_json, {});

    const dirRows = conn
      .prepare(
        "SELECT dir_id, label, real_path, path_fingerprint, created_at FROM project_allowed_dirs WHERE project_id = ? ORDER BY created_at ASC, dir_id ASC",
      )
      .all(projectId) as Array<{
      dir_id: string;
      label: string;
      real_path: string;
      path_fingerprint: string;
      created_at: string;
    }>;

    const scriptRows = conn
      .prepare(
        "SELECT script_id, label, platform, real_path, sha256, approved_at FROM project_approved_scripts WHERE project_id = ? ORDER BY approved_at ASC, script_id ASC",
      )
      .all(projectId) as Array<{
      script_id: string;
      label: string;
      platform: PlatformId;
      real_path: string;
      sha256: string;
      approved_at: string;
    }>;

    const state: StoredProjectPolicyState = {
      projectId,
      policyVersion: Number(row.policy_version),
      accountAlias: row.account_alias,
      timeZone: row.time_zone || "Asia/Shanghai",
      cycleType: row.cycle_type === "monthly" ? "monthly" : "daily",
      outputDirScope: row.output_dir_scope || "AIHub/outputs",
      allowedPlatforms: sortUniquePlatforms(
        safeJsonParse<PlatformId[]>(row.allowed_platforms_json, []),
      ),
      allowedActions: sortUniqueActions(safeJsonParse<PlanAction[]>(row.allowed_actions_json, [])),
      colab: {
        cu: { ...createEmptyTierLimits(), ...(colabRaw.cu ?? {}) },
        durationMinutes: { ...createEmptyTierLimits(), ...(colabRaw.durationMinutes ?? {}) },
        maxConcurrentRuntimes: colabRaw.maxConcurrentRuntimes ?? null,
        allowMixedBalancePool: Boolean(colabRaw.allowMixedBalancePool),
        allowedHardware: sortUniqueColabHardware(colabRaw.allowedHardware ?? []),
        windowsExecutionVerified: Boolean(colabRaw.windowsExecutionVerified),
        minReclaimMarginMinutes:
          typeof colabRaw.minReclaimMarginMinutes === "number" &&
          Number.isFinite(colabRaw.minReclaimMarginMinutes) &&
          colabRaw.minReclaimMarginMinutes >= 0
            ? colabRaw.minReclaimMarginMinutes
            : DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
      },
      flow: {
        flowCredits: { ...createEmptyTierLimits(), ...(flowRaw.flowCredits ?? {}) },
        imageCount: { ...createEmptyTierLimits(), ...(flowRaw.imageCount ?? {}) },
        videoCount: { ...createEmptyTierLimits(), ...(flowRaw.videoCount ?? {}) },
        allowedCreditPools: sortUniquePools(flowRaw.allowedCreditPools ?? []),
        allowUnauthorizedAiCredits: false,
      },
      aistudio: {
        modelLimits: aiRaw.modelLimits ?? {},
        requireNonPaidPlayground: true,
      },
      allowedInputDirs: dirRows.map((d) => ({
        dirId: d.dir_id,
        label: d.label,
        realPath: d.real_path,
        pathFingerprint: d.path_fingerprint,
        createdAt: d.created_at,
      })),
      approvedScripts: scriptRows.map((s) => ({
        scriptId: s.script_id,
        label: s.label,
        platform: s.platform,
        realPath: s.real_path,
        sha256: s.sha256,
        approvedAt: s.approved_at,
      })),
      revokedAt: row.revoked_at,
      updatedAt: row.updated_at,
    };

    // Merge shared account-level cycle limits for the SAME accountAlias
    // (strictly numeric account caps ONLY — zero cross-project path/script/plan disclosure)
    if (state.accountAlias) {
      const acctRows = conn
        .prepare(
          "SELECT platform, unit_key, limit_minor FROM account_cycle_budgets WHERE account_alias = ?",
        )
        .all(state.accountAlias) as Array<{
        platform: PlatformId;
        unit_key: string;
        limit_minor: number | null;
      }>;

      for (const acct of acctRows) {
        if (acct.limit_minor === null) {
          continue;
        }
        const limitVal = Number(acct.limit_minor);
        if (acct.platform === "colab" && acct.unit_key === "cu") {
          state.colab.cu.accountCycleLimitMinor = limitVal;
        } else if (acct.platform === "colab" && acct.unit_key === "duration_minutes") {
          state.colab.durationMinutes.accountCycleLimitMinor = limitVal;
        } else if (acct.platform === "flow" && acct.unit_key === "flow_credits") {
          state.flow.flowCredits.accountCycleLimitMinor = limitVal;
        } else if (acct.platform === "flow" && acct.unit_key === "image_count") {
          state.flow.imageCount.accountCycleLimitMinor = limitVal;
        } else if (acct.platform === "flow" && acct.unit_key === "video_count") {
          state.flow.videoCount.accountCycleLimitMinor = limitVal;
        } else if (acct.platform === "aistudio" && acct.unit_key.startsWith("model:")) {
          const modelId = acct.unit_key.slice("model:".length);
          // Only sync shared account cycle limit for models THIS project explicitly tracks
          if (state.aistudio.modelLimits[modelId]) {
            state.aistudio.modelLimits[modelId].accountCycleLimitMinor = limitVal;
          }
        }
      }
    }

    return state;
  }

  private persistPolicyStateInTx(
    state: StoredProjectPolicyState,
    previousAccountAlias: string | null,
    now: Date,
    syncAccountLimits: boolean,
    previousState?: StoredProjectPolicyState,
  ): void {
    const conn = this.db.getConnection();
    const nowIso = state.updatedAt;
    const cycleKey = computeBudgetCycleKey(state.timeZone, state.cycleType, now);

    conn
      .prepare(
        `INSERT INTO project_policies (
          project_id, policy_version, account_alias, time_zone, cycle_type, output_dir_scope,
          allowed_platforms_json, allowed_actions_json, colab_config_json, flow_config_json,
          aistudio_config_json, revoked_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET
          policy_version = excluded.policy_version,
          account_alias = excluded.account_alias,
          time_zone = excluded.time_zone,
          cycle_type = excluded.cycle_type,
          output_dir_scope = excluded.output_dir_scope,
          allowed_platforms_json = excluded.allowed_platforms_json,
          allowed_actions_json = excluded.allowed_actions_json,
          colab_config_json = excluded.colab_config_json,
          flow_config_json = excluded.flow_config_json,
          aistudio_config_json = excluded.aistudio_config_json,
          revoked_at = excluded.revoked_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        state.projectId,
        state.policyVersion,
        state.accountAlias,
        state.timeZone,
        state.cycleType,
        state.outputDirScope,
        JSON.stringify(state.allowedPlatforms),
        JSON.stringify(state.allowedActions),
        JSON.stringify(state.colab),
        JSON.stringify(state.flow),
        JSON.stringify(state.aistudio),
        state.revokedAt,
        nowIso,
      );

    this.db.updateProjectOutputDirLabelInTx(state.projectId, state.outputDirScope, nowIso);

    // Replace project_allowed_dirs scoped strictly to state.projectId
    conn.prepare("DELETE FROM project_allowed_dirs WHERE project_id = ?").run(state.projectId);
    const insertDir = conn.prepare(
      "INSERT INTO project_allowed_dirs (project_id, dir_id, label, real_path, path_fingerprint, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const dir of state.allowedInputDirs) {
      insertDir.run(
        state.projectId,
        dir.dirId,
        dir.label,
        dir.realPath,
        dir.pathFingerprint,
        dir.createdAt,
      );
    }

    // Replace project_approved_scripts scoped strictly to state.projectId
    conn.prepare("DELETE FROM project_approved_scripts WHERE project_id = ?").run(state.projectId);
    const insertScript = conn.prepare(
      "INSERT INTO project_approved_scripts (project_id, script_id, label, platform, real_path, sha256, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const script of state.approvedScripts) {
      insertScript.run(
        state.projectId,
        script.scriptId,
        script.label,
        script.platform,
        script.realPath,
        script.sha256,
        script.approvedAt,
      );
    }

    // Sync shared account cycle limits for state.accountAlias
    if (syncAccountLimits && state.accountAlias) {
      const unitPairs: Array<{
        platform: PlatformId;
        unitKey: string;
        scale: number;
        limitMinor: number | null;
      }> = [
        {
          platform: "colab",
          unitKey: "cu",
          scale: UNIT_SCALES.colabCu,
          limitMinor: state.colab.cu.accountCycleLimitMinor,
        },
        {
          platform: "colab",
          unitKey: "duration_minutes",
          scale: UNIT_SCALES.colabDurationMinutes,
          limitMinor: state.colab.durationMinutes.accountCycleLimitMinor,
        },
        {
          platform: "flow",
          unitKey: "flow_credits",
          scale: UNIT_SCALES.flowCredits,
          limitMinor: state.flow.flowCredits.accountCycleLimitMinor,
        },
        {
          platform: "flow",
          unitKey: "image_count",
          scale: UNIT_SCALES.flowImageCount,
          limitMinor: state.flow.imageCount.accountCycleLimitMinor,
        },
        {
          platform: "flow",
          unitKey: "video_count",
          scale: UNIT_SCALES.flowVideoCount,
          limitMinor: state.flow.videoCount.accountCycleLimitMinor,
        },
      ];

      for (const [modelId, tier] of Object.entries(state.aistudio.modelLimits)) {
        unitPairs.push({
          platform: "aistudio",
          unitKey: `model:${modelId}`,
          scale: UNIT_SCALES.aistudioSubmissions,
          limitMinor: tier.accountCycleLimitMinor,
        });
      }

      const upsertAcct = conn.prepare(
        `INSERT INTO account_cycle_budgets (
          account_alias, platform, unit_key, scale, cycle_type, cycle_key, limit_minor, used_minor, reserved_minor, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)
        ON CONFLICT(account_alias, platform, unit_key) DO UPDATE SET
          cycle_type = excluded.cycle_type,
          limit_minor = excluded.limit_minor,
          updated_at = excluded.updated_at`,
      );

      const clearAcctLimit = conn.prepare(
        "UPDATE account_cycle_budgets SET limit_minor = NULL, updated_at = ? WHERE account_alias = ? AND platform = ? AND unit_key = ?",
      );

      for (const item of unitPairs) {
        if (item.limitMinor !== null) {
          upsertAcct.run(
            state.accountAlias,
            item.platform,
            item.unitKey,
            item.scale,
            state.cycleType,
            cycleKey,
            item.limitMinor,
            nowIso,
          );
        } else if (previousAccountAlias === state.accountAlias && previousState) {
          // V06 (#26): ONLY clear shared account limit when THIS policy previously held a non-null
          // accountCycleLimitMinor for the unit (never wipe shared global limits when a workspace
          // project configures a tightening-only task/project cap without touching account limits!).
          const prevTier = this.resolveTierForUnit(previousState, item.platform, item.unitKey);
          if (prevTier.accountCycleLimitMinor !== null) {
            clearAcctLimit.run(nowIso, state.accountAlias, item.platform, item.unitKey);
          }
        }
      }
    }
  }

  private supersedePendingProposalsInTx(projectId: string, nowIso: string): void {
    this.db
      .getConnection()
      .prepare(
        "UPDATE policy_proposals SET status = 'superseded', resolved_at = ? WHERE project_id = ? AND status = 'pending'",
      )
      .run(nowIso, projectId);
  }

  private insertChangeHistoryInTx(params: {
    projectId: string;
    policyVersion: number;
    changeKind: PolicyChangeHistoryEntry["changeKind"];
    actor: PolicyChangeHistoryEntry["actor"];
    proposalId: string | null;
    summary: string;
    diffs: PolicyDiffItem[];
    createdAt: string;
  }): void {
    this.db
      .getConnection()
      .prepare(
        `INSERT INTO policy_change_history (
          project_id, policy_version, change_kind, actor, proposal_id, summary, diff_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.projectId,
        params.policyVersion,
        params.changeKind,
        params.actor,
        params.proposalId,
        sanitizeDisplayText(params.summary, 240),
        JSON.stringify(params.diffs),
        params.createdAt,
      );
  }

  private getUsageCounters(
    policy: StoredProjectPolicyState,
    platform: PlatformId,
    unitKey: string,
    currentCycleKey: string,
  ): UsageCounters {
    const conn = this.db.getConnection();
    let accountUsedMinor = 0;
    let accountReservedMinor = 0;
    let crossDayUnsettledReservedMinor = 0;
    let crossDayCycleKey: string | null = null;

    if (policy.accountAlias) {
      const acctRow = conn
        .prepare(
          "SELECT cycle_key, used_minor, reserved_minor FROM account_cycle_budgets WHERE account_alias = ? AND platform = ? AND unit_key = ?",
        )
        .get(policy.accountAlias, platform, unitKey) as
        | { cycle_key: string; used_minor: number; reserved_minor: number }
        | undefined;
      if (acctRow) {
        accountUsedMinor = acctRow.cycle_key === currentCycleKey ? Number(acctRow.used_minor) : 0;
        // Pending reservations ALWAYS carry across cycle boundaries until reconciled!
        accountReservedMinor = Number(acctRow.reserved_minor);
        if (acctRow.cycle_key !== currentCycleKey && accountReservedMinor > 0) {
          crossDayUnsettledReservedMinor = accountReservedMinor;
          crossDayCycleKey = acctRow.cycle_key;
        }
      }
    }

    const projRow = conn
      .prepare(
        "SELECT used_minor, reserved_minor FROM project_budget_usage WHERE project_id = ? AND platform = ? AND unit_key = ?",
      )
      .get(policy.projectId, platform, unitKey) as
      | { used_minor: number; reserved_minor: number }
      | undefined;

    return {
      accountUsedMinor,
      accountReservedMinor,
      projectUsedMinor: projRow ? Number(projRow.used_minor) : 0,
      projectReservedMinor: projRow ? Number(projRow.reserved_minor) : 0,
      crossDayUnsettledReservedMinor,
      crossDayCycleKey,
    };
  }

  // V06 (#26): Human-readable summary of current in-flight reserved units for proposal confirmation
  private buildInFlightReservedSummary(
    state: StoredProjectPolicyState,
    now: Date,
  ): string {
    const cycleKey = computeBudgetCycleKey(state.timeZone, state.cycleType, now);
    const parts: string[] = [];
    for (const spec of this.listUnitSpecs(state)) {
      const usage = this.getUsageCounters(state, spec.platform, spec.unitKey, cycleKey);
      if (usage.accountReservedMinor > 0) {
        const suffix = usage.crossDayUnsettledReservedMinor > 0 ? "（含跨日未决）" : "";
        parts.push(
          `${PLATFORM_LABELS[spec.platform].replace("Google ", "")} ${formatMinorUnits(
            usage.accountReservedMinor,
            spec.scale,
            spec.unitLabel,
          )}${suffix}`,
        );
      }
    }
    return parts.length > 0
      ? `当前在途待结算：${parts.join("、")}`
      : "当前无在途待结算预留（0）";
  }

  private hasAnyConfiguredBudget(state: StoredProjectPolicyState): boolean {
    if (
      isTierConfigured(state.colab.cu) ||
      isTierConfigured(state.colab.durationMinutes) ||
      isTierConfigured(state.flow.flowCredits) ||
      isTierConfigured(state.flow.imageCount) ||
      isTierConfigured(state.flow.videoCount)
    ) {
      return true;
    }
    return Object.values(state.aistudio.modelLimits).some((tier) => isTierConfigured(tier));
  }

  private listUnitSpecs(state: StoredProjectPolicyState): UnitSpec[] {
    const specs: UnitSpec[] = [
      {
        platform: "colab",
        unitKey: "cu",
        unitLabel: "CU",
        scale: UNIT_SCALES.colabCu,
        minorUnitLabel: "0.01 CU",
        tier: state.colab.cu,
        poolNote: state.colab.allowMixedBalancePool
          ? "已允许在总池份额内支用"
          : "未确认混合总余额池份额",
      },
      {
        platform: "colab",
        unitKey: "duration_minutes",
        unitLabel: "分钟",
        scale: UNIT_SCALES.colabDurationMinutes,
        minorUnitLabel: "1 分钟",
        tier: state.colab.durationMinutes,
      },
      {
        platform: "flow",
        unitKey: "flow_credits",
        unitLabel: "积分",
        scale: UNIT_SCALES.flowCredits,
        minorUnitLabel: "1 积分",
        tier: state.flow.flowCredits,
        poolNote:
          state.flow.allowedCreditPools.length > 0
            ? `允许池：${state.flow.allowedCreditPools
                .map((p) => FLOW_CREDIT_POOL_LABELS[p])
                .join("、")}（禁止未授权 AI credits）`
            : "未授权积分池（禁止未授权 AI credits）",
      },
      {
        platform: "flow",
        unitKey: "image_count",
        unitLabel: "张",
        scale: UNIT_SCALES.flowImageCount,
        minorUnitLabel: "1 张",
        tier: state.flow.imageCount,
      },
      {
        platform: "flow",
        unitKey: "video_count",
        unitLabel: "条",
        scale: UNIT_SCALES.flowVideoCount,
        minorUnitLabel: "1 条",
        tier: state.flow.videoCount,
      },
    ];

    const modelIds = Object.keys(state.aistudio.modelLimits).sort();
    if (modelIds.length === 0) {
      specs.push({
        platform: "aistudio",
        unitKey: "model:default",
        unitLabel: "次（默认模型）",
        scale: UNIT_SCALES.aistudioSubmissions,
        minorUnitLabel: "1 次",
        tier: createEmptyTierLimits(),
        poolNote: "仅限普通 Playground 非付费会话",
      });
    } else {
      for (const modelId of modelIds) {
        specs.push({
          platform: "aistudio",
          unitKey: `model:${modelId}`,
          unitLabel: `次（${modelId}）`,
          scale: UNIT_SCALES.aistudioSubmissions,
          minorUnitLabel: "1 次",
          tier: state.aistudio.modelLimits[modelId] ?? createEmptyTierLimits(),
          poolNote: "仅限普通 Playground 非付费会话",
        });
      }
    }

    return specs;
  }

  private buildPolicyOverview(
    state: StoredProjectPolicyState,
    now: Date,
  ): PolicyOverviewSummary {
    const cycleKey = computeBudgetCycleKey(state.timeZone, state.cycleType, now);
    const specs = this.listUnitSpecs(state);
    const budgets: PolicyUnitBudgetView[] = specs.map((spec) => {
      const usage = this.getUsageCounters(state, spec.platform, spec.unitKey, cycleKey);
      const avail = computeUnitBudgetAvailability({
        tier: spec.tier,
        accountUsedMinor: usage.accountUsedMinor,
        accountReservedMinor: usage.accountReservedMinor,
        projectUsedMinor: usage.projectUsedMinor,
        projectReservedMinor: usage.projectReservedMinor,
        platformVerifiedAvailableMinor: null,
      });

      return {
        platform: spec.platform,
        platformLabel: PLATFORM_LABELS[spec.platform],
        unitKey: spec.unitKey,
        unitLabel: spec.unitLabel,
        scale: spec.scale,
        minorUnitLabel: spec.minorUnitLabel,
        configured: avail.configured,
        accountCycleLimitMinor: spec.tier.accountCycleLimitMinor,
        accountCycleLimitDisplay: formatMinorUnits(
          spec.tier.accountCycleLimitMinor,
          spec.scale,
          spec.unitLabel,
        ),
        projectLimitMinor: spec.tier.projectLimitMinor,
        projectLimitDisplay: formatMinorUnits(
          spec.tier.projectLimitMinor,
          spec.scale,
          spec.unitLabel,
        ),
        taskLimitMinor: spec.tier.taskLimitMinor,
        taskLimitDisplay: formatMinorUnits(spec.tier.taskLimitMinor, spec.scale, spec.unitLabel),
        safetyMarginMinor: spec.tier.safetyMarginMinor,
        safetyMarginDisplay: formatMinorUnits(
          spec.tier.safetyMarginMinor,
          spec.scale,
          spec.unitLabel,
        ),
        accountUsedMinor: usage.accountUsedMinor,
        accountUsedDisplay: formatMinorUnits(usage.accountUsedMinor, spec.scale, spec.unitLabel),
        accountReservedMinor: usage.accountReservedMinor,
        accountReservedDisplay: formatMinorUnits(
          usage.accountReservedMinor,
          spec.scale,
          spec.unitLabel,
        ),
        projectUsedMinor: usage.projectUsedMinor,
        projectUsedDisplay: formatMinorUnits(usage.projectUsedMinor, spec.scale, spec.unitLabel),
        projectReservedMinor: usage.projectReservedMinor,
        projectReservedDisplay: formatMinorUnits(
          usage.projectReservedMinor,
          spec.scale,
          spec.unitLabel,
        ),
        allocatableMinor: avail.effectiveAllocatableMinor,
        allocatableDisplay: avail.configured
          ? formatMinorUnits(avail.effectiveAllocatableMinor, spec.scale, spec.unitLabel)
          : "未设定上限",
        ...(spec.poolNote ? { poolNote: spec.poolNote } : {}),
        // V06 (#26): per-cycle, remaining, bottleneck & cross-day unsettled warnings
        cycleKey,
        cycleType: state.cycleType,
        accountCycleRemainingMinor: avail.accountCycleRemainingMinor,
        accountCycleRemainingDisplay:
          avail.accountCycleRemainingMinor !== null
            ? formatMinorUnits(avail.accountCycleRemainingMinor, spec.scale, spec.unitLabel)
            : "未设定",
        effectiveBottleneck: avail.effectiveBottleneck,
        effectiveBottleneckLabel: avail.effectiveBottleneckLabel,
        ...(usage.crossDayUnsettledReservedMinor > 0
          ? {
              crossDayUnsettledReservedMinor: usage.crossDayUnsettledReservedMinor,
              crossDayUnsettledWarning: `跨日未决待结算 ${formatMinorUnits(
                usage.crossDayUnsettledReservedMinor,
                spec.scale,
                spec.unitLabel,
              )}（源自 ${usage.crossDayCycleKey ?? "上一周期"}），已结转扣减可用额度，需重新核实。`,
            }
          : {}),
      };
    });

    const budgetConfigured = this.hasAnyConfiguredBudget(state);
    const revoked = state.revokedAt !== null;

    const slots: PolicyBudgetSlot[] = PLATFORM_ORDER.map((platform) => {
      const unitViews = budgets.filter((b) => b.platform === platform);
      const anyConfigured = unitViews.some((u) => u.configured);
      const primary = unitViews[0];

      const unitSummary =
        platform === "colab"
          ? "CU、最长运行分钟与并发实例"
          : platform === "flow"
            ? "对应积分池、图片张数与视频条数"
            : "按模型每日与单任务可提交次数";

      return {
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        unitSummary,
        configured: anyConfigured,
        limitDisplay: anyConfigured
          ? unitViews
              .filter((u) => u.configured)
              .map(
                (u) =>
                  `${u.unitLabel}: ${
                    u.taskLimitMinor !== null
                      ? u.taskLimitDisplay
                      : u.projectLimitMinor !== null
                        ? u.projectLimitDisplay
                        : u.accountCycleLimitDisplay
                  }`,
              )
              .join(" / ")
          : "未设定",
        usedDisplay: primary ? primary.projectUsedDisplay : "0",
        reservedDisplay: primary ? primary.projectReservedDisplay : "0",
        availableDisplay: revoked
          ? "已撤销授权"
          : anyConfigured
            ? unitViews
                .filter((u) => u.configured)
                .map((u) => u.allocatableDisplay)
                .join(" / ")
            : "未启用派发",
      };
    });

    const allowedInputDirs: SanitizedAllowedDir[] = state.allowedInputDirs.map((d) => ({
      dirId: d.dirId,
      label: d.label,
      pathFingerprint: d.pathFingerprint,
      createdAt: d.createdAt,
    }));

    const approvedScripts: SanitizedApprovedScript[] = state.approvedScripts.map((s) => {
      const check = verifyApprovedScriptIntegrity(s);
      return {
        scriptId: s.scriptId,
        label: s.label,
        platform: s.platform,
        sha256: s.sha256,
        status: check.status,
        statusNote: check.statusNote,
        approvedAt: s.approvedAt,
      };
    });

    const pendingProposals = this.listPendingProposals(state.projectId, now);
    const changeHistory = this.listChangeHistory(state.projectId, 15);
    const recentPlans = this.listRecentPlans(state.projectId, 5);

    let autonomousModeLabel = "仅只读待授权（零消费）";
    let notice =
      "当前项目尚未设定授权预算，可保存零消费预检计划与查看预估，但禁止派发。放宽权限、提额、换号或新增外发范围须由本人在右侧栏确认生效。";

    if (revoked) {
      autonomousModeLabel = "授权已撤销（阻断派发）";
      notice = "当前项目授权已被撤销，所有新派发已阻断。如需恢复，请发起新提案并由本人确认。";
    } else if (budgetConfigured && state.accountAlias && state.allowedPlatforms.length > 0) {
      autonomousModeLabel = `策略 v${state.policyVersion}（可预检核验）`;
      notice = `已绑定账号「${state.accountAlias}」，按用户时区（${state.timeZone} · ${
        state.cycleType === "daily" ? "日周期" : "月周期"
      } ${cycleKey}）独立核算各单位四级预算。提额/换号/扩权仍须本人在右侧栏核准。`;
    } else if (budgetConfigured) {
      autonomousModeLabel = `策略 v${state.policyVersion}（授权待补全）`;
      notice =
        "已设定部分预算上限，但仍缺少绑定账号或已启用平台授权；可通过提案补全并由本人确认。";
    }

    return {
      policyVersion: state.policyVersion,
      budgetConfigured,
      autonomousModeLabel,
      extraBillingDisabled: true,
      paidApiFallbackBlocked: true,
      unauthorizedAiCreditsBlocked: true,
      notice,
      slots,
      accountAlias: state.accountAlias,
      timeZone: state.timeZone,
      cycleType: state.cycleType,
      cycleKey,
      outputDirScope: state.outputDirScope,
      allowedPlatforms: state.allowedPlatforms,
      allowedActions: state.allowedActions,
      colabMaxConcurrentRuntimes: state.colab.maxConcurrentRuntimes,
      colabAllowMixedBalancePool: state.colab.allowMixedBalancePool,
      colabAllowedHardware: state.colab.allowedHardware ?? [],
      colabWindowsExecutionVerified: Boolean(state.colab.windowsExecutionVerified),
      colabMinReclaimMarginMinutes:
        state.colab.minReclaimMarginMinutes ?? DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
      flowAllowedCreditPools: state.flow.allowedCreditPools,
      revoked,
      budgets,
      allowedInputDirs,
      approvedScripts,
      pendingProposals,
      changeHistory,
      recentPlans,
      grantSummary: this.grantManager.buildGrantSummary(state.projectId),
    };
  }

  private buildUnselectedOverview(now: Date): PolicyOverviewSummary {
    const cycleKey = computeBudgetCycleKey("Asia/Shanghai", "daily", now);
    return {
      policyVersion: 0,
      budgetConfigured: false,
      autonomousModeLabel: "待确认项目（零消费）",
      extraBillingDisabled: true,
      paidApiFallbackBlocked: true,
      unauthorizedAiCreditsBlocked: true,
      notice:
        "尚未确认当前项目。为防止跨项目泄露，确认项目前不展示任何项目的授权目录、脚本模板、预算或预检计划。",
      slots: [
        {
          platform: "colab",
          platformLabel: "Google Colab",
          unitSummary: "CU、最长运行分钟与并发实例",
          configured: false,
          limitDisplay: "未设定",
          usedDisplay: "未知",
          reservedDisplay: "0",
          availableDisplay: "未启用派发",
        },
        {
          platform: "flow",
          platformLabel: "Google Flow",
          unitSummary: "对应积分池、图片张数与视频条数",
          configured: false,
          limitDisplay: "未设定",
          usedDisplay: "未知",
          reservedDisplay: "0",
          availableDisplay: "未启用派发",
        },
        {
          platform: "aistudio",
          platformLabel: "Google AI Studio",
          unitSummary: "按模型每日与单任务可提交次数",
          configured: false,
          limitDisplay: "未设定",
          usedDisplay: "未知",
          reservedDisplay: "0",
          availableDisplay: "未启用派发",
        },
      ],
      accountAlias: null,
      timeZone: "Asia/Shanghai",
      cycleType: "daily",
      cycleKey,
      outputDirScope: "AIHub/outputs",
      allowedPlatforms: [],
      allowedActions: [],
      colabMaxConcurrentRuntimes: null,
      colabAllowMixedBalancePool: false,
      colabAllowedHardware: [],
      colabWindowsExecutionVerified: false,
      colabMinReclaimMarginMinutes: DEFAULT_COLAB_MIN_RECLAIM_MARGIN_MINUTES,
      flowAllowedCreditPools: [],
      revoked: false,
      budgets: [],
      allowedInputDirs: [],
      approvedScripts: [],
      pendingProposals: [],
      changeHistory: [],
      recentPlans: [],
    };
  }

  private listPendingProposals(projectId: string, now: Date): PendingPolicyProposalView[] {
    const conn = this.db.getConnection();
    const rows = conn
      .prepare(
        `SELECT proposal_id, project_id, base_policy_version, challenge_token, diff_hash,
                classification, reason, created_by, status, diff_json, created_at, expires_at, resolved_at
         FROM policy_proposals
         WHERE project_id = ? AND status = 'pending'
         ORDER BY created_at DESC
         LIMIT 10`,
      )
      .all(projectId) as Array<{
      proposal_id: string;
      project_id: string;
      base_policy_version: number;
      challenge_token: string;
      diff_hash: string;
      classification: "widening" | "tightening";
      reason: string;
      created_by: "agent" | "panel";
      status: PolicyProposalStatus;
      diff_json: string;
      created_at: string;
      expires_at: string;
      resolved_at: string | null;
    }>;

    const projectRow = this.db.getProjectById(projectId);
    const stateForProps = this.loadProjectPolicyState(projectId, now);
    const propCycleKey = computeBudgetCycleKey(stateForProps.timeZone, stateForProps.cycleType, now);
    const propInFlightSummary = this.buildInFlightReservedSummary(stateForProps, now);
    const propScopeLabel = isGlobalToolboxId(projectId)
      ? "全局工具箱"
      : `工作区/项目 · ${projectRow?.alias ?? projectId}`;

    const results: PendingPolicyProposalView[] = [];
    for (const row of rows) {
      if (now.getTime() > Date.parse(row.expires_at)) {
        continue;
      }
      results.push({
        proposalId: row.proposal_id,
        projectId: row.project_id,
        basePolicyVersion: Number(row.base_policy_version),
        challengeToken: row.challenge_token,
        diffHash: row.diff_hash,
        classification: row.classification,
        reason: row.reason,
        createdBy: row.created_by,
        status: row.status,
        diffs: safeJsonParse<PolicyDiffItem[]>(row.diff_json, []),
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        resolvedAt: row.resolved_at,
        // V06 (#26)
        scopeLabel: propScopeLabel,
        cycleKey: propCycleKey,
        cycleType: stateForProps.cycleType,
        inFlightReservedSummary: propInFlightSummary,
      });
    }
    return results;
  }

  private listChangeHistory(projectId: string, limit: number): PolicyChangeHistoryEntry[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT id, policy_version, change_kind, actor, proposal_id, summary, diff_json, created_at
         FROM policy_change_history
         WHERE project_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(projectId, limit) as Array<{
      id: number;
      policy_version: number;
      change_kind: PolicyChangeHistoryEntry["changeKind"];
      actor: PolicyChangeHistoryEntry["actor"];
      proposal_id: string | null;
      summary: string;
      diff_json: string;
      created_at: string;
    }>;

    return rows.map((r) => ({
      id: Number(r.id),
      policyVersion: Number(r.policy_version),
      changeKind: r.change_kind,
      actor: r.actor,
      proposalId: r.proposal_id,
      summary: r.summary,
      diffs: safeJsonParse<PolicyDiffItem[]>(r.diff_json, []),
      createdAt: r.created_at,
    }));
  }

  private listRecentPlans(projectId: string, limit: number): PlanPreviewResult[] {
    const conn = this.db.getConnection();
    const rows = conn
      .prepare(
        `SELECT plan_json FROM task_plans WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(projectId, limit) as Array<{ plan_json: string }>;

    const plans: PlanPreviewResult[] = [];
    for (const row of rows) {
      const parsed = safeJsonParse<PlanPreviewResult | null>(row.plan_json, null);
      if (parsed && parsed.projectId === projectId) {
        const gate = getPlanExecutionGateInTx(conn, projectId, parsed.planId);
        if (gate) {
          if (gate.quoteOnly) parsed.quoteOnly = true;
          parsed.awaitingSetup = gate.awaitingSetup;
          parsed.setupCompletedAt = gate.setupCompletedAt;
          if (gate.workspaceFingerprint) parsed.workspaceFingerprint = gate.workspaceFingerprint;
        }
        plans.push(parsed);
      }
    }
    return plans;
  }
}
