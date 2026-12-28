import {
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  type AiStudioPageMode,
} from "../../shared/index.js";

export const PURE_PLAYGROUND_URL = "https://aistudio.google.com/prompts/new_chat";

const ALLOWED_PLAYGROUND_HOST = "aistudio.google.com";
const ALLOWED_PLAYGROUND_PATHS = new Set<string>([
  "/prompts/new_chat",
  "/app/prompts/new_chat",
]);

export interface PureUrlCheckResult {
  url: string;
  sanitized: boolean;
  strippedReasons: string[];
}

export interface ObservedUrlClassification {
  inferredPageMode: AiStudioPageMode | null;
  containedQueryOrHash: boolean;
  containedSuspiciousParams: boolean;
  sanitizedOriginAndPath: string | null;
}

export function getPurePlaygroundUrl(rawCandidate?: string): PureUrlCheckResult {
  if (!rawCandidate || !rawCandidate.trim()) {
    return {
      url: PURE_PLAYGROUND_URL,
      sanitized: false,
      strippedReasons: [],
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawCandidate.trim());
  } catch {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "提供的 Playground 入口链接格式无效。",
      retryable: false,
      possibleCharge: false,
      nextAction: `请使用标准纯净入口 ${PURE_PLAYGROUND_URL}。`,
    });
  }

  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== ALLOWED_PLAYGROUND_HOST) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "普通 Playground 入口仅允许指向官方 https://aistudio.google.com 域名。",
      retryable: false,
      possibleCharge: false,
      nextAction: `已拒绝非官方入口，请使用纯净入口 ${PURE_PLAYGROUND_URL}。`,
    });
  }

  const strippedReasons: string[] = [];
  if (parsed.username || parsed.password) {
    strippedReasons.push("已剥离链接中的内嵌账号凭据");
  }
  if (parsed.search) {
    strippedReasons.push("已剥离查询参数（防止携带提示词、附件路径或 API Key）");
  }
  if (parsed.hash) {
    strippedReasons.push("已剥离 URL 锚点片段");
  }
  if (!ALLOWED_PLAYGROUND_PATHS.has(parsed.pathname)) {
    strippedReasons.push("已将非标准路径归一为普通新建对话入口");
  }

  assertPurePlaygroundUrl(PURE_PLAYGROUND_URL);
  return {
    url: PURE_PLAYGROUND_URL,
    sanitized: strippedReasons.length > 0 || rawCandidate.trim() !== PURE_PLAYGROUND_URL,
    strippedReasons,
  };
}

export function assertPurePlaygroundUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HubError({
      code: HUB_ERROR_CODES.INTERNAL_ERROR,
      message: "Playground 入口 URL 校验失败。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请联系维护者检查纯净入口常量配置。",
    });
  }

  const isClean =
    parsed.protocol === "https:" &&
    parsed.hostname.toLowerCase() === ALLOWED_PLAYGROUND_HOST &&
    ALLOWED_PLAYGROUND_PATHS.has(parsed.pathname) &&
    parsed.search === "" &&
    parsed.hash === "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    detectSensitivePatterns(url).length === 0;

  if (!isClean) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "Playground 入口链接未通过纯净安全校验（不得包含提示词、附件路径、查询参数或凭据）。",
      retryable: false,
      possibleCharge: false,
      nextAction: `请改用纯净入口 ${PURE_PLAYGROUND_URL}。`,
    });
  }
}

