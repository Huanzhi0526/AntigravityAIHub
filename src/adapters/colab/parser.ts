import { createHash } from "node:crypto";
import { detectSensitivePatterns, sanitizeDisplayText } from "../../shared/index.js";
import type {
  ColabParsedLocalStatus,
  ColabParsedSessionEntry,
  ColabParsedUsage,
  ColabParsedWhoami,
} from "./types.js";

const ANSI_ESCAPE_RE = /\u001b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

const USAGE_BALANCE_RE = /^Current balance:\s*(-?\d+(?:\.\d+)?)\s*compute units\s*$/i;
const USAGE_RATE_RE = /^Usage rate:\s*(\d+(?:\.\d+)?)\s*\/\s*hr\s*$/i;
const USAGE_ASSIGNMENTS_RE = /^Active assignments:\s*(\d+)\s*$/i;

const SESSION_LINE_RE =
  /^\[([^\]]+)\]\s+(\S+)\s*\|\s*Hardware:\s*([^|]+?)\s*\|\s*Shape:\s*([^|]+?)\s*\|\s*Variant:\s*([^|]+?)(?:\s*\|\s*Status:\s*(.+))?$/;
const LAST_EXECUTION_RE = /^\s+Last Execution:\s*(.+)$/;
const NO_ACTIVE_SESSIONS_RE = /^\[colab\]\s+No active sessions(?:\s+found on server)?\.$/i;
const BENIGN_COLAB_LINE_RE = /^\[colab\]\s+/i;

const VERSION_LINE_RE = /^Version:\s*([0-9]+\.[0-9]+(?:\.[0-9A-Za-z._-]+)?|[0-9a-f]{7,40})\s*$/im;
const VERSION_FALLBACK_RE = /\bgoogle-colab-cli\s+v?([0-9]+\.[0-9]+(?:\.[0-9A-Za-z._-]+)?)\b/i;

export function stripAnsi(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, "").replace(/\r\n?/g, "\n");
}

function splitNonEmptyLines(raw: string): string[] {
  return stripAnsi(raw)
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
}

/**
 * Converts a raw account email into a redacted, collision-resistant display alias.
 * Guarantees zero email/PII pattern leakage while remaining recognizable to the account owner.
 */
export function maskEmailToSafeAlias(rawEmail: string, authProvider?: string): string {
  const cleanedProvider = authProvider ? sanitizeDisplayText(authProvider, 24) : "";
  const trimmed = rawEmail.trim();
  const atIdx = trimmed.indexOf("@");

  if (
    !trimmed ||
    trimmed.startsWith("<") ||
    atIdx <= 0 ||
    atIdx === trimmed.length - 1
  ) {
    return cleanedProvider
      ? `已授权账号（${cleanedProvider} · 邮箱未公开）`
      : "已授权账号（邮箱未公开）";
  }

  const localPart = trimmed.slice(0, atIdx).replace(/[^A-Za-z0-9]/g, "");
  const domainPart = trimmed.slice(atIdx + 1).replace(/[^A-Za-z0-9]/g, "");

  const localPrefix =
    localPart.length >= 2
      ? localPart.slice(0, 2)
      : localPart.length === 1
        ? localPart.slice(0, 1)
        : "u";
  const domainPrefix = domainPart.length >= 1 ? domainPart.slice(0, 1) : "d";
  const shortTag = createHash("sha256")
    .update(trimmed.toLowerCase())
    .digest("hex")
    .slice(0, 4);

  const suffix = cleanedProvider ? `#${shortTag} · ${cleanedProvider}` : `#${shortTag}`;
  const masked = `${localPrefix}***@${domainPrefix}***（${suffix}）`;

  // Defense-in-depth: never emit anything matching sensitive regexes.
  if (detectSensitivePatterns(masked).length > 0) {
    return `已核实账号（${suffix}）`;
  }
  return masked;
}

export interface AuthFailureDetection {
  isAuthError: boolean;
  reason: string;
  nextAction: string;
}

