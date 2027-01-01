import fs from "node:fs";
import {
  CAPABILITY_LEVEL_LABELS,
  CONNECTION_STATUS_LABELS,
  HUB_ERROR_CODES,
  type FlowCommandContractSummary,
  type HubErrorPayload,
  type PlatformDependencyInfo,
  type PlatformStatusSummary,
} from "../../shared/index.js";
import type { AdapterReadOnlyContext, PlatformAdapter } from "../types.js";
import { assertReadOnlyArgv, assertReadOnlyFlowOperation } from "./allowlist.js";
import { InMemoryFlowReadOnlyCache, markMetricsAsStale } from "./cache.js";
import {
  DefaultFlowCommandContractInspector,
  buildMissingFlowCommandContractSummary,
  type FlowCommandContractInspector,
} from "./command-contract.js";
import { resolveFlowContractMode, type FlowContractMode } from "./command-selector.js";
import {
  FLOW_OFFICIAL_ACTIVITY_ITEM,
  FLOW_OFFICIAL_URL,
  FLOW_UNOFFICIAL_RISK_NOTICE,
  GFLOW_BASELINE_VERSION,
  GFLOW_DEFAULT_RATE_LIMIT_BACKOFF_SECONDS,
  GFLOW_DEFAULT_TIMEOUT_MS,
  GFLOW_ISOLATED_INSTALL_HINT,
  GFLOW_TOOL_NAME,
} from "./constants.js";
import { NodeFlowCommandExecutor } from "./executor.js";
import { DefaultFlowExecutableLocator, parseGflowVersionOutput } from "./locator.js";
import {
  buildUnknownFlowMetrics,
  parseFlowAuthStatus,
  parseFlowCreditsOutput,
} from "./parser.js";
import type {
  FlowAdapterOptions,
  FlowCommandExecutor,
  FlowCommandResult,
  FlowExecutableLocator,
  FlowExecutableProbeResult,
  FlowReadOnlyAction,
  FlowReadOnlySnapshotCache,
  FlowVersionCheckResult,
} from "./types.js";

export class FlowReadOnlyAdapter implements PlatformAdapter {
  readonly id = "flow" as const;
  readonly displayName = "Google Flow";
  readonly officialUrl = FLOW_OFFICIAL_URL;

  private readonly expectedVersion: string;
  private readonly timeoutMs: number;
  private readonly locator: FlowExecutableLocator;
  private readonly executor: FlowCommandExecutor;
  private readonly cache: FlowReadOnlySnapshotCache;
  private readonly contractInspector: FlowCommandContractInspector;
  private readonly contractMode: FlowContractMode;
  private readonly hasExplicitExecutor: boolean;
  private lastCommandContract: FlowCommandContractSummary | null;
  private lastContractFingerprint: string | null = null;
  private readonly hasExplicitContractInspector: boolean;
  private readonly hasExplicitStaticContract: boolean;
  private readonly now: () => Date;

  constructor(options: FlowAdapterOptions = {}) {
    this.expectedVersion = options.expectedVersion ?? GFLOW_BASELINE_VERSION;
    this.timeoutMs = options.timeoutMs ?? GFLOW_DEFAULT_TIMEOUT_MS;
    this.locator = options.locator ?? new DefaultFlowExecutableLocator(options);
    this.contractMode = resolveFlowContractMode(options.env ?? process.env, options.contractMode);
    this.hasExplicitExecutor = Boolean(options.executor);
    this.executor =
      options.executor ??
      new NodeFlowCommandExecutor({
        contractMode: this.contractMode,
        managedRootDir: options.managedRootDir,
        sourceEnv: options.env,
      });
    this.cache = options.cache ?? new InMemoryFlowReadOnlyCache();
    this.now = options.now ?? (() => new Date());
    this.hasExplicitContractInspector = Boolean(options.contractInspector);
    this.hasExplicitStaticContract = Boolean(options.contractSummary && !options.contractInspector);
    this.contractInspector =
      options.contractInspector ??
      new DefaultFlowCommandContractInspector({
        expectedVersion: this.expectedVersion,
        timeoutMs: this.timeoutMs,
        now: this.now,
      });
    this.lastCommandContract = options.contractSummary ?? null;
  }

  private canAutoInspectContract(probe: FlowExecutableProbeResult): boolean {
    if (this.hasExplicitStaticContract || !probe.found || !probe.executablePath) {
      return false;
    }
    return (
      this.hasExplicitContractInspector ||
      (this.contractMode === "gflow_0_124_0" &&
        !this.hasExplicitExecutor &&
        fs.existsSync(probe.executablePath))
    );
  }

  private computeExecutableFingerprint(executablePath: string | null): string | null {
    if (!executablePath) return null;
    const parts: string[] = [executablePath];
    try {
      const st = fs.statSync(executablePath);
      parts.push(`${st.size}:${st.mtimeMs}`);
    } catch {
      parts.push("missing");
    }
    const scriptEnv = process.env.AI_HUB_FLOW_CLI_SCRIPT?.trim();
    if (scriptEnv) {
      try {
        const sst = fs.statSync(scriptEnv);
        parts.push(`script:${scriptEnv}:${sst.size}:${sst.mtimeMs}`);
      } catch {
        parts.push(`script:${scriptEnv}:missing`);
      }
    }
    return parts.join("|");
  }

