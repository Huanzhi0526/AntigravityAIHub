import {
  sanitizeDisplayText,
  type PlatformMetric,
} from "../../shared/index.js";
import {
  FLOW_AI_CREDITS_POLICY_NOTE,
  FLOW_IMAGE_QUOTA_NOTE,
  FLOW_OFFICIAL_ACTIVITY_ITEM,
  GFLOW_DEFAULT_RATE_LIMIT_BACKOFF_SECONDS,
} from "./constants.js";
import type {
  FlowCommandResult,
  FlowIssueClassification,
  FlowParsedAuthStatus,
  FlowParsedCredits,
} from "./types.js";

const VERIFICATION_PATTERNS = [
  /captcha/i,
  /recaptcha/i,
  /verify\s+you\s+are\s+human/i,
  /human\s+verification/i,
  /security\s+check/i,
  /suspicious\s+activity/i,
  /unusual\s+activity/i,
  /bot\s+detection/i,
  /risk\s*(?:control|challenge|check)/i,
  /challenge\s+required/i,
  /two[- ]factor|2fa/i,
  /人机验证|安全验证|风控|行为验证/,
];

const RATE_LIMIT_PATTERNS = [
  /\b429\b/,
  /too\s+many\s+requests/i,
  /rate[\s_-]*limit/i,
  /retry[\s_-]*after/i,
  /throttl(?:ed|ing)/i,
  /限流|请求过于频繁/,
];

const AUTH_REQUIRED_PATTERNS = [
  /not\s+logged\s+in/i,
  /unauthenticated/i,
  /unauthorized/i,
  /\b401\b/,
  /session\s*(?:expired|invalid|missing|not\s+found)/i,
  /cookie(?:s)?\s*(?:expired|invalid|missing|not\s+found)/i,
  /no\s+(?:active\s+)?(?:session|profile|credentials|cookies)/i,
  /auth(?:entication)?\s*(?:required|failed|expired|missing)/i,
  /login\s+required/i,
  /re-?authenticate/i,
  /未登录|会话失效|Cookie\s*失效|登录已过期/i,
];

const UNSUPPORTED_PROVIDER_PATTERNS = [
  /gemini[\s_-]*api/i,
  /developer[\s_-]*api/i,
  /elevenlabs/i,
  /openai/i,
  /paid[\s_-]*api/i,
  /vertex[\s_-]*ai/i,
];

const RETRY_AFTER_TEXT_RE =
  /(?:retry[\s_-]*after|wait|cooldown|恢复)[^0-9]{0,16}(\d{1,5})\s*(?:s|sec|secs|second|seconds|秒)?/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseJson(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Handle CLI output that prepends/appends non-JSON log lines around a single JSON object.
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const candidate = trimmed.slice(firstBrace, lastBrace + 1);
      try {
        return JSON.parse(candidate);
      } catch {
        return null;
      }
    }
    return null;
  }
}

function asNonNegativeFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }
  return null;
}

function formatResetTimestamp(raw: unknown): { resetAt: string | null; resetDisplay: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      resetAt: null,
      resetDisplay: "重置时间未知（需到官网查看）",
    };
  }
  const trimmed = raw.trim();
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime()) && /\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const yyyy = parsed.getUTCFullYear();
    const mm = String(parsed.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(parsed.getUTCDate()).padStart(2, "0");
    const hh = String(parsed.getUTCHours()).padStart(2, "0");
    const min = String(parsed.getUTCMinutes()).padStart(2, "0");
    return {
      resetAt: parsed.toISOString(),
      resetDisplay: `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`,
    };
  }
  const safe = sanitizeDisplayText(trimmed, 64);
  if (!safe) {
    return {
      resetAt: null,
      resetDisplay: "重置时间未知（需到官网查看）",
    };
  }
  return {
    resetAt: safe,
    resetDisplay: safe,
  };
}

/**
 * 将账号信息转为绝不含邮箱或路径的脱敏别名（确保 detectSensitivePatterns 零检出）。
 */
