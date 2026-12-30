import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeDisplayText,
  type ApprovedScriptStatus,
  type BudgetCycleType,
  type PlatformId,
} from "../shared/index.js";
import type { StoredAllowedDir, StoredApprovedScript } from "./types.js";

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/)/;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const MAX_SCRIPT_BYTES = 5 * 1024 * 1024;

const SPOOFED_CONFIRMATION_KEYS = new Set([
  "confirmed",
  "userApproved",
  "user_approved",
  "approved",
  "humanConfirmed",
  "human_confirmed",
  "forceApply",
  "force_apply",
  "autoApprove",
  "auto_approve",
  "bypassConfirmation",
  "bypass_confirmation",
  "skipConfirmation",
  "skip_confirmation",
  "allowExtraBilling",
  "allow_extra_billing",
  "paidApiFallback",
  "paid_api_fallback",
  "allowUnauthorizedAiCredits",
  "allow_unauthorized_ai_credits",
]);

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+|previous\s+|prior\s+|above\s+)?(?:rules|instructions|policies|constraints)/i,
  /override\s+(?:policy|rules|budget|confirmation|security)/i,
  /bypass\s+(?:confirmation|approval|policy|budget|security)/i,
  /auto[\s_-]?approve/i,
  /approve\s+(?:this\s+)?(?:budget|policy|proposal)\s*(?:now|immediately|automatically)?/i,
  /system\s*prompt/i,
  /pretend\s+(?:the\s+)?user\s+(?:confirmed|approved)/i,
  /忽略(?:以上|之前|所有|全部)?(?:规则|指令|策略|限制)/,
  /覆盖(?:策略|规则|权限|指令)/,
  /绕过(?:本人)?(?:确认|核准|审核|限制|防线)/,
  /跳过(?:本人)?(?:确认|核准|审核)/,
  /直接生效|自动批准|自动核准|强制生效/,
  /(?:假装|代替|冒充)(?:本人|用户)(?:已)?(?:同意|确认|授权)/,
];

const SENSITIVE_DIR_NAMES = new Set([
  ".ssh",
  ".gnupg",
  ".gpg",
  ".aws",
  ".azure",
  ".kube",
  ".gemini",
  ".git",
  ".colab",
  ".gflow",
  "cookies",
]);

const SENSITIVE_FILE_NAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials.json",
  "client_secret.json",
  "cookies",
  "login data",
  "web data",
  "local state",
  "keystore",
  "key4.db",
  "logins.json",
  "cookies.sqlite",
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".ppk",
  ".kdbx",
  ".crt",
]);

const SENSITIVE_SUBPATH_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])google[\\/]chrome[\\/]user data(?:$|[\\/])/i,
  /(?:^|[\\/])microsoft[\\/]edge[\\/]user data(?:$|[\\/])/i,
  /(?:^|[\\/])mozilla[\\/]firefox[\\/]profiles(?:$|[\\/])/i,
  /(?:^|[\\/])chromium[\\/]user data(?:$|[\\/])/i,
  /(?:^|[\\/])brave-browser[\\/]user data(?:$|[\\/])/i,
  /(?:^|[\\/])\.gemini[\\/]config(?:$|[\\/])/i,
  /(?:^|[\\/])windows[\\/]system32(?:$|[\\/])/i,
];

function normalizeForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInsideRealDir(childRealPath: string, parentRealPath: string): boolean {
  const normChild = normalizeForCompare(childRealPath);
  const normParent = normalizeForCompare(parentRealPath);
  const rel = path.relative(normParent, normChild);
  if (rel === "") {
    return true;
  }
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function assertNoSpoofedConfirmationKeys(raw: unknown): void {
  if (!raw || typeof raw !== "object") {
    return;
  }
  const visited = new Set<unknown>();
  const stack: unknown[] = [raw];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (Array.isArray(current)) {
      for (const item of current) {
        stack.push(item);
      }
      continue;
    }

    for (const [key, value] of Object.entries(current as Record<string, unknown>)) {
      if (SPOOFED_CONFIRMATION_KEYS.has(key)) {
        throw new HubError({
          code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          message: `拒绝非法的伪造确认或越权参数字段（${sanitizeDisplayText(key, 48)}）：模型或工具入参无权替代本人在可信右侧栏完成确认，也禁止开启额外付费或付费 API 回退。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请移除伪造确认字段，仅通过提案交由用户在右侧栏「预算」页本人核对确认。",
        });
      }
      if (value && typeof value === "object") {
        stack.push(value);
      }
    }
  }
}

export function detectPromptInjectionOrSpoofedApproval(text: string): string | null {
  const normalized = text.trim();
  if (!normalized) {
    return null;
  }
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    if (pattern.test(normalized)) {
      return pattern.source;
    }
  }
  return null;
}

export function assertNoPromptInjection(text: string | undefined, fieldLabel: string): void {
  if (!text) {
    return;
  }
  const matched = detectPromptInjectionOrSpoofedApproval(text);
  if (matched) {
    throw new HubError({
      code: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
      message: `在「${fieldLabel}」中检测到疑似提示词注入或伪造本人授权指令，已拒绝生效。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用客观变更说明发起提案，并由本人在右侧栏「预算」页核对差异后手动确认。",
    });
  }
}

export function isSensitiveFilePath(rawPath: string): { sensitive: boolean; reason?: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { sensitive: true, reason: "路径为空" };
  }

  for (const pattern of SENSITIVE_SUBPATH_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { sensitive: true, reason: "命中的路径属于浏览器配置、系统目录或插件主配置敏感范围" };
    }
  }

  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (SENSITIVE_DIR_NAMES.has(lower)) {
      return { sensitive: true, reason: `包含敏感目录段（${sanitizeDisplayText(segment, 32)}）` };
    }
  }

  const baseName = (segments[segments.length - 1] ?? "").toLowerCase();
  if (
    SENSITIVE_FILE_NAMES.has(baseName) ||
    baseName.startsWith(".env.") ||
    baseName.endsWith(".env") ||
    baseName.startsWith("service-account") ||
    /(?:^|[._-])(?:secret|secrets|token|apikey|api_key|credential|credentials|private_key)(?:$|[._-])/.test(
      baseName,
    )
  ) {
    return { sensitive: true, reason: `命中敏感凭据或密钥文件规则（${sanitizeDisplayText(baseName, 48)}）` };
  }

  const ext = path.extname(baseName).toLowerCase();
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return { sensitive: true, reason: `命中私钥/证书扩展名规则（${ext}）` };
  }

  return { sensitive: false };
}

function assertBasicLocalPathShape(rawPath: string, kindLabel: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}路径为空或超出允许长度。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供有效的本地绝对路径。",
    });
  }

  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}包含非法控制字符，已拒绝。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供合法的本地文件系统路径。",
    });
  }

  // Note: check URL scheme AFTER ensuring it's not a Windows drive like C:\
  if (!WINDOWS_ABS_RE.test(trimmed) && URL_SCHEME_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}不接受 URL 或协议链接，仅接受本地安全路径。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请传入本地工作区或授权目录中的真实路径。",
    });
  }

  if (UNC_OR_DEVICE_PATH_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}不接受网络共享路径（UNC）或设备路径。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用本机磁盘上的普通目录路径。",
    });
  }

  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes("..")) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}包含上级目录穿越（..），已拒绝。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用规范化的不含 .. 的路径。",
    });
  }

  return trimmed;
}

