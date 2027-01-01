import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type FlowCommandContractSummary,
} from "../../shared/index.js";
import { assertFlowArgsMatchRealContract } from "./command-contract.js";
import {
  FLOW_ENV_KEYS,
  GFLOW_BASELINE_VERSION,
  GFLOW_DEFAULT_TIMEOUT_MS,
  GFLOW_EXIT_CODE_CREDIT_CAP,
} from "./constants.js";
import type {
  FlowImageEditDriver,
  FlowImageEditDriverRequest,
  FlowImageEditDriverResult,
} from "./image-editor.js";
import { classifyFlowCommandIssue } from "./parser.js";
import {
  buildRealFlowImageEditArgv,
  type FlowRealEditDriver,
  type FlowRealEditDriverInvocation,
  type FlowRealEditDriverOutput,
} from "./image-edit-contract.js";
import { DefaultFlowExecutableLocator } from "./locator.js";
import { buildIsolatedFlowEnv } from "./managed-setup.js";
import type { FlowCommandResult, FlowExecutableLocator, FlowExecutableProbeResult } from "./types.js";
import type { FlowRealCliExecRequest, FlowRealCliExecutor } from "./video-contract-driver.js";
import type {
  FlowVideoEditCloudExecRequest,
  FlowVideoEditCloudExecResult,
  FlowVideoEditCloudExecutor,
} from "./video-edit-pipeline.js";

export type FlowContractMode = "gflow_0_124_0" | "legacy_0_2";

