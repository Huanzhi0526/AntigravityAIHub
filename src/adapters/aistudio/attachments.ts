import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type AiStudioAttachmentManifestItem,
} from "../../shared/index.js";

const MAX_ATTACHMENTS_PER_DRAFT = 20;
const MAX_ATTACHMENT_SIZE_BYTES = 50 * 1024 * 1024; // 50 MiB local pre-check ceiling
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?:\/\/|[^\\/])/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const SENSITIVE_EXTENSIONS = new Set<string>([
  ".env",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".ppk",
  ".kdbx",
  ".crt",
  ".cer",
  ".der",
]);

const SENSITIVE_EXACT_FILENAMES = new Set<string>([
  ".env",
  ".npmrc",
  ".netrc",
  "_netrc",
  ".pypirc",
  ".git-credentials",
  ".pgpass",
  "id_rsa",
  "id_ed25519",
  "id_dsa",
  "id_ecdsa",
  "cookies",
  "login data",
  "web data",
  "local state",
  "application_default_credentials.json",
  "credentials.json",
  "secrets.json",
]);

const SENSITIVE_FILENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.env$/i,
  /cookie/i,
  /credential/i,
  /client_secret/i,
  /service[-_]?account.*\.json$/i,
  /(?:^|[._-])secret(?:s)?(?:[._-]|$)/i,
  /(?:^|[._-])token(?:s)?(?:[._-]|$)/i,
  /^id_(?:rsa|ed25519|dsa|ecdsa)(?:\.pub)?$/i,
];

const SENSITIVE_DIR_SEGMENTS = new Set<string>([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
]);

const EXTENSION_MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".xml": "application/xml",
  ".html": "text/html",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".py": "text/x-python",
  ".ts": "text/typescript",
  ".js": "text/javascript",
};

function detectSensitivePathReason(filePath: string): string | null {
  const segments = filePath.split(/[\\/]+/).filter(Boolean);
  const lowerSegments = segments.map((s) => s.toLowerCase());
  const baseName = segments[segments.length - 1] ?? "";
  const lowerBase = baseName.toLowerCase();
  const ext = path.extname(lowerBase);

  for (const seg of lowerSegments.slice(0, -1)) {
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) {
      return `路径位于敏感目录（${seg}）`;
    }
  }

  // Block Antigravity / Gemini user config directory files
  for (let i = 0; i < lowerSegments.length - 1; i += 1) {
    if (lowerSegments[i] === ".gemini" && lowerSegments[i + 1] === "config") {
      return "路径位于宿主配置目录（.gemini/config）";
    }
  }

  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return `文件扩展名属于敏感凭据/密钥类型（${ext}）`;
  }
  if (SENSITIVE_EXACT_FILENAMES.has(lowerBase)) {
    return `文件名命中敏感凭据黑名单（${sanitizeDisplayText(baseName, 48)}）`;
  }
  for (const pattern of SENSITIVE_FILENAME_PATTERNS) {
    if (pattern.test(lowerBase)) {
      return `文件名命中敏感凭据/Cookie 规则（${sanitizeDisplayText(baseName, 48)}）`;
    }
  }

  return null;
}

function inferMimeType(extension: string): string {
  return EXTENSION_MIME_MAP[extension.toLowerCase()] ?? "application/octet-stream";
}

function computeFileSha256(realPath: string): string {
  const hash = crypto.createHash("sha256");
  const buffer = fs.readFileSync(realPath);
  hash.update(buffer);
  return hash.digest("hex");
}

export function inspectLocalAttachment(rawPath: string): AiStudioAttachmentManifestItem {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "附件路径为空或超出允许长度。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供有效的本地绝对文件路径。",
    });
  }

  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "附件路径包含非法控制字符，已拒绝。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请检查文件路径格式后重新添加。",
    });
  }

  // Reject URLs (http://, https://, file://, data:, etc.) while allowing Windows drive letters (C:\...)
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!isWinAbs && URL_SCHEME_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "拟外发附件仅接受本地文件路径，拒绝 URL 或远程链接。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请将素材保存到本地允许目录后再以本地绝对路径加入草稿清单。",
    });
  }

  const rawSegments = trimmed.split(/[\\/]+/);
  if (rawSegments.includes("..")) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "拒绝包含上级目录穿越（..）的附件路径。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用规范化的绝对本地文件路径。",
    });
  }

  const isPosixAbs = trimmed.startsWith("/");
  if (!isWinAbs && !isPosixAbs) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "拟外发附件必须使用本地绝对文件路径。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请传入完整的本地文件绝对路径。",
    });
  }

  // Check raw path BEFORE resolving symlinks
  const rawSensitiveReason = detectSensitivePathReason(trimmed);
  if (rawSensitiveReason) {
    throw new HubError({
      code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      message: `已拦截敏感文件：${rawSensitiveReason}。严禁将凭据、密钥、Cookie 或环境配置文件加入拟外发清单。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除该敏感文件，仅选择需要分析的普通素材文件。",
    });
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(trimmed);
  } catch {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `未找到指定的本地附件文件（${sanitizeDisplayText(path.basename(trimmed), 64)}）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请核对本地文件是否存在且当前用户具备只读权限。",
    });
  }

  // Check resolved realPath AFTER following symlinks / junctions
  const realSensitiveReason = detectSensitivePathReason(realPath);
  if (realSensitiveReason) {
    throw new HubError({
      code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      message: `已拦截敏感目标文件（含符号链接指向核验）：${realSensitiveReason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请移除指向密钥、Cookie 或敏感配置的链接文件。",
    });
  }

  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "拟外发附件路径必须指向普通文件，不接受目录或特殊设备文件。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择具体的本地素材文件。",
    });
  }

  if (stat.size > MAX_ATTACHMENT_SIZE_BYTES) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `附件体积超过本地预检上限（50 MiB）：${sanitizeDisplayText(path.basename(realPath), 64)}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请压缩素材或拆分文件后再加入草稿清单。",
    });
  }

  const fileName = sanitizeDisplayText(path.basename(realPath), 120) || "attachment";
  const extension = path.extname(fileName).toLowerCase() || "(无扩展名)";
  const mimeType = inferMimeType(extension);
  const sha256 = computeFileSha256(realPath);
  const canonicalReal = process.platform === "win32" ? realPath.toLowerCase() : realPath;
  const pathFingerprint = crypto
    .createHash("sha256")
    .update(`attachment:${canonicalReal}`)
    .digest("hex");
  const attachmentId = `att_${crypto
    .createHash("sha256")
    .update(`${pathFingerprint}:${sha256}`)
    .digest("hex")
    .slice(0, 12)}`;

  return {
    attachmentId,
    fileName,
    extension,
    mimeType,
    sizeBytes: stat.size,
    sha256,
    pathFingerprint,
    displayLocation: `<已核实本地文件>/${fileName}`,
    uploadState: "local_only_not_uploaded",
    verifiedAt: new Date().toISOString(),
  };
}

export function inspectLocalAttachments(rawPaths: readonly string[]): AiStudioAttachmentManifestItem[] {
  if (rawPaths.length > MAX_ATTACHMENTS_PER_DRAFT) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `单份草稿最多允许预检 ${MAX_ATTACHMENTS_PER_DRAFT} 个本地附件。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请精简本次拟发送的附件列表。",
    });
  }

  const dedupedByFingerprint = new Map<string, AiStudioAttachmentManifestItem>();
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const item = inspectLocalAttachment(trimmed);
    dedupedByFingerprint.set(item.pathFingerprint, item);
  }
  return Array.from(dedupedByFingerprint.values());
}
