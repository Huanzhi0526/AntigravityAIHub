import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  COLAB_METRIC_TRI_STATE_LABELS,
  COLAB_RECOGNITION_STATUS_LABELS,
  detectSensitivePatterns,
  sanitizeDisplayText,
  type ColabCliFingerprint,
  type ColabMetricTriState,
  type ColabNativeRecognitionSummary,
  type ColabPermissionScopeInfo,
  type ColabPlatformEvidenceInfo,
  type ColabRecognitionStatus,
  type ColabVersionCompatibility,
  type PlatformRuntimeSummary,
} from "../../shared/index.js";
import { ProcessColabExecRunner } from "./exec-runner.js";
import {
  locateColabCli,
  resolveColabLocatorOptions,
  type LocateColabCliOptions,
} from "./locator.js";
import { EmptyOwnedRuntimeLookup, classifyColabRuntime } from "./ownership.js";
import {
  detectColabAuthFailure,
  detectColabLogNotWritable,
  detectColabVersionCommandIncompatibility,
  parseColabSessionsOutput,
  parseColabStatusOutput,
  parseColabUsageOutput,
  parseColabVersionOutput,
  parseColabWhoamiOutput,
} from "./parser.js";
import type {
  ColabAuthMode,
  ColabCliExecResult,
  ColabCliLocateResult,
  ColabCliRunner,
  ColabParsedLocalStatus,
  ColabParsedUsage,
  ColabParsedWhoami,
  KnownOwnedRuntimeLookup,
} from "./types.js";
import { assertReadOnlyColabArgs } from "./whitelist.js";

/** Official target baseline verified against PyPI `google-colab-cli==0.8.1`. */
export const COLAB_TARGET_CLI_VERSION = "0.8.1";
const MAX_HASH_BINARY_BYTES = 50 * 1024 * 1024;
const DEFAULT_RECOGNITION_TIMEOUT_MS = 15_000;

function parseSemver(raw: string): { major: number; minor: number; patch: number } | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+._].*)?$/i.exec(raw.trim());
  if (!m) {
    return null;
  }
  const major = Number.parseInt(m[1]!, 10);
  const minor = Number.parseInt(m[2]!, 10);
  const patch = Number.parseInt(m[3]!, 10);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    return null;
  }
  return { major, minor, patch };
}

/**
 * Evaluates detected CLI version against the pinned target baseline (`0.8.1`).
 * `0.8.1` is an exact match; other `0.8.x` patches are patch-compatible (note required);
 * different major/minor versions or unparseable versions are flagged incompatible/unknown.
 */
export function classifyColabVersionCompatibility(
  detectedVersion: string | null,
  expectedVersion: string = COLAB_TARGET_CLI_VERSION,
): ColabVersionCompatibility {
  if (!detectedVersion || !detectedVersion.trim()) {
    return "unknown";
  }
  const detected = detectedVersion.trim();
  const expected = expectedVersion.trim();
  if (detected === expected) {
    return "exact_match";
  }
  const d = parseSemver(detected);
  const e = parseSemver(expected);
  if (!d || !e) {
    return "incompatible";
  }
  if (d.major === e.major && d.minor === e.minor) {
    return "patch_compatible";
  }
  return "incompatible";
}

function safeLocationLabel(rawLabel: string): string {
  const cleaned = sanitizeDisplayText(rawLabel, 96);
  if (detectSensitivePatterns(cleaned).length > 0) {
    return "本机 Colab CLI（路径已脱敏）";
  }
  return cleaned;
}

/**
 * Computes a sanitized fingerprint for a located Colab CLI binary without ever exposing raw paths.
 */