  /**
   * R03 (#51): 执行严格隔离、未登录的真实命令帮助契约检查（仅 --version / --help --json / 子命令 --help）。
   * 绝不登录、绝不上传、绝不生成，且不会把 --help 通过当作线上可用。
   */
  async inspectCommandContract(): Promise<FlowCommandContractSummary> {
    const probe = this.locator.locate();
    const summary = await this.contractInspector.inspect(probe);
    this.lastCommandContract = summary;
    this.lastContractFingerprint = this.computeExecutableFingerprint(probe.executablePath);
    return summary;
  }

  /**
   * Re-inspects live `--help --json` contract when running against a real CLI or explicit contract inspector,
   * while preserving injected static mock contracts in offline unit tests.
   */
  async refreshCommandContractIfLive(): Promise<FlowCommandContractSummary | null> {
    const probe = this.locator.locate();
    if (!probe.found && !this.hasExplicitStaticContract && !this.hasExplicitContractInspector) {
      this.lastCommandContract = null;
      this.lastContractFingerprint = null;
      return null;
    }
    if (this.canAutoInspectContract(probe)) {
      return this.inspectCommandContract();
    }
    return this.lastCommandContract;
  }

  getLastCommandContract(): FlowCommandContractSummary | null {
    return this.lastCommandContract;
  }

  /**
   * 对外可测的只读守卫入口：仅放行白名单只读动作，任何生成、上传、本地素材写入、
   * 充值、自动浏览器登录或替代付费渠道操作均在到达执行器前被硬性拦截。
   */
  assertAllowedOperation(action: string, extraArgs: readonly string[] = []): readonly string[] {
    return assertReadOnlyFlowOperation(action, extraArgs, this.contractMode);
  }

  /**
   * 当用户已在 Flow 官方网页完成人机/风控核验后，允许显式解除内存中的停试锁定。
   */
  clearChallengeLockout(): void {
    this.cache.clearChallengeLockout();
  }

  /**
   * 仅作只读诊断查询：返回当前缓存中的停试/退避与上次核验状态（不触发外部命令）。
   */
  getGuardDiagnostics(): {
    hasLastVerifiedSnapshot: boolean;
    lastSampledAt: string | null;
    challengeLocked: boolean;
    rateLimitedUntilMs: number | null;
  } {
    const nowMs = this.now().getTime();
    const cached = this.cache.getLastVerified();
    const rateLimit = this.cache.getRateLimitState(nowMs);
    return {
      hasLastVerifiedSnapshot: cached !== null,
      lastSampledAt: cached?.sampledAt ?? null,
      challengeLocked: this.cache.getChallengeLockout() !== null,
      rateLimitedUntilMs: rateLimit?.backoffUntilMs ?? null,
    };
  }

  async getStatus(context: AdapterReadOnlyContext): Promise<PlatformStatusSummary> {
    const probe = this.locator.locate();

    // 1. Individually disabled
    if (probe.disabled) {
      return this.buildDisabledSummary(probe);
    }

    // 2. Isolated gflow-cli not installed
    if (!probe.found || !probe.executablePath) {
      return this.buildNotInstalledSummary(probe);
    }

    // R03 (#51) & Issue #81 Stage 03: Inspect command contract on first check, explicit refresh,
    // or executable file change on disk so runtime CLI upgrades/drift immediately invalidate stale cache.
    const currentFp = this.computeExecutableFingerprint(probe.executablePath);
    const shouldAutoInspect =
      this.canAutoInspectContract(probe) &&
      (this.lastCommandContract === null ||
        context.refresh === true ||
        currentFp !== this.lastContractFingerprint);
    if (shouldAutoInspect) {
      await this.inspectCommandContract();
    }

    const summary = await this.getInstalledStatus(probe);
    return this.attachLastCommandContract(summary);
  }

  private attachLastCommandContract(summary: PlatformStatusSummary): PlatformStatusSummary {
    if (summary.flowCommandContract || !this.lastCommandContract) {
      return summary;
    }
    return {
      ...summary,
      flowCommandContract: this.lastCommandContract,
    };
  }

