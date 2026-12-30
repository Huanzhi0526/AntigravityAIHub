import {
  CAPABILITY_LEVEL_LABELS,
  CONNECTION_STATUS_LABELS,
  HUB_ERROR_CODES,
  sanitizeDisplayText,
  type ColabCliFingerprint,
  type ColabMetricTriState,
  type ColabNativeRecognitionSummary,
  type ColabPermissionScopeInfo,
  type ColabUsageSample,
  type ColabVersionCompatibility,
  type HubErrorPayload,
  type PlatformDependencyInfo,
  type PlatformDependencyVersionStatus,
  type PlatformMetric,
  type PlatformRuntimeSummary,
  type PlatformStatusSummary,
} from "../../shared/index.js";
import type { AdapterReadOnlyContext, PlatformAdapter } from "../types.js";
import { ColabReadOnlyCacheStore } from "./cache.js";
import { ProcessColabExecRunner } from "./exec-runner.js";
import { resolveColabLocatorOptions } from "./locator.js";
import {
  COLAB_TARGET_CLI_VERSION,
  buildColabPermissionScopeInfo,
  classifyColabVersionCompatibility,
  classifyVerifiedNumericTriState,
  computeColabCliFingerprint,
  makeColabRecognitionSummary,
} from "./native-recognition.js";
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
  ColabCliRunner,
  ColabParsedLocalStatus,
  ColabParsedWhoami,
  ColabReadOnlyAdapterOptions,
  KnownOwnedRuntimeLookup,
} from "./types.js";
import { COLAB_OFFICIAL_VERIFY_URL } from "./types.js";
import { assertReadOnlyColabArgs } from "./whitelist.js";

export const COLAB_OFFICIAL_URL = COLAB_OFFICIAL_VERIFY_URL;
export const COLAB_BALANCE_DISCLOSURE =
  "账户混合总余额（含订阅与各类可用额度，非纯赠额）；不可假定仅扣除单一赠额池。";
export const COLAB_CAPABILITY_DISCLAIMER =
  "Windows 只读查询成功不代表算力创建/执行/释放能力已验证（待 T09 / Issue #10 独立核验）；当前仅开放只读查询，创建/执行/停机操作已硬性禁用。";
export const COLAB_INSTALL_GUIDE =
  "请在本机终端执行 `uv tool install google-colab-cli` 或 `pip install google-colab-cli` 安装官方 Colab CLI，再点击「刷新状态」。";

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_FRESH_TTL_MS = 15_000;

function makeUnknownMetrics(triState: ColabMetricTriState = "no_record"): PlatformMetric[] {
  return [
    {
      key: "total_cu",
      label: "账户总 CU（非纯赠额）",
      value: null,
      displayValue: "未知",
      unit: "CU",
      source: "unknown",
      freshness: "unverified",
      note: COLAB_BALANCE_DISCLOSURE,
      triState,
    },
    {
      key: "burn_rate",
      label: "总消耗速率",
      value: null,
      displayValue: "未知",
      unit: "CU/h",
      source: "unknown",
      freshness: "unverified",
      triState,
    },
    {
      key: "active_runtimes",
      label: "活动实例",
      value: null,
      displayValue: "未知",
      unit: "个",
      source: "unknown",
      freshness: "unverified",
      triState,
    },
  ];
}

function toDependencyVersionStatus(
  compatibility: ColabVersionCompatibility,
  installed: boolean,
): PlatformDependencyVersionStatus {
  if (!installed) {
    return "not_installed";
  }
  if (compatibility === "exact_match" || compatibility === "patch_compatible") {
    return "pinned_match";
  }
  if (compatibility === "incompatible") {
    return "version_mismatch";
  }
  return "version_unknown";
}

export class ColabReadOnlyAdapter implements PlatformAdapter {
  readonly id = "colab" as const;
  readonly displayName = "Google Colab";
  readonly officialUrl = COLAB_OFFICIAL_URL;

  private readonly runner: ColabCliRunner;
  private readonly ownedRuntimeLookup: KnownOwnedRuntimeLookup;
  private readonly cache: ColabReadOnlyCacheStore;
  private readonly commandTimeoutMs: number;
  private readonly freshTtlMs: number;
  private readonly authMode?: ColabAuthMode;
  private readonly expectedVersion: string;
  private readonly platform: NodeJS.Platform;
  private readonly readFileBytes?: (filePath: string) => Buffer;
  private readonly now: () => Date;
  private readonly versionCache = new Map<string, string | null>();
  private readonly lastObservedVersion = new Map<string, string | null>();

  getLastObservedVersion(executablePath?: string | null): { probed: boolean; version: string | null } {
    if (executablePath && this.lastObservedVersion.has(executablePath)) {
      return { probed: true, version: this.lastObservedVersion.get(executablePath) ?? null };
    }
    if (!executablePath) {
      for (const [, version] of this.lastObservedVersion.entries()) {
        return { probed: true, version };
      }
    }
    return { probed: false, version: null };
  }

  constructor(options: ColabReadOnlyAdapterOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.runner =
      options.runner ??
      new ProcessColabExecRunner({
        locateOptions: resolveColabLocatorOptions({ platform: this.platform }),
        readOnlyStrict: true,
      });
    this.ownedRuntimeLookup = options.ownedRuntimeLookup ?? new EmptyOwnedRuntimeLookup();
    this.cache = new ColabReadOnlyCacheStore(options.cacheFilePath);
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.freshTtlMs = options.freshTtlMs ?? DEFAULT_FRESH_TTL_MS;
    this.authMode = options.authMode;
    this.expectedVersion = options.expectedVersion ?? COLAB_TARGET_CLI_VERSION;
    this.readFileBytes = options.readFileBytes;
    this.now = options.now ?? (() => new Date());
  }

