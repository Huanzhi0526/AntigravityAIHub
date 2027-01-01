import { execFile } from "node:child_process";
import { assertReadOnlyArgv } from "./allowlist.js";
import { buildIsolatedFlowEnv } from "./managed-setup.js";
import type { FlowCommandExecutor, FlowCommandRequest, FlowCommandResult } from "./types.js";

const MAX_OUTPUT_BYTES = 512 * 1024;

export function buildFlowSubprocessEnv(options: {
  managedRootDir?: string;
  sourceEnv?: NodeJS.ProcessEnv;
  overrides?: Record<string, string>;
}): { env: Record<string, string>; cwd?: string } {
  const src = options.sourceEnv ?? process.env;
  if (!options.managedRootDir) {
    const plain: Record<string, string> = {};
    for (const [k, v] of Object.entries(src)) {
      if (typeof v === "string") plain[k] = v;
    }
    plain.NO_COLOR = "1";
    plain.PYTHONUTF8 = "1";
    if (options.overrides) Object.assign(plain, options.overrides);
    return { env: plain };
  }

  const isolated = buildIsolatedFlowEnv({
    managedRootDir: options.managedRootDir,
    sourceEnv: src,
    ensureDirs: true,
  });
  const merged: Record<string, string> = { ...isolated.env };
  for (const [k, v] of Object.entries(src)) {
    if (
      typeof v === "string" &&
      (k.startsWith("FAKE_") ||
        /^(?:V|R|T|S)\d+_FAKE_/i.test(k) ||
        k.startsWith("AI_HUB_FLOW_") ||
        k.startsWith("AI_HUB_GFLOW_")) &&
      !/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|COOKIE|DOTENV)/i.test(k)
    ) {
      merged[k] = v;
    }
  }
  if (options.overrides) Object.assign(merged, options.overrides);
  return { env: merged, cwd: isolated.cleanCwd };
}

/**
 * 基于 Node child_process.execFile 的受控只读执行器：
 * - 强制 shell: false（杜绝 Shell 注入）
 * - 每次启动子进程前再次通过 assertReadOnlyArgv 二次校验命令白名单
 * - 强制超时与输出字节上限，并在提供 managedRootDir 时自动隔离 GFLOW_CLI_HOME 与剥离其他厂商密钥
 */
export class NodeFlowCommandExecutor implements FlowCommandExecutor {
  private readonly contractMode: "gflow_0_124_0" | "legacy_0_2";
  private readonly managedRootDir?: string;
  private readonly sourceEnv?: NodeJS.ProcessEnv;

  constructor(options?: {
    contractMode?: "gflow_0_124_0" | "legacy_0_2";
    managedRootDir?: string;
    sourceEnv?: NodeJS.ProcessEnv;
  }) {
    this.contractMode = options?.contractMode ?? "gflow_0_124_0";
    this.managedRootDir = options?.managedRootDir;
    this.sourceEnv = options?.sourceEnv;
  }

  async run(request: FlowCommandRequest): Promise<FlowCommandResult> {
    assertReadOnlyArgv(request.argv, this.contractMode);
    const isNodeScript = /\.(?:mjs|js|cjs)$/i.test(request.executablePath);
    const spawnExe = isNodeScript ? process.execPath : request.executablePath;
    const spawnArgs = isNodeScript
      ? [request.executablePath, ...request.argv]
      : [...request.argv];
    const execEnv = buildFlowSubprocessEnv({
      managedRootDir: this.managedRootDir,
      sourceEnv: this.sourceEnv,
    });

    return new Promise<FlowCommandResult>((resolve) => {
      execFile(
        spawnExe,
        spawnArgs,
        {
          shell: false,
          windowsHide: true,
          ...(execEnv.cwd ? { cwd: execEnv.cwd } : {}),
          timeout: request.timeoutMs,
          maxBuffer: MAX_OUTPUT_BYTES,
          encoding: "utf-8",
          env: execEnv.env,
        },
        (error, stdout, stderr) => {
          const outText = typeof stdout === "string" ? stdout : "";
          const errText = typeof stderr === "string" ? stderr : "";

          if (!error) {
            resolve({
              exitCode: 0,
              stdout: outText,
              stderr: errText,
              timedOut: false,
            });
            return;
          }

          const errObj = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: NodeJS.Signals | null;
            code?: number | string;
          };
          const timedOut = Boolean(errObj.killed && errObj.signal === "SIGTERM");
          const exitCode = typeof errObj.code === "number" ? errObj.code : 1;

          resolve({
            exitCode,
            stdout: outText,
            stderr: errText,
            timedOut,
            errorMessage: errObj.message,
          });
        },
      );
    });
  }
}