export function deriveRedactedFlowAccountAlias(rawAccount: {
  alias?: unknown;
  profile?: unknown;
  displayName?: unknown;
  email?: unknown;
  account?: unknown;
}): string {
  const directCandidates = [rawAccount.alias, rawAccount.profile, rawAccount.displayName];
  for (const candidate of directCandidates) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed && !trimmed.includes("@")) {
        const safe = sanitizeDisplayText(trimmed, 48);
        if (safe && safe !== "<redacted-email>") {
          return `Flow 账号（${safe}）`;
        }
      }
    }
  }

  const emailLikeCandidates = [rawAccount.email, rawAccount.account, rawAccount.profile];
  for (const candidate of emailLikeCandidates) {
    if (typeof candidate === "string" && candidate.includes("@")) {
      const localPart = candidate.split("@")[0]?.trim() ?? "";
      const safeLocal = localPart.replace(/[^a-zA-Z0-9._-]/g, "");
      const prefix = safeLocal.slice(0, Math.min(3, safeLocal.length)) || "usr";
      return `Flow 账号（${prefix}*** · 已脱敏）`;
    }
  }

  return "已核实 Flow 账号";
}

function extractRetryAfterSeconds(jsonObj: Record<string, unknown> | null, rawText: string): number {
  if (jsonObj) {
    const keys = ["retry_after", "retryAfter", "retry_after_seconds", "retryAfterSeconds"];
    for (const key of keys) {
      const val = asNonNegativeFiniteNumber(jsonObj[key]);
      if (val !== null && val > 0) {
        return Math.min(Math.ceil(val), 3600);
      }
    }
  }
  const match = RETRY_AFTER_TEXT_RE.exec(rawText);
  if (match && match[1]) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(Math.ceil(parsed), 3600);
    }
  }
  return GFLOW_DEFAULT_RATE_LIMIT_BACKOFF_SECONDS;
}

export function classifyFlowCommandIssue(result: FlowCommandResult): FlowIssueClassification {
  if (result.timedOut) {
    return {
      kind: "timeout",
      detail: "隔离版 gflow-cli 只读查询超时，未触发任何生成或计费操作。",
    };
  }

  const combinedRaw = [result.stdout, result.stderr, result.errorMessage ?? ""].join("\n");
  const parsed = tryParseJson(result.stdout) ?? tryParseJson(result.stderr);
  const jsonObj = isRecord(parsed) ? parsed : null;

  const statusCode =
    asNonNegativeFiniteNumber(jsonObj?.status_code) ??
    asNonNegativeFiniteNumber(jsonObj?.http_status) ??
    asNonNegativeFiniteNumber(jsonObj?.status);

  const errorCodeStr =
    typeof jsonObj?.error_code === "string"
      ? jsonObj.error_code
      : typeof jsonObj?.code === "string"
        ? jsonObj.code
        : "";
  const errorMsgStr =
    typeof jsonObj?.error === "string"
      ? jsonObj.error
      : typeof jsonObj?.message === "string"
        ? jsonObj.message
        : "";
  const combinedForMatch = `${errorCodeStr} ${errorMsgStr} ${combinedRaw}`;

  if (
    jsonObj?.challenge_required === true ||
    jsonObj?.verification_required === true ||
    jsonObj?.captcha_required === true ||
    VERIFICATION_PATTERNS.some((re) => re.test(combinedForMatch))
  ) {
    return {
      kind: "verification_required",
      detail: "上游返回人机验证或账号风控挑战，已立即停止后续自动重试。",
    };
  }

  if (
    statusCode === 429 ||
    jsonObj?.rate_limited === true ||
    RATE_LIMIT_PATTERNS.some((re) => re.test(combinedForMatch))
  ) {
    const retryAfterSeconds = extractRetryAfterSeconds(jsonObj, combinedForMatch);
    return {
      kind: "rate_limited",
      retryAfterSeconds,
      detail: `Flow 接口触发 429 限流，已进入 ${retryAfterSeconds} 秒安全退避窗口。`,
    };
  }

  const providerVal =
    typeof jsonObj?.provider === "string"
      ? jsonObj.provider
      : typeof jsonObj?.channel === "string"
        ? jsonObj.channel
        : "";
  if (
    (providerVal && !/^(?:flow|google[_-]?flow)$/i.test(providerVal.trim())) ||
    UNSUPPORTED_PROVIDER_PATTERNS.some((re) => re.test(`${providerVal} ${errorMsgStr}`))
  ) {
    return {
      kind: "unsupported_provider",
      detail: "检测到非 Flow 渠道或外部付费提供方标记，已按策略拒绝采信该读数。",
    };
  }

  if (
    statusCode === 401 ||
    jsonObj?.authenticated === false ||
    jsonObj?.logged_in === false ||
    jsonObj?.valid === false ||
    AUTH_REQUIRED_PATTERNS.some((re) => re.test(combinedForMatch))
  ) {
    return {
      kind: "auth_required",
      detail: "Flow 登录会话不存在或 Cookie 已失效。",
    };
  }

  if (result.exitCode !== 0) {
    const safeMsg = sanitizeDisplayText(
      errorMsgStr || result.stderr || result.errorMessage || `退出码 ${String(result.exitCode)}`,
      140,
    );
    return {
      kind: "command_failed",
      detail: `gflow-cli 只读查询返回异常（${safeMsg || "未知错误"}）。`,
    };
  }

  return {
    kind: "none",
    detail: "",
  };
}