export function computeColabCliFingerprint(
  located: Extract<ColabCliLocateResult, { found: true }>,
  options: {
    platform?: NodeJS.Platform;
    readFileBytes?: (filePath: string) => Buffer;
  } = {},
): ColabCliFingerprint {
  const platform = options.platform ?? process.platform;
  const normalizedPath =
    platform === "win32" ? located.executablePath.toLowerCase() : located.executablePath;
  const pathFingerprint = createHash("sha256").update(normalizedPath).digest("hex").slice(0, 12);

  let binarySha256Prefix: string | null = null;
  let fileSizeBytes: number | null = null;

  try {
    if (options.readFileBytes) {
      const buf = options.readFileBytes(located.executablePath);
      fileSizeBytes = buf.byteLength;
      if (buf.byteLength <= MAX_HASH_BINARY_BYTES) {
        binarySha256Prefix = createHash("sha256").update(buf).digest("hex").slice(0, 12);
      }
    } else if (fs.existsSync(located.executablePath)) {
      const stat = fs.statSync(located.executablePath);
      if (stat.isFile()) {
        fileSizeBytes = stat.size;
        if (stat.size <= MAX_HASH_BINARY_BYTES) {
          const buf = fs.readFileSync(located.executablePath);
          binarySha256Prefix = createHash("sha256").update(buf).digest("hex").slice(0, 12);
        }
      }
    }
  } catch {
    // Fake/inaccessible binaries still keep a sanitized path fingerprint without crashing.
    binarySha256Prefix = null;
    fileSizeBytes = null;
  }

  return {
    binarySha256Prefix,
    pathFingerprint,
    source: located.source,
    locationLabel: safeLocationLabel(located.locationLabel),
    fileSizeBytes,
  };
}

/**
 * Builds truthful platform evidence without blanket-banning Windows and without ever
 * auto-unlocking execution/start/stop from read-only recognition.
 */
export function buildColabPlatformEvidence(
  platform: NodeJS.Platform | string,
  evidenceBasedAccepted: boolean,
): ColabPlatformEvidenceInfo {
  const upstreamOfficialSupport = platform === "linux" || platform === "darwin";
  if (platform === "win32") {
    return {
      platform,
      upstreamOfficialSupport: false,
      evidenceBasedAccepted,
      executionUnlocked: false,
      note: evidenceBasedAccepted
        ? "上游 google-colab-cli 0.8.1 支持声明仅列 Linux/macOS；本机 Windows 基于实测只读证据予以识别，但绝不因只读成功自动解锁执行/开停。"
        : "上游 google-colab-cli 0.8.1 支持声明仅列 Linux/macOS；本机按实际命令证据诊断，不因 Windows 平台名称一刀切。",
    };
  }
  return {
    platform,
    upstreamOfficialSupport,
    evidenceBasedAccepted,
    executionUnlocked: false,
    note: evidenceBasedAccepted
      ? "已完成只读命令识别；未完成受监督开停验证（R08）前保持执行锁定。"
      : "尚未通过只读识别检查；保持执行锁定。",
  };
}

export function buildColabPermissionScopeInfo(
  whoami: ColabParsedWhoami | null,
  fallbackAlias = "未核实账号",
): ColabPermissionScopeInfo | null {
  if (!whoami) {
    return null;
  }
  const safeAlias =
    detectSensitivePatterns(whoami.maskedAccountAlias).length > 0
      ? sanitizeDisplayText(fallbackAlias, 48)
      : whoami.maskedAccountAlias;
  return {
    authProvider: whoami.authProvider || null,
    maskedAccountAlias: safeAlias,
    accountVerified: whoami.accountVerified,
    expiresIn: whoami.expiresIn,
    hasColaboratoryScope: whoami.hasColaboratoryScope,
    hasEmailScope: whoami.hasEmailScope,
    readOnlyCheckOnly: true,
  };
}

/**
 * Converts a verified numeric reading into the explicit tri-state (`zero` vs `present`).
 * Note: callers MUST use `no_record` when no query/sample exists and `query_failed` on errors.
 */
export function classifyVerifiedNumericTriState(value: number): "zero" | "present" {
  return value === 0 ? "zero" : "present";
}