export function detectColabAuthFailure(
  stdout: string,
  stderr: string,
  exitCode: number | null,
): AuthFailureDetection {
  const combined = stripAnsi(`${stdout}\n${stderr}`);

  if (/To authorize colab-cli|Enter the authorization code/i.test(combined)) {
    return {
      isAuthError: true,
      reason: "本机 Colab CLI 尚未完成 OAuth2 登录授权（已阻断交互式登录提示，未自动发起登录）。",
      nextAction:
        "请在您自己的本机终端手动执行 `colab usage` 完成官方授权（或配置 ADC 凭据），再回到 AI Hub 点击「刷新状态」。",
    };
  }

  if (/No valid default credentials found|gcloud auth application-default login/i.test(combined)) {
    return {
      isAuthError: true,
      reason: "本机未找到有效的 ADC（Application Default Credentials）凭据或授权已失效。",
      nextAction:
        "请在您自己的本机终端手动执行 `gcloud auth application-default login`（包含 colaboratory 与 userinfo.email 权限）后重试刷新。",
    };
  }

  if (/Client OAuth config not found/i.test(combined)) {
    return {
      isAuthError: true,
      reason: "未找到 Colab CLI 的 OAuth 客户端配置，无法验证账号登录状态。",
      nextAction: "请检查本机 google-colab-cli 安装完整性与 OAuth 配置后重试刷新。",
    };
  }

  if (
    /invalid_grant|invalid_token|Token has been expired or revoked|credentials have no access token|Could not read the OAuth token/i.test(
      combined,
    )
  ) {
    return {
      isAuthError: true,
      reason: "本机 Colab CLI 令牌已过期、被撤销或无法读取系统密钥环中的凭据。",
      nextAction:
        "请在您自己的本机终端重新完成 `colab usage` 授权，或检查系统密钥环解锁状态后再刷新。",
    };
  }

  if (
    exitCode !== 0 &&
    /\b(?:401|403)\b/.test(combined) &&
    /(?:Unauthorized|Forbidden|HTTP\s*(?:401|403)|tokeninfo|colab|scope|credential|auth)/i.test(
      combined,
    )
  ) {
    return {
      isAuthError: true,
      reason: "Colab 后端返回 401/403 鉴权拒绝：当前令牌可能已失效或缺少必要权限范围（colaboratory / userinfo.email）。",
      nextAction:
        "请在您自己的本机终端核对 `colab whoami` 或重新授权后再回到 AI Hub 刷新状态。",
    };
  }

  return {
    isAuthError: false,
    reason: "",
    nextAction: "",
  };
}

export interface LogWriteFailureDetection {
  isLogNotWritable: boolean;
  reason: string;
  nextAction: string;
}

/**
 * Detects permission / read-only filesystem / log-directory write failures from Colab CLI.
 * MUST NOT be confused with `not_found` (missing CLI binary) or `not_logged_in` (HTTP 401/403).
 */