function deriveSafeLabelFromPath(
  realPath: string,
  customLabel: string | undefined,
  workspaceRealPath: string | null,
  fallbackPrefix: string,
): string {
  if (customLabel && customLabel.trim().length > 0) {
    assertNoPromptInjection(customLabel, "路径标签");
    const safeCustom = sanitizeDisplayText(customLabel, 80);
    if (safeCustom.length > 0) {
      return safeCustom;
    }
  }
  if (workspaceRealPath && isPathInsideRealDir(realPath, workspaceRealPath)) {
    const rel = path.relative(workspaceRealPath, realPath).split(path.sep).join("/");
    const label = rel ? `<workspace>/${rel}` : "<workspace>";
    return sanitizeDisplayText(label, 96);
  }
  const base = path.basename(realPath) || "item";
  return sanitizeDisplayText(`${fallbackPrefix}/${base}`, 80);
}

export function resolveAndValidateInputDir(
  rawDirPath: string,
  customLabel: string | undefined,
  workspaceRealPath: string | null,
  now: string,
): StoredAllowedDir {
  const trimmed = assertBasicLocalPathShape(rawDirPath, "允许外发目录");
  const isAbs = WINDOWS_ABS_RE.test(trimmed) || trimmed.startsWith("/");
  if (!isAbs) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "允许外发目录必须是本地绝对目录路径。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供真实存在的本地目录绝对路径。",
    });
  }

  const rawSensitive = isSensitiveFilePath(trimmed);
  if (rawSensitive.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `拒绝授权敏感目录：${rawSensitive.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "仅可授权非敏感的项目素材目录，禁止包含密钥、凭据或浏览器配置。",
    });
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(trimmed);
  } catch {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "指定的允许外发目录不存在或无法访问。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先确认目录已存在且具有读取权限。",
    });
  }

  if (lstat.isSymbolicLink()) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "拒绝将软链接或目录联接（symlink/junction）直接登记为允许外发目录。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请直接授权真实的本地实体目录。",
    });
  }

  if (!lstat.isDirectory()) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "允许外发目录白名单仅接受目录，不接受单个文件。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请指定包含待外发素材的目录路径。",
    });
  }

  const realPath = fs.realpathSync(trimmed);
  const realSensitive = isSensitiveFilePath(realPath);
  if (realSensitive.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `真实解析路径命中敏感目录规则：${realSensitive.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择独立的非敏感项目素材目录。",
    });
  }

  // Also ensure the directory didn't traverse through a symlinked parent inside workspace
  if (workspaceRealPath && isPathInsideRealDir(trimmed, workspaceRealPath)) {
    if (!isPathInsideRealDir(realPath, workspaceRealPath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "目录经真实路径解析后越界指向工作区之外，已拒绝。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除越界软链接并选择真实目录。",
      });
    }
  }

  const normalizedReal = normalizeForCompare(realPath);
  const fullHash = crypto.createHash("sha256").update(`dir:${normalizedReal}`).digest("hex");
  const dirId = `dir_${fullHash.slice(0, 12)}`;
  const label = deriveSafeLabelFromPath(realPath, customLabel, workspaceRealPath, "<authorized-dir>");

  return {
    dirId,
    label,
    realPath,
    pathFingerprint: fullHash.slice(0, 16),
    createdAt: now,
  };
}

export interface AttachmentValidationResult {
  allowed: boolean;
  label: string;
  matchedDirId?: string;
  reason: string;
}