  private async getInstalledStatus(probe: FlowExecutableProbeResult): Promise<PlatformStatusSummary> {
    if (!probe.executablePath) {
      return this.buildNotInstalledSummary(probe);
    }

    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    // 3. Challenge lockout active -> NEVER retry automatically!
    const existingLockout = this.cache.getChallengeLockout();
    if (existingLockout) {
      return this.buildVerificationHaltedSummary(
        probe,
        this.buildDependencyInfo(probe, this.cache.getLastVerified()?.dependency),
        existingLockout.error,
        existingLockout.detectedAt,
      );
    }

    // 4. Active 429 rate-limit backoff window -> DO NOT hammer upstream!
    const activeRateLimit = this.cache.getRateLimitState(nowMs);
    if (activeRateLimit) {
      const remainingSeconds = Math.max(
        1,
        Math.ceil((activeRateLimit.backoffUntilMs - nowMs) / 1000),
      );
      return this.buildRateLimitedSummary(
        probe,
        this.buildDependencyInfo(probe, this.cache.getLastVerified()?.dependency),
        remainingSeconds,
        activeRateLimit.error,
      );
    }

    // 5. Strictly whitelisted read-only command #1: --version
    const versionRes = await this.runReadOnlyAction("version", probe.executablePath);
    const versionCheck = parseGflowVersionOutput(
      versionRes.stdout,
      versionRes.stderr,
      this.expectedVersion,
    );
    const dependency = this.makeDependencyInfo(probe, versionCheck);

    if (
      this.canAutoInspectContract(probe) &&
      versionCheck.detectedVersion &&
      this.lastCommandContract &&
      versionCheck.detectedVersion !== this.lastCommandContract.detectedVersion
    ) {
      await this.inspectCommandContract();
    }

    if (versionRes.timedOut) {
      return this.buildTransientFailureSummary(
        probe,
        dependency,
        "检查 gflow-cli 版本超时，未执行后续查询。",
        nowIso,
      );
    }

    if (versionRes.exitCode !== 0 && !versionCheck.detectedVersion) {
      return this.buildTransientFailureSummary(
        probe,
        dependency,
        "执行隔离版 gflow-cli --version 失败，请确认隔离环境 Python 3.13 与可执行文件完整。",
        nowIso,
      );
    }

    // 6. Strictly whitelisted read-only command #2: auth status --json
    const authRes = await this.runReadOnlyAction("auth_status", probe.executablePath);
    const parsedAuth = parseFlowAuthStatus(authRes);

    if (parsedAuth.issue.kind === "verification_required") {
      return this.triggerChallengeLockout(probe, dependency, parsedAuth.issue.detail, nowIso);
    }
    if (parsedAuth.issue.kind === "rate_limited") {
      return this.triggerRateLimitBackoff(
        probe,
        dependency,
        parsedAuth.issue.retryAfterSeconds ?? GFLOW_DEFAULT_RATE_LIMIT_BACKOFF_SECONDS,
        parsedAuth.issue.detail,
        nowMs,
        nowIso,
      );
    }
    if (parsedAuth.issue.kind === "auth_required") {
      return this.buildAuthRequiredSummary(probe, dependency, parsedAuth.issue.detail, nowIso);
    }
    if (parsedAuth.issue.kind === "timeout" || parsedAuth.issue.kind === "command_failed") {
      return this.buildTransientFailureSummary(probe, dependency, parsedAuth.issue.detail, nowIso);
    }
    if (parsedAuth.issue.kind === "unsupported_provider") {
      return this.buildUnsupportedProviderSummary(
        probe,
        dependency,
        parsedAuth.issue.detail,
        nowIso,
      );
    }
    if (parsedAuth.issue.kind === "parse_error") {
      return this.buildParseFailureSummary(probe, dependency, parsedAuth.issue.detail, nowIso);
    }

    // 7. Strictly whitelisted read-only command #3: credits user --json
    const creditsSampledAt = this.now().toISOString();
    const creditsRes = await this.runReadOnlyAction("credits_user", probe.executablePath);
    const parsedCredits = parseFlowCreditsOutput(creditsRes);

    if (parsedCredits.issue.kind === "verification_required") {
      return this.triggerChallengeLockout(probe, dependency, parsedCredits.issue.detail, nowIso);
    }
    if (parsedCredits.issue.kind === "rate_limited") {
      return this.triggerRateLimitBackoff(
        probe,
        dependency,
        parsedCredits.issue.retryAfterSeconds ?? GFLOW_DEFAULT_RATE_LIMIT_BACKOFF_SECONDS,
        parsedCredits.issue.detail,
        nowMs,
        nowIso,
      );
    }
    if (parsedCredits.issue.kind === "auth_required") {
      return this.buildAuthRequiredSummary(probe, dependency, parsedCredits.issue.detail, nowIso);
    }
    if (parsedCredits.issue.kind === "timeout" || parsedCredits.issue.kind === "command_failed") {
      return this.buildTransientFailureSummary(
        probe,
        dependency,
        parsedCredits.issue.detail,
        nowIso,
      );
    }
    if (parsedCredits.issue.kind === "unsupported_provider") {
      return this.buildUnsupportedProviderSummary(
        probe,
        dependency,
        parsedCredits.issue.detail,
        nowIso,
      );
    }
    if (parsedCredits.issue.kind === "parse_error") {
      return this.buildParseFailureSummary(probe, dependency, parsedCredits.issue.detail, nowIso);
    }

    // 8. Build verified read-only summary (distinguishing full vs partial/missing fields)
    const accountAlias = parsedCredits.accountAlias ?? parsedAuth.accountAlias;
    const isPartial =
      parsedCredits.missingPoolCount > 0 || versionCheck.versionStatus !== "pinned_match";
    const connectionStatus =
      parsedCredits.hasAnyVerifiedMetric && !isPartial ? "connected" : "degraded";
    const versionTag = dependency.detectedVersion
      ? `v${dependency.detectedVersion}`
      : `基线 v${this.expectedVersion}`;

    const missingPreconditions: string[] = [];
    if (versionCheck.warning) {
      missingPreconditions.push(versionCheck.warning);
    }
    for (const drift of parsedCredits.schemaDriftWarnings) {
      missingPreconditions.push(drift);
    }
    missingPreconditions.push(
      "当前仅开放 Flow 只读查询（T03）；图片/视频生成与预算扣减需在完成 T05 授权预算及 T11/T12 验收后再启用。",
    );

    const boundaryNote =
      parsedCredits.cliVerifiedItems.length > 0
        ? `CLI 实测已核对 ${parsedCredits.cliVerifiedItems.length} 项；另有 ${parsedCredits.officialWebOnlyItems.length} 项缺项或官网专有明细须在 Flow 官方网页核对。`
        : "CLI 未返回可识别分项，请直接前往 Flow 官方网页核对全部积分池与活动记录。";

    const nextStep =
      parsedCredits.missingPoolCount > 0
        ? `已通过隔离版 gflow-cli（${versionTag}）完成只读采样；未返回分项已标为「未知」，请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）核对缺失积分池、重置时间与活动记录。`
        : `已通过隔离版 gflow-cli（${versionTag}）完成只读核对（仅 Flow 渠道，零生成/零消费）；如需核对逐笔活动记录，请访问 Flow 官方网页（${FLOW_OFFICIAL_URL}）。`;

    const summary: PlatformStatusSummary = {
      id: this.id,
      displayName: this.displayName,
      connectionStatus,
      connectionStatusLabel: CONNECTION_STATUS_LABELS[connectionStatus],
      capabilityLevel: "readonly",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.readonly,
      accountAlias,
      sampledAt: creditsSampledAt,
      dataSourceLabel: `隔离版 ${GFLOW_TOOL_NAME} ${versionTag}（只读查询 · 仅 Flow 渠道）`,
      metrics: parsedCredits.metrics,
      missingPreconditions,
      nextStep,
      officialUrl: this.officialUrl,
      dependency,
      riskNotice: FLOW_UNOFFICIAL_RISK_NOTICE,
      verificationBoundary: {
        cliVerifiedItems: parsedCredits.cliVerifiedItems,
        officialWebOnlyItems: parsedCredits.officialWebOnlyItems,
        note: boundaryNote,
      },
      disabled: false,
      guardState: "normal",
      flowCommandContract:
        this.lastCommandContract ??
        (this.hasExplicitContractInspector
          ? await this.inspectCommandContract()
          : buildMissingFlowCommandContractSummary(
              "尚未执行真实 gflow-cli --help --json 契约核对；帮助未验证前绝不视作线上可用。",
              nowIso,
            )),
    };

    if (parsedCredits.hasAnyVerifiedMetric) {
      this.cache.setLastVerified(summary);
    }

    return summary;
  }

