import crypto from "node:crypto";
import fs from "node:fs";
import type { PolicyEngine, StoredProjectPolicyState } from "../../policy/index.js";
import { resolveAndValidateAttachmentFile } from "../../policy/index.js";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  type AiStudioAttachmentManifestItem,
  type AiStudioBoundAttachmentSpec,
  type AiStudioStepPermitView,
  type HubErrorCode,
} from "../../shared/index.js";
import { inspectLocalAttachment, inspectLocalAttachments } from "./attachments.js";
import { evaluateAiStudioObservation, type AiStudioObservationInput } from "./risk-evaluator.js";
import { assertNoSensitiveLeakage, sanitizeModelName } from "./sanitizer.js";
import {
  AiStudioStore,
  getLocalDateKey,
  type IssuedStepPermitRecord,
} from "./store.js";

export type StepPermitGateStage = "pre_upload" | "pre_submit";

export type StepPermitFallbackCategory =
  | "account_mismatch"
  | "billing_risk_blocked"
  | "login_or_verification_challenge"
  | "page_structure_changed"
  | "anti_duplicate_or_binding_unavailable"
  | "attachment_integrity_changed"
  | "policy_or_budget_exceeded"
  | "model_mismatch"
  | "permit_invalid";

export interface PlaygroundDomObservation extends AiStudioObservationInput {
  verificationChallengeDetected?: boolean;
  permitBindingReliable?: boolean;
  antiDuplicateGuardAvailable?: boolean;
  boundPermitNonce?: string | null;
  domControlsPresent?: {
    promptInput: boolean;
    modelSelector: boolean;
    runButton: boolean;
    billingIndicator: boolean;
    attachmentInput?: boolean;
  };
  sessionRef?: string | null;
  existingOutputText?: string | null;
}

export interface IssueOneTimePermitParams {
  store: AiStudioStore;
  policyEngine: PolicyEngine;
  projectId: string;
  jobId: string;
  stepId: string;
  attemptId: string;
  draftId: string;
  targetModel: string;
  attachmentPaths?: readonly string[];
  preInspectedAttachments?: readonly AiStudioAttachmentManifestItem[];
  maxSubmissions?: number;
  now?: Date;
}

export interface VerifyStepPermitGateParams {
  store: AiStudioStore;
  policyEngine: PolicyEngine;
  projectId: string;
  permitId: string;
  permitNonce: string;
  stage: StepPermitGateStage;
  observation: PlaygroundDomObservation;
  /** Real local file paths for TOCTOU SHA-256 re-verification before upload & before submit. */
  attachmentPaths?: readonly string[];
  /** Optional already-inspected attachments if caller has no new file paths. */
  expectedAttachmentCount?: number;
  /** Whether auto-run capability & host bridge are currently enabled. */
  autoRunEnabled?: boolean;
  /** Number of submissions requested in this step (defaults to 1). */
  requestedSubmissions?: number;
  now?: Date;
}

export type StepPermitGateResult =
  | {
      passed: true;
      stage: StepPermitGateStage;
      permit: AiStudioStepPermitView;
      observedAccountAlias: string;
      observedModel: string;
      billingState: "free_tier_verified";
      note: string;
    }
  | {
      passed: false;
      stage: StepPermitGateStage;
      category: StepPermitFallbackCategory;
      code: HubErrorCode;
      reason: string;
      nextAction: string;
      riskBlockSummaries: string[];
      permit: AiStudioStepPermitView | null;
      submitClickCount: 0;
      paidApiFallbackCount: 0;
    };

export function computeAccountFingerprint(accountAlias: string): string {
  const safe = sanitizeAccountAlias(accountAlias).trim().toLowerCase();
  return crypto.createHash("sha256").update(`aistudio-account:${safe}`).digest("hex");
}

