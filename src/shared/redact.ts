import path from "node:path";

const WINDOWS_USER_PATH_RE = /[A-Za-z]:\\Users\\[^\\/\s"'`]+(?:\\[^\s"'`]*?)*/g;
const POSIX_USER_PATH_RE = /\/(?:Users|home)\/[^/\s"'`]+(?:\/[^\s"'`]*?)*/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const GENERIC_SECRET_KEY_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/gi;
const COOKIE_ASSIGNMENT_RE = /\b(?:cookie|set-cookie|sid|hsid|ssid|apisid|sapisid|__secure-[a-z0-9_-]+)\s*=\s*[^;\s]+/gi;

export function sanitizeDisplayText(input: string, maxLength = 240): string {
  const cleaned = input
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(WINDOWS_USER_PATH_RE, "<redacted-user-path>")
    .replace(POSIX_USER_PATH_RE, "<redacted-user-path>")
    .replace(EMAIL_RE, "<redacted-email>")
    .replace(GOOGLE_API_KEY_RE, "<redacted-key>")
    .replace(GENERIC_SECRET_KEY_RE, "<redacted-token>")
    .replace(COOKIE_ASSIGNMENT_RE, "<redacted-cookie>")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function deriveSafeWorkspaceName(workspacePath: string): string {
  const normalized = workspacePath.replace(/[\\/]+$/, "");
  const base = path.win32.basename(normalized) || path.posix.basename(normalized) || "workspace";
  const safe = sanitizeDisplayText(base, 64);
  return safe.length > 0 ? safe : "workspace";
}

export function detectSensitivePatterns(serialized: string): string[] {
  const findings: string[] = [];
  if (WINDOWS_USER_PATH_RE.test(serialized)) {
    findings.push("windows_user_path");
  }
  WINDOWS_USER_PATH_RE.lastIndex = 0;

  if (POSIX_USER_PATH_RE.test(serialized)) {
    findings.push("posix_user_path");
  }
  POSIX_USER_PATH_RE.lastIndex = 0;

  if (EMAIL_RE.test(serialized)) {
    findings.push("email_address");
  }
  EMAIL_RE.lastIndex = 0;

  if (GOOGLE_API_KEY_RE.test(serialized)) {
    findings.push("google_api_key");
  }
  GOOGLE_API_KEY_RE.lastIndex = 0;

  if (GENERIC_SECRET_KEY_RE.test(serialized)) {
    findings.push("generic_token");
  }
  GENERIC_SECRET_KEY_RE.lastIndex = 0;

  if (COOKIE_ASSIGNMENT_RE.test(serialized)) {
    findings.push("cookie_material");
  }
  COOKIE_ASSIGNMENT_RE.lastIndex = 0;

  return findings;
}