  async getStatus(context: AdapterReadOnlyContext): Promise<PlatformStatusSummary> {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const cached = this.cache.get(context.projectId);

    if (!context.refresh && cached && this.freshTtlMs > 0 && nowMs - cached.cachedAtMs < this.freshTtlMs) {
      const history = cached.usageHistory ?? cached.summary.usageHistory ?? [];
      return {
        ...cached.summary,
        usageHistory: history,
        hasEnoughHistoryForChart: history.length >= 2,
      };
    }

    const checkedAt = nowDate.toISOString();
    const commandsExecuted: string[] = [];
    const execTracked = async (
      executablePath: string,
      args: readonly string[],
    ): Promise<ColabCliExecResult> => {
      const safeArgs = assertReadOnlyColabArgs(args);
      commandsExecuted.push(safeArgs.join(" "));
      return this.runner.exec(executablePath, safeArgs, {
        timeoutMs: this.commandTimeoutMs,
      });
    };

    const located = await this.runner.locate();
    if (!located.found) {
      return this.buildNotInstalledSummary(located.locationLabel, located.checkedHints, checkedAt);
    }

    const executablePath = located.executablePath;
    const fingerprint = computeColabCliFingerprint(located, {
      platform: this.platform,
      readFileBytes: this.readFileBytes,
    });

    // R02 (#50): Probe `colab version` FIRST (0.8.1 rejects top-level `--version`),
    // so log_not_writable and version_incompatible are cleanly classified BEFORE running usage.
    const versionProbe = await this.resolveCliVersionDetailed(executablePath, execTracked);
    if (versionProbe.spawnErrorCode === "ENOENT") {
      return this.buildNotInstalledSummary(
        "可执行文件不可访问（ENOENT）",
        ["PATH", "~/.local/bin/"],
        checkedAt,
        commandsExecuted,
      );
    }

    if (versionProbe.logNotWritable) {
      const dep: PlatformDependencyInfo = {
        name: "google-colab-cli",
        installed: true,
        version: null,
        locationLabel: located.locationLabel,
      };
      return this.buildLogNotWritableSummary(
        dep,
        fingerprint,
        versionProbe.logNotWritable.reason,
        versionProbe.logNotWritable.nextAction,
        checkedAt,
        commandsExecuted,
      );
    }

    if (versionProbe.authFailure) {
      const dep: PlatformDependencyInfo = {
        name: "google-colab-cli",
        installed: true,
        version: null,
        locationLabel: located.locationLabel,
      };
      return this.buildAuthRequiredSummary(
        dep,
        fingerprint,
        "unknown",
        versionProbe.authFailure.reason,
        versionProbe.authFailure.nextAction,
        checkedAt,
        commandsExecuted,
      );
    }

    if (versionProbe.commandIncompatible) {
      const dep: PlatformDependencyInfo = {
        name: "google-colab-cli",
        installed: true,
        version: null,
        versionStatus: "version_mismatch",
        locationLabel: located.locationLabel,
      };
      return this.buildVersionIncompatibleSummary(
        dep,
        fingerprint,
        versionProbe.commandIncompatible.reason,
        checkedAt,
        commandsExecuted,
      );
    }

    const cliVersion = versionProbe.version;
    const versionCompatibility = classifyColabVersionCompatibility(
      cliVersion,
      this.expectedVersion,
    );

    const dependency: PlatformDependencyInfo = {
      name: "google-colab-cli",
      installed: true,
      version: cliVersion,
      versionStatus: toDependencyVersionStatus(versionCompatibility, true),
      locationLabel: located.locationLabel,
    };

    const usageResult = await execTracked(executablePath, this.withAuth(["usage"]));

    if (usageResult.spawnErrorCode === "ENOENT") {
      return this.buildNotInstalledSummary(
        "可执行文件不可访问（ENOENT）",
        ["PATH", "~/.local/bin/"],
        checkedAt,
        commandsExecuted,
      );
    }

    const usageLogFailure = detectColabLogNotWritable(
      usageResult.stdout,
      usageResult.stderr,
      usageResult.exitCode,
      usageResult.spawnErrorCode,
    );
    if (usageLogFailure.isLogNotWritable) {
      return this.buildLogNotWritableSummary(
        dependency,
        fingerprint,
        usageLogFailure.reason,
        usageLogFailure.nextAction,
        checkedAt,
        commandsExecuted,
      );
    }

    if (usageResult.timedOut) {
      const timeoutError: HubErrorPayload = {
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `本机 Colab CLI 用量查询超时（超过 ${this.commandTimeoutMs}ms，已清理子进程）。`,
        retryable: true,
        possibleCharge: false,
        nextAction:
          "请检查本机网络与 Colab 服务连通性后重试刷新；本次查询超时未触发任何算力创建或扣费。",
      };
      if (cached) {
        return this.cache.toStaleSummary(cached, timeoutError);
      }
      return this.buildTransientFailureSummary(
        dependency,
        fingerprint,
        versionCompatibility,
        timeoutError,
        checkedAt,
        commandsExecuted,
      );
    }

    const usageAuthFailure = detectColabAuthFailure(
      usageResult.stdout,
      usageResult.stderr,
      usageResult.exitCode,
    );
    if (usageAuthFailure.isAuthError) {
      return this.buildAuthRequiredSummary(
        dependency,
        fingerprint,
        versionCompatibility,
        usageAuthFailure.reason,
        usageAuthFailure.nextAction,
        checkedAt,
        commandsExecuted,
      );
    }

    if (usageResult.exitCode !== 0) {
      if (versionCompatibility === "incompatible") {
        return this.buildVersionIncompatibleSummary(
          dependency,
          fingerprint,
          `检测到本机 Colab CLI 版本 ${cliVersion ?? "未知"} 与目标基线 ${this.expectedVersion} 不兼容，且用量查询失败（退出码 ${usageResult.exitCode ?? "unknown"}）。`,
          checkedAt,
          commandsExecuted,
        );
      }
      const detail = sanitizeDisplayText(
        usageResult.stderr.trim() || usageResult.stdout.trim() || "未知 CLI 执行错误",
        140,
      );
      const failureError: HubErrorPayload = {
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `本机 Colab CLI 用量查询失败（退出码 ${usageResult.exitCode ?? "unknown"}）：${detail}`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请检查本机网络状态或稍后重试刷新；其他平台仍可正常使用。",
      };
      if (cached) {
        return this.cache.toStaleSummary(cached, failureError);
      }
      return this.buildTransientFailureSummary(
        dependency,
        fingerprint,
        versionCompatibility,
        failureError,
        checkedAt,
        commandsExecuted,
      );
    }

    const parsedUsage = parseColabUsageOutput(usageResult.stdout);
    const sampledAt = this.now().toISOString();

    if (!parsedUsage.ok) {
      return this.buildFormatChangedSummary(
        dependency,
        fingerprint,
        versionCompatibility,
        sampledAt,
        parsedUsage.reason,
        commandsExecuted,
      );
    }

    // `usage` succeeded & parsed cleanly. Query server-side `sessions` and `whoami` in parallel.
    const [sessionsResult, whoamiResult] = await Promise.all([
      execTracked(executablePath, this.withAuth(["sessions"])),
      execTracked(executablePath, this.withAuth(["whoami"])),
    ]);

    const whoamiLogFailure = detectColabLogNotWritable(
      whoamiResult.stdout,
      whoamiResult.stderr,
      whoamiResult.exitCode,
      whoamiResult.spawnErrorCode,
    );
    if (whoamiLogFailure.isLogNotWritable) {
      return this.buildLogNotWritableSummary(
        dependency,
        fingerprint,
        whoamiLogFailure.reason,
        whoamiLogFailure.nextAction,
        sampledAt,
        commandsExecuted,
      );
    }

    // Check if `whoami` explicitly exposed auth revocation
    if (whoamiResult.exitCode !== 0 && !whoamiResult.timedOut) {
      const whoamiAuth = detectColabAuthFailure(
        whoamiResult.stdout,
        whoamiResult.stderr,
        whoamiResult.exitCode,
      );
      if (whoamiAuth.isAuthError) {
        return this.buildAuthRequiredSummary(
          dependency,
          fingerprint,
          versionCompatibility,
          whoamiAuth.reason,
          whoamiAuth.nextAction,
          sampledAt,
          commandsExecuted,
        );
      }
    }

    // Check if `sessions` timed out or failed
    if (sessionsResult.timedOut) {
      const timeoutError: HubErrorPayload = {
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `本机 Colab CLI 实例列表查询超时（超过 ${this.commandTimeoutMs}ms，已清理子进程）。`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请稍后重试刷新以核对活动实例；本次超时未产生任何创建或停机副作用。",
      };
      if (cached) {
        return this.cache.toStaleSummary(cached, timeoutError);
      }
      return this.buildPartialVerifiedSummary({
        dependency,
        fingerprint,
        versionCompatibility,
        sampledAt,
        parsedUsage: parsedUsage.data,
        whoamiResult,
        runtimeListStatus: "unknown",
        runtimes: [],
        degradationError: timeoutError,
        extraWarnings: ["活动实例列表查询超时，未能核实各实例归属；严禁在归属未核实前执行任何停机。"],
        existingHistory: [],
        commandsExecuted,
      });
    }

    const sessionsAuth = detectColabAuthFailure(
      sessionsResult.stdout,
      sessionsResult.stderr,
      sessionsResult.exitCode,
    );
    if (sessionsAuth.isAuthError) {
      return this.buildAuthRequiredSummary(
        dependency,
        fingerprint,
        versionCompatibility,
        sessionsAuth.reason,
        sessionsAuth.nextAction,
        sampledAt,
        commandsExecuted,
      );
    }

    if (sessionsResult.exitCode !== 0) {
      const detail = sanitizeDisplayText(
        sessionsResult.stderr.trim() || sessionsResult.stdout.trim() || "未知错误",
        140,
      );
      const sessionsErr: HubErrorPayload = {
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: `本机 Colab CLI 实例列表查询失败（退出码 ${sessionsResult.exitCode ?? "unknown"}）：${detail}`,
        retryable: true,
        possibleCharge: false,
        nextAction: "请稍后重试刷新，或点击打开 Colab 官网核对活动运行时。",
      };
      if (cached) {
        return this.cache.toStaleSummary(cached, sessionsErr);
      }
      return this.buildPartialVerifiedSummary({
        dependency,
        fingerprint,
        versionCompatibility,
        sampledAt,
        parsedUsage: parsedUsage.data,
        whoamiResult,
        runtimeListStatus: "unknown",
        runtimes: [],
        degradationError: sessionsErr,
        extraWarnings: ["活动实例列表查询失败，实例归属标记为未知。"],
        existingHistory: [],
        commandsExecuted,
      });
    }

    const parsedSessions = parseColabSessionsOutput(sessionsResult.stdout);
    if (!parsedSessions.ok) {
      const formatErr: HubErrorPayload = {
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: parsedSessions.reason,
        retryable: true,
        possibleCharge: false,
        nextAction: "上游 colab sessions 输出格式可能已变化；请到 Colab 官网核对活动实例，切勿猜测归属。",
      };
      return this.buildPartialVerifiedSummary({
        dependency,
        fingerprint,
        versionCompatibility,
        sampledAt,
        parsedUsage: parsedUsage.data,
        whoamiResult,
        runtimeListStatus: "unknown",
        runtimes: [],
        degradationError: formatErr,
        extraWarnings: [parsedSessions.reason],
        existingHistory: cached?.usageHistory ?? [],
        commandsExecuted,
      });
    }

    // Only invoke `colab status` when there is at least one locally tracked session to enrich.
    let localStatuses = new Map<string, ColabParsedLocalStatus>();
    let localStatusAvailable = true;
    const extraWarnings: string[] = [];

    if (parsedSessions.data.some((s) => s.hasLocalRecord)) {
      const statusResult = await execTracked(executablePath, this.withAuth(["status"]));
      if (statusResult.timedOut || statusResult.exitCode !== 0) {
        localStatusAvailable = false;
        extraWarnings.push(
          "本机 `colab status` 元数据读取失败或超时，已保守将未登记实例标为归属未知（禁停）。",
        );
      } else {
        const parsedStatus = parseColabStatusOutput(statusResult.stdout);
        if (parsedStatus.ok) {
          localStatuses = parsedStatus.data;
        } else {
          localStatusAvailable = false;
          extraWarnings.push(
            "本机 `colab status` 输出格式异常，已保守将未登记实例标为归属未知（禁停）。",
          );
        }
      }
    }

    const runtimes: PlatformRuntimeSummary[] = [];
    for (const session of parsedSessions.data) {
      const classified = await classifyColabRuntime({
        projectId: context.projectId,
        session,
        localStatus: localStatuses.get(session.endpoint),
        localStatusAvailable,
        lookup: this.ownedRuntimeLookup,
      });
      runtimes.push(classified);
    }

    if (parsedUsage.data.activeAssignmentsCount !== runtimes.length) {
      extraWarnings.push(
        `注：usage 统计的活动分配数（${parsedUsage.data.activeAssignmentsCount}）与 sessions 列表数（${runtimes.length}）存在瞬时差异，请点击刷新再次核对。`,
      );
    }

    const summary = this.buildPartialVerifiedSummary({
      dependency,
      fingerprint,
      versionCompatibility,
      sampledAt,
      parsedUsage: parsedUsage.data,
      whoamiResult,
      runtimeListStatus: "verified",
      runtimes,
      extraWarnings,
      existingHistory: cached?.usageHistory ?? [],
      commandsExecuted,
    });

    // V09 (#29): Persist verified snapshot & real CU usage sample to in-memory & optional --data-dir JSON cache.
    const updatedHistory = this.cache.set(context.projectId, summary, this.now().getTime());
    summary.usageHistory = updatedHistory;
    summary.hasEnoughHistoryForChart = updatedHistory.length >= 2;
    return summary;
  }