export function parseFlowAuthStatus(result: FlowCommandResult): FlowParsedAuthStatus {
  const issue = classifyFlowCommandIssue(result);
  if (issue.kind !== "none") {
    return {
      authenticated: false,
      accountAlias: issue.kind === "auth_required" ? "未登录（会话无效）" : "未知",
      issue,
    };
  }

  const parsed = tryParseJson(result.stdout);
  if (isRecord(parsed)) {
    const authFlag =
      typeof parsed.authenticated === "boolean"
        ? parsed.authenticated
        : typeof parsed.logged_in === "boolean"
          ? parsed.logged_in
          : typeof parsed.valid === "boolean"
            ? parsed.valid
            : typeof parsed.status === "string"
              ? /^(?:ok|valid|authenticated|active|logged_in)$/i.test(parsed.status.trim())
              : null;

    if (authFlag === false) {
      return {
        authenticated: false,
        accountAlias: "未登录（会话无效）",
        issue: {
          kind: "auth_required",
          detail: "gflow auth status 报告当前会话未登录或已失效。",
        },
      };
    }

    if (authFlag === true) {
      return {
        authenticated: true,
        accountAlias: deriveRedactedFlowAccountAlias({
          alias: parsed.account_alias ?? parsed.alias,
          profile: parsed.profile,
          displayName: parsed.display_name ?? parsed.name,
          email: parsed.email,
          account: parsed.account,
        }),
        issue: { kind: "none", detail: "" },
      };
    }
  }

  // Fallback for plain text auth status output (gflow-cli 0.124.0 `auth status` has NO `--json` flag)
  const text = result.stdout.trim();
  const profileMatch = /(?:^|\n)\s*profile\s*[:=]\s*([^\r\n]+)/i.exec(text);
  const accountMatch =
    /(?:^|\n)\s*(?:account|email|user)\s*[:=]\s*([^\r\n]+)/i.exec(text) ??
    /(?:authenticated|logged\s+in)\s+(?:as|with)\s+([^\s,;()]+)/i.exec(text);
  const explicitUnauth =
    /(?:^|\n)\s*status\s*[:=]\s*(?:not\s+logged\s+in|logged\s+out|unauthenticated|expired|invalid|missing)/i.test(
      text,
    );

  if (explicitUnauth) {
    return {
      authenticated: false,
      accountAlias: "未登录（会话无效）",
      issue: {
        kind: "auth_required",
        detail: "gflow auth status 报告当前会话未登录或已失效。",
      },
    };
  }

  if (/(?:authenticated|logged\s+in|session\s+(?:active|valid)|status:\s*(?:ok|active|valid|authenticated))/i.test(text)) {
    const rawAccount = accountMatch?.[1]?.trim();
    const rawProfile = profileMatch?.[1]?.trim();
    const derivedAlias =
      rawAccount
        ? deriveRedactedFlowAccountAlias({
            email: rawAccount.includes("@") ? rawAccount : undefined,
            account: rawAccount,
          })
        : rawProfile
          ? deriveRedactedFlowAccountAlias({ profile: rawProfile })
          : "已核实 Flow 账号";
    return {
      authenticated: true,
      accountAlias: derivedAlias,
      issue: { kind: "none", detail: "" },
    };
  }

  return {
    authenticated: false,
    accountAlias: "未知",
    issue: {
      kind: "parse_error",
      detail: "gflow auth status 返回格式无法识别，未能确认会话状态。",
    },
  };
}

