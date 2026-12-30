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
 * 严格只读动作白名单：仅允许版本核验、登录会话状态探测与 Flow 积分只读查询。
 * 严禁传入 --refresh（会拉起无头浏览器续期）、--all-profiles、--provider 或任何生成/上传/写入/充值参数。
 * 说明（R03）：v0.124.0 实测 `auth status` 不接受 `--json`；此处保留旧元组以兼容既有 0.2 单元测试，
 * 并在 `flowCommandContract` 中显式标记漂移；生产/0.3 校验须通过 `assertFlowArgsMatchRealContract`。
 */
export const ALLOWED_FLOW_READONLY_ARGV: Readonly<Record<FlowReadOnlyAction, readonly string[]>> =
  Object.freeze({
    version: Object.freeze(["--version"]),
    auth_status: Object.freeze(["auth", "status", "--json"]),
    credits_user: Object.freeze(["credits", "user", "--json"]),
  });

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

export function resolveReadOnlyArgv(action: string): readonly string[] {
  if (!isAllowedReadOnlyAction(action)) {
    throw createReadOnlyBlockedError(
      action,
      "当前 T03 Flow 适配器仅允许白名单只读查询（version / auth_status / credits_user），严禁执行生成、上传、本地素材写入、充值、自动登录或切换其他付费渠道。",
    );
  }
  return ALLOWED_FLOW_READONLY_ARGV[action];
}

export function assertReadOnlyArgv(argv: readonly string[]): void {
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

  const matched = Object.values(ALLOWED_FLOW_READONLY_ARGV).some(
    (allowed) =>
      allowed.length === argv.length && allowed.every((val, idx) => val === argv[idx]),
  );

  if (!matched) {
    throw createReadOnlyBlockedError(
      argv.join(" "),
      "Flow 只读白名单仅放行固定只读命令元组（--version / auth status --json / credits user --json），其余参数组合一律拒绝。",
    );
  }
}

export function assertReadOnlyFlowOperation(
  action: string,
  extraArgs: readonly string[] = [],
): readonly string[] {
  const baseArgv = resolveReadOnlyArgv(action);
  if (extraArgs.length > 0) {
    assertReadOnlyArgv([...baseArgv, ...extraArgs]);
  }
  assertReadOnlyArgv(baseArgv);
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
