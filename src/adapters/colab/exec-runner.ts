import { execFile, spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { assertControlledColabExecArgs } from "./exec-whitelist.js";
import { locateColabCli, type LocateColabCliOptions } from "./locator.js";
import type {
  ColabCliExecOptions,
  ColabCliExecResult,
  ColabCliLocateResult,
  ColabCliRunner,
} from "./types.js";
import { assertReadOnlyColabArgs } from "./whitelist.js";

const MAX_CAPTURE_BYTES = 512 * 1024;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;
const FORCE_KILL_GRACE_MS = 250;
const HARD_RESOLVE_AFTER_TIMEOUT_MS = 1000;

function terminateProcessTree(child: ChildProcess, platform: NodeJS.Platform): void {
  const pid = child.pid;
  try {
    child.kill("SIGTERM");
  } catch {
    // Process may already have exited
  }

  if (platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      const killer = execFile(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 3000 },
        () => {
          // Ignore exit code when process already terminated
        },
      );
      killer.unref();
    } catch {
      // Ignore taskkill failure
    }
  }

  const sigkillTimer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    } catch {
      // Ignore
    }
  }, FORCE_KILL_GRACE_MS);
  sigkillTimer.unref();
}

export interface ProcessColabExecRunnerOptions {
  locateOptions?: LocateColabCliOptions;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  cwd?: string;
  /** When true, enforces T02 read-only allowlist strictly even when using this runner. */
  readOnlyStrict?: boolean;
}

/**
 * Process-backed Colab CLI runner for controlled short-job execution and isolated fake-CLI tests.
 * - Uses `shell: false` strictly to prevent shell injection.
 * - Supports both native binaries (`.exe`/POSIX executable) and isolated Node `.mjs`/`.js`/`.cjs`
 *   fake CLI scripts (launched directly via `process.execPath` without a shell!).
 * - Supports AbortSignal cancellation and bounded timeout with full Windows process-tree cleanup.
 */
export class ProcessColabExecRunner implements ColabCliRunner {
  private readonly locateOptions: LocateColabCliOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly cwd?: string;
  private readonly readOnlyStrict: boolean;

  constructor(options: ProcessColabExecRunnerOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.cwd = options.cwd;
    this.readOnlyStrict = options.readOnlyStrict === true;
    this.locateOptions = {
      env: this.env,
      platform: this.platform,
      ...options.locateOptions,
    };
  }

  async locate(): Promise<ColabCliLocateResult> {
    return locateColabCli(this.locateOptions);
  }