export function computeAttachmentsDigest(
  attachments: readonly Pick<AiStudioBoundAttachmentSpec, "pathFingerprint" | "sha256">[],
): string {
  const normalized = [...attachments]
    .map((a) => `${a.pathFingerprint}:${a.sha256}`)
    .sort();
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export function toBoundAttachmentSpecs(
  items: readonly AiStudioAttachmentManifestItem[],
): AiStudioBoundAttachmentSpec[] {
  return items.map((item) => ({
    attachmentId: item.attachmentId,
    fileName: item.fileName,
    mimeType: item.mimeType,
    sizeBytes: item.sizeBytes,
    sha256: item.sha256,
    pathFingerprint: item.pathFingerprint,
  }));
}

/**
 * Checks whether the current project policy authorizes automated AI Studio runs for the target model
 * AND whether the project's local per-model daily/task submission limits still have headroom.
 */
function checkPolicyAndModelBudgetHeadroom(params: {
  policy: StoredProjectPolicyState;
  store: AiStudioStore;
  projectId: string;
  expectedAccountAlias: string;
  targetModel: string;
  requestedSubmissions: number;
  now: Date;
  expectedPolicyVersion?: number;
}): { ok: true } | { ok: false; code: HubErrorCode; reason: string; nextAction: string } {
  const { policy, store, projectId, expectedAccountAlias, targetModel, requestedSubmissions, now } =
    params;

  if (policy.revokedAt !== null) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      reason: `当前项目授权已被撤销（策略 v${policy.policyVersion}），提交前复查已立即中止自动操作并降级为人工交接。`,
      nextAction: "如需恢复自动分析，请由本人在右侧栏「预算」页重新核准授权。",
    };
  }

  if (
    params.expectedPolicyVersion !== undefined &&
    policy.policyVersion !== params.expectedPolicyVersion
  ) {
    // Allow if policy still authorizes platform/action/account/budget; reject immediately if account or permission changed!
    if (
      !policy.allowedPlatforms.includes("aistudio") ||
      !policy.allowedActions.includes("aistudio:analyze")
    ) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        reason: `策略已变更至 v${policy.policyVersion} 且已收回 AI Studio 分析授权，已立即中止自动提交。`,
        nextAction: "已保留本地草稿，请核对最新策略后再决定是否手动运行。",
      };
    }
  }

  if (!policy.allowedPlatforms.includes("aistudio") || !policy.allowedActions.includes("aistudio:analyze")) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      reason: `当前项目策略（v${policy.policyVersion}）未授权 AI Studio 自动分析动作，已中止自动操作。`,
      nextAction: "请先在右侧栏「预算」页确认 AI Studio 授权，或使用本地草稿人工接手。",
    };
  }

  if (!policy.accountAlias || sanitizeAccountAlias(policy.accountAlias) !== expectedAccountAlias) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
      reason: `项目绑定账号已变化（许可绑定「${expectedAccountAlias}」，当前策略绑定「${
        policy.accountAlias ?? "未绑定"
      }」），已中止自动提交并作废许可。`,
      nextAction: "请核对项目绑定账号后再重新规划或改用人工接手。",
    };
  }

  const tier = policy.aistudio.modelLimits[targetModel];
  const configured =
    tier !== undefined &&
    (tier.accountCycleLimitMinor !== null ||
      tier.projectLimitMinor !== null ||
      tier.taskLimitMinor !== null);

  if (!configured || !tier) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.BUDGET_BLOCKED,
      reason: `模型「${targetModel}」未配置本机每日或单任务次数上限，按安全规则严禁自动提交。`,
      nextAction: "请由本人在右侧栏「预算」页为该模型设定次数上限，或改用人工接手。",
    };
  }

  const today = getLocalDateKey(now);
  const localCounter = store.getLocalCounter(projectId, targetModel, today);
  const projectedDaily = localCounter.count + requestedSubmissions;

  if (tier.taskLimitMinor !== null && requestedSubmissions > tier.taskLimitMinor) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.BUDGET_BLOCKED,
      reason: `模型「${targetModel}」本次提交次数（${requestedSubmissions}）超出单任务次数上限（${tier.taskLimitMinor} 次），已中止自动提交。`,
      nextAction: "请调减单步次数或由本人在「预算」页调整上限。",
    };
  }

  if (tier.projectLimitMinor !== null && projectedDaily > tier.projectLimitMinor) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.BUDGET_BLOCKED,
      reason: `模型「${targetModel}」本机今日已记录 ${localCounter.count} 次，加上本次 ${requestedSubmissions} 次将超出项目次数上限（${tier.projectLimitMinor} 次），已中止自动提交。`,
      nextAction: "已保留草稿并降级人工核对；严禁切换开发者付费 API。",
    };
  }

  if (tier.accountCycleLimitMinor !== null) {
    const effectiveCap = Math.max(0, tier.accountCycleLimitMinor - (tier.safetyMarginMinor ?? 0));
    if (projectedDaily > effectiveCap) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.BUDGET_BLOCKED,
        reason: `模型「${targetModel}」本机今日已记录 ${localCounter.count} 次，加上本次 ${requestedSubmissions} 次将超出账号周期可用上限（上限 ${tier.accountCycleLimitMinor} 次、安全余量 ${
          tier.safetyMarginMinor ?? 0
        } 次），已中止自动提交。`,
        nextAction: "请等待次日重置、手动核对网页限额，或由本人在右侧栏「预算」页核准调整上限。",
      };
    }
  }

  return { ok: true };
}