  private async runReadOnlyAction(
    action: FlowReadOnlyAction,
    executablePath: string,
  ): Promise<FlowCommandResult> {
    const argv = assertReadOnlyFlowOperation(action, [], this.contractMode);
    assertReadOnlyArgv(argv, this.contractMode);
    return this.executor.run({
      action,
      executablePath,
      argv,
      timeoutMs: this.timeoutMs,
    });
  }

  private makeDependencyInfo(
    probe: FlowExecutableProbeResult,
    versionCheck: FlowVersionCheckResult,
  ): PlatformDependencyInfo {
    return {
      toolName: GFLOW_TOOL_NAME,
      installed: probe.found,
      expectedVersion: this.expectedVersion,
      detectedVersion: versionCheck.detectedVersion,
      versionStatus: versionCheck.versionStatus,
      locationLabel: probe.locationLabel,
    };
  }

  private buildDependencyInfo(
    probe: FlowExecutableProbeResult,
    cachedDep?: PlatformDependencyInfo,
  ): PlatformDependencyInfo {
    if (cachedDep) {
      return {
        ...cachedDep,
        locationLabel: probe.locationLabel,
      };
    }
    return {
      toolName: GFLOW_TOOL_NAME,
      installed: probe.found,
      expectedVersion: this.expectedVersion,
      detectedVersion: null,
      versionStatus: probe.found ? "version_unknown" : "not_installed",
      locationLabel: probe.locationLabel,
    };
  }