interface ExtractedPoolReading {
  present: boolean;
  value: number | null;
  limit: number | null;
  used: number | null;
  resetAt: string | null;
  resetDisplay: string;
}

function extractCreditPool(
  root: Record<string, unknown>,
  poolsObj: Record<string, unknown> | null,
  candidateKeys: readonly string[],
  fallbackResetKeys: readonly string[],
): ExtractedPoolReading {
  let rawPool: unknown = undefined;
  for (const key of candidateKeys) {
    if (key in root && root[key] !== undefined) {
      rawPool = root[key];
      break;
    }
    if (poolsObj && key in poolsObj && poolsObj[key] !== undefined) {
      rawPool = poolsObj[key];
      break;
    }
  }

  let rawReset: unknown = undefined;
  for (const rKey of fallbackResetKeys) {
    if (rKey in root && root[rKey] !== undefined && root[rKey] !== null) {
      rawReset = root[rKey];
      break;
    }
  }

  if (rawPool === undefined || rawPool === null) {
    const reset = formatResetTimestamp(rawReset);
    return {
      present: false,
      value: null,
      limit: null,
      used: null,
      resetAt: reset.resetAt,
      resetDisplay: reset.resetDisplay,
    };
  }

  const directNum = asNonNegativeFiniteNumber(rawPool);
  if (directNum !== null) {
    const reset = formatResetTimestamp(rawReset);
    return {
      present: true,
      value: directNum,
      limit: null,
      used: null,
      resetAt: reset.resetAt,
      resetDisplay: reset.resetDisplay,
    };
  }

  if (isRecord(rawPool)) {
    const val =
      asNonNegativeFiniteNumber(rawPool.remaining) ??
      asNonNegativeFiniteNumber(rawPool.available) ??
      asNonNegativeFiniteNumber(rawPool.balance) ??
      asNonNegativeFiniteNumber(rawPool.credits) ??
      asNonNegativeFiniteNumber(rawPool.amount) ??
      asNonNegativeFiniteNumber(rawPool.value);
    const limit =
      asNonNegativeFiniteNumber(rawPool.limit) ??
      asNonNegativeFiniteNumber(rawPool.total) ??
      asNonNegativeFiniteNumber(rawPool.quota) ??
      asNonNegativeFiniteNumber(rawPool.daily_limit) ??
      asNonNegativeFiniteNumber(rawPool.monthly_limit);
    const used =
      asNonNegativeFiniteNumber(rawPool.used) ??
      asNonNegativeFiniteNumber(rawPool.spent) ??
      asNonNegativeFiniteNumber(rawPool.count);

    const poolResetRaw =
      rawPool.reset_at ??
      rawPool.resetAt ??
      rawPool.resets_at ??
      rawPool.resetsAt ??
      rawPool.next_reset ??
      rawReset;
    const reset = formatResetTimestamp(poolResetRaw);

    const computedVal =
      val !== null
        ? val
        : limit !== null && used !== null
          ? Math.max(0, limit - used)
          : null;

    return {
      present: computedVal !== null || used !== null,
      value: computedVal,
      limit,
      used,
      resetAt: reset.resetAt,
      resetDisplay: reset.resetDisplay,
    };
  }

  const reset = formatResetTimestamp(rawReset);
  return {
    present: false,
    value: null,
    limit: null,
    used: null,
    resetAt: reset.resetAt,
    resetDisplay: reset.resetDisplay,
  };
}