/**
 * Issues a strict 4-element-bound One-Time Step Permit:
 *  1. Expected account alias + SHA-256 fingerprint
 *  2. Target model ID
 *  3. Approved local attachment manifest (realPath fingerprint + per-file SHA-256 digest set)
 *  4. Single-step submission quota (`maxSubmissions = 1`, bound to unpredictable `permitNonce`)
 */
export function issueOneTimeStepPermit(params: IssueOneTimePermitParams): IssuedStepPermitRecord {
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const policy = params.policyEngine.getStoredPolicyState(params.projectId, now);
  const targetModel = sanitizeModelName(params.targetModel) ?? "gemini-2.5-pro";
  const expectedAccountAlias = policy.accountAlias
    ? sanitizeAccountAlias(policy.accountAlias)
    : null;

  if (!expectedAccountAlias) {
    throw new HubError({
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      message: "当前项目尚未绑定期望账号别名，无法签发 AI Studio 一次性步骤许可。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先由本人在右侧栏「预算」页绑定项目期望账号别名。",
    });
  }

  const maxSubmissions = Math.max(1, Math.min(1, Math.floor(params.maxSubmissions ?? 1)));
  const headroom = checkPolicyAndModelBudgetHeadroom({
    policy,
    store: params.store,
    projectId: params.projectId,
    expectedAccountAlias,
    targetModel,
    requestedSubmissions: maxSubmissions,
    now,
  });
  if (!headroom.ok) {
    throw new HubError({
      code: headroom.code,
      message: headroom.reason,
      retryable: false,
      possibleCharge: false,
      nextAction: headroom.nextAction,
    });
  }

  // Validate and hash attachments against allowed input dirs + sensitive file blocklist
  let boundAttachments: AiStudioBoundAttachmentSpec[] = [];
  if (params.attachmentPaths && params.attachmentPaths.length > 0) {
    for (const rawPath of params.attachmentPaths) {
      const check = resolveAndValidateAttachmentFile(rawPath, policy.allowedInputDirs);
      if (!check.allowed) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `附件「${check.label}」未通过外发目录白名单核验（${check.reason}），拒绝签发自动步骤许可。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请仅选择位于本项目已授权输入目录内的非敏感本地素材。",
        });
      }
    }
    const inspected = inspectLocalAttachments(params.attachmentPaths);
    boundAttachments = toBoundAttachmentSpecs(inspected);
  } else if (params.preInspectedAttachments && params.preInspectedAttachments.length > 0) {
    boundAttachments = toBoundAttachmentSpecs(params.preInspectedAttachments);
  }

  const expectedAccountFingerprint = computeAccountFingerprint(expectedAccountAlias);
  const attachmentsDigestSha256 = computeAttachmentsDigest(boundAttachments);

  const issued = params.store.issueStepPermitAtomic({
    projectId: params.projectId,
    jobId: params.jobId,
    stepId: params.stepId,
    attemptId: params.attemptId,
    draftId: params.draftId,
    policyVersion: policy.policyVersion,
    expectedAccountAlias,
    expectedAccountFingerprint,
    targetModel,
    boundAttachments,
    attachmentsDigestSha256,
    maxSubmissions,
    nowIso,
  });

  assertNoSensitiveLeakage(issued.permit);
  return issued;
}

/**
 * Dual-stage mandatory gate (`pre_upload` AND `pre_submit`):
 * Verifies permit validity, anti-duplicate guard, policy version, live webpage state
 * (strictly `free_tier_verified`, account match, no login/verification challenge,
 * intact normal Playground DOM), TOCTOU attachment SHA-256, and per-model local limits.
 *
 * On ANY violation: atomically revokes the permit into `fallback_handoff` so caller
 * aborts with 0 submit clicks & 0 paid API fallbacks and downgrades cleanly to T13 manual handoff!
 */
export function verifyStepPermitGate(params: VerifyStepPermitGateParams): StepPermitGateResult {
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const stageLabel = params.stage === "pre_upload" ? "上传附件前（pre_upload）" : "点击提交前（pre_submit）";
  const rawPermit = params.store.getStoredStepPermitRaw(params.projectId, params.permitId);

  const failAndRevoke = (failure: {
    category: StepPermitFallbackCategory;
    code: HubErrorCode;
    reason: string;
    nextAction: string;
    riskBlockSummaries?: string[];
  }): StepPermitGateResult => {
    let revokedPermit: AiStudioStepPermitView | null = null;
    if (
      rawPermit &&
      (rawPermit.status === "issued" ||
        rawPermit.status === "pre_upload_verified" ||
        rawPermit.status === "pre_submit_verified")
    ) {
      try {
        revokedPermit = params.store.revokePermitForHandoffFallbackAtomic({
          projectId: params.projectId,
          permitId: params.permitId,
          code: failure.code,
          reason: `${stageLabel}复查未通过：${failure.reason}`,
          nowIso,
        });
      } catch {
        revokedPermit = params.store.getStepPermitById(params.projectId, params.permitId);
      }
    } else if (rawPermit) {
      revokedPermit = params.store.getStepPermitById(params.projectId, params.permitId);
    }

    return {
      passed: false,
      stage: params.stage,
      category: failure.category,
      code: failure.code,
      reason: sanitizeDisplayText(failure.reason, 260),
      nextAction: sanitizeDisplayText(failure.nextAction, 200),
      riskBlockSummaries: failure.riskBlockSummaries ?? [
        `${stageLabel}阻断 [${failure.code}]：${sanitizeDisplayText(failure.reason, 200)}`,
      ],
      permit: revokedPermit,
      submitClickCount: 0,
      paidApiFallbackCount: 0,
    };
  };

  // 1. Permit existence, nonce, expiry, status & single-use quota check
  if (!rawPermit) {
    return failAndRevoke({
      category: "permit_invalid",
      code: HUB_ERROR_CODES.PERMIT_INVALID,
      reason: `当前项目中未找到一次性步骤许可 ${sanitizeDisplayText(params.permitId, 48)}，已中止自动操作。`,
      nextAction: "请保留本地草稿并改为人工网页接手。",
    });
  }

  if (rawPermit.permit_nonce !== params.permitNonce) {
    return failAndRevoke({
      category: "permit_invalid",
      code: HUB_ERROR_CODES.PERMIT_INVALID,
      reason: `一次性步骤许可 ${rawPermit.permit_id} 的绑定令牌（permitNonce）不匹配，无法可靠绑定页面步骤，已中止自动操作并转人工交接。`,
      nextAction: "已自动作废许可（自动提交 0 次），请通过人工网页接手完成并导入结果。",
    });
  }

  if (Date.parse(nowIso) > Date.parse(rawPermit.expires_at)) {
    return failAndRevoke({
      category: "permit_invalid",
      code: HUB_ERROR_CODES.PERMIT_INVALID,
      reason: `一次性步骤许可 ${rawPermit.permit_id} 已超过有效期，已阻止自动操作。`,
      nextAction: "已保留草稿与接手入口，请手动完成或重新发起任务。",
    });
  }

  if (Number(rawPermit.consumed_submissions) >= Number(rawPermit.max_submissions)) {
    return failAndRevoke({
      category: "permit_invalid",
      code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      reason: `一次性步骤许可 ${rawPermit.permit_id} 配额已消费（${rawPermit.consumed_submissions}/${rawPermit.max_submissions}），严禁重复提交！`,
      nextAction: "请先在原页面核对是否已有生成结果，切勿盲目重复提交。",
    });
  }

  const expectedStatus = params.stage === "pre_upload" ? "issued" : "pre_upload_verified";
  if (rawPermit.status !== expectedStatus) {
    return failAndRevoke({
      category: "permit_invalid",
      code: HUB_ERROR_CODES.PERMIT_INVALID,
      reason: `一次性许可 ${rawPermit.permit_id} 状态为「${rawPermit.status}」，未满足 ${stageLabel} 顺序门禁要求（期望：${expectedStatus}）。`,
      nextAction: "请改为人工网页接手。",
    });
  }

  // 2. Risk Category 5: Auto-run capability disabled OR host browser cannot reliably bind permit / enforce anti-duplicate guard
  if (
    params.autoRunEnabled === false ||
    params.observation.permitBindingReliable === false ||
    params.observation.antiDuplicateGuardAvailable === false
  ) {
    const detail =
      params.autoRunEnabled === false
        ? "当前 AI Studio 自动运行能力未核实或保持安全关闭"
        : params.observation.permitBindingReliable === false
          ? "宿主浏览器当前无法可靠绑定一次性步骤许可"
          : "宿主浏览器当前无法保证防重复提交锁（anti-duplicate guard unavailable）";
    return failAndRevoke({
      category: "anti_duplicate_or_binding_unavailable",
      code: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
      reason: `${detail}。为防止失控提交或重复扣减每日限额，已在${stageLabel}立即停止自动操作（自动提交 0 次、付费 API 回退 0 次）并无损转为人工网页接手。`,
      nextAction: "已保留本地草稿、预检附件清单与纯净普通 Playground 入口，请手动运行后导入结果继续原工作流。",
    });
  }

  if (
    params.stage === "pre_submit" &&
    params.observation.boundPermitNonce !== undefined &&
    params.observation.boundPermitNonce !== null &&
    params.observation.boundPermitNonce !== params.permitNonce
  ) {
    return failAndRevoke({
      category: "anti_duplicate_or_binding_unavailable",
      code: HUB_ERROR_CODES.PERMIT_INVALID,
      reason: `提交前核验发现网页会话绑定的许可令牌已变化或丢失，无法保证防重复提交绑定，已中止点击提交并转人工交接。`,
      nextAction: "请使用保留的本地草稿在普通 Playground 手动运行并导入结果。",
    });
  }

  // 3. Evaluate live webpage observation with Fail-Closed T04 risk evaluator + extra T14 checks
  const obs = params.observation;
  const evaluated = evaluateAiStudioObservation(
    {
      ...obs,
      expectedAccountAlias: rawPermit.expected_account_alias,
    },
    {
      storedExpectedAccountAlias: rawPermit.expected_account_alias,
      previousObservedAccountAlias: rawPermit.expected_account_alias,
    },
  );

  // Sync latest read-only observation snapshot into AiStudioStore so overview/panel stay accurate!
  params.store.saveProjectObservation(
    params.projectId,
    rawPermit.expected_account_alias,
    evaluated,
  );

  // Risk Category 3: Login challenge / session expired / human verification modal
  if (
    obs.verificationChallengeDetected === true ||
    obs.loginChallengeDetected === true ||
    obs.sessionExpired === true ||
    evaluated.pageMode === "login_challenge"
  ) {
    const isHumanVerify = obs.verificationChallengeDetected === true;
    return failAndRevoke({
      category: "login_or_verification_challenge",
      code: isHumanVerify ? HUB_ERROR_CODES.VERIFICATION_REQUIRED : HUB_ERROR_CODES.AUTH_REQUIRED,
      reason: `${stageLabel}检测到${
        isHumanVerify
          ? "人机验证 / 安全验证弹窗"
          : obs.sessionExpired
            ? "登录会话已过期"
            : "Google 登录或二次验证挑战"
      }。Hub 严禁绕过登录或验证码，已立即停止自动操作（自动提交 0 次、付费 API 回退 0 次）并无损转为人工网页接手。`,
      nextAction: "请本人通过纯净普通 Playground 入口完成登录/验证并运行分析，随后导入结果继续原工作流。",
      riskBlockSummaries: evaluated.riskBlocks.map((b) => `${b.title}：${b.reason}`),
    });
  }

  // Risk Category 1: Account switched or mismatched against permit's bound account fingerprint
  const observedFingerprint = evaluated.observedAccountAlias
    ? computeAccountFingerprint(evaluated.observedAccountAlias)
    : null;
  if (
    obs.accountChanged === true ||
    !evaluated.observedAccountAlias ||
    evaluated.observedAccountAlias !== rawPermit.expected_account_alias ||
    observedFingerprint !== rawPermit.expected_account_fingerprint
  ) {
    return failAndRevoke({
      category: "account_mismatch",
      code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
      reason: `${stageLabel}检测到网页当前账号（${evaluated.accountAlias}）与许可绑定账号（${rawPermit.expected_account_alias}）不一致或发生账号切换。已立即中止自动操作（自动提交 0 次、付费 API 回退 0 次）并转为人工接手，防止向错账号外发素材。`,
      nextAction: "请在浏览器切回本项目期望账号后再手动完成分析并导入结果。",
      riskBlockSummaries: evaluated.riskBlocks.map((b) => `${b.title}：${b.reason}`),
    });
  }

  // Risk Category 2: Paid API Key / Linked Paid Billing Project OR Billing Unknown (MUST be free_tier_verified!)
  if (evaluated.billingState === "paid_key_detected") {
    return failAndRevoke({
      category: "billing_risk_blocked",
      code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      reason: `${stageLabel}检测到当前会话存在付费 API Key 或已绑定付费结算项目（paid_key_detected），存在按量计费风险！已立即中止自动操作（自动提交 0 次、开发者付费 API 回退 0 次）并无损降级为人工网页接手。`,
      nextAction: "请本人确认切换到未绑定付费项目的普通免费 Playground 后再手动运行并导入结果。",
      riskBlockSummaries: evaluated.riskBlocks.map((b) => `${b.title}：${b.reason}`),
    });
  }

  // Risk Category 4: Page DOM structure changed / non-normal Playground mode / missing critical controls
  const controls = obs.domControlsPresent;
  const missingControls: string[] = [];
  if (controls) {
    if (!controls.promptInput) missingControls.push("提示词输入框");
    if (!controls.modelSelector) missingControls.push("模型选择器");
    if (!controls.runButton) missingControls.push("提交运行按钮");
    if (!controls.billingIndicator) missingControls.push("计费状态指示区");
  }
  if (
    evaluated.pageMode !== "playground_normal" ||
    obs.pageStructureVerified === false ||
    missingControls.length > 0
  ) {
    const domReason =
      missingControls.length > 0
        ? `关键页面控件缺失或结构已变化（缺失：${missingControls.join("、")}）`
        : `当前页面处于「${evaluated.pageModeLabel}」，不属于已核实的普通 Playground 对话页`;
    return failAndRevoke({
      category: "page_structure_changed",
      code: HUB_ERROR_CODES.PAGE_STRUCTURE_CHANGED,
      reason: `${stageLabel}检测到${domReason}，无法安全执行网页填表与提交。已立即中止自动操作（自动提交 0 次、付费 API 回退 0 次）并无损降级为人工网页接手。`,
      nextAction: "已保留本地草稿与预检附件清单，请点击纯净普通 Playground 入口人工运行并导入结果。",
      riskBlockSummaries:
        evaluated.riskBlocks.length > 0
          ? evaluated.riskBlocks.map((b) => `${b.title}：${b.reason}`)
          : [`页面结构异常：${domReason}`],
    });
  }

  // Strictly require `free_tier_verified` (billing_unknown MUST NEVER submit!)
  if (evaluated.billingState !== "free_tier_verified") {
    return failAndRevoke({
      category: "billing_risk_blocked",
      code: HUB_ERROR_CODES.COST_UNKNOWN,
      reason: `${stageLabel}核查发现当前计费状态为「${evaluated.billingStateLabel}」（非 free_tier_verified），按 Fail-Closed 规则严禁自动提交（自动提交 0 次、付费 API 回退 0 次），已无损降级为人工接手。`,
      nextAction: "请本人在普通 Playground 核实非付费状态后手动运行并导入结果。",
      riskBlockSummaries: evaluated.riskBlocks.map((b) => `${b.title}：${b.reason}`),
    });
  }

  // 4. Target model binding check (strict match required before submit!)
  const observedModel = evaluated.selectedModel;
  if (
    params.stage === "pre_submit" &&
    (!observedModel || observedModel !== rawPermit.target_model)
  ) {
    return failAndRevoke({
      category: "model_mismatch",
      code: HUB_ERROR_CODES.PERMIT_INVALID,
      reason: `${stageLabel}核查发现网页当前选定模型（${observedModel ?? "未知"}）与一次性许可绑定模型（${rawPermit.target_model}）不一致，已立即阻止点击提交并转为人工交接。`,
      nextAction: `请核对页面模型为 ${rawPermit.target_model} 后手动完成分析并导入结果。`,
    });
  }

  // 5. Re-verify latest policy authorization, account binding, and per-model local counter limits!
  const latestPolicy = params.policyEngine.getStoredPolicyState(params.projectId, now);
  const headroom = checkPolicyAndModelBudgetHeadroom({
    policy: latestPolicy,
    store: params.store,
    projectId: params.projectId,
    expectedAccountAlias: rawPermit.expected_account_alias,
    targetModel: rawPermit.target_model,
    requestedSubmissions: Math.max(1, Math.floor(params.requestedSubmissions ?? 1)),
    now,
    expectedPolicyVersion: Number(rawPermit.policy_version),
  });
  if (!headroom.ok) {
    return failAndRevoke({
      category: "policy_or_budget_exceeded",
      code: headroom.code,
      reason: `${stageLabel}策略/上限复查未通过：${headroom.reason}`,
      nextAction: headroom.nextAction,
    });
  }

  // 6. TOCTOU local attachment integrity & allowlist re-verification (realPath + SHA-256 must match bound permit!)
  const boundAttachments: AiStudioBoundAttachmentSpec[] = (() => {
    try {
      const parsed = JSON.parse(rawPermit.attachments_json);
      return Array.isArray(parsed) ? (parsed as AiStudioBoundAttachmentSpec[]) : [];
    } catch {
      return [];
    }
  })();

  if (boundAttachments.length > 0 || (params.attachmentPaths && params.attachmentPaths.length > 0)) {
    const candidatePaths = params.attachmentPaths ?? [];
    if (candidatePaths.length === 0 && boundAttachments.length > 0) {
      return failAndRevoke({
        category: "attachment_integrity_changed",
        code: HUB_ERROR_CODES.PERMIT_INVALID,
        reason: `${stageLabel}无法复核已绑定附件清单（许可绑定 ${boundAttachments.length} 个附件，但复查未提供对应本地文件），已中止自动操作并降级为人工交接。`,
        nextAction: "请核对草稿预检附件清单后由人工在普通 Playground 上传并运行。",
      });
    }

    const liveBound: AiStudioBoundAttachmentSpec[] = [];
    for (const rawPath of candidatePaths) {
      // Re-check allowed input directory allowlist against latest policy
      const allowCheck = resolveAndValidateAttachmentFile(rawPath, latestPolicy.allowedInputDirs);
      if (!allowCheck.allowed) {
        return failAndRevoke({
          category: "attachment_integrity_changed",
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          reason: `${stageLabel}附件外发目录白名单复查失败（${allowCheck.label}）：${allowCheck.reason}，已中止自动上传/提交并降级为人工接手。`,
          nextAction: "请确认附件位于已授权输入目录后手动核对。",
        });
      }

      if (!fs.existsSync(rawPath)) {
        return failAndRevoke({
          category: "attachment_integrity_changed",
          code: HUB_ERROR_CODES.PERMIT_INVALID,
          reason: `${stageLabel}检测到已绑定附件文件缺失或被移除，已立即中止自动操作并降级为人工接手。`,
          nextAction: "请检查本地素材文件是否完整后重新核对。",
        });
      }

      try {
        const inspected = inspectLocalAttachment(rawPath);
        liveBound.push({
          attachmentId: inspected.attachmentId,
          fileName: inspected.fileName,
          mimeType: inspected.mimeType,
          sizeBytes: inspected.sizeBytes,
          sha256: inspected.sha256,
          pathFingerprint: inspected.pathFingerprint,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return failAndRevoke({
          category: "attachment_integrity_changed",
          code: error instanceof HubError ? error.code : HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
          reason: `${stageLabel}附件安全与完整性复核失败：${msg}`,
          nextAction: "已中止上传与提交，请排查附件异常。",
        });
      }
    }

    const liveDigest = computeAttachmentsDigest(liveBound);
    if (
      liveBound.length !== boundAttachments.length ||
      liveDigest !== rawPermit.attachments_digest_sha256
    ) {
      return failAndRevoke({
        category: "attachment_integrity_changed",
        code: HUB_ERROR_CODES.PERMIT_INVALID,
        reason: `${stageLabel}检测到拟上传本地附件发生 TOCTOU 内容/摘要变更（许可绑定摘要 ${rawPermit.attachments_digest_sha256.slice(
          0,
          12,
        )}，实时实测摘要 ${liveDigest.slice(0, 12)}），已立即中止自动操作（自动提交 0 次）并转人工核对。`,
        nextAction: "请核对素材文件未被篡改后再通过人工网页接手完成或重新预检。",
      });
    }
  }

  // All 6 gate checks passed -> atomically advance permit gate status!
  const updatedPermit = params.store.markPermitGateVerifiedAtomic({
    projectId: params.projectId,
    permitId: params.permitId,
    permitNonce: params.permitNonce,
    stage: params.stage,
    note: `${stageLabel}全项核验通过（账号 ${evaluated.observedAccountAlias} · 计费 free_tier_verified · 模型 ${
      observedModel ?? rawPermit.target_model
    } · 附件 ${boundAttachments.length} 项 SHA-256 一致 · 策略 v${latestPolicy.policyVersion} · 防重锁就绪）。`,
    nowIso,
  });

  return {
    passed: true,
    stage: params.stage,
    permit: updatedPermit,
    observedAccountAlias: evaluated.observedAccountAlias,
    observedModel: observedModel ?? rawPermit.target_model,
    billingState: "free_tier_verified",
    note: `${stageLabel}复查全部通过。`,
  };
}