  private withAuth(subcommandArgs: readonly string[]): string[] {
    if (!this.authMode) {
      return [...subcommandArgs];
    }
    return [`--auth=${this.authMode}`, ...subcommandArgs];
  }

  private async resolveCliVersionDetailed(
    executablePath: string,
    execTracked: (exe: string, args: readonly string[]) => Promise<ColabCliExecResult>,
  ): Promise<{
    version: string | null;
    spawnErrorCode?: string;
    logNotWritable?: { reason: string; nextAction: string };
    authFailure?: { reason: string; nextAction: string };
    commandIncompatible?: { reason: string };
  }> {
    if (this.freshTtlMs > 0 && this.versionCache.has(executablePath)) {
      return { version: this.versionCache.get(executablePath) ?? null };
    }

    const versionRes = await execTracked(executablePath, ["version"]);
    if (versionRes.spawnErrorCode === "ENOENT") {
      return { version: null, spawnErrorCode: "ENOENT" };
    }

    const logErr = detectColabLogNotWritable(
      versionRes.stdout,
      versionRes.stderr,
      versionRes.exitCode,
      versionRes.spawnErrorCode,
    );
    if (logErr.isLogNotWritable) {
      this.lastObservedVersion.set(executablePath, null);
      return {
        version: null,
        logNotWritable: { reason: logErr.reason, nextAction: logErr.nextAction },
      };
    }

    const authErr = detectColabAuthFailure(
      versionRes.stdout,
      versionRes.stderr,
      versionRes.exitCode,
    );
    if (authErr.isAuthError) {
      this.lastObservedVersion.set(executablePath, null);
      return {
        version: null,
        authFailure: { reason: authErr.reason, nextAction: authErr.nextAction },
      };
    }

    const cmdIncompat = detectColabVersionCommandIncompatibility(
      versionRes.stdout,
      versionRes.stderr,
      versionRes.exitCode,
    );
    if (cmdIncompat.isCommandIncompatible) {
      this.lastObservedVersion.set(executablePath, null);
      return {
        version: null,
        commandIncompatible: { reason: cmdIncompat.reason },
      };
    }

    if (!versionRes.timedOut && versionRes.exitCode === 0) {
      const parsed = parseColabVersionOutput(versionRes.stdout, versionRes.stderr);
      if (parsed) {
        this.lastObservedVersion.set(executablePath, parsed);
        if (this.freshTtlMs > 0) {
          this.versionCache.set(executablePath, parsed);
        }
        return { version: parsed };
      }
    }

    // Fallback to `--help` probe if a CLI build does not expose version text in `version`
    const helpRes = await execTracked(executablePath, ["--help"]);
    const helpLogErr = detectColabLogNotWritable(
      helpRes.stdout,
      helpRes.stderr,
      helpRes.exitCode,
      helpRes.spawnErrorCode,
    );
    if (helpLogErr.isLogNotWritable) {
      this.lastObservedVersion.set(executablePath, null);
      return {
        version: null,
        logNotWritable: { reason: helpLogErr.reason, nextAction: helpLogErr.nextAction },
      };
    }
    if (!helpRes.timedOut && helpRes.exitCode === 0) {
      const parsed = parseColabVersionOutput(helpRes.stdout, helpRes.stderr);
      this.lastObservedVersion.set(executablePath, parsed ?? null);
      if (this.freshTtlMs > 0) {
        this.versionCache.set(executablePath, parsed);
      }
      return { version: parsed };
    }

    this.lastObservedVersion.set(executablePath, null);
    return { version: null };
  }