export const FLOW_LEGACY_COMPAT_ENV_KEY = "AI_HUB_FLOW_LEGACY_COMPAT_MODE";
export const FLOW_CLI_SCRIPT_ENV_KEY = "AI_HUB_FLOW_CLI_SCRIPT";

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const SHELL_META_RE = /[;&|`$<>\r\n\u0000-\u001F\u007F]/;
const NODE_SCRIPT_EXT_RE = /\.(?:mjs|js|cjs)$/i;
const MAX_FLOW_CLI_OUTPUT_BYTES = 4 * 1024 * 1024;

export type FlowSelectorAction =
  | "auth_readonly"
  | "credits_readonly"
  | "image_t2i"
  | "image_i2i"
  | "image_edit_r15"
  | "video_t2v"
  | "video_multi_asset"
  | "video_edit_r18"
  | "asset_recovery_r19";

export interface FlowSelectedExecutable {
  found: boolean;
  disabled: boolean;
  executablePath: string | null;
  nodeScriptPath: string | null;
  source:
    | "option_bin"
    | "env_bin"
    | "option_dir"
    | "env_dir"
    | "managed_dir"
    | "path"
    | "isolated_recorder"
    | "disabled"
    | "none";
  contractMode: FlowContractMode;
  isTestRecorder: boolean;
  locationLabel: string;
  warning?: string;
}

export interface FlowActionReadinessEntry {
  action: FlowSelectorAction;
  ready: boolean;
  category: "readonly" | "image" | "video" | "recovery";
  blockingCode: string | null;
  reason: string;
}

export interface FlowCommandSelectorOptions {
  executablePath?: string;
  isolatedDir?: string;
  managedFlowRootDir?: string;
  disabled?: boolean;
  allowPathFallback?: boolean;
  allowTestScriptRecorder?: boolean;
  contractMode?: FlowContractMode;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

/**
 * Resolves the authoritative Flow CLI contract mode.
 * Default packaged server ALWAYS selects `gflow_0_124_0`.
 * `legacy_0_2` is isolated strictly behind explicit opt-in.
 */
export function resolveFlowContractMode(
  env: NodeJS.ProcessEnv = process.env,
  explicitMode?: FlowContractMode,
): FlowContractMode {
  if (explicitMode === "legacy_0_2") {
    return "legacy_0_2";
  }
  if (explicitMode === "gflow_0_124_0") {
    return "gflow_0_124_0";
  }
  const raw = env[FLOW_LEGACY_COMPAT_ENV_KEY]?.trim().toLowerCase();
  if (raw === "legacy_0_2" || raw === "0.2" || raw === "legacy") {
    return "legacy_0_2";
  }
  return "gflow_0_124_0";
}

function validateSafeNodeScript(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || URL_SCHEME_RE.test(trimmed) || SHELL_META_RE.test(trimmed)) {
    return null;
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes("..")) {
    return null;
  }
  const resolved = path.resolve(trimmed);
  if (!NODE_SCRIPT_EXT_RE.test(resolved)) {
    return null;
  }
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return null;
    }
    return resolved;
  } catch {
    return null;
  }
}

function isTruthy(raw: string | undefined): boolean {
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes" || norm === "on";
}

function isFalsy(raw: string | undefined): boolean {
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  return norm === "0" || norm === "false" || norm === "no" || norm === "off";
}

/**
 * Single authoritative Flow CLI discovery, contract mode, safe executor & readiness selector
 * shared across R03, R14, R15, R16, R17, R18, and R19.
 *
 * Discovery order:
 *   1. explicit executablePath option
 *   2. AI_HUB_GFLOW_BIN (strictly rejects .cmd/.bat/.ps1; never silently bypasses!)
 *   3. AI_HUB_GFLOW_DIR
 *   4. <managedFlowRootDir> (if provided and contains gflow executable)
 *   5. PATH (unless disabled)
 *   6. Validated isolated Node recorder script (AI_HUB_FLOW_CLI_SCRIPT / IMAGE / VIDEO)
 */
export class FlowCommandSelector implements FlowExecutableLocator {
  readonly contractMode: FlowContractMode;
  readonly managedFlowRootDir: string | null;
  readonly timeoutMs: number;
  private readonly options: FlowCommandSelectorOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;

  constructor(options: FlowCommandSelectorOptions = {}) {
    this.options = options;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.managedFlowRootDir = options.managedFlowRootDir
      ? path.resolve(options.managedFlowRootDir)
      : null;
    this.timeoutMs = options.timeoutMs ?? GFLOW_DEFAULT_TIMEOUT_MS;
    this.contractMode = resolveFlowContractMode(this.env, options.contractMode);
  }

  resolveExecutable(): FlowSelectedExecutable {
    if (
      this.options.disabled === true ||
      isTruthy(this.env[FLOW_ENV_KEYS.DISABLED]) ||
      isFalsy(this.env[FLOW_ENV_KEYS.ENABLED])
    ) {
      return {
        found: false,
        disabled: true,
        executablePath: null,
        nodeScriptPath: null,
        source: "disabled",
        contractMode: this.contractMode,
        isTestRecorder: false,
        locationLabel: "已按配置单独禁用 Flow 接入",
      };
    }

    // Steps 1-3 + 5 via hardened DefaultFlowExecutableLocator (preserves .cmd/.bat/.ps1 rejection!)
    const explicitBinConfigured = Boolean(
      this.options.executablePath?.trim() || this.env[FLOW_ENV_KEYS.BIN]?.trim(),
    );
    const explicitDirConfigured = Boolean(
      this.options.isolatedDir?.trim() || this.env[FLOW_ENV_KEYS.DIR]?.trim(),
    );

    if (explicitBinConfigured || explicitDirConfigured) {
      const locator = new DefaultFlowExecutableLocator({
        executablePath: this.options.executablePath,
        isolatedDir: this.options.isolatedDir,
        allowPathFallback: false,
        env: this.env,
        platform: this.platform,
      });
      const probe = locator.locate();
      return {
        found: probe.found,
        disabled: probe.disabled,
        executablePath: probe.executablePath,
        nodeScriptPath: null,
        source: probe.source,
        contractMode: this.contractMode,
        isTestRecorder: false,
        locationLabel: probe.locationLabel,
        ...(probe.warning ? { warning: probe.warning } : {}),
      };
    }

    // Step 4: Managed isolated directory (<dataDir>/managed-tools/flow)
    if (this.managedFlowRootDir) {
      const managedLocator = new DefaultFlowExecutableLocator({
        isolatedDir: this.managedFlowRootDir,
        allowPathFallback: false,
        env: this.env,
        platform: this.platform,
      });
      const managedProbe = managedLocator.locate();
      if (managedProbe.found && managedProbe.executablePath) {
        return {
          found: true,
          disabled: false,
          executablePath: managedProbe.executablePath,
          nodeScriptPath: null,
          source: "managed_dir",
          contractMode: this.contractMode,
          isTestRecorder: false,
          locationLabel: "受管隔离目录 managed-tools/flow",
        };
      }
    }

    // Step 5: PATH lookup (unless disabled)
    const allowPathFallback =
      this.options.allowPathFallback !== false &&
      !isTruthy(this.env[FLOW_ENV_KEYS.DISABLE_PATH_LOOKUP]);
    if (allowPathFallback) {
      const pathLocator = new DefaultFlowExecutableLocator({
        allowPathFallback: true,
        env: this.env,
        platform: this.platform,
      });
      const pathProbe = pathLocator.locate();
      if (pathProbe.found && pathProbe.executablePath) {
        return {
          found: true,
          disabled: false,
          executablePath: pathProbe.executablePath,
          nodeScriptPath: null,
          source: "path",
          contractMode: this.contractMode,
          isTestRecorder: false,
          locationLabel: pathProbe.locationLabel,
        };
      }
    }

    // Step 6: Validated isolated Node recorder script for offline contract tests
    if (this.options.allowTestScriptRecorder !== false) {
      const recorderPath =
        validateSafeNodeScript(this.env[FLOW_CLI_SCRIPT_ENV_KEY]) ??
        validateSafeNodeScript(this.env[FLOW_ENV_KEYS.IMAGE_CLI_SCRIPT]) ??
        validateSafeNodeScript(this.env[FLOW_ENV_KEYS.VIDEO_CLI_SCRIPT]);
      if (recorderPath) {
        const base = sanitizeDisplayText(path.basename(recorderPath), 48);
        return {
          found: true,
          disabled: false,
          executablePath: process.execPath,
          nodeScriptPath: recorderPath,
          source: "isolated_recorder",
          contractMode: this.contractMode,
          isTestRecorder: true,
          locationLabel: `受控隔离脚本（${base}）`,
        };
      }
    }

    return {
      found: false,
      disabled: false,
      executablePath: null,
      nodeScriptPath: null,
      source: "none",
      contractMode: this.contractMode,
      isTestRecorder: false,
      locationLabel: `未检测到隔离版 gflow-cli（基线 v${GFLOW_BASELINE_VERSION}）`,
    };
  }

  /**
   * Implements FlowExecutableLocator so FlowReadOnlyAdapter & drivers share discovery.
   */
  locate(): FlowExecutableProbeResult {
    const resolved = this.resolveExecutable();
    if (!resolved.found) {
      return {
        found: false,
        disabled: resolved.disabled,
        executablePath: null,
        source: resolved.disabled ? "disabled" : "none",
        locationLabel: resolved.locationLabel,
        ...(resolved.warning ? { warning: resolved.warning } : {}),
      };
    }
    return {
      found: true,
      disabled: false,
      executablePath: resolved.nodeScriptPath ?? resolved.executablePath,
      source:
        resolved.source === "managed_dir"
          ? "option_dir"
          : resolved.source === "isolated_recorder"
            ? "option_bin"
            : resolved.source,
      locationLabel: resolved.locationLabel,
    };
  }

  createCliExecutor(): FlowRealCliExecutor {
    const selected = this.resolveExecutable();
    const contractMode = this.contractMode;
    const managedRoot = this.managedFlowRootDir;
    const envRef = this.env;

    return {
      async run(request: FlowRealCliExecRequest): Promise<FlowCommandResult> {
        if (contractMode === "gflow_0_124_0") {
          assertFlowArgsMatchRealContract(request.argv);
        }
        const isRecorderScript =
          (selected.isTestRecorder && Boolean(selected.nodeScriptPath)) ||
          NODE_SCRIPT_EXT_RE.test(request.executablePath);
        const spawnExe = isRecorderScript ? process.execPath : request.executablePath;
        const spawnArgs =
          selected.isTestRecorder && selected.nodeScriptPath
            ? [selected.nodeScriptPath, ...request.argv]
            : isRecorderScript
              ? [request.executablePath, ...request.argv]
              : [...request.argv];

        const baseEnv = managedRoot
          ? buildIsolatedFlowEnv({
              managedRootDir: managedRoot,
              sourceEnv: envRef,
              ensureDirs: true,
            }).env
          : { ...request.env };
        // Preserve explicit test/recorder env vars set by the caller while keeping stripped vendor keys out.
        const mergedEnv: Record<string, string> = { ...baseEnv };
        for (const [k, v] of Object.entries(request.env)) {
          if (k.startsWith("FAKE_") || k.startsWith("AI_HUB_FLOW_") || k === "PATH" || k === "Path") {
            mergedEnv[k] = v;
          }
        }

        return new Promise<FlowCommandResult>((resolve) => {
          execFile(
            spawnExe,
            spawnArgs,
            {
              shell: false,
              windowsHide: true,
              cwd: request.cwd,
              env: mergedEnv,
              timeout: request.timeoutMs,
              maxBuffer: MAX_FLOW_CLI_OUTPUT_BYTES,
              encoding: "utf-8",
            },
            (error, stdout, stderr) => {
              const outText = typeof stdout === "string" ? stdout : "";
              const errText = typeof stderr === "string" ? stderr : "";
              if (!error) {
                resolve({ exitCode: 0, stdout: outText, stderr: errText, timedOut: false });
                return;
              }
              const errObj = error as NodeJS.ErrnoException & {
                killed?: boolean;
                signal?: NodeJS.Signals | null;
                code?: number | string;
              };
              resolve({
                exitCode: typeof errObj.code === "number" ? errObj.code : 1,
                stdout: outText,
                stderr: errText,
                timedOut: Boolean(errObj.killed && errObj.signal === "SIGTERM"),
                errorMessage: sanitizeDisplayText(error.message, 180),
              });
            },
          );
        });
      },
    };
  }

  evaluateActionReadiness(input: {
    contract?: FlowCommandContractSummary | null;
    imageQuotaExhausted?: boolean;
    videoCreditCapExhausted?: boolean;
    videoDisabled?: boolean;
  }): Record<FlowSelectorAction, FlowActionReadinessEntry> {
    const selected = this.resolveExecutable();
    const contractDrifted = input.contract?.status === "drifted";
    const baseBlocked = !selected.found
      ? {
          code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          reason: selected.warning ?? `未检测到可用 gflow-cli（基线 v${GFLOW_BASELINE_VERSION}）。`,
        }
      : contractDrifted
        ? {
            code: "CONTRACT_DRIFTED",
            reason: `命令契约与基线 v${GFLOW_BASELINE_VERSION} 存在漂移，已阻止执行型操作。`,
          }
        : null;

    const entry = (
      action: FlowSelectorAction,
      category: FlowActionReadinessEntry["category"],
      extraBlock?: { code: string; reason: string } | null,
      readyReason = "契约已就绪（仅限本地探测，不代表线上余额或登录有效）。",
    ): FlowActionReadinessEntry => {
      const block = baseBlocked ?? extraBlock ?? null;
      return {
        action,
        category,
        ready: block === null,
        blockingCode: block?.code ?? null,
        reason: block?.reason ?? readyReason,
      };
    };

    const imageBlock = input.imageQuotaExhausted
      ? {
          code: HUB_ERROR_CODES.BUDGET_BLOCKED,
          reason: "当前图片模型每日滚动限次已满（不影响视频配额与本机恢复操作）。",
        }
      : null;

    const videoBlock = input.videoDisabled
      ? {
          code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          reason: "Flow 视频渠道已单独禁用（不影响图片与素材恢复）。",
        }
      : input.videoCreditCapExhausted
        ? {
            code: HUB_ERROR_CODES.BUDGET_BLOCKED,
            reason: "当前 Flow 视频积分上限已达标（不影响零积分图片限次与本机恢复操作）。",
          }
        : null;

    return {
      auth_readonly: entry("auth_readonly", "readonly", null, "只读会话状态探测就绪。"),
      credits_readonly: entry("credits_readonly", "readonly", null, "只读总积分探测就绪。"),
      image_t2i: entry("image_t2i", "image", imageBlock),
      image_i2i: entry("image_i2i", "image", imageBlock),
      image_edit_r15: entry("image_edit_r15", "image", imageBlock),
      video_t2v: entry("video_t2v", "video", videoBlock),
      video_multi_asset: entry("video_multi_asset", "video", videoBlock),
      video_edit_r18: entry("video_edit_r18", "video", videoBlock),
      // Recovery & local readback remain available even when image quota OR video credits are exhausted!
      asset_recovery_r19: entry(
        "asset_recovery_r19",
        "recovery",
        !selected.found ? baseBlocked : null,
        "零重生成查询与视频补下载就绪（不受图片限次或视频积分上限阻塞）。",
      ),
    };
  }
}

/**
 * Default packaged CLI-backed R15 image edit driver (`image i2i`, `image upscale`, `image layers`, `image svg`).
 */
export function createNodeFlowRealEditDriver(options: {
  executablePath: string;
  executor: FlowRealCliExecutor;
  managedRootDir: string;
  outRootDir: string;
  timeoutMs?: number;
}): FlowRealEditDriver {
  return {
    async execute(invocation: FlowRealEditDriverInvocation): Promise<FlowRealEditDriverOutput> {
      assertFlowArgsMatchRealContract(invocation.argv);
      const iso = buildIsolatedFlowEnv({ managedRootDir: options.managedRootDir, ensureDirs: true });
      const res = await options.executor.run({
        executablePath: options.executablePath,
        argv: invocation.argv,
        cwd: iso.cleanCwd,
        env: iso.env,
        timeoutMs: options.timeoutMs ?? GFLOW_DEFAULT_TIMEOUT_MS,
      });

      if (res.timedOut) {
        return {
          outcome: "outcome_unknown",
          errorMessage: "调用 gflow 图片编辑超时，已锁定结果不明（严禁盲目重投）。",
        };
      }
      if (res.exitCode !== 0) {
        return {
          outcome: "failed",
          errorMessage: sanitizeDisplayText(res.stderr || res.stdout || `退出码 ${res.exitCode}`, 200),
        };
      }

      // Parse optional JSON output or inspect `--out` directory
      let parsed: Record<string, unknown> | null = null;
      try {
        const obj = JSON.parse(res.stdout.trim()) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          parsed = obj as Record<string, unknown>;
        }
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed.output_base64 === "string" && parsed.output_base64.trim()) {
        return {
          outcome: "completed",
          bytes: Buffer.from(parsed.output_base64.trim(), "base64"),
          remoteRef: typeof parsed.media_id === "string" ? parsed.media_id : null,
        };
      }

      const outIdx = invocation.argv.indexOf("--out");
      const outDir = outIdx >= 0 ? invocation.argv[outIdx + 1] : null;
      if (outDir && fs.existsSync(outDir)) {
        const entries = fs.readdirSync(outDir).filter((f) => {
          try {
            return fs.statSync(path.join(outDir, f)).isFile();
          } catch {
            return false;
          }
        });
        if (invocation.opId === "extract_layers" && entries.length > 0) {
          return {
            outcome: "completed",
            layerFiles: entries.map((fileName) => ({
              role: path.parse(fileName).name,
              fileName,
              bytes: fs.readFileSync(path.join(outDir, fileName)),
            })),
            remoteRef: typeof parsed?.media_id === "string" ? parsed.media_id : null,
          };
        }
        const preferred = entries.find((f) => /\.(?:png|jpe?g|webp|svg)$/i.test(f)) ?? entries[0];
        if (preferred) {
          return {
            outcome: "completed",
            bytes: fs.readFileSync(path.join(outDir, preferred)),
            remoteRef: typeof parsed?.media_id === "string" ? parsed.media_id : null,
          };
        }
      }

      return {
        outcome: "failed",
        errorMessage: "命令执行退出码为 0，但未在输出目录找到有效结果文件。",
      };
    },
  };
}

/**
 * 0.4 Stage 04 (#82): Default packaged CLI-backed V14 panel/artifact `FlowImageEditDriver` for direct
 * `reference_edit` (`gflow image i2i`) while keeping `inpaint_local` / `svg_edit` / local-path `upscale`
 * honestly routed without faking mask inpaint.
 */
export function createNodeFlowImageEditorDriver(options: {
  executablePath: string;
  executor: FlowRealCliExecutor;
  managedRootDir: string;
  outRootDir: string;
  timeoutMs?: number;
}): FlowImageEditDriver {
  const realDriver = createNodeFlowRealEditDriver(options);
  return {
    supportsDirectEdit: true,
    supportsInpaint: false,
    supportsUpscale: false,
    supportsExtractAsset: false,
    async executeEdit(req: FlowImageEditDriverRequest): Promise<FlowImageEditDriverResult> {
      if (req.operation !== "reference_edit") {
        throw new HubError({
          code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          message: `gflow-cli 0.124.0 当前仅对本机原图文件直连支持参考改图（reference_edit），操作 ${req.operation} 不支持本机直连。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请改用参考改图或通过网页接手完成该操作。",
        });
      }
      const scratchDir = path.join(
        options.outRootDir,
        "v14-direct-scratch",
        `edit-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
      );
      fs.mkdirSync(scratchDir, { recursive: true });
      try {
        const prompt = req.instruction.trim() || "参考原图细节微调优化";
        const argv = buildRealFlowImageEditArgv({
          opId: "reference_edit",
          prompt,
          modelId: "nano3",
          sourceRef: req.sourcePath,
          extraRefs: req.extraRefPaths,
          outDir: scratchDir,
        });
        const out = await realDriver.execute({
          opId: "reference_edit",
          argv,
          parentPath: req.sourcePath,
          parentSha256: req.sourceSha256,
          prompt,
          modelId: "nano3",
          aspect: "16:9",
          requestKey: `${req.sourceArtifactId}-v${req.versionNumber}`,
        });
        if (out.outcome === "outcome_unknown") {
          throw new HubError({
            code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
            message: out.errorMessage ?? "gflow 参考改图执行超时，结果不明（已禁止盲目重投）。",
            retryable: false,
            possibleCharge: true,
            nextAction: "请先核对 Flow 最近生成记录，不要立即重复提交。",
          });
        }
        if (out.outcome !== "completed" || !out.bytes || out.bytes.byteLength === 0) {
          throw new HubError({
            code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
            message: out.errorMessage ?? "gflow 参考改图未产出有效图片文件。",
            retryable: true,
            possibleCharge: false,
            nextAction: "请核对 Flow 登录会话与模型限次后重试。",
          });
        }
        return {
          bytes: out.bytes,
          creditsCharged: 0,
          remoteRef: out.remoteRef ?? null,
        };
      } finally {
        fs.rmSync(scratchDir, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Default packaged CLI-backed R18 video edit/extend cloud executor (`video extend`, `video edit`).
 */
export function createNodeFlowVideoEditCloudExecutor(options: {
  executablePath: string;
  executor: FlowRealCliExecutor;
  managedRootDir: string;
  timeoutMs?: number;
}): FlowVideoEditCloudExecutor {
  const parseJsonLoose = (raw: string): Record<string, unknown> | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const obj = JSON.parse(trimmed) as unknown;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        return obj as Record<string, unknown>;
      }
    } catch {
      const first = trimmed.indexOf("{");
      const last = trimmed.lastIndexOf("}");
      if (first >= 0 && last > first) {
        try {
          const obj = JSON.parse(trimmed.slice(first, last + 1)) as unknown;
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            return obj as Record<string, unknown>;
          }
        } catch {
          return null;
        }
      }
    }
    return null;
  };

  const readVideoBytesFromTarget = (targetPath: string | null | undefined): Uint8Array | undefined => {
    if (!targetPath || !fs.existsSync(targetPath)) {
      return undefined;
    }
    const st = fs.statSync(targetPath);
    if (st.isFile()) {
      return fs.readFileSync(targetPath);
    }
    if (st.isDirectory()) {
      const entries = fs.readdirSync(targetPath);
      const mediaFile =
        entries.find((f) => /\.(?:mp4|webm|mov)$/i.test(f)) ??
        entries.find((f) => {
          try {
            return fs.statSync(path.join(targetPath, f)).isFile();
          } catch {
            return false;
          }
        });
      if (mediaFile) {
        return fs.readFileSync(path.join(targetPath, mediaFile));
      }
    }
    return undefined;
  };

  return async (req: FlowVideoEditCloudExecRequest): Promise<FlowVideoEditCloudExecResult> => {
    assertFlowArgsMatchRealContract(req.argv);
    const iso = buildIsolatedFlowEnv({ managedRootDir: options.managedRootDir, ensureDirs: true });

    const hasOutFile = req.argv.includes("--out-file");
    const hasOutDir = req.argv.includes("--out-dir");
    const hasLegacyOut = req.argv.includes("--out");
    let autoTempOutDir: string | null = null;
    let effectiveArgv: readonly string[] = req.argv;

    if (!hasOutFile && !hasOutDir && !hasLegacyOut) {
      autoTempOutDir = fs.mkdtempSync(path.join(iso.cleanCwd, "r18-out-"));
      const jsonIdx = req.argv.indexOf("--json");
      const injectedFlags =
        req.kind === "video_extend"
          ? ["--out-file", path.join(autoTempOutDir, "extended.mp4")]
          : ["--out-dir", autoTempOutDir];
      effectiveArgv =
        jsonIdx >= 0
          ? [...req.argv.slice(0, jsonIdx), ...injectedFlags, ...req.argv.slice(jsonIdx)]
          : [...req.argv, ...injectedFlags];
      assertFlowArgsMatchRealContract(effectiveArgv);
    }

    try {
      let res: FlowCommandResult;
      try {
        res = await options.executor.run({
          executablePath: options.executablePath,
          argv: effectiveArgv,
          cwd: iso.cleanCwd,
          env: iso.env,
          timeoutMs: options.timeoutMs ?? GFLOW_DEFAULT_TIMEOUT_MS,
        });
      } catch (err) {
        return {
          ok: false,
          disconnected: true,
          errorMessage: sanitizeDisplayText(err instanceof Error ? err.message : String(err), 200),
        };
      }

      const parsed = parseJsonLoose(res.stdout) ?? parseJsonLoose(res.stderr);
      const remoteRef =
        typeof parsed?.media_id === "string" && parsed.media_id.trim()
          ? parsed.media_id.trim()
          : typeof parsed?.remote_id === "string" && parsed.remote_id.trim()
            ? parsed.remote_id.trim()
            : typeof parsed?.job_id === "string" && parsed.job_id.trim()
              ? parsed.job_id.trim()
              : null;
      const creditsUsed =
        typeof parsed?.credits_used === "number" && Number.isFinite(parsed.credits_used)
          ? parsed.credits_used
          : null;

      if (res.timedOut) {
        return {
          ok: false,
          timedOut: true,
          disconnected: true,
          remoteRef,
          creditsUsed,
          errorMessage: "调用 gflow 视频编辑/延长超时，已锁定结果不明（严禁盲目重投）。",
        };
      }

      if (res.exitCode !== 0) {
        const issue = classifyFlowCommandIssue(res);
        const preSubmitRejected =
          !remoteRef &&
          creditsUsed === null &&
          (res.exitCode === GFLOW_EXIT_CODE_CREDIT_CAP ||
            res.exitCode === 2 ||
            issue.kind === "auth_required" ||
            issue.kind === "unsupported_provider" ||
            issue.kind === "verification_required" ||
            parsed?.pre_submit_rejected === true ||
            parsed?.submitted === false);
        return {
          ok: false,
          ...(preSubmitRejected ? { preSubmitRejected: true } : { disconnected: true }),
          remoteRef,
          creditsUsed,
          errorCode:
            res.exitCode === GFLOW_EXIT_CODE_CREDIT_CAP
              ? HUB_ERROR_CODES.BUDGET_BLOCKED
              : issue.kind === "auth_required"
                ? HUB_ERROR_CODES.AUTH_REQUIRED
                : undefined,
          errorMessage: sanitizeDisplayText(res.stderr || res.stdout || `退出码 ${res.exitCode}`, 200),
        };
      }

      let outputBytes: Uint8Array | undefined;
      if (typeof parsed?.output_base64 === "string" && parsed.output_base64.trim()) {
        outputBytes = Buffer.from(parsed.output_base64.trim(), "base64");
      }

      const flagValue = (flag: string): string | null => {
        const idx = effectiveArgv.indexOf(flag);
        return idx >= 0 && typeof effectiveArgv[idx + 1] === "string" ? effectiveArgv[idx + 1]! : null;
      };

      if (!outputBytes) {
        outputBytes =
          readVideoBytesFromTarget(flagValue("--out-file")) ??
          readVideoBytesFromTarget(flagValue("--out-dir")) ??
          readVideoBytesFromTarget(flagValue("--out"));
      }
      if (!outputBytes && parsed) {
        const reportedPath =
          typeof parsed.output_path === "string"
            ? parsed.output_path
            : typeof parsed.file_path === "string"
              ? parsed.file_path
              : typeof parsed.path === "string"
                ? parsed.path
                : Array.isArray(parsed.files) && typeof parsed.files[0] === "string"
                  ? parsed.files[0]
                  : null;
        if (reportedPath) {
          const resolvedReported = path.isAbsolute(reportedPath)
            ? reportedPath
            : path.resolve(iso.cleanCwd, reportedPath);
          outputBytes = readVideoBytesFromTarget(resolvedReported);
        }
      }
      if (!outputBytes && autoTempOutDir) {
        outputBytes = readVideoBytesFromTarget(autoTempOutDir);
      }

      return {
        ok: true,
        remoteRef,
        creditsUsed,
        ...(outputBytes ? { outputBytes } : {}),
        durationSeconds:
          typeof parsed?.duration_seconds === "number" ? parsed.duration_seconds : undefined,
        resolution: typeof parsed?.resolution === "string" ? parsed.resolution : undefined,
        liveOnlineVerified: false,
      };
    } finally {
      if (autoTempOutDir) {
        try {
          fs.rmSync(autoTempOutDir, { recursive: true, force: true });
        } catch {
          // Ignore ephemeral cleanup failure
        }
      }
    }
  };
}