export function classifyObservedPageUrl(rawUrl?: string): ObservedUrlClassification {
  if (!rawUrl || !rawUrl.trim()) {
    return {
      inferredPageMode: null,
      containedQueryOrHash: false,
      containedSuspiciousParams: false,
      sanitizedOriginAndPath: null,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {
      inferredPageMode: "dom_changed",
      containedQueryOrHash: false,
      containedSuspiciousParams: false,
      sanitizedOriginAndPath: null,
    };
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  const containedQueryOrHash = Boolean(parsed.search || parsed.hash);
  const suspiciousKeys = ["key", "api_key", "apikey", "token", "prompt", "text", "cookie", "session", "auth"];
  let containedSuspiciousParams = false;
  for (const paramKey of parsed.searchParams.keys()) {
    if (suspiciousKeys.includes(paramKey.toLowerCase())) {
      containedSuspiciousParams = true;
      break;
    }
  }
  if (!containedSuspiciousParams && detectSensitivePatterns(rawUrl).length > 0) {
    containedSuspiciousParams = true;
  }

  const sanitizedOriginAndPath =
    parsed.protocol === "https:" ? `${parsed.protocol}//${host}${parsed.pathname}` : null;

  if (host === "accounts.google.com" || pathname.includes("/signin") || pathname.includes("/servicelogin")) {
    return {
      inferredPageMode: "login_challenge",
      containedQueryOrHash,
      containedSuspiciousParams,
      sanitizedOriginAndPath,
    };
  }

  if (
    host === "console.cloud.google.com" ||
    pathname.includes("/apikey") ||
    pathname.includes("/api-keys") ||
    pathname.includes("/billing") ||
    pathname.includes("/plan_information")
  ) {
    return {
      inferredPageMode: "api_key_page",
      containedQueryOrHash,
      containedSuspiciousParams,
      sanitizedOriginAndPath,
    };
  }

  if (host !== ALLOWED_PLAYGROUND_HOST) {
    return {
      inferredPageMode: "dom_changed",
      containedQueryOrHash,
      containedSuspiciousParams,
      sanitizedOriginAndPath,
    };
  }

  if (
    pathname.includes("/agents") ||
    pathname.includes("/apps") ||
    pathname.includes("/build") ||
    pathname.includes("/live")
  ) {
    return {
      inferredPageMode: "agents_mode",
      containedQueryOrHash,
      containedSuspiciousParams,
      sanitizedOriginAndPath,
    };
  }

  if (pathname === "/" || pathname.startsWith("/prompts") || pathname.startsWith("/app/prompts")) {
    return {
      inferredPageMode: "playground_normal",
      containedQueryOrHash,
      containedSuspiciousParams,
      sanitizedOriginAndPath,
    };
  }

  return {
    inferredPageMode: "dom_changed",
    containedQueryOrHash,
    containedSuspiciousParams,
    sanitizedOriginAndPath,
  };
}

export function sanitizeModelName(rawModel?: string | null): string | null {
  if (!rawModel || !rawModel.trim()) {
    return null;
  }
  const cleaned = sanitizeDisplayText(rawModel, 80);
  if (!cleaned || /^<redacted-[a-z-]+>$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export function sanitizeDraftTitle(rawTitle: string): string {
  const cleaned = sanitizeDisplayText(rawTitle, 120);
  if (!cleaned) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "草稿标题不能为空。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请输入 1 至 120 个字符的分析草稿标题。",
    });
  }
  return cleaned;
}

export function sanitizeDraftPrompt(rawPrompt: string): string {
  const cleaned = sanitizeMultilineText(rawPrompt, 20000);
  if (!cleaned) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "提示词正文不能为空。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请输入要保存在本地草稿中的分析提示词。",
    });
  }
  return cleaned;
}

export function buildPromptPreview(sanitizedPrompt: string, maxLength = 88): string {
  return sanitizeDisplayText(sanitizedPrompt.replace(/\n+/g, " "), maxLength);
}

export function deepSanitizeForOutput<T>(value: T): T {
  if (typeof value === "string") {
    return (value.includes("\n")
      ? sanitizeMultilineText(value, 20000)
      : sanitizeDisplayText(value, 1000)) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepSanitizeForOutput(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = deepSanitizeForOutput(v);
    }
    return out as T;
  }
  return value;
}

export function assertNoSensitiveLeakage(payload: unknown): void {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  const findings = detectSensitivePatterns(serialized);
  if (findings.length > 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.INTERNAL_ERROR,
      message: `脱敏自检拦截到敏感模式（${findings.join(", ")}），已中止输出。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请清理输入中的密钥、Cookie、邮箱或本机用户路径后重试。",
    });
  }
}

export { sanitizeAccountAlias };
