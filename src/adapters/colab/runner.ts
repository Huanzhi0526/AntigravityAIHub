import { execFile, spawn, type ChildProcess } from "node:child_process";
import { locateColabCli, type LocateColabCliOptions } from "./locator.js";
import type {
  ColabCliExecOptions,
  ColabCliExecResult,
  ColabCliLocateResult,
  ColabCliRunner,
} from "./types.js";
import { assertReadOnlyColabArgs } from "./whitelist.js";

const MAX_CAPTURE_BYTES = 256 * 1024;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 60_000;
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
    // Best-effort tree cleanup on Windows (uv/Python shim may spawn child python.exe)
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
      // Ignore taskkill invocation failure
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

export interface ProcessColabCliRunnerOptions {
  locateOptions?: LocateColabCliOptions;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  cwd?: string;
}

export class ProcessColabCliRunner implements ColabCliRunner {
  private readonly locateOptions: LocateColabCliOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly cwd?: string;

  constructor(options: ProcessColabCliRunnerOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.cwd = options.cwd;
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
    // Double-gate defense in depth: verify read-only allowlist right before spawn.
    const safeArgs = assertReadOnlyColabArgs(args);
    const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(options.timeoutMs)));
    const startedAt = Date.now();

    return new Promise<ColabCliExecResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let mainTimer: NodeJS.Timeout | null = null;
      let hardResolveTimer: NodeJS.Timeout | null = null;

      const finish = (partial: Omit<ColabCliExecResult, "args" | "stdout" | "stderr" | "durationMs">) => {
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
        resolve({
          args: safeArgs,
          stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
          stderr: Buffer.concat(stderrChunks).toString("utf-8"),
          durationMs: Date.now() - startedAt,
          ...partial,
        });
      };

      let child: ChildProcess;
      try {
        child = spawn(executablePath, [...safeArgs], {
          windowsHide: true,
          shell: false,
          ...(this.cwd ? { cwd: this.cwd } : {}),
          // Closing stdin immediately ensures `colab` never hangs on OAuth prompt
          // and never enters an interactive login loop.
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

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBytes >= MAX_CAPTURE_BYTES) {
          return;
        }
        const remaining = MAX_CAPTURE_BYTES - stdoutBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
      });

      child.stderr?.on("data", (chunk: Buffer) => {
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
        terminateProcessTree(child, this.platform);
        hardResolveTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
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
