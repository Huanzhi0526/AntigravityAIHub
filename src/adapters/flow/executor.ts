import { execFile } from "node:child_process";
import { assertReadOnlyArgv } from "./allowlist.js";
import type { FlowCommandExecutor, FlowCommandRequest, FlowCommandResult } from "./types.js";

const MAX_OUTPUT_BYTES = 512 * 1024;

/**
 * 基于 Node child_process.execFile 的受控只读执行器：
 * - 强制 shell: false（杜绝 Shell 注入）
 * - 每次启动子进程前再次通过 assertReadOnlyArgv 二次校验命令白名单
 * - 强制超时与输出字节上限
 */
export class NodeFlowCommandExecutor implements FlowCommandExecutor {
  private readonly contractMode: "gflow_0_124_0" | "legacy_0_2";

  constructor(options?: { contractMode?: "gflow_0_124_0" | "legacy_0_2" }) {
    this.contractMode = options?.contractMode ?? "gflow_0_124_0";
  }

  async run(request: FlowCommandRequest): Promise<FlowCommandResult> {
    assertReadOnlyArgv(request.argv, this.contractMode);
    const isNodeScript = /\.(?:mjs|js|cjs)$/i.test(request.executablePath);
    const spawnExe = isNodeScript ? process.execPath : request.executablePath;
    const spawnArgs = isNodeScript
      ? [request.executablePath, ...request.argv]
      : [...request.argv];

    return new Promise<FlowCommandResult>((resolve) => {
      execFile(
        spawnExe,
        spawnArgs,
        {
          shell: false,
          windowsHide: true,
          timeout: request.timeoutMs,
          maxBuffer: MAX_OUTPUT_BYTES,
          encoding: "utf-8",
          env: {
            ...process.env,
            NO_COLOR: "1",
            PYTHONUTF8: "1",
          },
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