export function buildUnknownFlowMetrics(): PlatformMetric[] {
  return [
    {
      key: "daily_flow_credits",
      label: "每日 Flow 积分",
      value: null,
      displayValue: "未知",
      unit: "积分",
      source: "unknown",
      freshness: "unverified",
      resetAt: null,
      resetDisplay: "重置时间未知（需到官网查看）",
      note: "每日 Flow 免费/会员赠送积分，未核实前不猜测为 0。",
    },
    {
      key: "monthly_flow_credits",
      label: "月度 Flow 积分",
      value: null,
      displayValue: "未知",
      unit: "积分",
      source: "unknown",
      freshness: "unverified",
      resetAt: null,
      resetDisplay: "重置时间未知（需到官网查看）",
      note: "月度订阅 Flow 积分池，未核实前不猜测为 0。",
    },
    {
      key: "other_ai_credits",
      label: "其他 AI 积分（Google One）",
      value: null,
      displayValue: "未知",
      unit: "AI 积分",
      source: "unknown",
      freshness: "unverified",
      resetAt: null,
      resetDisplay: "重置时间未知（需到官网查看）",
      autoFallbackAllowed: false,
      note: FLOW_AI_CREDITS_POLICY_NOTE,
    },
    {
      key: "image_quota",
      label: "图片用量 / 可用次数",
      value: null,
      displayValue: "未知",
      unit: "次",
      source: "unknown",
      freshness: "unverified",
      resetAt: null,
      resetDisplay: "重置时间未知（需到官网查看）",
      note: FLOW_IMAGE_QUOTA_NOTE,
    },
  ];
}

function parsePlainTextCreditsFallback(stdout: string): Record<string, unknown> | null {
  const dailyMatch = /(?:daily\s+flow\s+credits|每日\s*flow\s*积分)\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(
    stdout,
  );
  const monthlyMatch =
    /(?:monthly\s+flow\s+credits|月度\s*flow\s*积分)\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(stdout);
  const aiMatch = /(?:(?:other\s+)?ai\s+credits|google\s+one\s+ai\s+credits)\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(
    stdout,
  );
  const imageMatch = /(?:image\s+(?:quota|remaining|credits)|图片(?:剩余|可用)次数)\s*[:=]\s*(\d+)/i.exec(
    stdout,
  );
  const totalMatch = /(?:^|\n)\s*(?:flow\s+)?credits(?:\s+remaining|\s+balance)?\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(
    stdout,
  );

  if (!dailyMatch && !monthlyMatch && !aiMatch && !imageMatch && !totalMatch) {
    return null;
  }

  const out: Record<string, unknown> = {};
  if (dailyMatch?.[1]) out.daily_flow_credits = Number(dailyMatch[1]);
  if (monthlyMatch?.[1]) out.monthly_flow_credits = Number(monthlyMatch[1]);
  if (aiMatch?.[1]) out.ai_credits = Number(aiMatch[1]);
  if (imageMatch?.[1]) out.image_quota = Number(imageMatch[1]);
  if (totalMatch?.[1]) out.credits = Number(totalMatch[1]);
  return out;
}