  private buildDisabledSummary(probe: FlowExecutableProbeResult): PlatformStatusSummary {
    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "unconfigured",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.unconfigured,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "已禁用",
      sampledAt: null,
      dataSourceLabel: "已单独禁用 Flow 接入（零外部命令调用）",
      metrics: buildUnknownFlowMetrics(),
      missingPreconditions: [
        "已通过配置单独禁用 Flow 接入；Colab 与 AI Studio 不受任何影响。",
        "如需启用只读查询，请取消禁用并配置隔离版 gflow-cli（目标 v0.124.0）。",
      ],
      nextStep: `当前已安全禁用 Flow 接入（对外调用次数为 0）。您仍可直接访问 Flow 官方网页（${FLOW_OFFICIAL_URL}）查看积分与活动。`,
      officialUrl: this.officialUrl,
      dependency: {
        toolName: GFLOW_TOOL_NAME,
        installed: false,
        expectedVersion: this.expectedVersion,
        detectedVersion: null,
        versionStatus: "disabled",
        locationLabel: probe.locationLabel,
      },
      riskNotice: FLOW_UNOFFICIAL_RISK_NOTICE,
      verificationBoundary: {
        cliVerifiedItems: [],
        officialWebOnlyItems: [
          "每日 Flow 积分与重置时间",
          "月度 Flow 积分与重置时间",
          "其他 AI 积分（Google One AI Credits）",
          "图片用量/可用次数与重置时间",
          FLOW_OFFICIAL_ACTIVITY_ITEM,
        ],
        note: "Flow 接入已单独禁用，当前未采集任何 CLI 数据，请直接前往 Flow 官方网页查看。",
      },
      disabled: true,
      guardState: "disabled",
      flowCommandContract: buildMissingFlowCommandContractSummary(
        "Flow 接入已单独禁用，未执行真实命令契约检查。",
        null,
      ),
    };
  }

  private buildNotInstalledSummary(probe: FlowExecutableProbeResult): PlatformStatusSummary {
    const missingPreconditions: string[] = [];
    if (probe.warning) {
      missingPreconditions.push(probe.warning);
    }
    missingPreconditions.push(
      `尚未检测到隔离版 ${GFLOW_TOOL_NAME}（评估基线 v${this.expectedVersion}，建议通过 uv + Python 3.13 隔离安装）`,
    );
    missingPreconditions.push("尚未在隔离环境中完成 Flow 登录会话核验（绝不自动劫持日常浏览器）");
    missingPreconditions.push("尚未设定 Flow 积分池与图片/视频生成数量预算上限（当前仅支持只读核对）");

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "unconfigured",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.unconfigured,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "未绑定",
      sampledAt: null,
      dataSourceLabel: `未检测到隔离版 ${GFLOW_TOOL_NAME}（目标 v${this.expectedVersion}）`,
      metrics: buildUnknownFlowMetrics(),
      missingPreconditions,
      nextStep: `未检测到隔离版 ${GFLOW_TOOL_NAME}。${GFLOW_ISOLATED_INSTALL_HINT} 在接入前，您可直接打开 Flow 官方网页（${FLOW_OFFICIAL_URL}）查看实时积分与图片用量。`,
      officialUrl: this.officialUrl,
      dependency: {
        toolName: GFLOW_TOOL_NAME,
        installed: false,
        expectedVersion: this.expectedVersion,
        detectedVersion: null,
        versionStatus: "not_installed",
        locationLabel: probe.locationLabel,
        installHint: GFLOW_ISOLATED_INSTALL_HINT,
      },
      riskNotice: FLOW_UNOFFICIAL_RISK_NOTICE,
      verificationBoundary: {
        cliVerifiedItems: [],
        officialWebOnlyItems: [
          "每日 Flow 积分与重置时间",
          "月度 Flow 积分与重置时间",
          "其他 AI 积分（Google One AI Credits）",
          "图片用量/可用次数与重置时间",
          FLOW_OFFICIAL_ACTIVITY_ITEM,
        ],
        note: `尚未安装隔离版 ${GFLOW_TOOL_NAME}，全部积分池与图片次数严格标为「未知」，必须前往 Flow 官方网页核对。`,
      },
      disabled: false,
      guardState: "normal",
      flowCommandContract: buildMissingFlowCommandContractSummary(
        probe.warning ??
          `尚未检测到隔离版 ${GFLOW_TOOL_NAME}（基线 v${this.expectedVersion}），命令契约状态为缺失。`,
        null,
      ),
    };
  }

  private buildAuthRequiredSummary(
    _probe: FlowExecutableProbeResult,
    dependency: PlatformDependencyInfo,
    detail: string,
    sampledAt: string,
  ): PlatformStatusSummary {
    const errorPayload: HubErrorPayload = {
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      message: `${detail} 未发起任何生成、上传或自动浏览器弹窗操作。`,
      retryable: true,
      possibleCharge: false,
      nextAction: `请由本人在受控隔离环境重新完成 gflow 登录（绝不自动弹出或劫持日常浏览器配置），或直接访问 Flow 官方网页（${FLOW_OFFICIAL_URL}）核对余额。`,
    };
    const versionTag = dependency.detectedVersion
      ? `v${dependency.detectedVersion}`
      : `基线 v${this.expectedVersion}`;

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "disconnected",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.disconnected,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "未登录（会话无效或已过期）",
      sampledAt,
      dataSourceLabel: `隔离版 ${GFLOW_TOOL_NAME} ${versionTag}（未登录 / Cookie 失效）`,
      metrics: buildUnknownFlowMetrics(),
      missingPreconditions: [
        "Flow 登录会话缺失或 Cookie 已失效（AUTH_REQUIRED）。",
        "为保护账号与日常浏览器隐私，Hub 不会自动弹窗登录或复用日常浏览器配置。",
      ],
      nextStep: errorPayload.nextAction,
      officialUrl: this.officialUrl,
      error: errorPayload,
      dependency,
      riskNotice: FLOW_UNOFFICIAL_RISK_NOTICE,
      verificationBoundary: {
        cliVerifiedItems: [`依赖版本探测（${GFLOW_TOOL_NAME} ${versionTag}）`],
        officialWebOnlyItems: [
          "每日 Flow 积分与重置时间",
          "月度 Flow 积分与重置时间",
          "其他 AI 积分（Google One AI Credits）",
          "图片用量/可用次数与重置时间",
          FLOW_OFFICIAL_ACTIVITY_ITEM,
        ],
        note: "当前未登录或会话已失效，无法从 CLI 读取任何积分池，请重新登录受控会话或前往 Flow 官方网页查看。",
      },
      disabled: false,
      guardState: "normal",
    };
  }

  private triggerChallengeLockout(
    probe: FlowExecutableProbeResult,
    dependency: PlatformDependencyInfo,
    detail: string,
    nowIso: string,
  ): PlatformStatusSummary {
    const errorPayload: HubErrorPayload = {
      code: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
      message: `${detail} 已立即停止新的 Flow 查询重试，避免加重账号风控。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请立即前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）由本人完成人机/安全验证与状态核对；未处理前请勿反复重试 CLI。`,
    };
    this.cache.setChallengeLockout({
      detectedAt: nowIso,
      reason: detail,
      error: errorPayload,
    });
    return this.buildVerificationHaltedSummary(probe, dependency, errorPayload, nowIso);
  }

  private buildVerificationHaltedSummary(
    _probe: FlowExecutableProbeResult,
    dependency: PlatformDependencyInfo,
    errorPayload: HubErrorPayload,
    detectedAt: string,
  ): PlatformStatusSummary {
    const cached = this.cache.getLastVerified();
    const versionTag = dependency.detectedVersion
      ? `v${dependency.detectedVersion}`
      : `基线 v${this.expectedVersion}`;

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: cached ? "degraded" : "disconnected",
      connectionStatusLabel: CONNECTION_STATUS_LABELS[cached ? "degraded" : "disconnected"],
      capabilityLevel: "handoff_required",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.handoff_required,
      accountAlias: cached?.accountAlias ?? "需官网验证",
      sampledAt: cached?.sampledAt ?? detectedAt,
      dataSourceLabel: cached
        ? `上次只读快照（陈旧 · 触发风控验证已停试 · ${GFLOW_TOOL_NAME} ${versionTag}）`
        : `隔离版 ${GFLOW_TOOL_NAME} ${versionTag}（触发风控验证 · 已停止重试）`,
      metrics: cached ? markMetricsAsStale(cached.metrics) : buildUnknownFlowMetrics(),
      missingPreconditions: [
        "Flow 上游触发人机验证或账号风控挑战，适配器已立即停止后续自动查询重试。",
        "须由本人前往 Flow 官方网页核对状态后再决定是否恢复查询。",
      ],
      nextStep: errorPayload.nextAction,
      officialUrl: this.officialUrl,
      error: errorPayload,
      dependency,
      riskNotice: FLOW_UNOFFICIAL_RISK_NOTICE,
      verificationBoundary: {
        cliVerifiedItems: cached?.verificationBoundary?.cliVerifiedItems ?? [],
        officialWebOnlyItems: [
          "账号安全/人机验证处理",
          "实时每日/月度 Flow 积分与重置时间",
          "其他 AI 积分与图片用量",
          FLOW_OFFICIAL_ACTIVITY_ITEM,
        ],
        note: cached
          ? "触发风控验证后已冻结自动查询，下方数值为验证前保留的陈旧快照，请以 Flow 官方网页为准。"
          : "触发风控验证后已停止自动查询，所有未核实分项保持「未知」，请直接前往 Flow 官方网页处理。",
      },
      disabled: false,
      guardState: "verification_halted",
    };
  }

  private triggerRateLimitBackoff(
    probe: FlowExecutableProbeResult,
    dependency: PlatformDependencyInfo,
    retryAfterSeconds: number,
    detail: string,
    nowMs: number,
    nowIso: string,
  ): PlatformStatusSummary {
    const backoffUntilMs = nowMs + retryAfterSeconds * 1000;
    const resumeIso = new Date(backoffUntilMs).toISOString();
    const errorPayload: HubErrorPayload = {
      code: HUB_ERROR_CODES.RATE_LIMITED,
      message: `${detail} 预计最早恢复时间：${resumeIso}（退避期间绝不刷接口）。`,
      retryable: true,
      possibleCharge: false,
      nextAction: `请等待约 ${retryAfterSeconds} 秒退避期结束后再手动刷新，或直接前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）核对实时积分。`,
    };
    this.cache.setRateLimitState({
      detectedAt: nowIso,
      retryAfterSeconds,
      backoffUntilMs,
      error: errorPayload,
    });
    return this.buildRateLimitedSummary(probe, dependency, retryAfterSeconds, errorPayload);
  }

  private buildRateLimitedSummary(
    _probe: FlowExecutableProbeResult,
    dependency: PlatformDependencyInfo,
    remainingSeconds: number,
    errorPayload: HubErrorPayload,
  ): PlatformStatusSummary {
    const cached = this.cache.getLastVerified();
    const versionTag = dependency.detectedVersion
      ? `v${dependency.detectedVersion}`
      : `基线 v${this.expectedVersion}`;

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "degraded",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.degraded,
      capabilityLevel: cached ? "readonly" : "handoff_required",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS[cached ? "readonly" : "handoff_required"],
      accountAlias: cached?.accountAlias ?? "限流退避中",
      sampledAt: cached?.sampledAt ?? null,
      dataSourceLabel: cached
        ? `上次只读快照（陈旧 · 429 限流退避约 ${remainingSeconds}s · ${GFLOW_TOOL_NAME} ${versionTag}）`
        : `隔离版 ${GFLOW_TOOL_NAME} ${versionTag}（429 限流退避约 ${remainingSeconds}s）`,
      metrics: cached ? markMetricsAsStale(cached.metrics) : buildUnknownFlowMetrics(),
      missingPreconditions: [
        `上游接口触发 429 限流，当前处于安全退避窗口（剩余约 ${remainingSeconds} 秒），已阻止高频刷新。`,
        cached
          ? "已保留上次成功采样的陈旧快照并标注采样时间，实时变动请以 Flow 官网为准。"
          : "此前暂无成功快照，全部未核实分项保持「未知」。",
      ],
      nextStep: errorPayload.nextAction,
      officialUrl: this.officialUrl,
      error: errorPayload,
      dependency,
      riskNotice: FLOW_UNOFFICIAL_RISK_NOTICE,
      verificationBoundary: {
        cliVerifiedItems: cached
          ? cached.verificationBoundary?.cliVerifiedItems.map((i) => `${i}（陈旧快照）`) ?? []
          : [],
        officialWebOnlyItems: [
          "当前实时 Flow 每日/月度积分与图片次数",
          FLOW_OFFICIAL_ACTIVITY_ITEM,
        ],
        note: cached
          ? "限流期间未发起重复请求，当前展示的是上次核验的陈旧快照；如需即时核对请访问 Flow 官方网页。"
          : "限流期间未发起重复请求，且无历史快照，全部数据请前往 Flow 官方网页核对。",
      },
      disabled: false,
      guardState: "rate_limited",
    };
  }

  private buildTransientFailureSummary(
    _probe: FlowExecutableProbeResult,
    dependency: PlatformDependencyInfo,
    detail: string,
    nowIso: string,
  ): PlatformStatusSummary {
    const cached = this.cache.getLastVerified();
    const versionTag = dependency.detectedVersion
      ? `v${dependency.detectedVersion}`
      : `基线 v${this.expectedVersion}`;
    const errorPayload: HubErrorPayload = {
      code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      message: detail,
      retryable: true,
      possibleCharge: false,
      nextAction: `其余平台不受影响；请稍后手动刷新，或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）核对实时积分。`,
    };

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: cached ? "degraded" : "disconnected",
      connectionStatusLabel: CONNECTION_STATUS_LABELS[cached ? "degraded" : "disconnected"],
      capabilityLevel: cached ? "readonly" : "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS[cached ? "readonly" : "unconfigured"],
      accountAlias: cached?.accountAlias ?? "未知",
      sampledAt: cached?.sampledAt ?? nowIso,
      dataSourceLabel: cached
        ? `上次只读快照（陈旧 · 本次刷新失败 · ${GFLOW_TOOL_NAME} ${versionTag}）`
        : `隔离版 ${GFLOW_TOOL_NAME} ${versionTag}（临时读取失败）`,
      metrics: cached ? markMetricsAsStale(cached.metrics) : buildUnknownFlowMetrics(),
      missingPreconditions: [
        `本次 Flow 只读查询临时失败：${detail}`,
        cached
          ? "已保留上次核验快照并标记为陈旧（stale），等待恢复后再刷新。"
          : "无历史快照可用，全部余额分项保持「未知」。",
      ],
      nextStep: errorPayload.nextAction,
      officialUrl: this.officialUrl,
      error: errorPayload,
      dependency,
      riskNotice: FLOW_UNOFFICIAL_RISK_NOTICE,
      verificationBoundary: {
        cliVerifiedItems: cached
          ? cached.verificationBoundary?.cliVerifiedItems.map((i) => `${i}（陈旧快照）`) ?? []
          : [],
        officialWebOnlyItems: [
          "实时 Flow 每日/月度积分与图片次数",
          FLOW_OFFICIAL_ACTIVITY_ITEM,
        ],
        note: cached
          ? "本次查询超时或临时失败，保留上次只读快照并标注陈旧，请以 Flow 官方网页核对最新状态。"
          : "本次查询失败，未核实分项保持「未知」，请直接前往 Flow 官方网页查看。",
      },
      disabled: false,
      guardState: cached ? "stale_snapshot" : "normal",
    };
  }

  private buildParseFailureSummary(
    _probe: FlowExecutableProbeResult,
    dependency: PlatformDependencyInfo,
    detail: string,
    nowIso: string,
  ): PlatformStatusSummary {
    const versionTag = dependency.detectedVersion
      ? `v${dependency.detectedVersion}`
      : `基线 v${this.expectedVersion}`;
    const errorPayload: HubErrorPayload = {
      code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      message: `${detail} 已将无法核实的分项保持为「未知」（严禁猜零）。`,
      retryable: true,
      possibleCharge: false,
      nextAction: `请核对隔离版 gflow-cli 版本是否为 v${this.expectedVersion}，并前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）核对实时积分与图片用量。`,
    };

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "degraded",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.degraded,
      capabilityLevel: "handoff_required",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.handoff_required,
      accountAlias: "未知",
      sampledAt: nowIso,
      dataSourceLabel: `隔离版 ${GFLOW_TOOL_NAME} ${versionTag}（上游输出结构异常）`,
      metrics: buildUnknownFlowMetrics(),
      missingPreconditions: [
        `上游输出结构发生变化或返回非预期格式：${detail}`,
        "全部未核实积分池与图片次数已标为「未知」，不会推定为 0。",
      ],
      nextStep: errorPayload.nextAction,
      officialUrl: this.officialUrl,
      error: errorPayload,
      dependency,
      riskNotice: FLOW_UNOFFICIAL_RISK_NOTICE,
      verificationBoundary: {
        cliVerifiedItems: [`依赖版本探测（${GFLOW_TOOL_NAME} ${versionTag}）`],
        officialWebOnlyItems: [
          "每日 Flow 积分与重置时间",
          "月度 Flow 积分与重置时间",
          "其他 AI 积分（Google One AI Credits）",
          "图片用量/可用次数与重置时间",
          FLOW_OFFICIAL_ACTIVITY_ITEM,
        ],
        note: "CLI 返回格式无法可靠解析，全部余额与图片次数必须到 Flow 官方网页查看。",
      },
      disabled: false,
      guardState: "normal",
    };
  }

  private buildUnsupportedProviderSummary(
    _probe: FlowExecutableProbeResult,
    dependency: PlatformDependencyInfo,
    detail: string,
    nowIso: string,
  ): PlatformStatusSummary {
    const errorPayload: HubErrorPayload = {
      code: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
      message: detail,
      retryable: false,
      possibleCharge: false,
      nextAction: `仅允许核对 Flow 会员网页渠道；请检查配置并前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）确认。`,
    };

    return {
      id: this.id,
      displayName: this.displayName,
      connectionStatus: "disconnected",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.disconnected,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "渠道受限",
      sampledAt: nowIso,
      dataSourceLabel: "已拦截非 Flow 渠道响应",
      metrics: buildUnknownFlowMetrics(),
      missingPreconditions: [
        detail,
        "禁止将 Gemini API 或第三方付费提供方额度混作 Flow 会员积分展示。",
      ],
      nextStep: errorPayload.nextAction,
      officialUrl: this.officialUrl,
      error: errorPayload,
      dependency,
      riskNotice: FLOW_UNOFFICIAL_RISK_NOTICE,
      verificationBoundary: {
        cliVerifiedItems: [],
        officialWebOnlyItems: [
          "Flow 每日/月度积分与图片次数",
          FLOW_OFFICIAL_ACTIVITY_ITEM,
        ],
        note: "已拒绝非 Flow 渠道读数，请前往 Flow 官方网页核对会员权益。",
      },
      disabled: false,
      guardState: "normal",
    };
  }
}

