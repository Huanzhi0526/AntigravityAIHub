import { HUB_ERROR_CODES, HubError, type ColabHardware } from "../../shared/index.js";
import { isReadOnlyColabArgs } from "./whitelist.js";

/**
 * Strictly supported hardware values for controlled Colab short-job provisioning.
 * Note: Per google-colab-cli 0.8.1 behavior, unrecognized `--gpu` values silently fall back
 * to A100, so Hub strictly allowlists known hardware identifiers and rejects unknown/v100.
 */
export const SUPPORTED_COLAB_EXEC_HARDWARE: ReadonlySet<ColabHardware> = new Set([
  "cpu",
  "t4",
  "l4",
  "a100",
  "tpu",
]);

const HUB_SESSION_NAME_RE = /^aihub-[a-z0-9][a-z0-9-]{2,47}$/;
const ALLOWED_GPU_FLAGS: ReadonlySet<string> = new Set(["T4", "L4", "A100"]);
const ALLOWED_TPU_FLAGS: ReadonlySet<string> = new Set(["v5e1", "v6e1"]);
const ALLOWED_AUTH_VALUES: ReadonlySet<string> = new Set(["oauth2", "adc"]);
const SHELL_METACHAR_RE = /[;&|`$><\r\n\0]/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const DENIED_EXEC_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "login",
  "logout",
  "run",
  "start",
  "repl",
  "ssh",
  "edit",
  "rm",
  "install",
  "auth",
  "drivemount",
  "restart-kernel",
  "pay",
  "update",
  "url",
  "log",
  "test-public-api",
]);

function rejectExecViolation(reason: string): never {
  throw new HubError({
    code: HUB_ERROR_CODES.INVALID_INPUT,
    message: reason,
    retryable: false,
    possibleCharge: false,
    nextAction:
      "Colab 受控短任务仅允许执行标准五步受控命令（new/upload/exec/download/stop）与只读查询，且必须显式绑定 Hub 自建会话名（aihub-*）。",
  });
}

export function validateHubColabSessionName(sessionName: string): string {
  const trimmed = sessionName.trim();
  if (!HUB_SESSION_NAME_RE.test(trimmed)) {
    rejectExecViolation(
      `非法的 Hub 自建 Colab 会话名「${trimmed}」：仅允许匹配 ^aihub-[a-z0-9][a-z0-9-]{2,47}$ 的专用自建标识，防止误操作外部会话。`,
    );
  }
  return trimmed;
}

export function assertSafeColabRemotePath(remotePath: string): string {
  const trimmed = remotePath.trim();
  if (
    !trimmed ||
    trimmed.length > 240 ||
    CONTROL_CHAR_RE.test(trimmed) ||
    SHELL_METACHAR_RE.test(trimmed) ||
    !trimmed.startsWith("/content/") ||
    trimmed.split("/").includes("..")
  ) {
    rejectExecViolation(
      `非法的 Colab 远端路径「${trimmed}」：仅允许 /content/ 下的无穿越路径。`,
    );
  }
  return trimmed;
}

// V11 (#31): Allow listing `/content` root or any `/content/...` subdirectory safely.
export function assertSafeColabRemoteDirPath(remoteDir: string): string {
  const trimmed = remoteDir.trim();
  if (
    !trimmed ||
    trimmed.length > 240 ||
    CONTROL_CHAR_RE.test(trimmed) ||
    SHELL_METACHAR_RE.test(trimmed) ||
    (trimmed !== "/content" && !trimmed.startsWith("/content/")) ||
    trimmed.split("/").includes("..")
  ) {
    rejectExecViolation(
      `非法的 Colab 远端目录「${trimmed}」：仅允许 /content 或 /content/ 下的无穿越目录路径。`,
    );
  }
  return trimmed === "/content" ? "/content" : trimmed.replace(/\/+$/, "") || "/content";
}

export function assertSafeColabLocalFileArg(localPath: string, label: string): string {
  const trimmed = localPath.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    CONTROL_CHAR_RE.test(trimmed) ||
    SHELL_METACHAR_RE.test(trimmed)
  ) {
    rejectExecViolation(`非法的${label}本地路径参数，已拒绝执行。`);
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes("..")) {
    rejectExecViolation(`${label}本地路径包含上级目录穿越（..），已拒绝执行。`);
  }
  return trimmed;
}

export function mapColabHardwareToCliFlags(hardware: ColabHardware): string[] {
  switch (hardware) {
    case "cpu":
      return [];
    case "t4":
      return ["--gpu", "T4"];
    case "l4":
      return ["--gpu", "L4"];
    case "a100":
      return ["--gpu", "A100"];
    case "tpu":
      return ["--tpu", "v6e1"];
    default:
      rejectExecViolation(
        `Colab 硬件类型「${hardware}」不在受控短任务支持白名单内（允许：cpu / t4 / l4 / a100 / tpu），已拒绝防止隐式回退至高费率硬件。`,
      );
  }
}

// V10 (#30): Standalone runtime hardware flag mapper with optional high-memory support.
export function mapStandaloneColabHardwareToCliFlags(
  hardware: ColabHardware,
  highMem?: boolean,
): string[] {
  const baseFlags = mapColabHardwareToCliFlags(hardware);
  if (highMem) {
    if (hardware === "tpu") {
      rejectExecViolation("TPU 运行时当前不支持 --high-mem 高内存参数，请取消勾选高内存后重试。");
    }
    return [...baseFlags, "--high-mem"];
  }
  return baseFlags;
}

/**
 * Enforces a strict fail-closed allowlist for T09 controlled Colab short-job execution.
 * - Read-only commands pass through T02's strict read-only allowlist.
 * - Mutating lifecycle commands are STRICTLY limited to:
 *     new -s <aihub-*> [--gpu T4|L4|A100 | --tpu v5e1|v6e1]
 *     upload -s <aihub-*> <localFile> </content/...>
 *     exec -s <aihub-*> -f <localScriptFile>
 *     download -s <aihub-*> </content/...> <localPartFile>
 *     stop -s <aihub-*>
 * - Guarantees ZERO interactive login/repl/ssh/auth/drivemount and ZERO non-Hub session mutations!
 */
export function assertControlledColabExecArgs(args: readonly string[]): readonly string[] {
  if (!Array.isArray(args) || args.length === 0) {
    rejectExecViolation("Colab 受控执行参数为空，已拒绝执行。");
  }

  for (const rawArg of args) {
    if (typeof rawArg !== "string" || rawArg.trim().length === 0) {
      rejectExecViolation("Colab 受控执行参数包含空字符串或非法类型，已拒绝执行。");
    }
    if (SHELL_METACHAR_RE.test(rawArg) || CONTROL_CHAR_RE.test(rawArg)) {
      rejectExecViolation("Colab 受控执行参数包含受禁止的控制字符或 Shell 元字符，已拒绝执行。");
    }
  }

  // Strip optional leading global flags: --auth=oauth2|adc and --config <path>
  let index = 0;
  while (index < args.length) {
    const token = args[index]!;
    if (token.startsWith("--auth=")) {
      const val = token.slice("--auth=".length);
      if (!ALLOWED_AUTH_VALUES.has(val)) {
        rejectExecViolation(`Colab CLI --auth 取值不受支持（${val}）。`);
      }
      index += 1;
      continue;
    }
    if (token === "--auth") {
      const val = args[index + 1];
      if (!val || !ALLOWED_AUTH_VALUES.has(val)) {
        rejectExecViolation("Colab CLI --auth 缺少或包含非法取值。");
      }
      index += 2;
      continue;
    }
    if (token === "--config") {
      const cfgPath = args[index + 1];
      if (!cfgPath) {
        rejectExecViolation("Colab CLI --config 缺少路径参数。");
      }
      assertSafeColabLocalFileArg(cfgPath, "隔离配置");
      index += 2;
      continue;
    }
    break;
  }

  if (index >= args.length) {
    rejectExecViolation("Colab 受控执行缺少子命令，已拒绝执行。");
  }

  const tail = args.slice(index);
  const subcommand = tail[0]!.toLowerCase();

  // Read-only commands allowed cleanly
  if (isReadOnlyColabArgs(tail)) {
    return [...args];
  }

  if (DENIED_EXEC_SUBCOMMANDS.has(subcommand)) {
    rejectExecViolation(
      `已硬性拦截 Colab 受禁止子命令「${tail[0]}」：受控短任务严禁调用登录、交互终端、Drive 挂载、任意删改或隐式 run 命令。`,
    );
  }

  if (subcommand === "new") {
    // new -s <aihub-*> [--gpu T4|L4|A100 | --tpu v5e1|v6e1] [--high-mem]
    if (tail[1] !== "-s" || !tail[2]) {
      rejectExecViolation("`colab new` 必须显式传入 `-s <aihub-*>` 绑定 Hub 唯一自建会话名。");
    }
    validateHubColabSessionName(tail[2]);
    // V10 (#30): Optional trailing `--high-mem` flag for standalone runtime launch (disallowed on TPU)
    const hasHighMem = tail[tail.length - 1] === "--high-mem";
    const coreTail = hasHighMem ? tail.slice(0, -1) : tail;
    if (coreTail.length === 3) {
      return [...args];
    }
    if (coreTail.length === 5 && coreTail[3] === "--gpu" && ALLOWED_GPU_FLAGS.has(coreTail[4]!)) {
      return [...args];
    }
    if (
      !hasHighMem &&
      coreTail.length === 5 &&
      coreTail[3] === "--tpu" &&
      ALLOWED_TPU_FLAGS.has(coreTail[4]!)
    ) {
      return [...args];
    }
    rejectExecViolation("`colab new` 包含不在受控白名单内的参数或不支持的加速器类型。");
  }

  if (subcommand === "upload") {
    // upload -s <aihub-*> <localFile> </content/...>
    if (tail.length !== 5 || tail[1] !== "-s" || !tail[2]) {
      rejectExecViolation("`colab upload` 必须严格符合 `upload -s <aihub-*> <localFile> <remotePath>`。");
    }
    validateHubColabSessionName(tail[2]);
    assertSafeColabLocalFileArg(tail[3]!, "上传素材");
    assertSafeColabRemotePath(tail[4]!);
    return [...args];
  }

  if (subcommand === "exec") {
    // exec -s <aihub-*> -f <localScriptFile>
    if (tail.length !== 5 || tail[1] !== "-s" || !tail[2] || tail[3] !== "-f" || !tail[4]) {
      rejectExecViolation("`colab exec` 必须严格符合 `exec -s <aihub-*> -f <approvedScriptFile>`。");
    }
    validateHubColabSessionName(tail[2]);
    assertSafeColabLocalFileArg(tail[4], "已核准脚本");
    return [...args];
  }

  if (subcommand === "download") {
    // download -s <aihub-*> </content/...> <localPartFile>
    if (tail.length !== 5 || tail[1] !== "-s" || !tail[2]) {
      rejectExecViolation("`colab download` 必须严格符合 `download -s <aihub-*> <remotePath> <localPartFile>`。");
    }
    validateHubColabSessionName(tail[2]);
    assertSafeColabRemotePath(tail[3]!);
    assertSafeColabLocalFileArg(tail[4]!, "下载落盘");
    return [...args];
  }

  // R10 (#58): Real google-colab-cli 0.8.1 top-level session-bound read-only directory listing
  // `ls -s <aihub-*> <remoteDir>` (returns plain-text line-by-line names, trailing `/` for dirs).
  if (subcommand === "ls") {
    if (tail.length !== 4 || tail[1] !== "-s" || !tail[2] || !tail[3]) {
      rejectExecViolation(
        "`colab ls` 必须严格符合真实 0.8.1 格式 `ls -s <aihub-*> <remoteDir>`。",
      );
    }
    validateHubColabSessionName(tail[2]);
    assertSafeColabRemoteDirPath(tail[3]);
    return [...args];
  }

  // V11 (#31): Legacy session-bound read-only directory listing `files ls -s <aihub-*> </content|/content/...>`
  // Kept for 0.2 backward compatibility; real google-colab-cli 0.8.1 uses top-level `ls` above.
  if (subcommand === "files") {
    if (
      tail.length !== 5 ||
      tail[1]?.toLowerCase() !== "ls" ||
      tail[2] !== "-s" ||
      !tail[3] ||
      !tail[4]
    ) {
      rejectExecViolation(
        "`colab files ls` 必须严格符合 `files ls -s <aihub-*> <remoteDir>`。",
      );
    }
    validateHubColabSessionName(tail[3]);
    assertSafeColabRemoteDirPath(tail[4]);
    return [...args];
  }

  if (subcommand === "stop") {
    // stop -s <aihub-*>
    if (tail.length !== 3 || tail[1] !== "-s" || !tail[2]) {
      rejectExecViolation("`colab stop` 必须严格符合 `stop -s <aihub-*>`，严禁不指定自建会话名或停止外部会话。");
    }
    validateHubColabSessionName(tail[2]);
    return [...args];
  }

  rejectExecViolation(`Colab 子命令「${tail[0]}」不在受控短任务白名单内，已拒绝执行。`);
}

export function isControlledColabExecArgs(args: readonly string[]): boolean {
  try {
    assertControlledColabExecArgs(args);
    return true;
  } catch {
    return false;
  }
}
