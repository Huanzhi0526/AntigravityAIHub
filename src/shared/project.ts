import crypto from "node:crypto";
import path from "node:path";
import { HUB_ERROR_CODES, HubError } from "./errors.js";
import { deriveSafeWorkspaceName, sanitizeDisplayText } from "./redact.js";

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

export {
  GLOBAL_TOOLBOX_ALIAS,
  GLOBAL_TOOLBOX_PROJECT_ID,
  isGlobalToolboxId,
} from "./types.js";

export interface ParsedWorkspaceInput {
  projectId: string;
  workspaceFingerprint: string;
  defaultAlias: string;
}

export function normalizeAndValidateWorkspacePath(rawWorkspacePath: string): ParsedWorkspaceInput {
  const trimmed = rawWorkspacePath.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "工作区路径为空或超出允许长度。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供有效的本地项目目录路径或已登记的 projectId。",
    });
  }

  if (CONTROL_CHAR_RE.test(trimmed) || URL_SCHEME_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "工作区路径仅接受本地目录路径，不接受 URL 或非法控制字符。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请确认传入的是当前本地工作区目录。",
    });
  }

  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes("..")) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "拒绝包含上级目录跳转（..）的工作区路径。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供规范化的项目目录绝对路径。",
    });
  }

  const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
  const isPosixAbs = trimmed.startsWith("/");
  if (!isWinAbs && !isPosixAbs) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "工作区路径必须是绝对本地目录路径。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供完整的本地工作区路径，或使用项目别名登记项目。",
    });
  }

  const canonical = isWinAbs
    ? path.win32.normalize(trimmed).replace(/[\\/]+$/, "").toLowerCase()
    : path.posix.normalize(trimmed).replace(/\/+$/, "");

  const workspaceFingerprint = crypto
    .createHash("sha256")
    .update(`workspace:${canonical}`)
    .digest("hex");

  return {
    projectId: `proj_${workspaceFingerprint.slice(0, 12)}`,
    workspaceFingerprint,
    defaultAlias: deriveSafeWorkspaceName(trimmed),
  };
}

export function sanitizeProjectAlias(rawAlias: string): string {
  const safe = sanitizeDisplayText(rawAlias, 64);
  if (!safe || safe.length < 1) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "项目别名不能为空。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请输入 1 至 64 个字符的项目别名。",
    });
  }
  return safe;
}

export function deriveAliasProjectId(alias: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(`alias:${alias.toLowerCase()}`)
    .digest("hex");
  return `proj_${hash.slice(0, 12)}`;
}

export function validateProjectId(rawProjectId: string): string {
  const trimmed = rawProjectId.trim();
  if (!/^proj_[a-f0-9]{12}$/.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "无效的项目标识格式。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请从已登记项目列表中选择有效的 projectId。",
    });
  }
  return trimmed;
}