export function makeColabRecognitionSummary(params: {
  status: Exclude<ColabRecognitionStatus, "verified_executable">;
  usageTriState: ColabMetricTriState;
  expectedVersion?: string;
  detectedVersion: string | null;
  versionCompatibility: ColabVersionCompatibility;
  fingerprint: ColabCliFingerprint | null;
  permissionScope: ColabPermissionScopeInfo | null;
  platform: NodeJS.Platform | string;
  evidenceBasedAccepted: boolean;
  diagnosticReason: string;
  nextAction: string;
  checkedAt: string;
  commandsExecuted: string[];
}): ColabNativeRecognitionSummary {
  const expectedVersion = params.expectedVersion ?? COLAB_TARGET_CLI_VERSION;
  return {
    status: params.status,
    statusLabel: COLAB_RECOGNITION_STATUS_LABELS[params.status],
    usageTriState: params.usageTriState,
    usageTriStateLabel: COLAB_METRIC_TRI_STATE_LABELS[params.usageTriState],
    expectedVersion,
    detectedVersion: params.detectedVersion,
    versionCompatibility: params.versionCompatibility,
    versionProbeCommand: "version",
    fingerprint: params.fingerprint,
    permissionScope: params.permissionScope,
    platformEvidence: buildColabPlatformEvidence(params.platform, params.evidenceBasedAccepted),
    existingConfigPreserved: true,
    // R02 invariant: read-only recognition NEVER unlocks start/stop/exec!
    executionUnlocked: false,
    diagnosticReason: sanitizeDisplayText(params.diagnosticReason, 220),
    nextAction: sanitizeDisplayText(params.nextAction, 220),
    checkedAt: params.checkedAt,
    commandsExecuted: [...params.commandsExecuted],
  };
}

export interface RecognizeLocalColabCliOptions {
  locatorOptions?: LocateColabCliOptions;
  runner?: ColabCliRunner;
  authMode?: ColabAuthMode;
  timeoutMs?: number;
  expectedVersion?: string;
  platform?: NodeJS.Platform;
  now?: () => Date;
  readFileBytes?: (filePath: string) => Buffer;
  ownedRuntimeLookup?: KnownOwnedRuntimeLookup;
  projectId?: string | null;
}

export interface ColabNativeRecognitionReport {
  recognition: ColabNativeRecognitionSummary;
  located: ColabCliLocateResult;
  usage: ColabParsedUsage | null;
  whoami: ColabParsedWhoami | null;
  runtimes: PlatformRuntimeSummary[];
  runtimeListStatus: "verified" | "unknown";
  sampledAt: string | null;
  warnings: string[];
}

function withAuth(authMode: ColabAuthMode | undefined, args: readonly string[]): string[] {
  return authMode ? [`--auth=${authMode}`, ...args] : [...args];
}

/**
 * Unified, strictly read-only trusted Colab CLI recognition used by:
 * - Hub server startup (`src/server/index.ts`)
 * - `ColabReadOnlyAdapter` (`src/adapters/colab/adapter.ts`)
 * - Read-only parity verifier (`scripts/verify-colab-readonly.ts`)
 * - Future R07/R08 installation & supervised verification flows
 *
 * Guarantees:
 * - Zero env-var requirement (`AI_HUB_COLAB_CLI_PATH` is optional)
 * - Uses `colab version` (never top-level `--version`, which 0.8.1 rejects)
 * - Strictly distinguishes 5 diagnostic states:
 *   `not_found` | `log_not_writable` | `not_logged_in` | `version_incompatible` | `readonly_only`
 * - Zero mutation of user's existing CLI installation, config, or login state
 * - Never auto-unlocks execution / start / stop (`executionUnlocked: false`)
 */