export function createFlowAdapter(options?: FlowAdapterOptions): FlowReadOnlyAdapter {
  return new FlowReadOnlyAdapter(options);
}

export * from "./constants.js";
export * from "./types.js";
export * from "./allowlist.js";
export * from "./locator.js";
export * from "./parser.js";
export * from "./cache.js";
export * from "./executor.js";
export * from "./image-inspector.js";
export * from "./image-ledger.js";
export * from "./image-driver.js";
// V14 (#34)
export * from "./image-editor.js";
export * from "./video-inspector.js";
export * from "./video-ledger.js";
export * from "./video-driver.js";
// V16 (#36)
export * from "./video-scene-editor.js";
// V17 (#37): Unified Flow disconnected item reconcile & redownload-only recovery
export * from "./reconcile-recovery.js";
// R03 (#51): Real gflow-cli v0.124.0 command contract inspection & anti-fake guard
export * from "./command-contract.js";
// R13 (#61): Flow on-demand isolated managed setup, dedicated login & account-switch guard
export * from "./managed-setup.js";
// R16 (#64): Real gflow-cli 0.124.0 5-dim video contract & text-to-video runner
export * from "./video-contract-driver.js";
// R17 (#65): Real gflow-cli 0.124.0 multi-asset video (i2v / first_last_frame / r2v) runner
export * from "./video-multi-asset.js";
// R14 (#62): Flow official 0-credit per-model rolling 24h quota, real 0.124.0 argv & retained queue
export * from "./image-quota.js";
// R19 (#67): Flow account-scoped asset catalog, reusable characters & zero-regen recovery
export * from "./asset-recovery-real.js";

// R15 (#63): Verified gflow-cli 0.124.0 image edit matrix, mask guard, locality & lineage
export * from "./image-edit-contract.js";

// R18 (#66): Real gflow-cli 0.124.0 Flow video edit/extend/scene checkpoint pipeline
export * from "./video-edit-pipeline.js";
// Issue #81 Stage 03: Unified Flow command discovery, contract mode & action readiness selector
export * from "./command-selector.js";