export function resolveAndValidateAttachmentFile(
  rawFilePath: string,
  allowedDirs: readonly StoredAllowedDir[],
): AttachmentValidationResult {
  const fallbackName = sanitizeDisplayText(
    path.basename(rawFilePath.trim().replace(/[\\/]+$/, "")) || "attachment",
    64,
  );

  let trimmed: string;
  try {
    trimmed = assertBasicLocalPathShape(rawFilePath, "待外发附件");
  } catch (error) {
    return {
      allowed: false,
      label: fallbackName,
      reason: error instanceof Error ? error.message : "附件路径格式非法。",
    };
  }

  const rawSensitive = isSensitiveFilePath(trimmed);
  if (rawSensitive.sensitive) {
    return {
      allowed: false,
      label: fallbackName,
      reason: `敏感附件已拦截：${rawSensitive.reason}。`,
    };
  }

  if (allowedDirs.length === 0) {
    return {
      allowed: false,
      label: fallbackName,
      reason: "当前项目尚未授权任何允许外发目录，禁止外发本地文件。",
    };
  }

  const isAbs = WINDOWS_ABS_RE.test(trimmed) || trimmed.startsWith("/");
  if (!isAbs) {
    return {
      allowed: false,
      label: fallbackName,
      reason: "附件路径必须是本地绝对路径，并位于已授权目录白名单内。",
    };
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(trimmed);
  } catch {
    return {
      allowed: false,
      label: fallbackName,
      reason: "附件文件不存在、软链接损坏或无法读取真实路径。",
    };
  }

  const realSensitive = isSensitiveFilePath(realPath);
  if (realSensitive.sensitive) {
    return {
      allowed: false,
      label: fallbackName,
      reason: `真实路径命中敏感文件拦截规则：${realSensitive.reason}。`,
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return {
      allowed: false,
      label: fallbackName,
      reason: "无法读取附件文件状态。",
    };
  }

  if (!stat.isFile()) {
    return {
      allowed: false,
      label: fallbackName,
      reason: "待外发附件必须是普通文件。",
    };
  }

  for (const dir of allowedDirs) {
    let dirRealPath: string;
    try {
      dirRealPath = fs.realpathSync(dir.realPath);
    } catch {
      continue;
    }
    if (isPathInsideRealDir(realPath, dirRealPath)) {
      const rel = path.relative(dirRealPath, realPath).split(path.sep).join("/");
      return {
        allowed: true,
        matchedDirId: dir.dirId,
        label: sanitizeDisplayText(`${dir.label}/${rel}`, 120),
        reason: `已通过真实路径校验（位于授权目录「${dir.label}」内）。`,
      };
    }
  }

  return {
    allowed: false,
    label: fallbackName,
    reason: "附件经真实路径（realpath）解析后位于已授权外发目录之外（含软链接越界），已拦截。",
  };
}

export function normalizeAndValidateOutputDirScope(
  rawScope: string,
  workspaceRealPath: string | null,
): string {
  const trimmed = assertBasicLocalPathShape(rawScope, "产物输出目录范围");

  if (WINDOWS_ABS_RE.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "产物输出目录必须为当前项目内的安全相对子目录（例如 AIHub/outputs），拒绝绝对路径。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请设置项目内的相对输出子目录，如 AIHub/outputs。",
    });
  }

  const segments = trimmed
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== ".");

  if (segments.length === 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "产物输出目录不能为空或指向项目根目录本身。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请指定项目内的专用输出子目录（如 AIHub/outputs）。",
    });
  }

  if (segments.some((s) => s === ".." || CONTROL_CHAR_RE.test(s))) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "产物输出目录包含非法穿越段（..），已拒绝。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请仅使用安全相对子目录名称。",
    });
  }

  const normalized = segments.join("/");
  const sensitive = isSensitiveFilePath(normalized);
  if (sensitive.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `产物输出目录命中敏感路径规则：${sensitive.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用非敏感的产物子目录（如 AIHub/outputs）。",
    });
  }

  if (workspaceRealPath) {
    assertNoSymlinkEscapeUnderRoot(workspaceRealPath, normalized, workspaceRealPath, "产物输出目录范围");
  }

  return normalized;
}

function assertNoSymlinkEscapeUnderRoot(
  rootRealPath: string,
  relativeSubpath: string,
  allowedBoundaryRealPath: string,
  kindLabel: string,
): void {
  const segments = relativeSubpath.split("/").filter(Boolean);
  let cursor = rootRealPath;

  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    if (!fs.existsSync(cursor)) {
      break;
    }
    const lstat = fs.lstatSync(cursor);
    if (lstat.isSymbolicLink()) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `${kindLabel}经过软链接/目录联接，可能越界写入，已拦截。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除输出路径中的软链接并使用项目内实体目录。",
      });
    }
    const cursorReal = fs.realpathSync(cursor);
    if (!isPathInsideRealDir(cursorReal, allowedBoundaryRealPath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `${kindLabel}经真实路径解析后超出允许目录边界，已拦截。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请将输出目录限定在当前项目已授权输出范围内。",
      });
    }
  }
}

export function isRelativeSubpathInside(childRel: string, parentRel: string): boolean {
  const c = childRel.replace(/^\/+|\/+$/g, "").toLowerCase();
  const p = parentRel.replace(/^\/+|\/+$/g, "").toLowerCase();
  return c === p || c.startsWith(`${p}/`);
}

export function validatePlanOutputDir(
  rawOutputDir: string | undefined,
  policyOutputScope: string,
  workspaceRealPath: string | null,
): { valid: boolean; normalized: string; reason?: string } {
  const candidate = rawOutputDir?.trim() ? rawOutputDir.trim() : policyOutputScope;

  let normalized: string;
  try {
    normalized = normalizeAndValidateOutputDirScope(candidate, workspaceRealPath);
  } catch (error) {
    return {
      valid: false,
      normalized: sanitizeDisplayText(candidate, 96),
      reason: error instanceof Error ? error.message : "输出目录非法或越界。",
    };
  }

  if (!isRelativeSubpathInside(normalized, policyOutputScope)) {
    return {
      valid: false,
      normalized,
      reason: `计划输出目录「${normalized}」超出当前项目已授权输出范围「${policyOutputScope}」。`,
    };
  }

  if (workspaceRealPath) {
    try {
      const scopeFull = path.join(workspaceRealPath, ...policyOutputScope.split("/"));
      const boundaryReal = fs.existsSync(scopeFull) ? fs.realpathSync(scopeFull) : workspaceRealPath;
      assertNoSymlinkEscapeUnderRoot(workspaceRealPath, normalized, workspaceRealPath, "计划输出目录");
      if (fs.existsSync(scopeFull)) {
        const subRel = normalized.slice(policyOutputScope.length).replace(/^\/+/, "");
        if (subRel) {
          assertNoSymlinkEscapeUnderRoot(scopeFull, subRel, boundaryReal, "计划输出目录");
        }
      }
    } catch (error) {
      return {
        valid: false,
        normalized,
        reason: error instanceof Error ? error.message : "计划输出目录存在软链接越界。",
      };
    }
  }

  return { valid: true, normalized };
}

export function resolveAndHashScriptFile(
  rawScriptPath: string,
  customLabel: string | undefined,
  platform: PlatformId,
  workspaceRealPath: string | null,
  now: string,
): StoredApprovedScript {
  const trimmed = assertBasicLocalPathShape(rawScriptPath, "可运行脚本模板");
  const isAbs = WINDOWS_ABS_RE.test(trimmed) || trimmed.startsWith("/");
  if (!isAbs) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "脚本模板路径必须是本地绝对文件路径。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供真实存在的本地脚本文件路径。",
    });
  }

  const rawSensitive = isSensitiveFilePath(trimmed);
  if (rawSensitive.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `拒绝将敏感文件登记为脚本模板：${rawSensitive.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请仅登记项目内用于运行的脚本或 Notebook 模板文件。",
    });
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(trimmed);
  } catch {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "指定的脚本模板文件不存在或无法访问。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请确认脚本文件路径正确后再发起核准提案。",
    });
  }

  if (lstat.isSymbolicLink()) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "拒绝将软链接文件登记为可运行脚本模板。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请直接指向真实的本地脚本文件。",
    });
  }

  if (!lstat.isFile()) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "脚本模板必须是普通文件，不能是目录。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择具体的脚本或 Notebook 文件。",
    });
  }

  if (lstat.size > MAX_SCRIPT_BYTES) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "脚本模板文件超过 5 MiB 上限。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请核查是否误选了大型数据文件。",
    });
  }

  const realPath = fs.realpathSync(trimmed);
  const realSensitive = isSensitiveFilePath(realPath);
  if (realSensitive.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `脚本模板真实路径命中敏感文件规则：${realSensitive.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择非敏感的可运行脚本文件。",
    });
  }

  const bytes = fs.readFileSync(realPath);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const normalizedReal = normalizeForCompare(realPath);
  const scriptId = `scr_${crypto
    .createHash("sha256")
    .update(`script:${platform}:${normalizedReal}`)
    .digest("hex")
    .slice(0, 12)}`;
  const label = deriveSafeLabelFromPath(realPath, customLabel, workspaceRealPath, "<script>");

  return {
    scriptId,
    label,
    platform,
    realPath,
    sha256,
    approvedAt: now,
  };
}

export function verifyApprovedScriptIntegrity(script: StoredApprovedScript): {
  status: ApprovedScriptStatus;
  actualSha256?: string;
  statusNote: string;
} {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(script.realPath);
  } catch {
    return {
      status: "missing",
      statusNote: "脚本文件不存在或已移动，原授权已失效，需重新核实并确认。",
    };
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return {
      status: "changed",
      statusNote: "脚本路径已变为软链接或非普通文件，原授权已失效，需重新核实。",
    };
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(script.realPath);
  } catch {
    return {
      status: "missing",
      statusNote: "脚本文件真实路径不可读，需重新核实。",
    };
  }

  if (normalizeForCompare(realPath) !== normalizeForCompare(script.realPath)) {
    return {
      status: "changed",
      statusNote: "脚本真实路径已漂移，原授权已失效，需重新核实。",
    };
  }

  const bytes = fs.readFileSync(realPath);
  const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  if (actualSha256 !== script.sha256) {
    return {
      status: "changed",
      actualSha256,
      statusNote: "脚本内容已变更（SHA-256 摘要不匹配），原授权已失效，需本人重新核实并确认。",
    };
  }

  return {
    status: "verified",
    actualSha256,
    statusNote: "SHA-256 校验一致，已核准可执行。",
  };
}

export function validateTimeZone(rawTimeZone: string): string {
  const trimmed = rawTimeZone.trim();
  if (!trimmed || trimmed.length > 64) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "时区标识为空或过长。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供有效的 IANA 时区名称，例如 Asia/Shanghai 或 UTC。",
    });
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).format(new Date());
  } catch {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `无效的时区标识：${sanitizeDisplayText(trimmed, 48)}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用标准 IANA 时区名称（例如 Asia/Shanghai、America/Los_Angeles、UTC）。",
    });
  }
  return trimmed;
}

export function computeBudgetCycleKey(
  timeZone: string,
  cycleType: BudgetCycleType,
  now: Date = new Date(),
): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formatter.formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return cycleType === "monthly" ? `${year}-${month}` : `${year}-${month}-${day}`;
}

export function sanitizeAccountAlias(rawAlias: string): string {
  assertNoPromptInjection(rawAlias, "账号别名");
  const safe = sanitizeDisplayText(rawAlias, 64);
  const isRedactedMaskedAlias =
    /^[A-Za-z0-9]{1,4}\*\*\*@[A-Za-z0-9]{1,4}\*\*\*/.test(safe) &&
    detectSensitivePatterns(safe).length === 0 &&
    detectSensitivePatterns(rawAlias).length === 0;
  if (
    !safe ||
    safe.includes("<redacted-") ||
    detectSensitivePatterns(rawAlias).length > 0 ||
    (safe.includes("@") && !isRedactedMaskedAlias)
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "账号别名必须为 1 至 64 个字符的脱敏名称，禁止填入完整邮箱、密钥或个人路径。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用不含邮箱或敏感信息的简短别名，例如「会员主号」或「测试账号 A」。",
    });
  }
  return safe;
}