export function detectColabLogNotWritable(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  spawnErrorCode?: string,
): LogWriteFailureDetection {
  if (spawnErrorCode === "EACCES" || spawnErrorCode === "EPERM" || spawnErrorCode === "EROFS") {
    return {
      isLogNotWritable: true,
      reason: `本机 Colab CLI 已找到，但受权限或只读环境限制无法启动（${spawnErrorCode}）；请勿将其误判为未安装。`,
      nextAction:
        "请在正常用户权限下启动宿主或检查 CLI 与日志目录写入权限后重新检查；AI Hub 不会覆盖或重置您现有的 CLI 配置。",
    };
  }

  const combined = stripAnsi(`${stdout}\n${stderr}`);
  if (!combined.trim() || exitCode === 0) {
    return { isLogNotWritable: false, reason: "", nextAction: "" };
  }

  // Exclude pure HTTP auth errors so 401/403 always map to `not_logged_in`.
  if (
    /\b(?:401|403)\b/.test(combined) &&
    /(?:Unauthorized|Forbidden|HTTP\s*(?:401|403)|invalid_grant|invalid_token)/i.test(combined) &&
    !/PermissionError|Read-only file system|\[Errno\s*(?:13|30)\]|\[WinError\s*5\]/i.test(combined)
  ) {
    return { isLogNotWritable: false, reason: "", nextAction: "" };
  }

  const hasPermissionFailure =
    /PermissionError|\[Errno\s*(?:13|30)\]|\[WinError\s*5\]|Read-only file system|Access is denied|Permission denied|unable to open log|failed to initialize log|cannot write(?:\s+to)?\s+(?:log|history|state|config)/i.test(
      combined,
    );
  const hasLogOrDirContext =
    /(?:\.log\b|logging|FileHandler|RotatingFileHandler|colab[_-]cli|history|makedirs|mkdir|\.config|\.local|AppData|LocalAppData|state[_-]?dir|log[_-]?dir|cache[_-]?dir|TEMP|TMP)/i.test(
      combined,
    );
  const explicitLogWriteFailure =
    /failed to (?:open|create|write).*log|log directory.*not writable|cannot create log/i.test(
      combined,
    );

  if (explicitLogWriteFailure || (hasPermissionFailure && hasLogOrDirContext) || /Read-only file system/i.test(combined)) {
    return {
      isLogNotWritable: true,
      reason:
        "本机 Colab CLI 已找到，但日志或本地状态目录不可写（权限受阻/只读沙箱），已单独归类为「日志目录不可写」，绝非未安装。",
      nextAction:
        "请确认当前用户对 Colab CLI 日志/状态目录具有写入权限（或退出只读沙箱环境），再点击「重新检查」；AI Hub 不会重装或覆盖您的配置。",
    };
  }

  return { isLogNotWritable: false, reason: "", nextAction: "" };
}

export interface VersionIncompatibilityDetection {
  isCommandIncompatible: boolean;
  reason: string;
}

/**
 * Detects CLI parameter/subcommand mismatches (e.g., CLI rejecting `colab version` or missing expected commands).
 * Note: official `google-colab-cli 0.8.1` uses `colab version` and rejects top-level `--version`.
 */
export function detectColabVersionCommandIncompatibility(
  stdout: string,
  stderr: string,
  exitCode: number | null,
): VersionIncompatibilityDetection {
  if (exitCode === 0) {
    return { isCommandIncompatible: false, reason: "" };
  }
  const combined = stripAnsi(`${stdout}\n${stderr}`);
  const hit =
    /No such command\s+['"]?version['"]?|No such option|unrecognized arguments?|unexpected extra argument|unknown command\s+['"]?version['"]?|Try\s+['"]colab\s+-h['"]\s+for help/i.test(
      combined,
    );
  if (hit || exitCode === 2) {
    return {
      isCommandIncompatible: true,
      reason:
        "本机 Colab CLI 不支持 `colab version` 子命令或命令行参数格式与预期（0.8.1）不兼容。",
      };
  }
  return { isCommandIncompatible: false, reason: "" };
}

export function parseColabVersionOutput(stdout: string, stderr: string): string | null {
  const combined = stripAnsi(`${stdout}\n${stderr}`);
  const exact = VERSION_LINE_RE.exec(combined);
  if (exact?.[1]) {
    return exact[1].trim();
  }
  const fallback = VERSION_FALLBACK_RE.exec(combined);
  if (fallback?.[1]) {
    return fallback[1].trim();
  }
  return null;
}

export type ParseResult<T> = { ok: true; data: T } | { ok: false; reason: string };

