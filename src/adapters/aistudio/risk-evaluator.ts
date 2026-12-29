import {
  AI_STUDIO_BILLING_LABELS,
  AI_STUDIO_PAGE_MODE_LABELS,
  AI_STUDIO_SURFACE_STATE_LABELS,
  HUB_ERROR_CODES,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  type AiStudioBillingState,
  type AiStudioPageMode,
  type AiStudioRiskBlock,
  type AiStudioSurfaceVerificationState,
  type AiStudioWebVisibleLimit,
} from "../../shared/index.js";
import {
  PURE_PLAYGROUND_URL,
  classifyObservedPageUrl,
  getSanitizedSpecializedToolUrl,
  sanitizeModelName,
} from "./sanitizer.js";

export interface AiStudioObservationInput {
  expectedAccountAlias?: string;
  accountAlias?: string;
  accountChanged?: boolean;
  selectedModel?: string | null;
  pageMode?: AiStudioPageMode;
  observedPageUrl?: string;
  pageStructureVerified?: boolean;
  loginChallengeDetected?: boolean;
  sessionExpired?: boolean;
  billingIndicator?: "free_tier" | "paid_billing" | "unknown";
  hasPaidApiKey?: boolean;
  hasLinkedBillingProject?: boolean;
  billingBadgeText?: string;
  webVisibleDailyLimit?: number | null;
  webVisibleRemaining?: number | null;
  webVisibleLimitText?: string;
  dataSourceLabel?: string;
  sampledAt?: string;
}

export interface EvaluatedAiStudioObservation {
  accountAlias: string;
  observedAccountAlias: string | null;
  nextExpectedAccountAlias: string | null;
  selectedModel: string | null;
  selectedModelDisplay: string;
  billingState: AiStudioBillingState;
  billingStateLabel: string;
  pageMode: AiStudioPageMode;
  pageModeLabel: string;
  // V18 (#38): 4-state page & billing surface verification + purified base entry URL
  surfaceVerificationState: AiStudioSurfaceVerificationState;
  surfaceVerificationLabel: string;
  sanitizedEntryUrl: string;
  webVisibleLimit: AiStudioWebVisibleLimit;
  riskBlocks: AiStudioRiskBlock[];
  canProceedToWebSubmit: boolean;
  dataSourceLabel: string;
  sampledAt: string;
  hadSuspiciousUrlParams: boolean;
}

const PAID_BADGE_POSITIVE_RE =
  /\b(?:paid(?:\s+tier|\s+billing|\s+api)?|pay[- ]as[- ]you[- ]go|billing\s+enabled|tier\s*[123])\b|付费项目|付费\s*api|已绑定付费|已绑定结算|按量计费/i;
const PAID_BADGE_NEGATION_RE =
  /\b(?:free(?:\s+tier)?|no\s+billing|unpaid|not\s+billed)\b|非付费|免费层级|未绑定付费/i;

function badgeTextIndicatesPaidBilling(badgeText: string | null): boolean {
  if (!badgeText) {
    return false;
  }
  if (PAID_BADGE_NEGATION_RE.test(badgeText) && !/付费\s*key|paid\s+key|billing\s+enabled|已绑定付费/i.test(badgeText)) {
    return false;
  }
  return PAID_BADGE_POSITIVE_RE.test(badgeText);
}

function normalizeOptionalNonNegInt(value: number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.floor(value);
}

function normalizeIsoTimestamp(raw?: string): string {
  if (!raw || !raw.trim()) {
    return new Date().toISOString();
  }
  const parsed = new Date(raw.trim());
  if (Number.isNaN(parsed.getTime())) {
    return new Date().toISOString();
  }
  return parsed.toISOString();
}

export function buildUnknownWebVisibleLimit(): AiStudioWebVisibleLimit {
  return {
    available: false,
    dailyLimit: null,
    remaining: null,
    unit: "次/日",
    displayText: "未知",
    source: "unknown",
    note: "网页未展示可核实的每日限额或剩余次数；严禁将未知猜成 0 或把本机计数冒充平台总剩余。",
  };
}