  async exec(
    executablePath: string,
    args: readonly string[],
    options: ColabCliExecOptions,
  ): Promise<ColabCliExecResult> {
    const safeArgs = this.readOnlyStrict
      ? assertReadOnlyColabArgs(args)
      : assertControlledColabExecArgs(args);

    const timeoutMs = Math.max(
      MIN_TIMEOUT_MS,
      Math.min(MAX_TIMEOUT_MS, Math.floor(options.timeoutMs)),
    );
    const startedAt = Date.now();

    if (options.signal?.aborted) {
      return {
        args: safeArgs,
        exitCode: null,
        stdout: "",
        stderr: "aborted before spawn",
        timedOut: false,
        durationMs: 0,
        signal: "SIGTERM",
      };
    }

    const ext = path.extname(executablePath).toLowerCase();
    const isNodeScript = ext === ".mjs" || ext === ".js" || ext === ".cjs";
    const spawnCmd = isNodeScript ? process.execPath : executablePath;
    const spawnArgs = isNodeScript ? [executablePath, ...safeArgs] : [...safeArgs];

    return new Promise<ColabCliExecResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutLineBuf = "";
      let stderrLineBuf = "";
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let mainTimer: NodeJS.Timeout | null = null;
      let hardResolveTimer: NodeJS.Timeout | null = null;
      let child: ChildProcess | null = null;

      const emitStreamLines = (
        text: string,
        currentBuf: string,
        handler?: (line: string) => void,
      ): string => {
        if (!handler) {
          return "";
        }
        const combined = currentBuf + text;
        const parts = combined.split(/\r?\n/);
        const remainder = parts.pop() ?? "";
        for (const line of parts) {
          try {
            handler(line);
          } catch {
            // Never let a listener error crash child process handling
          }
        }
        return remainder;
      };

      const onAbort = (): void => {
        if (settled || !child) {
          return;
        }
        terminateProcessTree(child, this.platform);
        hardResolveTimer = setTimeout(() => {
          child?.stdout?.destroy();
          child?.stderr?.destroy();
          finish({
            exitCode: null,
            timedOut,
            signal: "SIGTERM",
          });
        }, HARD_RESOLVE_AFTER_TIMEOUT_MS);
        hardResolveTimer.unref();
      };

      const finish = (
        partial: Omit<ColabCliExecResult, "args" | "stdout" | "stderr" | "durationMs">,
      ) => {
        if (settled) {
          return;
        }
        settled = true;
        if (mainTimer) {
          clearTimeout(mainTimer);
          mainTimer = null;
        }
        if (hardResolveTimer) {
          clearTimeout(hardResolveTimer);
          hardResolveTimer = null;
        }
        options.signal?.removeEventListener("abort", onAbort);
        if (options.onStdoutLine && stdoutLineBuf.length > 0) {
          try {
            options.onStdoutLine(stdoutLineBuf);
          } catch {
            // Ignore listener errors
          }
          stdoutLineBuf = "";
        }
        if (options.onStderrLine && stderrLineBuf.length > 0) {
          try {
            options.onStderrLine(stderrLineBuf);
          } catch {
            // Ignore listener errors
          }
          stderrLineBuf = "";
        }
        resolve({
          args: safeArgs,
          stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
          stderr: Buffer.concat(stderrChunks).toString("utf-8"),
          durationMs: Date.now() - startedAt,
          ...partial,
        });
      };

      try {
        child = spawn(spawnCmd, spawnArgs, {
          windowsHide: true,
          shell: false,
          ...(this.cwd ? { cwd: this.cwd } : {}),
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...this.env,
            PYTHONUTF8: "1",
            PYTHONIOENCODING: "utf-8",
            NO_COLOR: "1",
            TERM: "dumb",
          },
        });
      } catch (error) {
        const errCode =
          error && typeof error === "object" && "code" in error && typeof error.code === "string"
            ? error.code
            : "SPAWN_FAILED";
        finish({
          exitCode: null,
          timedOut: false,
          signal: null,
          spawnErrorCode: errCode,
        });
        return;
      }

      options.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        if (options.onStdoutLine) {
          stdoutLineBuf = emitStreamLines(
            chunk.toString("utf-8"),
            stdoutLineBuf,
            options.onStdoutLine,
          );
        }
        if (stdoutBytes >= MAX_CAPTURE_BYTES) {
          return;
        }
        const remaining = MAX_CAPTURE_BYTES - stdoutBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (options.onStderrLine) {
          stderrLineBuf = emitStreamLines(
            chunk.toString("utf-8"),
            stderrLineBuf,
            options.onStderrLine,
          );
        }
        if (stderrBytes >= MAX_CAPTURE_BYTES) {
          return;
        }
        const remaining = MAX_CAPTURE_BYTES - stderrBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      });

      mainTimer = setTimeout(() => {
        timedOut = true;
        if (child) {
          terminateProcessTree(child, this.platform);
        }
        hardResolveTimer = setTimeout(() => {
          child?.stdout?.destroy();
          child?.stderr?.destroy();
          finish({
            exitCode: null,
            timedOut: true,
            signal: "SIGKILL",
          });
        }, HARD_RESOLVE_AFTER_TIMEOUT_MS);
        hardResolveTimer.unref();
      }, timeoutMs);
      mainTimer.unref();

      child.once("error", (error: NodeJS.ErrnoException) => {
        finish({
          exitCode: null,
          timedOut,
          signal: null,
          spawnErrorCode: error.code ?? "SPAWN_ERROR",
        });
      });

      child.once("close", (code, signal) => {
        finish({
          exitCode: code,
          timedOut,
          signal,
        });
      });
    });
  }
}