function tryParseUsageJson(trimmed: string): ColabParsedUsage | null {
  if (!trimmed.startsWith("{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const rawBalance =
      parsed.currentBalance ??
      parsed.paidComputeUnitsBalance ??
      parsed.current_balance ??
      parsed.paid_compute_units_balance;
    const rawRate = parsed.consumptionRateHourly ?? parsed.consumption_rate_hourly ?? parsed.usageRate;
    const rawAssignments =
      parsed.assignmentsCount ?? parsed.assignments_count ?? parsed.activeAssignments;

    if (
      typeof rawBalance === "number" &&
      Number.isFinite(rawBalance) &&
      typeof rawRate === "number" &&
      Number.isFinite(rawRate) &&
      rawRate >= 0 &&
      typeof rawAssignments === "number" &&
      Number.isInteger(rawAssignments) &&
      rawAssignments >= 0
    ) {
      return {
        totalCu: rawBalance,
        burnRateCuPerHour: rawRate,
        activeAssignmentsCount: rawAssignments,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function parseColabUsageOutput(stdout: string): ParseResult<ColabParsedUsage> {
  const cleaned = stripAnsi(stdout).trim();
  if (!cleaned) {
    return {
      ok: false,
      reason: "上游 colab usage 返回空输出，无法核实账户总 CU 与消耗速率，已标记为未知。",
    };
  }

  const fromJson = tryParseUsageJson(cleaned);
  if (fromJson) {
    return { ok: true, data: fromJson };
  }

  let totalCu: number | null = null;
  let burnRateCuPerHour: number | null = null;
  let activeAssignmentsCount: number | null = null;

  for (const line of splitNonEmptyLines(cleaned)) {
    const trimmed = line.trim();
    const balanceMatch = USAGE_BALANCE_RE.exec(trimmed);
    if (balanceMatch?.[1] !== undefined) {
      const n = Number(balanceMatch[1]);
      if (Number.isFinite(n)) {
        totalCu = n;
      }
      continue;
    }

    const rateMatch = USAGE_RATE_RE.exec(trimmed);
    if (rateMatch?.[1] !== undefined) {
      const n = Number(rateMatch[1]);
      if (Number.isFinite(n) && n >= 0) {
        burnRateCuPerHour = n;
      }
      continue;
    }

    const assignMatch = USAGE_ASSIGNMENTS_RE.exec(trimmed);
    if (assignMatch?.[1] !== undefined) {
      const n = Number.parseInt(assignMatch[1], 10);
      if (Number.isInteger(n) && n >= 0) {
        activeAssignmentsCount = n;
      }
    }
  }

  if (totalCu === null || burnRateCuPerHour === null || activeAssignmentsCount === null) {
    return {
      ok: false,
      reason:
        "上游 colab usage 输出格式发生变化或缺少关键字段（Current balance / Usage rate / Active assignments），已拒绝猜测并标记为未知。",
    };
  }

  return {
    ok: true,
    data: {
      totalCu,
      burnRateCuPerHour,
      activeAssignmentsCount,
    },
  };
}

function tryParseSessionsJson(trimmed: string): ColabParsedSessionEntry[] | null {
  if (!trimmed.startsWith("[") || trimmed.startsWith("[colab]") || !trimmed.endsWith("]")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) {
      return null;
    }
    const items: ColabParsedSessionEntry[] = [];
    for (const raw of parsed) {
      if (!raw || typeof raw !== "object") {
        return null;
      }
      const obj = raw as Record<string, unknown>;
      const endpoint = typeof obj.endpoint === "string" ? obj.endpoint.trim() : "";
      const sessionName = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : "?";
      const hardware = typeof obj.hardware === "string"
        ? obj.hardware.trim()
        : typeof obj.accelerator === "string"
          ? (obj.accelerator.trim() === "NONE" ? "CPU" : obj.accelerator.trim())
          : "";
      const machineShape = typeof obj.machineShape === "string"
        ? obj.machineShape.trim()
        : typeof obj.shape === "string"
          ? obj.shape.trim()
          : "Standard";
      const variant = typeof obj.variant === "string" ? obj.variant.trim() : "DEFAULT";
      if (!endpoint || !hardware) {
        return null;
      }
      items.push({
        sessionName: sanitizeDisplayText(sessionName, 64),
        endpoint: sanitizeDisplayText(endpoint, 96),
        hardware: sanitizeDisplayText(hardware, 32),
        machineShape: sanitizeDisplayText(machineShape, 32),
        variant: sanitizeDisplayText(variant, 32),
        hasLocalRecord: sessionName !== "?",
        statusText: typeof obj.status === "string" ? sanitizeDisplayText(obj.status, 64) : undefined,
      });
    }
    return items;
  } catch {
    return null;
  }
}

export function parseColabSessionsOutput(stdout: string): ParseResult<ColabParsedSessionEntry[]> {
  const cleaned = stripAnsi(stdout).trim();
  if (!cleaned) {
    return {
      ok: false,
      reason: "上游 colab sessions 返回空输出，无法确认后端活动实例列表，已标记为未知。",
    };
  }

  const fromJson = tryParseSessionsJson(cleaned);
  if (fromJson !== null) {
    return { ok: true, data: fromJson };
  }

  const lines = splitNonEmptyLines(cleaned);
  const sessions: ColabParsedSessionEntry[] = [];
  let sawExplicitNoActiveSessions = false;
  let unrecognizedCount = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (NO_ACTIVE_SESSIONS_RE.test(trimmed)) {
      sawExplicitNoActiveSessions = true;
      continue;
    }

    const match = SESSION_LINE_RE.exec(trimmed);
    if (match) {
      const sessionName = sanitizeDisplayText(match[1]!.trim(), 64);
      const endpoint = sanitizeDisplayText(match[2]!.trim(), 96);
      const hardware = sanitizeDisplayText(match[3]!.trim(), 32);
      const machineShape = sanitizeDisplayText(match[4]!.trim(), 32);
      const variant = sanitizeDisplayText(match[5]!.trim(), 32);
      const statusText = match[6] ? sanitizeDisplayText(match[6].trim(), 64) : undefined;
      sessions.push({
        sessionName,
        endpoint,
        hardware,
        machineShape,
        variant,
        hasLocalRecord: sessionName !== "?",
        statusText,
      });
      continue;
    }

    if (BENIGN_COLAB_LINE_RE.test(trimmed)) {
      continue;
    }

    unrecognizedCount += 1;
  }

  if (unrecognizedCount > 0) {
    return {
      ok: false,
      reason:
        "上游 colab sessions 输出格式发生变化（存在无法解析的实例行），已拒绝猜测实例归属并标记为未知。",
    };
  }

  if (sessions.length === 0 && !sawExplicitNoActiveSessions) {
    return {
      ok: false,
      reason: "上游 colab sessions 未返回可识别的实例列表或空列表提示，已标记为未知。",
    };
  }

  return { ok: true, data: sessions };
}

export function parseColabStatusOutput(
  stdout: string,
): ParseResult<Map<string, ColabParsedLocalStatus>> {
  const cleaned = stripAnsi(stdout).trim();
  if (!cleaned) {
    return {
      ok: false,
      reason: "上游 colab status 返回空输出，无法核对本机实例状态。",
    };
  }

  const lines = splitNonEmptyLines(cleaned);
  const byEndpoint = new Map<string, ColabParsedLocalStatus>();
  let lastEndpoint: string | null = null;
  let sawNoActive = false;
  let unrecognizedCount = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (NO_ACTIVE_SESSIONS_RE.test(trimmed)) {
      sawNoActive = true;
      lastEndpoint = null;
      continue;
    }

    const lastExecMatch = LAST_EXECUTION_RE.exec(rawLine);
    if (lastExecMatch && lastEndpoint) {
      const existing = byEndpoint.get(lastEndpoint);
      if (existing) {
        existing.lastExecution = sanitizeDisplayText(lastExecMatch[1]!.trim(), 120);
      }
      continue;
    }

    const match = SESSION_LINE_RE.exec(trimmed);
    if (match) {
      const sessionName = sanitizeDisplayText(match[1]!.trim(), 64);
      const endpoint = sanitizeDisplayText(match[2]!.trim(), 96);
      const rawStatus = (match[6] ?? "").trim();

      let status: "IDLE" | "BUSY" | "UNKNOWN" = "UNKNOWN";
      let runningTask: string | null = null;
      if (/^IDLE\b/i.test(rawStatus)) {
        status = "IDLE";
      } else if (/^BUSY\b/i.test(rawStatus)) {
        status = "BUSY";
        const busyDetail = /^BUSY\s*\((.+)\)$/i.exec(rawStatus);
        if (busyDetail?.[1]) {
          runningTask = sanitizeDisplayText(busyDetail[1].trim(), 80);
        }
      }

      byEndpoint.set(endpoint, {
        sessionName,
        endpoint,
        status,
        runningTask,
        lastExecution: null,
      });
      lastEndpoint = endpoint;
      continue;
    }

    if (BENIGN_COLAB_LINE_RE.test(trimmed)) {
      continue;
    }

    unrecognizedCount += 1;
  }

  if (unrecognizedCount > 0 || (byEndpoint.size === 0 && !sawNoActive)) {
    return {
      ok: false,
      reason: "上游 colab status 输出格式发生变化，无法安全解析本机实例元数据。",
    };
  }

  return { ok: true, data: byEndpoint };
}

export function parseColabWhoamiOutput(stdout: string): ParseResult<ColabParsedWhoami> {
  const cleaned = stripAnsi(stdout).trim();
  if (!cleaned) {
    return {
      ok: false,
      reason: "colab whoami 返回空输出。",
    };
  }

  let authProvider = "";
  let rawEmail = "";
  let expiresIn: string | null = null;
  const scopes: string[] = [];
  let inScopes = false;

  for (const rawLine of splitNonEmptyLines(cleaned)) {
    const trimmed = rawLine.trim();
    if (BENIGN_COLAB_LINE_RE.test(trimmed)) {
      continue;
    }

    const providerMatch = /^Auth provider:\s*(.+)$/i.exec(trimmed);
    if (providerMatch?.[1]) {
      authProvider = sanitizeDisplayText(providerMatch[1].trim(), 32);
      inScopes = false;
      continue;
    }

    const emailMatch = /^Email:\s*(.+)$/i.exec(trimmed);
    if (emailMatch?.[1]) {
      rawEmail = emailMatch[1].trim();
      inScopes = false;
      continue;
    }

    const expiresMatch = /^Expires in:\s*(.+)$/i.exec(trimmed);
    if (expiresMatch?.[1]) {
      expiresIn = sanitizeDisplayText(expiresMatch[1].trim(), 32);
      inScopes = false;
      continue;
    }

    if (/^Scopes:\s*(?:<none>)?$/i.test(trimmed)) {
      inScopes = !trimmed.includes("<none>");
      continue;
    }

    if (inScopes && trimmed.startsWith("- ")) {
      scopes.push(trimmed.slice(2).trim());
    }
  }

  if (!authProvider && !rawEmail) {
    return {
      ok: false,
      reason: "colab whoami 输出缺少认证方式与身份字段。",
    };
  }

  const accountVerified =
    rawEmail.length > 0 && !rawEmail.startsWith("<") && rawEmail.includes("@");
  const maskedAccountAlias = maskEmailToSafeAlias(rawEmail, authProvider || "oauth2");
  const hasColaboratoryScope = scopes.some((s) =>
    s.toLowerCase().includes("colaboratory"),
  );
  const hasEmailScope = scopes.some(
    (s) => s.toLowerCase() === "email" || s.toLowerCase().includes("userinfo.email"),
  );

  return {
    ok: true,
    data: {
      authProvider: authProvider || "oauth2",
      maskedAccountAlias,
      accountVerified,
      expiresIn,
      hasColaboratoryScope,
      hasEmailScope,
    },
  };
}