  private buildNotInstalledSummary(
    locationLabel: string,
    checkedHints: readonly string[],
    checkedAt: string,
    commandsExecuted: string[] = [],
  ): PlatformStatusSummary {
    const colabRecognition: ColabNativeRecognitionSummary = makeColabRecognitionSummary({
      status: "not_found",
      usageTriState: "no_record",
      expectedVersion: this.expectedVersion,
      detectedVersion: null,
      versionCompatibility: "unknown",
      fingerprint: null,
      permissionScope: null,
      platform: this.platform,
      evidenceBasedAccepted: false,
      diagnosticReason: `未检测到本机 colab 可执行文件（已检索：${checkedHints.join("、")}）。`,
      nextAction: `${COLAB_INSTALL_GUIDE} 也可点击打开 Colab 官网手动查看算力余额。`,
      checkedAt,
      commandsExecuted,
    });

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "unconfigured",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.unconfigured,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "未安装本机 CLI",
      sampledAt: null,
      dataSourceLabel: "未检测到本机 Colab CLI",
      freshness: "unverified",
      dependency: {
        name: "google-colab-cli",
        installed: false,
        version: null,
        versionStatus: "not_installed",
        locationLabel: `${locationLabel}（已检索：${checkedHints.join("、")}）`,
        installGuide: COLAB_INSTALL_GUIDE,
      },
      balanceDisclosure: COLAB_BALANCE_DISCLOSURE,
      capabilityDisclaimer:
        "当前未安装本机 Colab CLI，未执行任何只读查询或算力创建/执行/停机操作。",
      runtimes: [],
      runtimeListStatus: "unknown",
      metrics: makeUnknownMetrics("no_record"),
      missingPreconditions: [
        "本机未检测到 `colab` 可执行文件（google-colab-cli）",
        COLAB_INSTALL_GUIDE,
        "尚未设定 Colab 算力 CU 与最长运行时间预算上限",
      ],
      nextStep: `${COLAB_INSTALL_GUIDE} 也可点击打开 Colab 官网手动查看算力余额。`,
      officialUrl: this.officialUrl,
      // V09 (#29)
      colabUsageState: "no_data",
      usageHistory: [],
      hasEnoughHistoryForChart: false,
      // R02 (#50)
      colabRecognition,
    };
  }

  private buildLogNotWritableSummary(
    dependency: PlatformDependencyInfo,
    fingerprint: ColabCliFingerprint,
    reason: string,
    nextAction: string,
    checkedAt: string,
    commandsExecuted: string[],
  ): PlatformStatusSummary {
    const error: HubErrorPayload = {
      code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      message: reason,
      retryable: true,
      possibleCharge: false,
      nextAction,
    };
    const colabRecognition: ColabNativeRecognitionSummary = makeColabRecognitionSummary({
      status: "log_not_writable",
      usageTriState: "query_failed",
      expectedVersion: this.expectedVersion,
      detectedVersion: dependency.version ?? null,
      versionCompatibility: "unknown",
      fingerprint,
      permissionScope: null,
      platform: this.platform,
      evidenceBasedAccepted: false,
      diagnosticReason: reason,
      nextAction,
      checkedAt,
      commandsExecuted,
    });

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "disconnected",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.disconnected,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "权限受阻（日志目录不可写）",
      sampledAt: null,
      dataSourceLabel: "本机 Colab CLI（日志目录不可写）",
      freshness: "unverified",
      dependency,
      balanceDisclosure: COLAB_BALANCE_DISCLOSURE,
      capabilityDisclaimer:
        "已在本机检测到 Colab CLI（非未安装），但日志或状态目录不可写导致无法完成只读核对；未覆盖或重置任何用户配置。",
      runtimes: [],
      runtimeListStatus: "unknown",
      metrics: makeUnknownMetrics("query_failed"),
      missingPreconditions: [
        reason,
        "已复用检测结果，绝不将权限/日志目录不可写误报为「未安装」",
      ],
      nextStep: nextAction,
      officialUrl: this.officialUrl,
      error,
      colabUsageState: "read_error",
      usageHistory: [],
      hasEnoughHistoryForChart: false,
      colabRecognition,
    };
  }

  private buildVersionIncompatibleSummary(
    dependency: PlatformDependencyInfo,
    fingerprint: ColabCliFingerprint,
    reason: string,
    checkedAt: string,
    commandsExecuted: string[],
  ): PlatformStatusSummary {
    const nextAction = `已保留您现有 Colab CLI 安装（不覆盖配置）；请核对版本与参数契约（基线 google-colab-cli ${this.expectedVersion}），或待受管准备流程（R07）并行准备兼容版本。`;
    const error: HubErrorPayload = {
      code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      message: reason,
      retryable: false,
      possibleCharge: false,
      nextAction,
    };
    const colabRecognition: ColabNativeRecognitionSummary = makeColabRecognitionSummary({
      status: "version_incompatible",
      usageTriState: "query_failed",
      expectedVersion: this.expectedVersion,
      detectedVersion: dependency.version ?? null,
      versionCompatibility: "incompatible",
      fingerprint,
      permissionScope: null,
      platform: this.platform,
      evidenceBasedAccepted: false,
      diagnosticReason: reason,
      nextAction,
      checkedAt,
      commandsExecuted,
    });

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "degraded",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.degraded,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "版本不兼容（已锁定执行）",
      sampledAt: null,
      dataSourceLabel: dependency.version
        ? `本机 Colab CLI v${dependency.version}（版本不兼容）`
        : "本机 Colab CLI（版本或参数不兼容）",
      freshness: "unverified",
      dependency,
      balanceDisclosure: COLAB_BALANCE_DISCLOSURE,
      capabilityDisclaimer:
        "检测到本机 Colab CLI 版本或参数契约与基线（0.8.1）不兼容，已保持执行锁定且未修改现有安装。",
      runtimes: [],
      runtimeListStatus: "unknown",
      metrics: makeUnknownMetrics("query_failed"),
      missingPreconditions: [reason, COLAB_CAPABILITY_DISCLAIMER],
      nextStep: nextAction,
      officialUrl: this.officialUrl,
      error,
      colabUsageState: "read_error",
      usageHistory: [],
      hasEnoughHistoryForChart: false,
      colabRecognition,
    };
  }

  private buildAuthRequiredSummary(
    dependency: PlatformDependencyInfo,
    fingerprint: ColabCliFingerprint,
    versionCompatibility: ColabVersionCompatibility,
    reason: string,
    nextAction: string,
    checkedAt: string,
    commandsExecuted: string[],
  ): PlatformStatusSummary {
    const error: HubErrorPayload = {
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      message: reason,
      retryable: false,
      possibleCharge: false,
      nextAction,
    };
    const colabRecognition: ColabNativeRecognitionSummary = makeColabRecognitionSummary({
      status: "not_logged_in",
      usageTriState: "query_failed",
      expectedVersion: this.expectedVersion,
      detectedVersion: dependency.version ?? null,
      versionCompatibility,
      fingerprint,
      permissionScope: null,
      platform: this.platform,
      evidenceBasedAccepted: false,
      diagnosticReason: reason,
      nextAction,
      checkedAt,
      commandsExecuted,
    });

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "disconnected",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.disconnected,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "未登录 / 授权失效",
      sampledAt: null,
      dataSourceLabel: dependency.version
        ? `本机 Colab CLI v${dependency.version}（待授权）`
        : "本机 Colab CLI（待授权）",
      freshness: "unverified",
      dependency,
      balanceDisclosure: COLAB_BALANCE_DISCLOSURE,
      capabilityDisclaimer:
        "当前未完成 Colab 账号授权；Hub 绝不自行触发交互式 `colab login`，也未创建或停止任何实例。",
      runtimes: [],
      runtimeListStatus: "unknown",
      metrics: makeUnknownMetrics("query_failed"),
      missingPreconditions: [
        reason,
        "Hub 严禁自行登录账号，请在本机终端由本人完成授权后再刷新",
        "尚未设定 Colab 算力 CU 与最长运行时间预算上限",
      ],
      nextStep: nextAction,
      officialUrl: this.officialUrl,
      error,
      // V09 (#29)
      colabUsageState: "read_error",
      usageHistory: [],
      hasEnoughHistoryForChart: false,
      // R02 (#50)
      colabRecognition,
    };
  }

  private buildTransientFailureSummary(
    dependency: PlatformDependencyInfo,
    fingerprint: ColabCliFingerprint,
    versionCompatibility: ColabVersionCompatibility,
    error: HubErrorPayload,
    checkedAt: string,
    commandsExecuted: string[],
  ): PlatformStatusSummary {
    const colabRecognition: ColabNativeRecognitionSummary = makeColabRecognitionSummary({
      status: versionCompatibility === "incompatible" ? "version_incompatible" : "readonly_only",
      usageTriState: "query_failed",
      expectedVersion: this.expectedVersion,
      detectedVersion: dependency.version ?? null,
      versionCompatibility,
      fingerprint,
      permissionScope: null,
      platform: this.platform,
      evidenceBasedAccepted: false,
      diagnosticReason: error.message,
      nextAction: error.nextAction,
      checkedAt,
      commandsExecuted,
    });

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "disconnected",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.disconnected,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "未知（查询失败）",
      sampledAt: null,
      dataSourceLabel: dependency.version
        ? `本机 Colab CLI v${dependency.version}（刷新失败）`
        : "本机 Colab CLI（刷新失败）",
      freshness: "unverified",
      dependency,
      balanceDisclosure: COLAB_BALANCE_DISCLOSURE,
      capabilityDisclaimer: COLAB_CAPABILITY_DISCLAIMER,
      runtimes: [],
      runtimeListStatus: "unknown",
      metrics: makeUnknownMetrics("query_failed"),
      missingPreconditions: [
        error.message,
        "当前无先前成功采样快照可供降级展示，已将所有未核实数值标为「未知」。",
      ],
      nextStep: error.nextAction,
      officialUrl: this.officialUrl,
      error,
      // V09 (#29)
      colabUsageState: "read_error",
      usageHistory: [],
      hasEnoughHistoryForChart: false,
      // R02 (#50)
      colabRecognition,
    };
  }

  private buildFormatChangedSummary(
    dependency: PlatformDependencyInfo,
    fingerprint: ColabCliFingerprint,
    versionCompatibility: ColabVersionCompatibility,
    sampledAt: string,
    reason: string,
    commandsExecuted: string[],
  ): PlatformStatusSummary {
    const error: HubErrorPayload = {
      code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      message: reason,
      retryable: true,
      possibleCharge: false,
      nextAction:
        "上游 Colab CLI 输出格式可能已变化；请避免依据未知数值做决策，点击打开 Colab 官网核对余额并检查 google-colab-cli 版本。",
    };
    const colabRecognition: ColabNativeRecognitionSummary = makeColabRecognitionSummary({
      status: "version_incompatible",
      usageTriState: "query_failed",
      expectedVersion: this.expectedVersion,
      detectedVersion: dependency.version ?? null,
      versionCompatibility,
      fingerprint,
      permissionScope: null,
      platform: this.platform,
      evidenceBasedAccepted: false,
      diagnosticReason: reason,
      nextAction: error.nextAction,
      checkedAt: sampledAt,
      commandsExecuted,
    });

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "degraded",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.degraded,
      capabilityLevel: "readonly",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.readonly,
      accountAlias: "账号状态待核对（输出格式异常）",
      sampledAt,
      dataSourceLabel: dependency.version
        ? `本机 Colab CLI v${dependency.version}（格式异常告警）`
        : "本机 Colab CLI（格式异常告警）",
      freshness: "unverified",
      dependency,
      balanceDisclosure: COLAB_BALANCE_DISCLOSURE,
      capabilityDisclaimer: COLAB_CAPABILITY_DISCLAIMER,
      runtimes: [],
      runtimeListStatus: "unknown",
      metrics: makeUnknownMetrics("query_failed"),
      missingPreconditions: [
        reason,
        "已拒绝猜测数值或以 0/旧值冒充新实测结果；所有无法核实的字段均保持「未知」。",
        COLAB_CAPABILITY_DISCLAIMER,
      ],
      nextStep: error.nextAction,
      officialUrl: this.officialUrl,
      error,
      // V09 (#29)
      colabUsageState: "read_error",
      usageHistory: [],
      hasEnoughHistoryForChart: false,
      // R02 (#50)
      colabRecognition,
    };
  }

  private buildPartialVerifiedSummary(params: {
    dependency: PlatformDependencyInfo;
    fingerprint: ColabCliFingerprint;
    versionCompatibility: ColabVersionCompatibility;
    sampledAt: string;
    parsedUsage: { totalCu: number; burnRateCuPerHour: number; activeAssignmentsCount: number };
    whoamiResult: ColabCliExecResult;
    runtimeListStatus: "verified" | "unknown";
    runtimes: PlatformRuntimeSummary[];
    degradationError?: HubErrorPayload;
    extraWarnings: string[];
    existingHistory?: ColabUsageSample[];
    commandsExecuted: string[];
  }): PlatformStatusSummary {
    const {
      dependency,
      fingerprint,
      versionCompatibility,
      sampledAt,
      parsedUsage,
      whoamiResult,
      runtimeListStatus,
      runtimes,
      degradationError,
      extraWarnings,
      existingHistory = [],
      commandsExecuted,
    } = params;

    let accountAlias = "已通过本机 CLI 授权（身份核验暂不可用）";
    let parsedWhoamiData: ColabParsedWhoami | null = null;
    const preconditions: string[] = [];

    if (!whoamiResult.timedOut && whoamiResult.exitCode === 0) {
      const parsedWhoami = parseColabWhoamiOutput(whoamiResult.stdout);
      if (parsedWhoami.ok) {
        parsedWhoamiData = parsedWhoami.data;
        accountAlias = parsedWhoami.data.maskedAccountAlias;
        if (!parsedWhoami.data.hasColaboratoryScope) {
          preconditions.push("当前令牌未显式包含 colaboratory 权限范围，后续执行阶段需单独复核。");
        }
      } else {
        preconditions.push("`colab whoami` 身份字段未完整解析，仅显示脱敏授权状态。");
      }
    } else {
      preconditions.push("`colab whoami` 账号身份核验未返回结果，当前仅确认本机 CLI 已通过用量鉴权。");
    }

    const permissionScope: ColabPermissionScopeInfo | null =
      buildColabPermissionScopeInfo(parsedWhoamiData);

    const hasUnknownOwnership = runtimes.some((rt) => rt.ownership === "ownership_unknown");
    if (hasUnknownOwnership) {
      preconditions.push(
        "检测到归属未知的后端实例（标记为归属未知/禁停），严禁由 Agent 误停；如需释放请到 Colab 官网人工核对。",
      );
    }

    preconditions.push(...extraWarnings);
    preconditions.push(COLAB_CAPABILITY_DISCLAIMER);
    preconditions.push("尚未设定 Colab 算力 CU 与最长运行时间预算上限（当前仅开放只读查询）。");

    const metrics: PlatformMetric[] = [
      {
        key: "total_cu",
        label: "账户总 CU（非纯赠额）",
        value: parsedUsage.totalCu,
        displayValue: `${parsedUsage.totalCu.toFixed(2)} CU`,
        unit: "CU",
        source: "platform_verified",
        freshness: "verified",
        note: COLAB_BALANCE_DISCLOSURE,
        triState: classifyVerifiedNumericTriState(parsedUsage.totalCu),
      },
      {
        key: "burn_rate",
        label: "总消耗速率",
        value: parsedUsage.burnRateCuPerHour,
        displayValue: `${parsedUsage.burnRateCuPerHour.toFixed(2)} CU/h`,
        unit: "CU/h",
        source: "platform_verified",
        freshness: "verified",
        triState: classifyVerifiedNumericTriState(parsedUsage.burnRateCuPerHour),
      },
      {
        key: "active_runtimes",
        label: "活动实例",
        value: parsedUsage.activeAssignmentsCount,
        displayValue: `${parsedUsage.activeAssignmentsCount} 个`,
        unit: "个",
        source: "platform_verified",
        freshness: "verified",
        triState: classifyVerifiedNumericTriState(parsedUsage.activeAssignmentsCount),
        ...(runtimeListStatus === "unknown"
          ? { note: "数量来自 usage，但实例明细与归属列表解析异常，已标记为未知。" }
          : {}),
      },
    ];

    const isDegraded = Boolean(degradationError) || runtimeListStatus !== "verified";
    const usageTriState: ColabMetricTriState =
      parsedUsage.totalCu === 0 && parsedUsage.burnRateCuPerHour === 0 ? "zero" : "present";
    const recognitionStatus =
      versionCompatibility === "incompatible" ? "version_incompatible" : "readonly_only";
    const nextStep = degradationError
      ? degradationError.nextAction
      : runtimes.length > 0
        ? "已核对当前账户混合总 CU 与活动实例归属；只读阶段严禁自动停机，若存在外部或归属未知实例请到 Colab 官网人工确认。"
        : "本机 Colab CLI 只读查询正常（当前无活动实例）。如需后续开启受控任务，请等待预算策略（T05）与 Windows 执行独立核验（T09）。";

    const colabRecognition: ColabNativeRecognitionSummary = makeColabRecognitionSummary({
      status: recognitionStatus,
      usageTriState,
      expectedVersion: this.expectedVersion,
      detectedVersion: dependency.version ?? null,
      versionCompatibility,
      fingerprint,
      permissionScope,
      platform: this.platform,
      evidenceBasedAccepted: recognitionStatus === "readonly_only" && !isDegraded,
      diagnosticReason:
        recognitionStatus === "version_incompatible"
          ? `检测到本机 Colab CLI 版本 ${dependency.version ?? "未知"} 与目标基线 ${this.expectedVersion} 不兼容；已保持执行锁定。`
          : `已复用本机 Colab CLI v${dependency.version ?? this.expectedVersion} 并完成只读核对；未解锁执行/开停。`,
      nextAction: nextStep,
      checkedAt: sampledAt,
      commandsExecuted,
    });

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: isDegraded ? "degraded" : "connected",
      connectionStatusLabel: isDegraded
        ? CONNECTION_STATUS_LABELS.degraded
        : CONNECTION_STATUS_LABELS.connected,
      // Strictly readonly in T02/R02: Windows read-only success NEVER implies execution readiness.
      capabilityLevel: "readonly",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.readonly,
      accountAlias,
      sampledAt,
      dataSourceLabel: dependency.version
        ? `本机 Colab CLI v${dependency.version}（只读）`
        : "本机 Colab CLI（只读）",
      freshness: "verified",
      dependency,
      balanceDisclosure: COLAB_BALANCE_DISCLOSURE,
      capabilityDisclaimer: COLAB_CAPABILITY_DISCLAIMER,
      runtimes,
      runtimeListStatus,
      metrics,
      missingPreconditions: preconditions,
      nextStep,
      officialUrl: this.officialUrl,
      ...(degradationError ? { error: degradationError } : {}),
      // V09 (#29): Explicit verified vs verified_zero state & real history
      colabUsageState:
        parsedUsage.totalCu === 0 && parsedUsage.burnRateCuPerHour === 0
          ? "verified_zero"
          : "verified",
      usageHistory: structuredClone(existingHistory),
      hasEnoughHistoryForChart: existingHistory.length >= 2,
      // R02 (#50)
      colabRecognition,
    };
  }
}

