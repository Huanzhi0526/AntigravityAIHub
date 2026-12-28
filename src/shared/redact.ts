import crypto from "node:crypto";
import path from "node:path";

const WINDOWS_USER_PATH_RE = /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`]+(?:[\\/][^\s"'`]*?)*/g;
const POSIX_USER_PATH_RE = /\/(?:Users|home)\/[^/\s"'`]+(?:\/[^\s"'`]*?)*/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{16,}\b/g;
const GOOGLE_OAUTH_TOKEN_RE = /\bya29\.[0-9A-Za-z._-]{10,}\b/g;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g;
const GENERIC_SECRET_KEY_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|(?:Bearer|Basic|SAPISIDHASH)\s+[A-Za-z0-9._~+/=-]{8,})\b/gi;
const CREDENTIAL_ASSIGNMENT_RE =
  /\b(?:api_key|api-key|x-api-key|x-goog-api-key|access_token|refresh_token|session_token|auth_token|id_token|oauth_token|client_secret|challenge_token)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}["']?/gi;
const COOKIE_ASSIGNMENT_RE =
  /\b(?:cookie|set-cookie|sid|hsid|ssid|apisid|sapisid|sidcc|jsessionid|phpsessid|__secure-[a-z0-9_-]+|__host-[a-z0-9_-]+)\s*=\s*[^;\s"'`]+/gi;
const EXTRA_GOOGLE_COOKIE_RE =
  /\b(?:OSID|LSID|NID|1P_JAR|SAPISIDHASH|SESSIONID|SIDCC|JSESSIONID)\s*=\s*[^;\s"'`]+|\b(?:osid|lsid|nid|1p_jar|sapisidhash|sidcc|jsessionid)=[^;\s"'`]+/g;
const COOKIE_HEADER_RE = /\b(?:cookie|set-cookie|authorization)\s*:\s*[^\r\n]+/gi;

function scrubSensitiveCore(input: string): string {
  return input
    .replace(WINDOWS_USER_PATH_RE, "<redacted-user-path>")
    .replace(POSIX_USER_PATH_RE, "<redacted-user-path>")
    .replace(EMAIL_RE, "<redacted-email>")
    .replace(GOOGLE_API_KEY_RE, "<redacted-key>")
    .replace(GOOGLE_OAUTH_TOKEN_RE, "<redacted-token>")
    .replace(JWT_TOKEN_RE, "<redacted-token>")
    .replace(GENERIC_SECRET_KEY_RE, "<redacted-token>")
    .replace(CREDENTIAL_ASSIGNMENT_RE, "<redacted-secret>")
    .replace(COOKIE_HEADER_RE, "<redacted-cookie>")
    .replace(COOKIE_ASSIGNMENT_RE, "<redacted-cookie>")
    .replace(EXTRA_GOOGLE_COOKIE_RE, "<redacted-cookie>");
}

export function sanitizeDisplayText(input: string, maxLength = 240): string {
  const cleaned = scrubSensitiveCore(
    input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function sanitizeMultilineText(input: string, maxLength = 20000): string {
  const normalizedLines = input
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");

  const scrubbed = scrubSensitiveCore(normalizedLines).trim();
  if (scrubbed.length <= maxLength) {
    return scrubbed;
  }
  return `${scrubbed.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function sanitizeAccountAlias(rawAccount: string): string {
  const trimmed = rawAccount.trim();
  if (!trimmed) {
    return "未知";
  }

  // If the raw account contains an email address, deterministically map it to an email-free alias
  // so account-switch comparison stays reliable without ever storing or exposing raw emails.
  const emailMatch = trimmed.match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/);
  if (emailMatch) {
    const normalizedEmail = emailMatch[0].toLowerCase();
    const fingerprint = crypto
      .createHash("sha256")
      .update(`acct:${normalizedEmail}`)
      .digest("hex")
      .slice(0, 6);
    const strippedPrefix = sanitizeDisplayText(
      trimmed.replace(EMAIL_RE, "").replace(/[()<>[\]]/g, " "),
      32,
    );
    if (strippedPrefix && !strippedPrefix.includes("<redacted")) {
      return `${strippedPrefix}#${fingerprint}`;
    }
    return `已脱敏账号#${fingerprint}`;
  }

  const sanitized = sanitizeDisplayText(trimmed, 48);
  if (!sanitized || /^<redacted-[a-z-]+>$/.test(sanitized)) {
    const fingerprint = crypto
      .createHash("sha256")
      .update(`acct-raw:${trimmed}`)
      .digest("hex")
      .slice(0, 6);
    return `已脱敏账号#${fingerprint}`;
  }
  return sanitized;
}

export function deriveSafeWorkspaceName(workspacePath: string): string {
  const normalized = workspacePath.replace(/[\\/]+$/, "");
  const base = path.win32.basename(normalized) || path.posix.basename(normalized) || "workspace";
  const safe = sanitizeDisplayText(base, 64);
  return safe.length > 0 ? safe : "workspace";
}

export function detectSensitivePatterns(serialized: string): string[] {
  const findings: string[] = [];
  const checks: Array<[string, RegExp]> = [
    ["windows_user_path", WINDOWS_USER_PATH_RE],
    ["posix_user_path", POSIX_USER_PATH_RE],
    ["email_address", EMAIL_RE],
    ["google_api_key", GOOGLE_API_KEY_RE],
    ["google_oauth_token", GOOGLE_OAUTH_TOKEN_RE],
    ["jwt_token", JWT_TOKEN_RE],
    ["generic_token", GENERIC_SECRET_KEY_RE],
    ["credential_assignment", CREDENTIAL_ASSIGNMENT_RE],
    ["cookie_header", COOKIE_HEADER_RE],
    ["cookie_material", COOKIE_ASSIGNMENT_RE],
    ["google_cookie_material", EXTRA_GOOGLE_COOKIE_RE],
  ];

  for (const [label, regex] of checks) {
    regex.lastIndex = 0;
    if (regex.test(serialized)) {
      findings.push(label);
    }
    regex.lastIndex = 0;
  }

  return findings;
}