export async function recognizeLocalColabCli(
  options: RecognizeLocalColabCliOptions = {},
): Promise<ColabNativeRecognitionReport> {
  const platform = options.platform ?? options.locatorOptions?.platform ?? process.platform;
  const expectedVersion = options.expectedVersion ?? COLAB_TARGET_CLI_VERSION;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RECOGNITION_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const checkedAt = now().toISOString();
  const resolvedLocator = resolveColabLocatorOptions({
    platform,
    ...options.locatorOptions,
  });

  const runner: ColabCliRunner =
    options.runner ??
    new ProcessColabExecRunner({
      locateOptions: resolvedLocator,
      readOnlyStrict: true,
    });

  const hasExplicitOnDiskTarget = Boolean(
    resolvedLocator.explicitExecutablePath &&
      fs.existsSync(resolvedLocator.explicitExecutablePath),
  );
  const located =
    options.runner && !hasExplicitOnDiskTarget
      ? await runner.locate()
      : locateColabCli(resolvedLocator);
  if (!located.found) {
    return {
      recognition: makeColabRecognitionSummary({
        status: "not_found",
        usageTriState: "no_record",
        expectedVersion,
        detectedVersion: null,
        versionCompatibility: "unknown",
        fingerprint: null,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: `未检测到本机 colab 可执行文件（已检索：${located.checkedHints.join("、")}）。`,
        nextAction: "可按需准备官方 google-colab-cli 0.8.1，或在系统 PATH 可见后点击「重新检查」。",
        checkedAt,
        commandsExecuted: [],
      }),
      located,
      usage: null,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt: null,
      warnings: [],
    };
  }

  const fingerprint = computeColabCliFingerprint(located, {
    platform,
    readFileBytes: options.readFileBytes,
  });
  const commandsExecuted: string[] = [];

  const execSafe = async (args: readonly string[]): Promise<ColabCliExecResult> => {
    const safeArgs = assertReadOnlyColabArgs(args);
    commandsExecuted.push(safeArgs.join(" "));
    return runner.exec(located.executablePath, safeArgs, { timeoutMs });
  };

  // 1. Official 0.8.1 uses `colab version` (does NOT accept top-level `--version`).
  const versionRes = await execSafe(["version"]);
  if (versionRes.spawnErrorCode === "ENOENT") {
    return {
      recognition: makeColabRecognitionSummary({
        status: "not_found",
        usageTriState: "no_record",
        expectedVersion,
        detectedVersion: null,
        versionCompatibility: "unknown",
        fingerprint: null,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: "定位到的 Colab CLI 可执行文件无法访问（ENOENT）。",
        nextAction: "请确认本机 google-colab-cli 是否完整安装后点击「重新检查」。",
        checkedAt,
        commandsExecuted,
      }),
      located: {
        found: false,
        locationLabel: "可执行文件不可访问（ENOENT）",
        checkedHints: ["PATH", "~/.local/bin/"],
      },
      usage: null,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt: null,
      warnings: [],
    };
  }

  const versionLogErr = detectColabLogNotWritable(
    versionRes.stdout,
    versionRes.stderr,
    versionRes.exitCode,
    versionRes.spawnErrorCode,
  );
  if (versionLogErr.isLogNotWritable) {
    return {
      recognition: makeColabRecognitionSummary({
        status: "log_not_writable",
        usageTriState: "query_failed",
        expectedVersion,
        detectedVersion: null,
        versionCompatibility: "unknown",
        fingerprint,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: versionLogErr.reason,
        nextAction: versionLogErr.nextAction,
        checkedAt,
        commandsExecuted,
      }),
      located,
      usage: null,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt: null,
      warnings: [],
    };
  }

  const versionAuthErr = detectColabAuthFailure(
    versionRes.stdout,
    versionRes.stderr,
    versionRes.exitCode,
  );
  if (versionAuthErr.isAuthError) {
    return {
      recognition: makeColabRecognitionSummary({
        status: "not_logged_in",
        usageTriState: "query_failed",
        expectedVersion,
        detectedVersion: null,
        versionCompatibility: "unknown",
        fingerprint,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: versionAuthErr.reason,
        nextAction: versionAuthErr.nextAction,
        checkedAt,
        commandsExecuted,
      }),
      located,
      usage: null,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt: null,
      warnings: [],
    };
  }

  const versionCmdIncompat = detectColabVersionCommandIncompatibility(
    versionRes.stdout,
    versionRes.stderr,
    versionRes.exitCode,
  );
  if (versionCmdIncompat.isCommandIncompatible) {
    return {
      recognition: makeColabRecognitionSummary({
        status: "version_incompatible",
        usageTriState: "query_failed",
        expectedVersion,
        detectedVersion: null,
        versionCompatibility: "incompatible",
        fingerprint,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: versionCmdIncompat.reason,
        nextAction: `请保留当前环境并在受管目录并行核验 google-colab-cli ${expectedVersion}（绝不覆盖您现有安装）。`,
        checkedAt,
        commandsExecuted,
      }),
      located,
      usage: null,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt: null,
      warnings: [],
    };
  }

  let detectedVersion =
    !versionRes.timedOut && versionRes.exitCode === 0
      ? parseColabVersionOutput(versionRes.stdout, versionRes.stderr)
      : null;

  if (!detectedVersion) {
    const helpRes = await execSafe(["--help"]);
    const helpLogErr = detectColabLogNotWritable(
      helpRes.stdout,
      helpRes.stderr,
      helpRes.exitCode,
      helpRes.spawnErrorCode,
    );
    if (helpLogErr.isLogNotWritable) {
      return {
        recognition: makeColabRecognitionSummary({
          status: "log_not_writable",
          usageTriState: "query_failed",
          expectedVersion,
          detectedVersion: null,
          versionCompatibility: "unknown",
          fingerprint,
          permissionScope: null,
          platform,
          evidenceBasedAccepted: false,
          diagnosticReason: helpLogErr.reason,
          nextAction: helpLogErr.nextAction,
          checkedAt,
          commandsExecuted,
        }),
        located,
        usage: null,
        whoami: null,
        runtimes: [],
        runtimeListStatus: "unknown",
        sampledAt: null,
        warnings: [],
      };
    }
    if (!helpRes.timedOut && helpRes.exitCode === 0) {
      detectedVersion = parseColabVersionOutput(helpRes.stdout, helpRes.stderr);
    }
  }

  const versionCompatibility = classifyColabVersionCompatibility(detectedVersion, expectedVersion);

  // 2. Read-only `usage` check
  const usageRes = await execSafe(withAuth(options.authMode, ["usage"]));
  const usageLogErr = detectColabLogNotWritable(
    usageRes.stdout,
    usageRes.stderr,
    usageRes.exitCode,
    usageRes.spawnErrorCode,
  );
  if (usageLogErr.isLogNotWritable) {
    return {
      recognition: makeColabRecognitionSummary({
        status: "log_not_writable",
        usageTriState: "query_failed",
        expectedVersion,
        detectedVersion,
        versionCompatibility,
        fingerprint,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: usageLogErr.reason,
        nextAction: usageLogErr.nextAction,
        checkedAt,
        commandsExecuted,
      }),
      located,
      usage: null,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt: null,
      warnings: [],
    };
  }

  const usageAuthErr = detectColabAuthFailure(
    usageRes.stdout,
    usageRes.stderr,
    usageRes.exitCode,
  );
  if (usageAuthErr.isAuthError) {
    return {
      recognition: makeColabRecognitionSummary({
        status: "not_logged_in",
        usageTriState: "query_failed",
        expectedVersion,
        detectedVersion,
        versionCompatibility,
        fingerprint,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: usageAuthErr.reason,
        nextAction: usageAuthErr.nextAction,
        checkedAt,
        commandsExecuted,
      }),
      located,
      usage: null,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt: null,
      warnings: [],
    };
  }

  if (versionCompatibility === "incompatible" && (usageRes.exitCode !== 0 || usageRes.timedOut)) {
    return {
      recognition: makeColabRecognitionSummary({
        status: "version_incompatible",
        usageTriState: "query_failed",
        expectedVersion,
        detectedVersion,
        versionCompatibility,
        fingerprint,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: `检测到本机 Colab CLI 版本 ${detectedVersion ?? "未知"} 与目标基线 ${expectedVersion} 不兼容。`,
        nextAction: `请保留当前环境并在受管目录并行核验 google-colab-cli ${expectedVersion}（绝不覆盖您现有安装）。`,
        checkedAt,
        commandsExecuted,
      }),
      located,
      usage: null,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt: null,
      warnings: [],
    };
  }

  if (usageRes.timedOut || usageRes.exitCode !== 0) {
    const detail = usageRes.timedOut
      ? `colab usage 查询超时（>${timeoutMs}ms）`
      : `colab usage 退出码 ${usageRes.exitCode ?? "unknown"}`;
    return {
      recognition: makeColabRecognitionSummary({
        status: versionCompatibility === "incompatible" ? "version_incompatible" : "readonly_only",
        usageTriState: "query_failed",
        expectedVersion,
        detectedVersion,
        versionCompatibility,
        fingerprint,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: `已找到 Colab CLI，但只读查询失败：${detail}。`,
        nextAction: "请检查网络状态后重试重新检查；本次失败未执行任何算力创建或扣费。",
        checkedAt,
        commandsExecuted,
      }),
      located,
      usage: null,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt: null,
      warnings: [],
    };
  }

  const parsedUsage = parseColabUsageOutput(usageRes.stdout);
  const sampledAt = now().toISOString();
  if (!parsedUsage.ok) {
    return {
      recognition: makeColabRecognitionSummary({
        status: "version_incompatible",
        usageTriState: "query_failed",
        expectedVersion,
        detectedVersion,
        versionCompatibility,
        fingerprint,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: parsedUsage.reason,
        nextAction: `请核对 google-colab-cli 版本（当前基线 ${expectedVersion}）并避免根据未知数值做决策。`,
        checkedAt,
        commandsExecuted,
      }),
      located,
      usage: null,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt,
      warnings: [parsedUsage.reason],
    };
  }

  // 3. Query `sessions` and `whoami` in parallel (strictly read-only).
  const [sessionsRes, whoamiRes] = await Promise.all([
    execSafe(withAuth(options.authMode, ["sessions"])),
    execSafe(withAuth(options.authMode, ["whoami"])),
  ]);

  const whoamiLogErr = detectColabLogNotWritable(
    whoamiRes.stdout,
    whoamiRes.stderr,
    whoamiRes.exitCode,
    whoamiRes.spawnErrorCode,
  );
  if (whoamiLogErr.isLogNotWritable) {
    return {
      recognition: makeColabRecognitionSummary({
        status: "log_not_writable",
        usageTriState: "query_failed",
        expectedVersion,
        detectedVersion,
        versionCompatibility,
        fingerprint,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: whoamiLogErr.reason,
        nextAction: whoamiLogErr.nextAction,
        checkedAt,
        commandsExecuted,
      }),
      located,
      usage: parsedUsage.data,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt,
      warnings: [],
    };
  }

  const whoamiAuthErr =
    !whoamiRes.timedOut && whoamiRes.exitCode !== 0
      ? detectColabAuthFailure(whoamiRes.stdout, whoamiRes.stderr, whoamiRes.exitCode)
      : { isAuthError: false, reason: "", nextAction: "" };
  if (whoamiAuthErr.isAuthError) {
    return {
      recognition: makeColabRecognitionSummary({
        status: "not_logged_in",
        usageTriState: "query_failed",
        expectedVersion,
        detectedVersion,
        versionCompatibility,
        fingerprint,
        permissionScope: null,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: whoamiAuthErr.reason,
        nextAction: whoamiAuthErr.nextAction,
        checkedAt,
        commandsExecuted,
      }),
      located,
      usage: parsedUsage.data,
      whoami: null,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt,
      warnings: [],
    };
  }

  const parsedWhoami =
    !whoamiRes.timedOut && whoamiRes.exitCode === 0
      ? parseColabWhoamiOutput(whoamiRes.stdout)
      : null;
  const whoami = parsedWhoami && parsedWhoami.ok ? parsedWhoami.data : null;
  const permissionScope = buildColabPermissionScopeInfo(whoami);

  const sessionsAuthErr = detectColabAuthFailure(
    sessionsRes.stdout,
    sessionsRes.stderr,
    sessionsRes.exitCode,
  );
  if (sessionsAuthErr.isAuthError) {
    return {
      recognition: makeColabRecognitionSummary({
        status: "not_logged_in",
        usageTriState: "query_failed",
        expectedVersion,
        detectedVersion,
        versionCompatibility,
        fingerprint,
        permissionScope,
        platform,
        evidenceBasedAccepted: false,
        diagnosticReason: sessionsAuthErr.reason,
        nextAction: sessionsAuthErr.nextAction,
        checkedAt,
        commandsExecuted,
      }),
      located,
      usage: parsedUsage.data,
      whoami,
      runtimes: [],
      runtimeListStatus: "unknown",
      sampledAt,
      warnings: [],
    };
  }

  const warnings: string[] = [];
  let runtimes: PlatformRuntimeSummary[] = [];
  let runtimeListStatus: "verified" | "unknown" = "unknown";

  if (!sessionsRes.timedOut && sessionsRes.exitCode === 0) {
    const parsedSessions = parseColabSessionsOutput(sessionsRes.stdout);
    if (parsedSessions.ok) {
      let localStatuses = new Map<string, ColabParsedLocalStatus>();
      let localStatusAvailable = true;
      if (parsedSessions.data.some((s) => s.hasLocalRecord)) {
        const statusRes = await execSafe(withAuth(options.authMode, ["status"]));
        if (!statusRes.timedOut && statusRes.exitCode === 0) {
          const parsedStatus = parseColabStatusOutput(statusRes.stdout);
          if (parsedStatus.ok) {
            localStatuses = parsedStatus.data;
          } else {
            localStatusAvailable = false;
            warnings.push("colab status 输出格式异常，已保守标为归属未知（禁停）。");
          }
        } else {
          localStatusAvailable = false;
          warnings.push("colab status 查询失败或超时，已保守标为归属未知（禁停）。");
        }
      }
      const lookup = options.ownedRuntimeLookup ?? new EmptyOwnedRuntimeLookup();
      for (const session of parsedSessions.data) {
        runtimes.push(
          await classifyColabRuntime({
            projectId: options.projectId ?? null,
            session,
            localStatus: localStatuses.get(session.endpoint),
            localStatusAvailable,
            lookup,
          }),
        );
      }
      runtimeListStatus = "verified";
    } else {
      warnings.push(parsedSessions.reason);
    }
  } else {
    warnings.push("colab sessions 查询失败或超时，实例归属标记为未知。");
  }

  const usageTriState: ColabMetricTriState =
    parsedUsage.data.totalCu === 0 && parsedUsage.data.burnRateCuPerHour === 0 ? "zero" : "present";

  const finalStatus: Exclude<ColabRecognitionStatus, "verified_executable"> =
    versionCompatibility === "incompatible" ? "version_incompatible" : "readonly_only";

  const diagnosticReason =
    finalStatus === "version_incompatible"
      ? `检测到 Colab CLI 版本 ${detectedVersion ?? "未知"} 与目标基线 ${expectedVersion} 不兼容；当前仅保留只读观测并锁定执行。`
      : versionCompatibility === "patch_compatible"
        ? `已复用本机 Colab CLI v${detectedVersion}（与目标 ${expectedVersion} 同属 0.8.x 兼容补丁）；仅完成只读识别，尚未通过受监督开停验证（R08）。`
        : `已复用本机官方 Colab CLI v${detectedVersion ?? expectedVersion} 并完成只读核对（version/usage/sessions/whoami）；未解锁执行/开停。`;

  const nextAction =
    finalStatus === "version_incompatible"
      ? `请保留当前环境，后续在受管目录准备 google-colab-cli ${expectedVersion}；未核验前保持执行锁定。`
      : "只读查询已可用。如需启动/停止实例或运行脚本，必须另行完成受监督开停验证（R08）并获得明确授权。";

  return {
    recognition: makeColabRecognitionSummary({
      status: finalStatus,
      usageTriState,
      expectedVersion,
      detectedVersion,
      versionCompatibility,
      fingerprint,
      permissionScope,
      platform,
      evidenceBasedAccepted: finalStatus === "readonly_only",
      diagnosticReason,
      nextAction,
      checkedAt,
      commandsExecuted,
    }),
    located,
    usage: parsedUsage.data,
    whoami,
    runtimes,
    runtimeListStatus,
    sampledAt,
    warnings,
  };
}
