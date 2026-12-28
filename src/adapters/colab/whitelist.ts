import { HUB_ERROR_CODES, HubError } from "../../shared/index.js";

/**
 * Strict allowlist of read-only Colab CLI subcommands permitted in T02.
 */
export const ALLOWED_READONLY_COLAB_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "version",
  "usage",
  "sessions",
  "status",
  "whoami",
  "help",
]);

/**
 * Explicit denylist of mutating, interactive, credential-altering, or compute-allocating subcommands.
 * Checked alongside the allowlist so refusal diagnostics name the blocked action unambiguously.
 */
export const DENIED_MUTATING_COLAB_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "login",
  "logout",
  "run",
  "new",
  "start",
  "exec",
  "repl",
  "ssh",
  "upload",
  "download",
  "edit",
  "rm",
  "ls",
  "install",
  "auth",
  "drivemount",
  "stop",
  "restart-kernel",
  "pay",
  "update",
  "url",
  "log",
  "test-public-api",
]);

const ALLOWED_TRAILING_FLAGS: ReadonlySet<string> = new Set(["-h", "--help", "--json"]);
const ALLOWED_AUTH_VALUES: ReadonlySet<string> = new Set(["oauth2", "adc"]);
const SHELL_METACHAR_RE = /[;&|`$><\r\n\0]/;

function rejectReadOnlyViolation(reason: string): never {
  throw new HubError({
    code: HUB_ERROR_CODES.INVALID_INPUT,
    message: reason,
    retryable: false,
    possibleCharge: false,
    nextAction: "Colab 只读阶段仅允许执行只读查询命令（version/usage/sessions/status/whoami/--help），已拒绝非只读调用。",
  });
}

/**
 * Enforces a fail-closed read-only allowlist on Colab CLI argv before any subprocess invocation.
 * Guarantees 0 create / execute / login / logout / stop side effects in read-only mode.
 */
export function assertReadOnlyColabArgs(args: readonly string[]): readonly string[] {
  if (!Array.isArray(args) || args.length === 0) {
    rejectReadOnlyViolation("Colab CLI 参数为空：只读阶段必须显式传入白名单只读子命令。");
  }

  for (const rawArg of args) {
    if (typeof rawArg !== "string" || rawArg.trim().length === 0) {
      rejectReadOnlyViolation("Colab CLI 参数包含空字符串或非法类型，已拒绝执行。");
    }
    if (SHELL_METACHAR_RE.test(rawArg)) {
      rejectReadOnlyViolation("Colab CLI 参数包含受禁止的控制字符或 Shell 元字符，已拒绝执行。");
    }
  }

  let index = 0;

  // Optional leading read-only global auth selector: --auth=oauth2 | --auth=adc | --auth <val>
  const first = args[index]!;
  if (first.startsWith("--auth=")) {
    const val = first.slice("--auth=".length);
    if (!ALLOWED_AUTH_VALUES.has(val)) {
      rejectReadOnlyViolation(`Colab CLI --auth 取值不受支持（${val}），仅允许 oauth2 或 adc。`);
    }
    index += 1;
  } else if (first === "--auth") {
    const val = args[index + 1];
    if (!val || !ALLOWED_AUTH_VALUES.has(val)) {
      rejectReadOnlyViolation("Colab CLI --auth 缺少或包含非法认证方式，仅允许 oauth2 或 adc。");
    }
    index += 2;
  }

  if (index >= args.length) {
    rejectReadOnlyViolation("Colab CLI 缺少只读子命令，已拒绝执行。");
  }

  const commandToken = args[index]!;
  const normalizedCommand = commandToken.toLowerCase();

  // Bare top-level help probe: colab -h / colab --help
  if (commandToken === "-h" || commandToken === "--help") {
    if (index !== args.length - 1) {
      rejectReadOnlyViolation("Colab 帮助探测不允许附带额外参数。");
    }
    return [...args];
  }

  if (DENIED_MUTATING_COLAB_SUBCOMMANDS.has(normalizedCommand)) {
    rejectReadOnlyViolation(
      `已硬性拦截 Colab 非只读子命令「${commandToken}」：只读阶段禁止登录、登出、创建实例、执行代码、传输文件或停机操作。`,
    );
  }

  if (!ALLOWED_READONLY_COLAB_SUBCOMMANDS.has(normalizedCommand)) {
    rejectReadOnlyViolation(
      `Colab 子命令「${commandToken}」不在只读白名单内，已拒绝执行。`,
    );
  }

  const remaining = args.slice(index + 1);
  if (remaining.length === 0) {
    return [...args];
  }

  // `help <readonly-subcommand>` is allowed only for allowlisted subcommands
  if (normalizedCommand === "help") {
    if (remaining.length === 1 && ALLOWED_READONLY_COLAB_SUBCOMMANDS.has(remaining[0]!.toLowerCase())) {
      return [...args];
    }
    rejectReadOnlyViolation("Colab help 子命令仅允许查询只读白名单命令帮助。");
  }

  // Allow at most one read-only trailing flag (-h / --help / --json)
  if (remaining.length === 1 && ALLOWED_TRAILING_FLAGS.has(remaining[0]!)) {
    return [...args];
  }

  rejectReadOnlyViolation(
    `Colab 只读子命令「${commandToken}」包含不在白名单内的附加参数，已拒绝执行。`,
  );
}

export function isReadOnlyColabArgs(args: readonly string[]): boolean {
  try {
    assertReadOnlyColabArgs(args);
    return true;
  } catch {
    return false;
  }
}