export function parseFlowCreditsOutput(result: FlowCommandResult): FlowParsedCredits {
  const issue = classifyFlowCommandIssue(result);
  if (issue.kind !== "none") {
    return {
      metrics: buildUnknownFlowMetrics(),
      cliVerifiedItems: [],
      officialWebOnlyItems: [
        "每日 Flow 积分与重置时间",
        "月度 Flow 积分与重置时间",
        "其他 AI 积分（Google One AI Credits）",
        "图片用量/可用次数与重置时间",
        FLOW_OFFICIAL_ACTIVITY_ITEM,
      ],
      missingPoolCount: 4,
      hasAnyVerifiedMetric: false,
      schemaDriftWarnings: [],
      issue,
    };
  }

  let parsedObj: Record<string, unknown> | null = null;
  let usedTextFallback = false;

  const jsonParsed = tryParseJson(result.stdout);
  if (isRecord(jsonParsed)) {
    parsedObj = jsonParsed;
  } else {
    const textParsed = parsePlainTextCreditsFallback(result.stdout);
    if (textParsed) {
      parsedObj = textParsed;
      usedTextFallback = true;
    }
  }

  if (!parsedObj) {
    return {
      metrics: buildUnknownFlowMetrics(),
      cliVerifiedItems: [],
      officialWebOnlyItems: [
        "每日 Flow 积分与重置时间",
        "月度 Flow 积分与重置时间",
        "其他 AI 积分（Google One AI Credits）",
        "图片用量/可用次数与重置时间",
        FLOW_OFFICIAL_ACTIVITY_ITEM,
      ],
      missingPoolCount: 4,
      hasAnyVerifiedMetric: false,
      schemaDriftWarnings: [
        "gflow credits user 输出结构无法解析（可能受上游改版影响），已将全部缺项保持为「未知」而非猜零。",
      ],
      issue: {
        kind: "parse_error",
        detail: "无法解析 gflow credits user 的 JSON 或文本余额结构。",
      },
    };
  }

  const poolsObj = isRecord(parsedObj.pools) ? parsedObj.pools : null;
  const schemaDriftWarnings: string[] = [];
  if (usedTextFallback) {
    schemaDriftWarnings.push("CLI 未返回标准 JSON，已启用保守文本解析；缺失分项严格保持「未知」。");
  }

  const daily = extractCreditPool(
    parsedObj,
    poolsObj,
    ["daily_flow_credits", "dailyFlowCredits", "daily_flow", "daily_credits", "daily"],
    ["daily_reset_at", "dailyResetAt", "daily_resets_at"],
  );
  const monthly = extractCreditPool(
    parsedObj,
    poolsObj,
    [
      "monthly_flow_credits",
      "monthlyFlowCredits",
      "monthly_flow",
      "monthly_credits",
      "monthly",
      "subscription_credits",
    ],
    ["monthly_reset_at", "monthlyResetAt", "monthly_resets_at"],
  );
  const aiCredits = extractCreditPool(
    parsedObj,
    poolsObj,
    [
      "other_ai_credits",
      "otherAiCredits",
      "ai_credits",
      "aiCredits",
      "google_one_ai_credits",
      "googleOneAiCredits",
      "other_ai",
    ],
    ["ai_credits_reset_at", "aiCreditsResetAt"],
  );
  const imageQuota = extractCreditPool(
    parsedObj,
    poolsObj,
    [
      "image_quota",
      "imageQuota",
      "image_usage",
      "imageUsage",
      "daily_image_quota",
      "dailyImageQuota",
      "images",
    ],
    ["image_reset_at", "imageResetAt", "image_quota_reset_at"],
  );

  // Check if CLI only exposed an unsplit combined Flow balance (e.g. gflow-cli v0.124.0 `{ "credits": 450 }`)
  const combinedFlowBalance =
    asNonNegativeFiniteNumber(parsedObj.credits) ??
    asNonNegativeFiniteNumber(parsedObj.balance) ??
    asNonNegativeFiniteNumber(parsedObj.remaining_credits) ??
    asNonNegativeFiniteNumber(parsedObj.flow_credits) ??
    asNonNegativeFiniteNumber(parsedObj.total_credits);

  const cliVerifiedItems: string[] = [];
  const officialWebOnlyItems: string[] = [];
  const metrics: PlatformMetric[] = [];
  let missingPoolCount = 0;

  // 1. Daily Flow Credits
  if (daily.value !== null) {
    const displayValue =
      daily.limit !== null ? `${daily.value} / ${daily.limit} 积分` : `${daily.value} 积分`;
    metrics.push({
      key: "daily_flow_credits",
      label: "每日 Flow 积分",
      value: daily.value,
      displayValue,
      unit: "积分",
      source: "platform_verified",
      freshness: "verified",
      resetAt: daily.resetAt,
      resetDisplay: daily.resetDisplay,
      note: "每日 Flow 免费/会员赠送积分，跨周期不结转。",
    });
    cliVerifiedItems.push(
      daily.resetAt ? "每日 Flow 积分及重置时间" : "每日 Flow 积分（重置时间缺项）",
    );
    if (!daily.resetAt) {
      officialWebOnlyItems.push("每日 Flow 积分重置时间");
    }
  } else {
    missingPoolCount += 1;
    metrics.push({
      key: "daily_flow_credits",
      label: "每日 Flow 积分",
      value: null,
      displayValue: "未知",
      unit: "积分",
      source: "unknown",
      freshness: "unverified",
      resetAt: daily.resetAt,
      resetDisplay: daily.resetDisplay,
      note:
        combinedFlowBalance !== null
          ? "CLI 仅返回未拆分 Flow 总积分，每日分池余额请到 Flow 官网账户菜单查看。"
          : "CLI 未返回每日 Flow 积分分项，严禁猜零，请到 Flow 官网核对。",
    });
    officialWebOnlyItems.push("每日 Flow 积分与重置时间");
  }

  // 2. Monthly Flow Credits
  if (monthly.value !== null) {
    const displayValue =
      monthly.limit !== null ? `${monthly.value} / ${monthly.limit} 积分` : `${monthly.value} 积分`;
    metrics.push({
      key: "monthly_flow_credits",
      label: "月度 Flow 积分",
      value: monthly.value,
      displayValue,
      unit: "积分",
      source: "platform_verified",
      freshness: "verified",
      resetAt: monthly.resetAt,
      resetDisplay: monthly.resetDisplay,
      note: "月度订阅 Flow 积分池，按账单周期刷新。",
    });
    cliVerifiedItems.push(
      monthly.resetAt ? "月度 Flow 积分及重置时间" : "月度 Flow 积分（重置时间缺项）",
    );
    if (!monthly.resetAt) {
      officialWebOnlyItems.push("月度 Flow 积分重置时间");
    }
  } else {
    missingPoolCount += 1;
    metrics.push({
      key: "monthly_flow_credits",
      label: "月度 Flow 积分",
      value: null,
      displayValue: "未知",
      unit: "积分",
      source: "unknown",
      freshness: "unverified",
      resetAt: monthly.resetAt,
      resetDisplay: monthly.resetDisplay,
      note:
        combinedFlowBalance !== null
          ? "CLI 仅返回未拆分 Flow 总积分，月度订阅分池请到 Flow 官网账户菜单查看。"
          : "CLI 未返回月度 Flow 积分分项，严禁猜零，请到 Flow 官网核对。",
    });
    officialWebOnlyItems.push("月度 Flow 积分与重置时间");
  }

  // 2b. Optional unsplit combined Flow balance ONLY when CLI returns combined balance without daily/monthly split
  if (daily.value === null && monthly.value === null && combinedFlowBalance !== null) {
    metrics.push({
      key: "flow_total_credits",
      label: "Flow 可读总积分（未拆池）",
      value: combinedFlowBalance,
      displayValue: `${combinedFlowBalance} 积分`,
      unit: "积分",
      source: "platform_verified",
      freshness: "verified",
      resetAt: null,
      resetDisplay: "重置时间未知（需到官网查看）",
      note: "CLI 仅返回聚合 Flow 余额，未区分每日/月度来源；请勿推定单一分池余额。",
    });
    cliVerifiedItems.push("Flow 可读总积分（未区分每日/月度分池）");
  }

  // 3. Other AI Credits (Google One AI Credits) — NEVER default auto-fallback!
  if (aiCredits.value !== null) {
    const displayValue =
      aiCredits.limit !== null
        ? `${aiCredits.value} / ${aiCredits.limit} AI 积分`
        : `${aiCredits.value} AI 积分`;
    metrics.push({
      key: "other_ai_credits",
      label: "其他 AI 积分（Google One）",
      value: aiCredits.value,
      displayValue,
      unit: "AI 积分",
      source: "platform_verified",
      freshness: "verified",
      resetAt: aiCredits.resetAt,
      resetDisplay: aiCredits.resetDisplay,
      autoFallbackAllowed: false,
      note: FLOW_AI_CREDITS_POLICY_NOTE,
    });
    cliVerifiedItems.push("其他 AI 积分（默认不自动补扣）");
  } else {
    missingPoolCount += 1;
    metrics.push({
      key: "other_ai_credits",
      label: "其他 AI 积分（Google One）",
      value: null,
      displayValue: "未知",
      unit: "AI 积分",
      source: "unknown",
      freshness: "unverified",
      resetAt: aiCredits.resetAt,
      resetDisplay: aiCredits.resetDisplay,
      autoFallbackAllowed: false,
      note: `${FLOW_AI_CREDITS_POLICY_NOTE} CLI 未返回该分项，保持未知。`,
    });
    officialWebOnlyItems.push("其他 AI 积分（Google One AI Credits）");
  }

  // 4. Image Usage / Available Count
  if (imageQuota.value !== null || imageQuota.used !== null) {
    let metricValue: number | null = imageQuota.value;
    let displayValue = "未知";
    if (imageQuota.value !== null && imageQuota.limit !== null) {
      displayValue = `剩余 ${imageQuota.value} / ${imageQuota.limit} 次`;
    } else if (imageQuota.value !== null) {
      displayValue = `剩余 ${imageQuota.value} 次`;
    } else if (imageQuota.used !== null) {
      metricValue = imageQuota.used;
      displayValue = `已用 ${imageQuota.used} 次（总上限未知）`;
    }
    metrics.push({
      key: "image_quota",
      label: "图片用量 / 可用次数",
      value: metricValue,
      displayValue,
      unit: "次",
      source: "platform_verified",
      freshness: "verified",
      resetAt: imageQuota.resetAt,
      resetDisplay: imageQuota.resetDisplay,
      note: FLOW_IMAGE_QUOTA_NOTE,
    });
    cliVerifiedItems.push(
      imageQuota.resetAt ? "图片用量/可用次数及重置时间" : "图片用量/可用次数（重置时间缺项）",
    );
    if (!imageQuota.resetAt) {
      officialWebOnlyItems.push("图片次数重置时间");
    }
  } else {
    missingPoolCount += 1;
    metrics.push({
      key: "image_quota",
      label: "图片用量 / 可用次数",
      value: null,
      displayValue: "未知",
      unit: "次",
      source: "unknown",
      freshness: "unverified",
      resetAt: imageQuota.resetAt,
      resetDisplay: imageQuota.resetDisplay,
      note: `${FLOW_IMAGE_QUOTA_NOTE} CLI 未返回图片次数分项，保持未知。`,
    });
    officialWebOnlyItems.push("图片用量/可用次数与重置时间");
  }

  // Always remind user that full official web activity & cross-device spend must be checked on Flow web
  officialWebOnlyItems.push(FLOW_OFFICIAL_ACTIVITY_ITEM);

  const hasAnyVerifiedMetric = metrics.some((m) => m.source === "platform_verified");
  if (!hasAnyVerifiedMetric) {
    schemaDriftWarnings.push(
      "CLI 返回的 JSON 中未找到任何可识别的 Flow 积分或图片次数数值字段（可能发生上游字段变更），已全部标注为「未知」。",
    );
  } else if (missingPoolCount > 0) {
    schemaDriftWarnings.push(
      `存在 ${missingPoolCount} 项 Flow 积分/图片分项未由 CLI 返回，缺项已严格标注为「未知」（严禁猜零），请结合 Flow 官网核对。`,
    );
  }

  const accountAlias =
    parsedObj.email || parsedObj.profile || parsedObj.account_alias || parsedObj.alias
      ? deriveRedactedFlowAccountAlias({
          alias: parsedObj.account_alias ?? parsedObj.alias,
          profile: parsedObj.profile,
          displayName: parsedObj.display_name,
          email: parsedObj.email,
          account: parsedObj.account,
        })
      : undefined;

  return {
    metrics,
    cliVerifiedItems,
    officialWebOnlyItems,
    missingPoolCount,
    hasAnyVerifiedMetric,
    schemaDriftWarnings,
    accountAlias,
    issue: { kind: "none", detail: "" },
  };
}
