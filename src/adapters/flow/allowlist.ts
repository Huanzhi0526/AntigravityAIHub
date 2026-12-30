import { HUB_ERROR_CODES, HubError, sanitizeDisplayText } from "../../shared/index.js";
import {
  assertContractInspectionArgv,
  assertFlowArgsMatchRealContract,
} from "./command-contract.js";
import type { FlowReadOnlyAction } from "./types.js";

export { assertContractInspectionArgv, assertFlowArgsMatchRealContract };

/**
 * 契约检查专用的只读帮助命令集合（零登录、零续期、零查询账号、零生成）。
 */
export const ALLOWED_FLOW_CONTRACT_INSPECTION_ARGV: readonly (readonly string[])[] = Object.freeze([
  Object.freeze(["--version"]),
  Object.freeze(["--help", "--json"]),
  Object.freeze(["--help"]),
]);

/**
 * 严格只读动作白名单（gflow-cli v0.124.0 真实契约默认）：
 * - `auth status` 不接受 `--json`（输出为纯文本，见 R03 #51 实测）。
 * - `credits user --json` 返回总积分。
 * 严禁传入 --refresh（会拉起无头浏览器续期）、--all-profiles、--provider 或任何生成/上传/写入/充值参数。
 */
export const ALLOWED_FLOW_READONLY_ARGV_0_124_0: Readonly<
  Record<FlowReadOnlyAction, readonly string[]>
> = Object.freeze({
  version: Object.freeze(["--version"]),
  auth_status: Object.freeze(["auth", "status"]),
  credits_user: Object.freeze(["credits", "user", "--json"]),
});

/**
 * 历史 0.2 兼容元组：仅在显式开启 `AI_HUB_FLOW_LEGACY_COMPAT_MODE=legacy_0_2` 时使用。
 */
export const ALLOWED_FLOW_READONLY_ARGV: Readonly<Record<FlowReadOnlyAction, readonly string[]>> =
  Object.freeze({
    version: Object.freeze(["--version"]),
    auth_status: Object.freeze(["auth", "status", "--json"]),
    credits_user: Object.freeze(["credits", "user", "--json"]),
  });

function getReadOnlyTable(
  contractMode: "gflow_0_124_0" | "legacy_0_2" = "gflow_0_124_0",
): Readonly<Record<FlowReadOnlyAction, readonly string[]>> {
  return contractMode === "legacy_0_2"
    ? ALLOWED_FLOW_READONLY_ARGV
    : ALLOWED_FLOW_READONLY_ARGV_0_124_0;
}

const ALLOWED_ACTIONS = new Set<string>(Object.keys(ALLOWED_FLOW_READONLY_ARGV));

const FORBIDDEN_TOKEN_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  {
    label: "图片或视频生成",
    pattern: /^(?:gen|generate|image|images|video|videos|veo|imagen|nano|render|create|batch|run)$/i,
  },
  {
    label: "文件上传或本地素材写入",
    pattern: /^(?:upload|download|write|save|export|import|media|asset|assets|-o|--output|-i|--input|--file|--image|--video|--prompt)$/i,
  },
  {
    label: "充值或计费变更",
    pattern: /^(?:topup|top-up|recharge|billing|buy|purchase|subscribe|pay|checkout)$/i,
  },
  {
    label: "切换替代付费渠道或外部提供方",
    pattern: /^(?:--provider|provider|gemini|gemini-api|openai|elevenlabs|paid-api|api-key|--api-key)$/i,
  },
  {
    label: "交互式/无头浏览器登录或自动续期",
    pattern: /^(?:login|logout|renew|--refresh|--headless|--browser|--profile-dir|mcp|--no-spend)$/i,
  },
  {
    label: "危险 Shell 元字符或远端 URL",
    pattern: /(?:[;&|`$<>]|\r|\n|^https?:\/\/)/i,
  },
];

export function isAllowedReadOnlyAction(action: string): action is FlowReadOnlyAction {
  return ALLOWED_ACTIONS.has(action);
}

export function resolveReadOnlyArgv(
  action: string,
  contractMode: "gflow_0_124_0" | "legacy_0_2" = "gflow_0_124_0",
): readonly string[] {
  if (!isAllowedReadOnlyAction(action)) {
    throw createReadOnlyBlockedError(
      action,
      "当前 Flow 适配器仅允许白名单只读查询（version / auth_status / credits_user），严禁执行生成、上传、本地素材写入、充值、自动登录或切换其他付费渠道。",
    );
  }
  return getReadOnlyTable(contractMode)[action];
}

export function assertReadOnlyArgv(
  argv: readonly string[],
  contractMode: "gflow_0_124_0" | "legacy_0_2" = "gflow_0_124_0",
): void {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw createReadOnlyBlockedError("<empty>", "Flow CLI 参数为空，已拒绝执行。");
  }

  for (const token of argv) {
    for (const rule of FORBIDDEN_TOKEN_PATTERNS) {
      if (rule.pattern.test(token)) {
        throw createReadOnlyBlockedError(
          token,
          `Flow 只读白名单拦截了受禁参数类别（${rule.label}），未触发任何外部执行或消费。`,
        );
      }
    }
  }

  const table = getReadOnlyTable(contractMode);
  const matched = Object.values(table).some(
    (allowed) =>
      allowed.length === argv.length && allowed.every((val, idx) => val === argv[idx]),
  );

  if (!matched) {
    const allowedText =
      contractMode === "legacy_0_2"
        ? "--version / auth status --json / credits user --json"
        : "--version / auth status / credits user --json";
    throw createReadOnlyBlockedError(
      argv.join(" "),
      `Flow 只读白名单仅放行固定只读命令元组（${allowedText}），其余参数组合一律拒绝。`,
    );
  }
}

export function assertReadOnlyFlowOperation(
  action: string,
  extraArgs: readonly string[] = [],
  contractMode: "gflow_0_124_0" | "legacy_0_2" = "gflow_0_124_0",
): readonly string[] {
  const baseArgv = resolveReadOnlyArgv(action, contractMode);
  if (extraArgs.length > 0) {
    assertReadOnlyArgv([...baseArgv, ...extraArgs], contractMode);
  }
  assertReadOnlyArgv(baseArgv, contractMode);
  return baseArgv;
}

function createReadOnlyBlockedError(attempted: string, message: string): HubError {
  const safeAttempt = sanitizeDisplayText(attempted, 80);
  return new HubError({
    code: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
    message: `${message}（被拦截操作：${safeAttempt || "unknown"}）`,
    retryable: false,
    possibleCharge: false,
    nextAction: "当前仅允许 Flow 只读连接与积分池核对；请勿调用生成、上传、写入、充值或外部付费渠道。",
  });
}