export function evaluateAiStudioObservation(
  input: AiStudioObservationInput,
  context: {
    storedExpectedAccountAlias: string | null;
    previousObservedAccountAlias: string | null;
  },
): EvaluatedAiStudioObservation {
  const observedAccountAlias =
    input.accountAlias && input.accountAlias.trim().length > 0
      ? sanitizeAccountAlias(input.accountAlias)
      : null;

  const explicitExpectedAccountAlias =
    input.expectedAccountAlias && input.expectedAccountAlias.trim().length > 0
      ? sanitizeAccountAlias(input.expectedAccountAlias)
      : null;

  const selectedModel = sanitizeModelName(input.selectedModel);
  const urlClassification = classifyObservedPageUrl(input.observedPageUrl);
  const sanitizedBadgeText =
    input.billingBadgeText && input.billingBadgeText.trim().length > 0
      ? sanitizeDisplayText(input.billingBadgeText, 120)
      : null;

  // Fail-closed page mode classification
  let pageMode: AiStudioPageMode = "unknown";
  if (
    input.loginChallengeDetected === true ||
    input.sessionExpired === true ||
    input.pageMode === "login_challenge" ||
    urlClassification.inferredPageMode === "login_challenge"
  ) {
    pageMode = "login_challenge";
  } else if (
    input.pageMode === "api_key_page" ||
    urlClassification.inferredPageMode === "api_key_page"
  ) {
    pageMode = "api_key_page";
  } else if (
    input.pageMode === "agents_mode" ||
    urlClassification.inferredPageMode === "agents_mode"
  ) {
    pageMode = "agents_mode";
  } else if (
    input.pageStructureVerified === false ||
    input.pageMode === "dom_changed" ||
    urlClassification.inferredPageMode === "dom_changed"
  ) {
    pageMode = "dom_changed";
  } else if (
    input.pageMode === "specialized_tool" ||
    urlClassification.inferredPageMode === "specialized_tool"
  ) {
    // V18 (#38): Distinguish specialized tool pages (e.g. generate-speech, image, lyria) from normal Playground
    pageMode = "specialized_tool";
  } else if (
    input.pageMode === "playground_normal" ||
    urlClassification.inferredPageMode === "playground_normal"
  ) {
    pageMode = "playground_normal";
  } else if (input.pageMode) {
    pageMode = input.pageMode;
  }

  // Fail-closed paid billing detection
  const paidBillingDetected =
    input.hasPaidApiKey === true ||
    input.hasLinkedBillingProject === true ||
    input.billingIndicator === "paid_billing" ||
    badgeTextIndicatesPaidBilling(sanitizedBadgeText);

  let billingState: AiStudioBillingState;
  if (paidBillingDetected) {
    billingState = "paid_key_detected";
  } else if (
    input.billingIndicator === "free_tier" &&
    (pageMode === "playground_normal" || pageMode === "specialized_tool") &&
    input.pageStructureVerified !== false &&
    input.loginChallengeDetected !== true &&
    input.sessionExpired !== true
  ) {
    billingState = "free_tier_verified";
  } else {
    billingState = "billing_unknown";
  }

  const riskBlocks: AiStudioRiskBlock[] = [];

  // Risk 1: Paid Key / Paid Cloud Billing Project
  if (billingState === "paid_key_detected") {
    const paidDetail = input.hasPaidApiKey
      ? "检测到当前会话关联了付费 API Key"
      : input.hasLinkedBillingProject
        ? "检测到当前会话关联了已启用结算的付费项目（Paid Billing）"
        : "检测到页面计费标识显示为付费状态";
    riskBlocks.push({
      category: "paid_key_detected",
      code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      title: "检测到付费 Key / 付费结算项目",
      reason: `${paidDetail}，继续推进可能产生按量计费账单。已强制阻断后续网页提交，且开发者付费 API 回退次数恒为 0。`,
      possibleCharge: true,
      nextAction:
        "请在 Google AI Studio 中确认并切换到未绑定付费项目的普通免费 Playground 会话后重新核验；当前仅允许保存本地草稿。",
    });
  }

  // Risk 2: Login Challenge / Session Expired / 2FA
  if (
    pageMode === "login_challenge" ||
    input.loginChallengeDetected === true ||
    input.sessionExpired === true
  ) {
    const authDetail = input.sessionExpired
      ? "当前 AI Studio 网页会话已过期"
      : "当前页面出现 Google 登录、验证码或二次验证挑战";
    riskBlocks.push({
      category: "login_challenge",
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      title: "需要本人完成登录或验证",
      reason: `${authDetail}。Hub 严禁自动登录或绕过验证，已阻止继续推进且未外发任何素材。`,
      possibleCharge: false,
      nextAction:
        "请本人点击「打开普通 Playground」在浏览器中完成登录与验证后，再同步一次只读核验。",
    });
  }

  // Risk 3: Page Structure Change / Non-normal Playground Mode
  if (
    pageMode === "api_key_page" ||
    pageMode === "agents_mode" ||
    pageMode === "dom_changed" ||
    input.pageStructureVerified === false
  ) {
    let detailReason: string;
    let possibleCharge = false;
    if (pageMode === "api_key_page") {
      detailReason =
        "当前页面处于 API Key 或 Cloud 结算管理界面，不属于普通 Playground 会话，存在误触开发者付费通道的风险。";
      possibleCharge = true;
    } else if (pageMode === "agents_mode") {
      detailReason =
        "当前页面处于 AI Studio Agents / Build 等非普通 Playground 模式，其计费规则未在本阶段核实，首版禁止自动进入。";
      possibleCharge = true;
    } else {
      detailReason =
        "检测到 AI Studio 页面结构变化或关键模型/计费标识无法可靠识别，无法确认当前是否处于安全非付费状态。";
      possibleCharge = true;
    }

    riskBlocks.push({
      category: "page_structure_changed",
      code: HUB_ERROR_CODES.PAGE_STRUCTURE_CHANGED,
      title: "页面结构变化或非普通 Playground 模式",
      reason: `${detailReason} 已阻止继续推进，且禁止回退开发者付费 API。`,
      possibleCharge,
      nextAction:
        "请通过纯净入口打开普通 Playground 新建对话页，或先保留本地草稿改为人工核对后再决定是否操作。",
    });
  }

  // Risk 4: Account Mismatch / Account Switch
  const referenceAccount =
    explicitExpectedAccountAlias ??
    context.storedExpectedAccountAlias ??
    context.previousObservedAccountAlias;

  const accountMismatch =
    input.accountChanged === true ||
    (referenceAccount !== null &&
      observedAccountAlias !== null &&
      observedAccountAlias !== referenceAccount);

  if (accountMismatch) {
    const mismatchDetail =
      referenceAccount && observedAccountAlias && referenceAccount !== observedAccountAlias
        ? `当前网页账号（${observedAccountAlias}）与本项目期望账号（${referenceAccount}）不一致`
        : "检测到网页登录账号发生切换，与当前项目绑定的账号不一致";
    riskBlocks.push({
      category: "account_mismatch",
      code: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
      title: "账号切换或与项目期望账号不一致",
      reason: `${mismatchDetail}。为防止向错误账号外发项目素材或误扣错账号额度，已硬性阻断继续推进。`,
      possibleCharge: false,
      nextAction:
        "请在浏览器中切回当前项目期望账号别名后重新核验，或在本地明确更新本项目绑定账号后再继续。",
    });
  }

  // Risk 5: Unknown Billing Guard (when not already covered by paid_key_detected)
  if (billingState === "billing_unknown") {
    riskBlocks.push({
      category: "billing_unknown",
      code: HUB_ERROR_CODES.COST_UNKNOWN,
      title: "计费状态未知（阻止推进）",
      reason:
        "无法从当前普通 Playground 页面可见信息证实非付费状态。按安全边界规定：平台剩余限额未知可标记为未知，但计费状态未知时严禁继续提交，且回退开发者付费 API 次数为 0。",
      possibleCharge: true,
      nextAction:
        "请在普通 Playground 核对是否绑定付费 Key/结算项目后再同步观测结果；当前可安全编辑并保存本地草稿。",
    });
  }

  // Strict separation: web visible limit (platform_verified vs unknown)
  const dailyLimit = normalizeOptionalNonNegInt(input.webVisibleDailyLimit);
  const remaining = normalizeOptionalNonNegInt(input.webVisibleRemaining);
  let webVisibleLimit: AiStudioWebVisibleLimit;

  if (dailyLimit !== null || remaining !== null) {
    let displayText: string;
    if (remaining !== null && dailyLimit !== null) {
      displayText = `剩余 ${remaining} / ${dailyLimit} 次/日`;
    } else if (remaining !== null) {
      displayText = `剩余 ${remaining} 次/日`;
    } else {
      displayText = `${dailyLimit} 次/日`;
    }

    const extraLabel = input.webVisibleLimitText
      ? sanitizeDisplayText(input.webVisibleLimitText, 64)
      : "";
    webVisibleLimit = {
      available: true,
      dailyLimit,
      remaining,
      unit: "次/日",
      displayText: extraLabel ? `${displayText}（${extraLabel}）` : displayText,
      source: "platform_verified",
      note: "来自普通 Playground 网页可见限额（platform_verified），与本机今日按模型计数独立展示。",
    };
  } else {
    webVisibleLimit = buildUnknownWebVisibleLimit();
  }

  // Determine persisted expected account alias (never overwrite an existing expected alias on mismatch!)
  let nextExpectedAccountAlias = context.storedExpectedAccountAlias;
  if (explicitExpectedAccountAlias && !accountMismatch) {
    nextExpectedAccountAlias = explicitExpectedAccountAlias;
  } else if (!nextExpectedAccountAlias && observedAccountAlias && !accountMismatch && billingState === "free_tier_verified") {
    nextExpectedAccountAlias = observedAccountAlias;
  }

  const dataSourceLabel = input.dataSourceLabel?.trim()
    ? sanitizeDisplayText(input.dataSourceLabel, 120)
    : "普通 Playground 网页可见信息（只读核验）";

  const sampledAt = normalizeIsoTimestamp(input.sampledAt);
  // V18 (#38): Automated web submit is ONLY allowed on verified normal Playground with zero risk blocks.
  // Specialized tool pages stay fail-closed for auto-submit (must route to manual web handoff!).
  const canProceedToWebSubmit =
    billingState === "free_tier_verified" &&
    pageMode === "playground_normal" &&
    riskBlocks.length === 0;

  // V18 (#38): Explicit 4-state page & billing surface verification classification
  let surfaceVerificationState: AiStudioSurfaceVerificationState;
  if (billingState === "paid_key_detected" || pageMode === "api_key_page") {
    surfaceVerificationState = "paid_risk_blocked";
  } else if (
    billingState === "free_tier_verified" &&
    pageMode === "playground_normal" &&
    riskBlocks.length === 0
  ) {
    surfaceVerificationState = "playground_free_verified";
  } else if (
    billingState === "free_tier_verified" &&
    pageMode === "specialized_tool" &&
    riskBlocks.length === 0
  ) {
    surfaceVerificationState = "specialized_tool_verified";
  } else {
    surfaceVerificationState = "billing_or_identity_unknown";
  }

  // V18 (#38): Purified base URL (strips prompt, query, hash, and credentials)
  const sanitizedEntryUrl =
    pageMode === "specialized_tool" && urlClassification.sanitizedOriginAndPath
      ? getSanitizedSpecializedToolUrl(urlClassification.sanitizedOriginAndPath)
      : PURE_PLAYGROUND_URL;

  return {
    accountAlias: observedAccountAlias ?? "未知",
    observedAccountAlias,
    nextExpectedAccountAlias,
    selectedModel,
    selectedModelDisplay: selectedModel ?? "未知",
    billingState,
    billingStateLabel: AI_STUDIO_BILLING_LABELS[billingState],
    pageMode,
    pageModeLabel: AI_STUDIO_PAGE_MODE_LABELS[pageMode],
    surfaceVerificationState,
    surfaceVerificationLabel: AI_STUDIO_SURFACE_STATE_LABELS[surfaceVerificationState],
    sanitizedEntryUrl,
    webVisibleLimit,
    riskBlocks,
    canProceedToWebSubmit,
    dataSourceLabel,
    sampledAt,
    hadSuspiciousUrlParams: urlClassification.containedSuspiciousParams,
  };
}