/**
 * Legacy T01 unconfigured placeholder kept exported for explicit offline/baseline tests.
 */
export class UnconfiguredColabAdapter implements PlatformAdapter {
  readonly id = "colab" as const;
  readonly displayName = "Google Colab";
  readonly officialUrl = COLAB_OFFICIAL_URL;

  async getStatus(_context: AdapterReadOnlyContext): Promise<PlatformStatusSummary> {
    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "unconfigured",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.unconfigured,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "未绑定",
      sampledAt: null,
      dataSourceLabel: "未接入本机 Colab CLI",
      freshness: "unverified",
      balanceDisclosure: COLAB_BALANCE_DISCLOSURE,
      metrics: makeUnknownMetrics("no_record"),
      missingPreconditions: [
        "尚未启用本机 Colab CLI 只读查询模块",
        "尚未绑定当前项目允许使用的 Google 账号别名",
        "尚未设定 Colab 算力 CU 与最长运行时间预算上限",
      ],
      nextStep: "当前未调用任何 Colab 命令，也未创建或停止任何云端实例。",
      officialUrl: this.officialUrl,
      // V09 (#29)
      colabUsageState: "no_data",
      usageHistory: [],
      hasEnoughHistoryForChart: false,
      // R02 (#50)
      colabRecognition: makeColabRecognitionSummary({
        status: "not_found",
        usageTriState: "no_record",
        expectedVersion: COLAB_TARGET_CLI_VERSION,
        detectedVersion: null,
        versionCompatibility: "unknown",
        fingerprint: null,
        permissionScope: null,
        platform: process.platform,
        evidenceBasedAccepted: false,
        diagnosticReason: "尚未启用本机 Colab CLI 只读识别。",
        nextAction: "请先完成本机 Colab CLI 探测。",
        checkedAt: new Date().toISOString(),
        commandsExecuted: [],
      }),
    };
  }
}

export function createColabAdapter(options?: ColabReadOnlyAdapterOptions): PlatformAdapter {
  return new ColabReadOnlyAdapter(options);
}
