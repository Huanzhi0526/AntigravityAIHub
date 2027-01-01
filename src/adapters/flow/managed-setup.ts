import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  FLOW_MANAGED_SETUP_PHASE_LABELS,
  HUB_ERROR_CODES,
  sanitizeDisplayText,
  type FlowCommandContractSummary,
  type FlowHonestBalanceSummary,
  type FlowManagedDraftRef,
  type FlowManagedSetupAction,
  type FlowManagedSetupActionRequest,
  type FlowManagedSetupActionResult,
  type FlowManagedSetupPhase,
  type FlowManagedSetupSummary,
  type FlowPinnedReleaseDisclosure,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import {
  ManagedDownloadError,
  ensureUvExecutable,
  fetchVerifiedBytes,
  isLoopbackTestUrl,
  isManagedNetworkInstallerAvailable,
  runIsolatedManagedCommand,
} from "../shared/managed-uv.js";
import { DefaultFlowCommandContractInspector } from "./command-contract.js";
import { GFLOW_BASELINE_VERSION, GFLOW_RECOMMENDED_PYTHON, GFLOW_TOOL_NAME } from "./constants.js";
import { DefaultFlowExecutableLocator, parseGflowVersionOutput } from "./locator.js";
import { deriveRedactedFlowAccountAlias, parseFlowAuthStatus } from "./parser.js";
import type { FlowCommandResult } from "./types.js";

export const FLOW_PINNED_WHEEL_FILENAME = "gflow_cli-0.124.0-py3-none-any.whl";
export const FLOW_PINNED_WHEEL_URL =
  "https://files.pythonhosted.org/packages/68/7d/02cd64a26a7b9d3c3f1b5e0f237f15a4e03ecd24274e204dbe98aefb65f9/gflow_cli-0.124.0-py3-none-any.whl";
export const FLOW_PINNED_WHEEL_SHA256 =
  "7d6c60d5fd180d401f00b2ddf0599c9cb23f2026196d2fa84d7c69f8ec2f4850";

/**
 * 专用隔离交互式登录命令参数（严格独立于只读白名单 `ALLOWED_FLOW_READONLY_ARGV`）。
 * 禁止将 `auth login` 或 `--browser` 加入只读命令白名单。
 */
export const FLOW_LOGIN_COMMAND_ARGV: readonly string[] = Object.freeze([
  "auth",
  "login",
  "--browser",
  "chrome",
]);

/**
 * 实测 gflow-cli 0.124.0 的 `auth status` 不接受 `--json` 参数（仅接受 `--profile`）。
 */
export const FLOW_AUTH_STATUS_REAL_ARGV: readonly string[] = Object.freeze(["auth", "status"]);

/**
 * 实测 gflow-cli 0.124.0 的 `credits user --json` 查询总积分（不保证返回分池明细）。
 */
export const FLOW_CREDITS_USER_REAL_ARGV: readonly string[] = Object.freeze([
  "credits",
  "user",
  "--json",
]);

export const FLOW_MANAGED_ROOT_LABEL = "插件隔离数据目录/managed-tools/flow/";
export const FLOW_MANAGED_BROWSER_PROFILE_LABEL = "插件隔离数据目录/managed-tools/flow/browser-profile/";
export const FLOW_MANAGED_HOME_LABEL = "插件隔离数据目录/managed-tools/flow/gflow-home/";

/**
 * R13 (#61): 固定受管发行版本与安装前风险/隔离/移除披露（引用上游文档）。
 */
export const FLOW_PINNED_RELEASE: FlowPinnedReleaseDisclosure = Object.freeze({
  packageName: GFLOW_TOOL_NAME,
  version: GFLOW_BASELINE_VERSION,
  pythonVersion: GFLOW_RECOMMENDED_PYTHON,
  uvVersion: "0.14.0",
  license: "MIT",
  isUnofficialThirdParty: true,
  estimatedDownloadMb: 185,
  installRootLabel: FLOW_MANAGED_ROOT_LABEL,
  browserProfileLabel: FLOW_MANAGED_BROWSER_PROFILE_LABEL,
  riskReferences: [
    "docs/GOOGLE_FLOW_API.md（非官方第三方网页接口说明）",
    "docs/ACCOUNT_SAFETY.md（账号风控与安全限制说明）",
  ],
  riskSummary:
    "gflow-cli==0.124.0（MIT）为非官方第三方工具，并非 Google 官方开发者 API；使用个人账号存在触发风控验证、限流或上游改版失效的风险。严禁将开源许可视为平台许可，也绝不自动切换至 Gemini API 或其他付费渠道。",
  isolationPolicy: [
    "受管环境锁定 Python 3.13 + gflow-cli==0.124.0，安装于独立插件数据目录，绝不覆盖本机已有 gflow。",
    "设置独立 GFLOW_CLI_HOME 与专用浏览器配置目录（browser-profile），绝不读取用户日常 Chrome 配置、历史记录或 Cookie。",
    "使用独立空工作目录（workdir）启动子进程，并强制关闭 update check（GFLOW_CLI_UPDATE_CHECK=0）。",
    "绝不读取项目目录 .env 文件；子进程启动前自动剥离 GEMINI_API_KEY / OPENAI_API_KEY 等其他厂商密钥环境变量。",
  ],
  compatibleEnvPolicy:
    "检测到本机已安装兼容版本 gflow-cli 时，仅作只读识别与复用参考，绝不覆盖、升级或改动用户原有安装及配置；账号配置仍强制隔离。",
  removalInstructions:
    "点击「移除受管组件」即可仅删除插件隔离数据目录/managed-tools/flow/（含受管虚拟环境、gflow-home 与专用 browser-profile），不会触碰本机其他 Python/gflow 安装或日常浏览器。",
  loginCommandLabel: "gflow auth login --browser chrome",
  disclaimer:
    "安装前披露仅说明受管准备方案与边界；真实下载、登录、查询或生成必须由本人按步骤确认授权。",
});

/**
 * 隔离启动时必须剥离的其他厂商密钥与 `.env` 加载环境变量。
 */
export const FLOW_STRIPPED_VENDOR_ENV_KEYS: readonly string[] = Object.freeze([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "VERTEX_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ELEVENLABS_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "DEEPSEEK_API_KEY",
  "HUGGINGFACE_API_KEY",
  "HF_TOKEN",
  "DOTENV_CONFIG_PATH",
  "DOTENV_PATH",
  "PYTHONENV",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "NODE_OPTIONS",
  "CHROME_USER_DATA_DIR",
  "GOOGLE_CHROME_PROFILE",
]);

const SYSTEM_SAFE_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);

export interface IsolatedFlowEnvResult {
  env: Record<string, string>;
  strippedKeys: string[];
  managedHomeDir: string;
  browserProfileDir: string;
  browsersDir: string;
  cleanCwd: string;
  dailyChromeTouched: false;
  dotEnvRead: false;
  updateCheckDisabled: true;
}

/**
 * 构造严格隔离的 Flow 子进程环境变量与干净工作目录。
 * 绝不读取项目 `.env`、绝不透传其他厂商 API Key、绝不指向用户日常 Chrome 配置。
 */
export function buildIsolatedFlowEnv(options: {
  managedRootDir: string;
  sourceEnv?: NodeJS.ProcessEnv;
  ensureDirs?: boolean;
}): IsolatedFlowEnvResult {
  const sourceEnv = options.sourceEnv ?? process.env;
  const managedRoot = path.resolve(options.managedRootDir);
  const managedHomeDir = path.join(managedRoot, "gflow-home");
  const browserProfileDir = path.join(managedRoot, "browser-profile");
  const browsersDir = path.join(managedRoot, "browsers");
  const cleanCwd = path.join(managedRoot, "workdir");

  if (options.ensureDirs) {
    fs.mkdirSync(managedHomeDir, { recursive: true });
    fs.mkdirSync(browserProfileDir, { recursive: true });
    fs.mkdirSync(browsersDir, { recursive: true });
    fs.mkdirSync(cleanCwd, { recursive: true });
  }

  const strippedSet = new Set<string>();
  const vendorUpper = new Set(FLOW_STRIPPED_VENDOR_ENV_KEYS.map((k) => k.toUpperCase()));
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (
      vendorUpper.has(upper) ||
      /(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|COOKIE|DOTENV)/i.test(key)
    ) {
      strippedSet.add(key);
      continue;
    }
    if (SYSTEM_SAFE_ENV_KEYS.has(key) || SYSTEM_SAFE_ENV_KEYS.has(upper)) {
      env[key] = value;
    }
  }

  env.GFLOW_CLI_HOME = managedHomeDir;
  env.GFLOW_CLI_BROWSER_PROFILE_DIR = browserProfileDir;
  env.PLAYWRIGHT_BROWSERS_PATH = browsersDir;
  env.GFLOW_CLI_UPDATE_CHECK = "0";
  env.GFLOW_CLI_DISABLE_DOTENV = "1";
  env.NO_COLOR = "1";
  env.PYTHONUTF8 = "1";
  env.PYTHONNOUSERSITE = "1";

  return {
    env,
    strippedKeys: Array.from(strippedSet).sort(),
    managedHomeDir,
    browserProfileDir,
    browsersDir,
    cleanCwd,
    dailyChromeTouched: false,
    dotEnvRead: false,
    updateCheckDisabled: true,
  };
}

/**
 * 脱敏账号别名（严禁保留原始邮箱或路径）。
 */
export function sanitizeAccountAlias(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") {
    return "已核实 Flow 账号";
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return "已核实 Flow 账号";
  }
  if (trimmed.includes("@")) {
    return deriveRedactedFlowAccountAlias({ email: trimmed });
  }
  const cleaned = sanitizeDisplayText(trimmed, 48);
  if (!cleaned || cleaned === "<redacted-email>") {
    return "已核实 Flow 账号";
  }
  return cleaned.startsWith("Flow 账号") ? cleaned : `Flow 账号（${cleaned}）`;
}

/**
 * 计算不可逆账号指纹（仅用于本地切换账号检测，不泄露邮箱）。
 */
export function computeAccountFingerprint(rawAccountIdentity: string | null | undefined): string | null {
  if (!rawAccountIdentity || typeof rawAccountIdentity !== "string") {
    return null;
  }
  const normalized = rawAccountIdentity.trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  return crypto.createHash("sha256").update(`flow-account:${normalized}`, "utf8").digest("hex").slice(0, 16);
}

function asNonNegativeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function extractPoolNumeric(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  const pools = typeof obj.pools === "object" && obj.pools !== null && !Array.isArray(obj.pools)
    ? (obj.pools as Record<string, unknown>)
    : null;
  for (const key of keys) {
    const direct = asNonNegativeNumber(obj[key]);
    if (direct !== null) return direct;
    if (typeof obj[key] === "object" && obj[key] !== null && !Array.isArray(obj[key])) {
      const nested = obj[key] as Record<string, unknown>;
      const val =
        asNonNegativeNumber(nested.remaining) ??
        asNonNegativeNumber(nested.available) ??
        asNonNegativeNumber(nested.balance) ??
        asNonNegativeNumber(nested.credits);
      if (val !== null) return val;
    }
    if (pools) {
      const pDirect = asNonNegativeNumber(pools[key]);
      if (pDirect !== null) return pDirect;
      if (typeof pools[key] === "object" && pools[key] !== null && !Array.isArray(pools[key])) {
        const nested = pools[key] as Record<string, unknown>;
        const val =
          asNonNegativeNumber(nested.remaining) ??
          asNonNegativeNumber(nested.available) ??
          asNonNegativeNumber(nested.balance) ??
          asNonNegativeNumber(nested.credits);
        if (val !== null) return val;
      }
    }
  }
  return null;
}

export function buildUnavailableBalance(note?: string): FlowHonestBalanceSummary {
  return {
    totalCredits: null,
    totalCreditsLabel: "未知（尚未查询）",
    poolBreakdownStatus: "unavailable",
    poolBreakdownLabel: "分池余额未知（尚未查询）",
    dailyCredits: null,
    monthlyCredits: null,
    purchasedCredits: null,
    imageQuotaNote: "Flow 图片按模型每日限次计量（当前官方说明为 0 积分），未查询前不推定个人剩余次数。",
    disclaimer:
      note ?? "尚未取得 gflow credits user --json 返回；严禁猜测或虚构每日/月度/额外购买分池余额。",
    sampledAt: null,
  };
}

/**
 * 诚实解析 `gflow credits user --json` 返回：
 * 仅展示实际返回字段；若上游仅返回总积分（如 0.124.0 `{ "credits": 450 }`），
 * 明确标注 `poolBreakdownStatus: "unknown_unreturned"`，绝不猜测或虚构分池拆分！
 */
export function parseHonestFlowBalance(
  rawStdout: string,
  sampledAt: string | null = new Date().toISOString(),
): FlowHonestBalanceSummary {
  const trimmed = rawStdout.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    return buildUnavailableBalance("gflow credits user --json 返回为空，余额保持未知。");
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        parsed = null;
      }
    }
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return buildUnavailableBalance("gflow credits user --json 返回格式无法解析，余额与分池保持未知。");
  }

  const obj = parsed as Record<string, unknown>;
  const totalCredits =
    asNonNegativeNumber(obj.credits) ??
    asNonNegativeNumber(obj.total_credits) ??
    asNonNegativeNumber(obj.total) ??
    asNonNegativeNumber(obj.balance) ??
    asNonNegativeNumber(obj.remaining_credits) ??
    asNonNegativeNumber(obj.flow_credits);

  const dailyCredits = extractPoolNumeric(obj, [
    "daily_flow_credits",
    "dailyFlowCredits",
    "daily_credits",
    "daily",
  ]);
  const monthlyCredits = extractPoolNumeric(obj, [
    "monthly_flow_credits",
    "monthlyFlowCredits",
    "monthly_credits",
    "subscription_credits",
    "monthly",
  ]);
  const purchasedCredits = extractPoolNumeric(obj, [
    "purchased_credits",
    "purchasedCredits",
    "extra_credits",
    "topup_credits",
    "purchased",
    "addon_credits",
  ]);

  const hasSplit = dailyCredits !== null || monthlyCredits !== null || purchasedCredits !== null;

  if (hasSplit) {
    return {
      totalCredits,
      totalCreditsLabel: totalCredits !== null ? `${totalCredits} 积分` : "未知（仅返回分池）",
      poolBreakdownStatus: "verified_split",
      poolBreakdownLabel: "已返回分池字段（仅展示实际返回项）",
      dailyCredits,
      monthlyCredits,
      purchasedCredits,
      imageQuotaNote: "Flow 图片按模型每日限次计量（当前官方说明为 0 积分），与视频积分池独立。",
      disclaimer: "仅展示上游 JSON 实际返回的字段；未返回的单个分池仍保持未知。",
      sampledAt,
    };
  }

  if (totalCredits !== null) {
    return {
      totalCredits,
      totalCreditsLabel: `${totalCredits} 积分（仅总量）`,
      poolBreakdownStatus: "unknown_unreturned",
      poolBreakdownLabel: "分池余额未知（上游未返回每日/月度/额外购买拆分）",
      dailyCredits: null,
      monthlyCredits: null,
      purchasedCredits: null,
      imageQuotaNote: "Flow 图片按模型每日限次计量（当前官方说明为 0 积分），与视频积分池独立。",
      disclaimer:
        "gflow-cli 0.124.0 的 credits user --json 仅返回总积分，未返回每日、月度或额外购买积分的分池明细；严禁猜测或虚构分池。",
      sampledAt,
    };
  }

  return buildUnavailableBalance("gflow credits user --json 未包含可识别积分字段，全部余额保持未知。");
}

export interface FlowSetupTransportContext {
  managedRootDir: string;
  isolatedEnv: IsolatedFlowEnvResult;
  release: FlowPinnedReleaseDisclosure;
  signal?: AbortSignal;
}

export interface FlowSetupCompatibleEnvDetection {
  detected: boolean;
  sourceLabel: string | null;
  detectedVersion: string | null;
  executablePath: string | null;
}

export interface FlowSetupInstallResult {
  ok: boolean;
  executablePath: string | null;
  networkInterrupted?: boolean;
  capabilityUnavailable?: boolean;
  cancelled?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export interface FlowSetupLoginResult {
  ok: boolean;
  cancelled?: boolean;
  errorCode?: string;
  errorMessage?: string;
  commandArgv: readonly string[];
}

export interface FlowSetupAuthCheckResult {
  commandResult: FlowCommandResult;
  rawAccountIdentity?: string | null;
}

/**
 * 可注入的 Flow 受管安装/登录传输层（便于离线单元/集成/UI 测试完整验证全部状态与恢复路径）。
 */
export interface FlowSetupTransportCapabilities {
  downloadAvailable: boolean;
  interactiveLoginAvailable: boolean;
  reason?: string;
}

export interface FlowSetupTransport {
  getCapabilities?(): FlowSetupTransportCapabilities;
  detectCompatibleExisting(ctx: FlowSetupTransportContext): Promise<FlowSetupCompatibleEnvDetection>;
  installManaged(ctx: FlowSetupTransportContext): Promise<FlowSetupInstallResult>;
  inspectContract(
    ctx: FlowSetupTransportContext,
    executablePath: string | null,
  ): Promise<FlowCommandContractSummary>;
  launchDedicatedLogin(ctx: FlowSetupTransportContext): Promise<FlowSetupLoginResult>;
  checkAuthStatus(ctx: FlowSetupTransportContext): Promise<FlowSetupAuthCheckResult>;
  queryCreditsUser(ctx: FlowSetupTransportContext): Promise<FlowCommandResult>;
  removeManaged(ctx: FlowSetupTransportContext): Promise<{ removed: boolean; detail: string }>;
}

/**
 * 生产默认离线安全传输层：
 * - 只读探测本机已有兼容 `gflow`（绝不覆盖/改动）
 * - 未获真实授权/安装器开启前，不执行真实联网下载或真实浏览器登录，如实回报 `NOT_RUN` 边界
 * - 支持受管目录安全移除（仅删除 `managedRootDir`）
 */
export class DefaultOfflineSafeFlowSetupTransport implements FlowSetupTransport {
  private readonly locator = new DefaultFlowExecutableLocator({ allowPathFallback: true });
  private readonly contractInspector = new DefaultFlowCommandContractInspector();

  getCapabilities(): FlowSetupTransportCapabilities {
    return {
      downloadAvailable: false,
      interactiveLoginAvailable: false,
      reason: "当前离线安全模式未启用在线受管下载与交互式专用登录窗口。",
    };
  }

  async detectCompatibleExisting(): Promise<FlowSetupCompatibleEnvDetection> {
    const probe = this.locator.locate();
    if (!probe.found) {
      return { detected: false, sourceLabel: null, detectedVersion: null, executablePath: null };
    }
    return {
      detected: true,
      sourceLabel: probe.locationLabel,
      detectedVersion: null,
      executablePath: probe.executablePath,
    };
  }

  async installManaged(): Promise<FlowSetupInstallResult> {
    return {
      ok: false,
      executablePath: null,
      networkInterrupted: false,
      capabilityUnavailable: true,
      errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      errorMessage:
        "当前运行环境未启用真实联网安装器（NOT_RUN）：出于安全与隐私边界，默认模式不会自动下载第三方包或修改本机环境；草稿与披露确认已保留。",
    };
  }

  async inspectContract(
    _ctx: FlowSetupTransportContext,
    executablePath: string | null,
  ): Promise<FlowCommandContractSummary> {
    if (!executablePath) {
      return this.contractInspector.inspect({
        found: false,
        disabled: false,
        executablePath: null,
        source: "none",
        locationLabel: "受管隔离目录尚未完成 gflow-cli 安装",
      });
    }
    return this.contractInspector.inspect({
      found: true,
      disabled: false,
      executablePath,
      source: "option_bin",
      locationLabel: FLOW_MANAGED_ROOT_LABEL,
    });
  }

  async launchDedicatedLogin(): Promise<FlowSetupLoginResult> {
    return {
      ok: false,
      commandArgv: FLOW_LOGIN_COMMAND_ARGV,
      errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
      errorMessage:
        "当前运行环境未启用真实浏览器登录窗口（NOT_RUN）：请勿通过此离线构建发起真实 Google 登录，也不会读取日常 Chrome 凭据。",
    };
  }

  async checkAuthStatus(): Promise<FlowSetupAuthCheckResult> {
    return {
      commandResult: {
        exitCode: 1,
        stdout: "",
        stderr: "not logged in (managed offline safe mode)",
        timedOut: false,
      },
    };
  }

  async queryCreditsUser(): Promise<FlowCommandResult> {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "credits unavailable in offline safe mode",
      timedOut: false,
    };
  }

  async removeManaged(ctx: FlowSetupTransportContext): Promise<{ removed: boolean; detail: string }> {
    const resolved = path.resolve(ctx.managedRootDir);
    if (!resolved.includes(`${path.sep}managed-tools${path.sep}flow`)) {
      return {
        removed: false,
        detail: "安全守卫已阻止移除非受管目录路径。",
      };
    }
    if (!fs.existsSync(resolved)) {
      return {
        removed: true,
        detail: "受管目录已为空，未触碰本机任何其他 gflow 或 Chrome 配置。",
      };
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    return {
      removed: true,
      detail: `已仅移除受管隔离目录（${FLOW_MANAGED_ROOT_LABEL}），本机已有 gflow 与日常浏览器配置均保持原样。`,
    };
  }
}

export interface NodeFlowManagedSetupTransportOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  targetPlatform?: NodeJS.Platform;
  loginTimeoutMs?: number;
}

/**
 * 0.4 Stage 04 (#82): 正式打包的 Flow 一键受管隔离安装与专用窗口交互登录传输层。
 * - 优先检测并复用本机兼容的 `gflow-cli==0.124.0`（保留原软件与配置，仍强制在隔离会话内核实账号）。
 * - 缺少工具时按锁定 URL 与 SHA-256 校验下载 `gflow_cli-0.124.0-py3-none-any.whl`，通过受管 `uv` 创建 `--relocatable`
 *   Python 3.13 隔离环境并原子切换至 `managed-tools/flow/current`，支持取消、断网重试与失败回退。
 * - 交互式登录使用独立 `GFLOW_CLI_HOME` 与专用 `browser-profile` 执行 `gflow auth login --browser chrome`，
 *   自动剥离其他厂商 API Key 与 `.env`，绝不读取日常 Chrome 配置。
 */
export class NodeFlowManagedSetupTransport implements FlowSetupTransport {
  private readonly dataDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly loginTimeoutMs: number;
  private readonly contractInspector: DefaultFlowCommandContractInspector;

  constructor(options: NodeFlowManagedSetupTransportOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.env = options.env ?? process.env;
    this.targetPlatform = options.targetPlatform ?? process.platform;
    this.loginTimeoutMs = Math.max(2_000, options.loginTimeoutMs ?? 300_000);
    this.contractInspector = new DefaultFlowCommandContractInspector();
  }

  getCapabilities(): FlowSetupTransportCapabilities {
    const check = isManagedNetworkInstallerAvailable({
      dataDir: this.dataDir,
      env: this.env,
      platform: this.targetPlatform,
    });
    return {
      downloadAvailable: check.available,
      interactiveLoginAvailable: check.available,
      ...(check.reason ? { reason: check.reason } : {}),
    };
  }

  private buildSubprocessEnv(ctx: FlowSetupTransportContext): Record<string, string> {
    const merged: Record<string, string> = { ...ctx.isolatedEnv.env };
    for (const [k, v] of Object.entries(this.env)) {
      if (
        typeof v === "string" &&
        (k.startsWith("FAKE_") || k.startsWith("AI_HUB_FLOW_") || k.startsWith("AI_HUB_GFLOW_"))
      ) {
        merged[k] = v;
      }
    }
    return merged;
  }

  private async runInFlowIsolation(
    ctx: FlowSetupTransportContext,
    executablePath: string,
    argv: readonly string[],
    timeoutMs: number,
  ): Promise<FlowCommandResult> {
    if (ctx.signal?.aborted) {
      return { exitCode: 1, stdout: "", stderr: "cancelled", timedOut: false };
    }
    const isNodeScript = /\.(?:mjs|js|cjs)$/i.test(executablePath);
    const cmd = isNodeScript ? process.execPath : executablePath;
    const args = isNodeScript ? [executablePath, ...argv] : [...argv];
    const childEnv = this.buildSubprocessEnv(ctx);

    return new Promise<FlowCommandResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let outLen = 0;
      let errLen = 0;
      const maxBytes = 1024 * 1024;
      let child: ChildProcess | null = null;

      const finish = (exitCode: number | null, errorMessage?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        resolve({
          exitCode: typeof exitCode === "number" ? exitCode : 1,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          timedOut,
          ...(errorMessage ? { errorMessage } : {}),
        });
      };

      const onAbort = () => {
        try {
          child?.kill("SIGTERM");
        } catch {
          // Ignore
        }
        setTimeout(() => finish(1, "cancelled"), 250).unref();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child?.kill("SIGTERM");
        } catch {
          // Ignore
        }
        setTimeout(() => finish(1, "timed out"), 250).unref();
      }, timeoutMs);
      timer.unref();

      try {
        fs.mkdirSync(ctx.isolatedEnv.cleanCwd, { recursive: true });
        child = spawn(cmd, args, {
          cwd: ctx.isolatedEnv.cleanCwd,
          env: childEnv,
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        finish(1, err instanceof Error ? err.message : String(err));
        return;
      }

      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout?.on("data", (c: Buffer) => {
        if (outLen < maxBytes) {
          const s = c.subarray(0, maxBytes - outLen);
          outChunks.push(s);
          outLen += s.length;
        }
      });
      child.stderr?.on("data", (c: Buffer) => {
        if (errLen < maxBytes) {
          const s = c.subarray(0, maxBytes - errLen);
          errChunks.push(s);
          errLen += s.length;
        }
      });
      child.on("error", (err) => finish(1, err.message));
      child.on("close", (code) => finish(code));
    });
  }

  async detectCompatibleExisting(ctx: FlowSetupTransportContext): Promise<FlowSetupCompatibleEnvDetection> {
    const locator = new DefaultFlowExecutableLocator({
      allowPathFallback: true,
      env: this.env,
      platform: this.targetPlatform,
    });
    const probe = locator.locate();
    if (!probe.found || !probe.executablePath) {
      return { detected: false, sourceLabel: null, detectedVersion: null, executablePath: null };
    }
    const resolvedManaged = path.resolve(ctx.managedRootDir);
    const resolvedFound = path.resolve(probe.executablePath);
    const relToManaged = path.relative(resolvedManaged, resolvedFound);
    if (!relToManaged.startsWith("..") && !path.isAbsolute(relToManaged)) {
      // Found binary is inside managed-tools/flow itself, not a pre-existing user CLI
      return { detected: false, sourceLabel: null, detectedVersion: null, executablePath: null };
    }

    const verRes = await this.runInFlowIsolation(ctx, probe.executablePath, ["--version"], 12_000);
    if (verRes.timedOut || verRes.exitCode !== 0) {
      return { detected: false, sourceLabel: null, detectedVersion: null, executablePath: null };
    }
    const parsed = parseGflowVersionOutput(verRes.stdout, verRes.stderr, GFLOW_BASELINE_VERSION);
    const isExactCompat = parsed.detectedVersion === GFLOW_BASELINE_VERSION;
    return {
      detected: isExactCompat,
      sourceLabel: isExactCompat ? probe.locationLabel : null,
      detectedVersion: parsed.detectedVersion,
      executablePath: isExactCompat ? probe.executablePath : null,
    };
  }

  private async resolveActiveExecutable(ctx: FlowSetupTransportContext): Promise<string | null> {
    const managedLocator = new DefaultFlowExecutableLocator({
      isolatedDir: ctx.managedRootDir,
      allowPathFallback: false,
      env: this.env,
      platform: this.targetPlatform,
    });
    const managedProbe = managedLocator.locate();
    if (managedProbe.found && managedProbe.executablePath) {
      return managedProbe.executablePath;
    }
    const compat = await this.detectCompatibleExisting(ctx);
    return compat.detected ? compat.executablePath : null;
  }

  async installManaged(ctx: FlowSetupTransportContext): Promise<FlowSetupInstallResult> {
    const caps = this.getCapabilities();
    if (!caps.downloadAvailable) {
      return {
        ok: false,
        executablePath: null,
        capabilityUnavailable: true,
        errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        errorMessage: caps.reason ?? "当前受限离线运行环境未提供在线受管安装通道。",
      };
    }

    // User Story 29: Prefer reusing existing trusted compatible 0.124.0 installation without reinstalling or overwriting!
    const existing = await this.detectCompatibleExisting(ctx);
    if (existing.detected && existing.executablePath && existing.detectedVersion === GFLOW_BASELINE_VERSION) {
      return {
        ok: true,
        executablePath: existing.executablePath,
      };
    }

    const rawWheelOverride = this.env.AI_HUB_FLOW_INSTALLER_WHEEL_URL?.trim();
    if (rawWheelOverride && !isLoopbackTestUrl(rawWheelOverride)) {
      return {
        ok: false,
        executablePath: null,
        errorCode: "HASH_MISMATCH",
        errorMessage: "安全拦截：禁止指向非官方非本机回环的 Flow 安装源 URL。",
      };
    }
    const loopbackShaOverride = this.env.AI_HUB_FLOW_INSTALLER_LOOPBACK_SHA256?.trim();
    const expectedSha256 =
      rawWheelOverride &&
      isLoopbackTestUrl(rawWheelOverride) &&
      loopbackShaOverride &&
      /^[0-9a-f]{64}$/i.test(loopbackShaOverride)
        ? loopbackShaOverride.toLowerCase()
        : FLOW_PINNED_WHEEL_SHA256;
    const wheelUrl = rawWheelOverride || FLOW_PINNED_WHEEL_URL;

    const stagingParent = path.join(path.resolve(ctx.managedRootDir), "staging");
    const stageId = `flow-stage-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const stageDir = path.join(stagingParent, stageId);
    const stageVenvDir = path.join(stageDir, "venv");
    const currentDir = path.join(path.resolve(ctx.managedRootDir), "current");
    const backupDir = path.join(path.resolve(ctx.managedRootDir), `backup-${Date.now()}`);

    try {
      fs.mkdirSync(stageDir, { recursive: true });
      let wheelBytes: Buffer;
      try {
        const dl = await fetchVerifiedBytes({
          url: wheelUrl,
          expectedSha256,
          maxBytes: 48 * 1024 * 1024,
          signal: ctx.signal,
        });
        wheelBytes = dl.bytes;
      } catch (err) {
        if (err instanceof ManagedDownloadError) {
          if (err.kind === "cancelled") {
            return { ok: false, executablePath: null, cancelled: true };
          }
          if (err.kind === "network_error") {
            return {
              ok: false,
              executablePath: null,
              networkInterrupted: true,
              errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
              errorMessage: err.message,
            };
          }
          return {
            ok: false,
            executablePath: null,
            errorCode: "HASH_MISMATCH",
            errorMessage: err.message,
          };
        }
        return {
          ok: false,
          executablePath: null,
          networkInterrupted: true,
          errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }

      const wheelsDir = path.join(stageDir, "wheels");
      fs.mkdirSync(wheelsDir, { recursive: true });
      const stagedWheelPath = path.join(wheelsDir, FLOW_PINNED_WHEEL_FILENAME);
      fs.writeFileSync(stagedWheelPath, wheelBytes);

      let uvPath: string;
      try {
        uvPath = await ensureUvExecutable({
          dataDir: this.dataDir,
          env: this.env,
          platform: this.targetPlatform,
          signal: ctx.signal,
        });
      } catch (err) {
        if (err instanceof ManagedDownloadError && err.kind === "cancelled") {
          return { ok: false, executablePath: null, cancelled: true };
        }
        return {
          ok: false,
          executablePath: null,
          networkInterrupted: true,
          errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          errorMessage: `准备受管 uv 工具链失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }

      const venvRes = await runIsolatedManagedCommand({
        executablePath: uvPath,
        args: ["venv", stageVenvDir, "--relocatable", "--no-project", "--python", ctx.release.pythonVersion],
        dataDir: this.dataDir,
        env: this.env,
        platform: this.targetPlatform,
        cwd: stageDir,
        timeoutMs: 180_000,
        signal: ctx.signal,
      });
      if (ctx.signal?.aborted) {
        return { ok: false, executablePath: null, cancelled: true };
      }
      if (venvRes.timedOut || venvRes.exitCode !== 0) {
        return {
          ok: false,
          executablePath: null,
          networkInterrupted: true,
          errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          errorMessage: `创建 Python ${ctx.release.pythonVersion} 隔离环境失败：${(venvRes.stderr || venvRes.stdout).trim() || "uv venv failed"}`,
        };
      }

      const venvPython =
        this.targetPlatform === "win32"
          ? path.join(stageVenvDir, "Scripts", "python.exe")
          : path.join(stageVenvDir, "bin", "python");

      const rawFindLinks = this.env.AI_HUB_FLOW_INSTALLER_FIND_LINKS?.trim();
      const safeFindLinks =
        rawFindLinks &&
        (isLoopbackTestUrl(rawFindLinks) ||
          (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawFindLinks) &&
            path.isAbsolute(rawFindLinks) &&
            fs.existsSync(rawFindLinks)))
          ? rawFindLinks
          : null;
      if (rawFindLinks && !safeFindLinks) {
        return {
          ok: false,
          executablePath: null,
          errorCode: "HASH_MISMATCH",
          errorMessage: "安全拦截：禁止向 Flow 安装器传入非本机目录或非回环的依赖查找源。",
        };
      }

      const pipRes = await runIsolatedManagedCommand({
        executablePath: uvPath,
        args: [
          "pip",
          "install",
          "--python",
          venvPython,
          "--only-binary",
          ":all:",
          ...(safeFindLinks ? ["--no-index", "--find-links", safeFindLinks] : []),
          stagedWheelPath,
        ],
        dataDir: this.dataDir,
        env: this.env,
        platform: this.targetPlatform,
        cwd: stageDir,
        timeoutMs: 240_000,
        signal: ctx.signal,
      });
      if (ctx.signal?.aborted) {
        return { ok: false, executablePath: null, cancelled: true };
      }
      if (pipRes.timedOut || pipRes.exitCode !== 0) {
        return {
          ok: false,
          executablePath: null,
          networkInterrupted: true,
          errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          errorMessage: `安装 gflow-cli 0.124.0 依赖失败：${(pipRes.stderr || pipRes.stdout).trim() || "uv pip install failed"}`,
        };
      }

      const stagedExe =
        this.targetPlatform === "win32"
          ? path.join(stageVenvDir, "Scripts", "gflow.exe")
          : path.join(stageVenvDir, "bin", "gflow");
      if (!fs.existsSync(stagedExe)) {
        return {
          ok: false,
          executablePath: null,
          errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          errorMessage: "受管隔离环境未生成 gflow 可执行文件，已自动回滚。",
        };
      }

      const verCheck = await this.runInFlowIsolation(ctx, stagedExe, ["--version"], 12_000);
      const parsedVer = parseGflowVersionOutput(verCheck.stdout, verCheck.stderr, GFLOW_BASELINE_VERSION);
      if (verCheck.timedOut || verCheck.exitCode !== 0 || parsedVer.detectedVersion !== GFLOW_BASELINE_VERSION) {
        return {
          ok: false,
          executablePath: null,
          errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          errorMessage: `受管 gflow 自检版本异常（期望 ${GFLOW_BASELINE_VERSION}，实测 ${parsedVer.detectedVersion ?? "未知"}），已回滚。`,
        };
      }

      const hadPrev = fs.existsSync(currentDir);
      if (hadPrev) {
        fs.renameSync(currentDir, backupDir);
      }
      try {
        fs.renameSync(stageVenvDir, currentDir);
      } catch (renameErr) {
        if (hadPrev && fs.existsSync(backupDir) && !fs.existsSync(currentDir)) {
          fs.renameSync(backupDir, currentDir);
        }
        throw renameErr;
      }
      if (hadPrev && fs.existsSync(backupDir)) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }

      const finalExe =
        this.targetPlatform === "win32"
          ? path.join(currentDir, "Scripts", "gflow.exe")
          : path.join(currentDir, "bin", "gflow");

      return {
        ok: true,
        executablePath: finalExe,
      };
    } finally {
      if (fs.existsSync(stageDir)) {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
    }
  }

  async inspectContract(
    ctx: FlowSetupTransportContext,
    executablePath: string | null,
  ): Promise<FlowCommandContractSummary> {
    const resolvedExe = executablePath ?? (await this.resolveActiveExecutable(ctx));
    if (!resolvedExe || !fs.existsSync(resolvedExe)) {
      return this.contractInspector.inspect({
        found: false,
        disabled: false,
        executablePath: null,
        source: "none",
        locationLabel: "受管隔离目录尚未完成 gflow-cli 安装",
      });
    }
    return this.contractInspector.inspect({
      found: true,
      disabled: false,
      executablePath: resolvedExe,
      source: "option_bin",
      locationLabel: FLOW_MANAGED_ROOT_LABEL,
    });
  }

  async launchDedicatedLogin(ctx: FlowSetupTransportContext): Promise<FlowSetupLoginResult> {
    const caps = this.getCapabilities();
    if (!caps.interactiveLoginAvailable) {
      return {
        ok: false,
        commandArgv: FLOW_LOGIN_COMMAND_ARGV,
        errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
        errorMessage: caps.reason ?? "当前受限离线环境未提供专用窗口登录通道。",
      };
    }
    const exe = await this.resolveActiveExecutable(ctx);
    if (!exe) {
      return {
        ok: false,
        commandArgv: FLOW_LOGIN_COMMAND_ARGV,
        errorCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        errorMessage: "尚未检测到可用的 gflow-cli，请先完成受管安装。",
      };
    }
    const res = await this.runInFlowIsolation(ctx, exe, FLOW_LOGIN_COMMAND_ARGV, this.loginTimeoutMs);
    if (ctx.signal?.aborted) {
      return { ok: false, cancelled: true, commandArgv: FLOW_LOGIN_COMMAND_ARGV };
    }
    if (res.timedOut || res.exitCode !== 0) {
      return {
        ok: false,
        commandArgv: FLOW_LOGIN_COMMAND_ARGV,
        errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
        errorMessage:
          sanitizeDisplayText((res.stderr || res.stdout).trim(), 180) ||
          "专用隔离浏览器窗口登录未完成或已关闭。",
      };
    }
    return {
      ok: true,
      commandArgv: FLOW_LOGIN_COMMAND_ARGV,
    };
  }

  async checkAuthStatus(ctx: FlowSetupTransportContext): Promise<FlowSetupAuthCheckResult> {
    const exe = await this.resolveActiveExecutable(ctx);
    if (!exe) {
      return {
        commandResult: {
          exitCode: 1,
          stdout: "",
          stderr: "gflow executable not found",
          timedOut: false,
        },
      };
    }
    const res = await this.runInFlowIsolation(ctx, exe, FLOW_AUTH_STATUS_REAL_ARGV, 15_000);
    return { commandResult: res };
  }

  async queryCreditsUser(ctx: FlowSetupTransportContext): Promise<FlowCommandResult> {
    const exe = await this.resolveActiveExecutable(ctx);
    if (!exe) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: "gflow executable not found",
        timedOut: false,
      };
    }
    return this.runInFlowIsolation(ctx, exe, FLOW_CREDITS_USER_REAL_ARGV, 15_000);
  }

  async removeManaged(ctx: FlowSetupTransportContext): Promise<{ removed: boolean; detail: string }> {
    const resolved = path.resolve(ctx.managedRootDir);
    const norm = resolved.replace(/\\/g, "/").toLowerCase();
    if (!resolved.includes(`${path.sep}managed-tools${path.sep}flow`) || norm.includes("/.gemini/config")) {
      return {
        removed: false,
        detail: "安全守卫已阻止移除非受管目录路径。",
      };
    }
    if (!fs.existsSync(resolved)) {
      return {
        removed: true,
        detail: "受管目录已为空，未触碰本机任何其他 gflow 或 Chrome 配置。",
      };
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    return {
      removed: true,
      detail: `已仅移除受管隔离目录（${FLOW_MANAGED_ROOT_LABEL}），本机已有 gflow 与日常浏览器配置均保持原样。`,
    };
  }
}

interface StoredFlowSetupState {
  phase: FlowManagedSetupPhase;
  updatedAt: string;
  disclosureAcknowledged: boolean;
  compatibleExistingDetected: boolean;
  existingInstallPreserved: boolean;
  existingSourceLabel: string | null;
  managedInstalled: boolean;
  managedExecutablePath: string | null;
  strippedEnvKeysCount: number;
  contractStatus: FlowCommandContractSummary["status"] | "not_checked";
  contractDigest: string | null;
  authVerified: boolean;
  verifiedAccountAlias: string | null;
  previousAccountAlias: string | null;
  pendingAccountAlias: string | null;
  accountFingerprint: string | null;
  pendingAccountFingerprint: string | null;
  balance: FlowHonestBalanceSummary;
  draft: FlowManagedDraftRef | null;
  draftsByAccount?: Record<string, FlowManagedDraftRef>;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  retryCount: number;
  cancelledFromPhase: FlowManagedSetupPhase | null;
  liveOnlineVerified: boolean;
  note: string;
}

const DEFAULT_ROW_KEY = "flow_default";
const PRE_AUTH_DRAFT_KEY = "__pre_auth__";

function sanitizeSelectedAssets(assets: readonly string[] | undefined): string[] {
  if (!Array.isArray(assets)) return [];
  return assets
    .slice(0, 12)
    .map((item) => {
      const base = path.basename(String(item ?? "").trim());
      return sanitizeDisplayText(base, 64);
    })
    .filter((s) => s.length > 0);
}

function normalizeDraftInput(
  input: FlowManagedSetupActionRequest["draft"],
  existing: FlowManagedDraftRef | null,
  nowIso: string,
): FlowManagedDraftRef | null {
  if (!input) return existing;
  const prompt = sanitizeDisplayText(input.prompt, 2000);
  const mode = input.mode === "video" || input.mode === "edit" ? input.mode : "image";
  const modelId = sanitizeDisplayText(input.modelId ?? existing?.modelId ?? "nano3", 64) || "nano3";
  const aspectRatio = sanitizeDisplayText(input.aspectRatio ?? existing?.aspectRatio ?? "16:9", 16) || "16:9";
  const selectedAssets = input.selectedAssets
    ? sanitizeSelectedAssets(input.selectedAssets)
    : existing?.selectedAssets ?? [];
  const draftId = sanitizeDisplayText(input.draftId ?? existing?.draftId ?? `draft-${nowIso.replace(/[^0-9]/g, "").slice(0, 14)}`, 48);
  return {
    draftId,
    prompt,
    mode,
    modelId,
    aspectRatio,
    selectedAssets,
    savedAt: nowIso,
    restoredAfterRecheck: false,
  };
}

export class FlowManagedSetupManager {
  private readonly db: HubDatabase;
  private readonly managedRootDir: string;
  private readonly transport: FlowSetupTransport;
  private readonly sourceEnv: NodeJS.ProcessEnv;
  private readonly clock: () => Date;
  private readonly liveOnlineTransport: boolean;
  private activeAbortController: AbortController | null = null;

  constructor(options: {
    db: HubDatabase;
    managedRootDir: string;
    transport?: FlowSetupTransport;
    sourceEnv?: NodeJS.ProcessEnv;
    clock?: () => Date;
    liveOnlineTransport?: boolean;
  }) {
    this.db = options.db;
    this.managedRootDir = path.resolve(options.managedRootDir);
    this.transport = options.transport ?? new DefaultOfflineSafeFlowSetupTransport();
    this.sourceEnv = options.sourceEnv ?? process.env;
    this.clock = options.clock ?? (() => new Date());
    this.liveOnlineTransport = options.liveOnlineTransport ?? false;
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.getConnection().exec(`
      CREATE TABLE IF NOT EXISTS flow_managed_setup (
        id TEXT PRIMARY KEY,
        state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  private createInitialState(nowIso: string): StoredFlowSetupState {
    return {
      phase: "idle",
      updatedAt: nowIso,
      disclosureAcknowledged: false,
      compatibleExistingDetected: false,
      existingInstallPreserved: true,
      existingSourceLabel: null,
      managedInstalled: false,
      managedExecutablePath: null,
      strippedEnvKeysCount: 0,
      contractStatus: "not_checked",
      contractDigest: null,
      authVerified: false,
      verifiedAccountAlias: null,
      previousAccountAlias: null,
      pendingAccountAlias: null,
      accountFingerprint: null,
      pendingAccountFingerprint: null,
      balance: buildUnavailableBalance(),
      draft: null,
      draftsByAccount: {},
      lastErrorCode: null,
      lastErrorMessage: null,
      retryCount: 0,
      cancelledFromPhase: null,
      liveOnlineVerified: false,
      note: "尚未准备隔离版 gflow-cli 0.124.0。请先编辑 Flow 草稿，再按需披露并准备受管环境。",
    };
  }

  private loadState(): StoredFlowSetupState {
    const row = this.db
      .getConnection()
      .prepare("SELECT state_json FROM flow_managed_setup WHERE id = ?")
      .get(DEFAULT_ROW_KEY) as { state_json?: string } | undefined;
    if (!row?.state_json) {
      return this.createInitialState(this.clock().toISOString());
    }
    try {
      const parsed = JSON.parse(row.state_json) as StoredFlowSetupState;
      if (!parsed || typeof parsed !== "object" || typeof parsed.phase !== "string") {
        return this.createInitialState(this.clock().toISOString());
      }
      if (!parsed.draftsByAccount || typeof parsed.draftsByAccount !== "object") {
        parsed.draftsByAccount = {};
        if (parsed.draft) {
          const legacyKey = parsed.accountFingerprint ?? PRE_AUTH_DRAFT_KEY;
          parsed.draftsByAccount[legacyKey] = parsed.draft;
        }
      }
      return parsed;
    } catch {
      return this.createInitialState(this.clock().toISOString());
    }
  }

  private saveState(state: StoredFlowSetupState): void {
    const nowIso = this.clock().toISOString();
    state.updatedAt = nowIso;
    this.db
      .getConnection()
      .prepare(
        `INSERT INTO flow_managed_setup (id, state_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
      )
      .run(DEFAULT_ROW_KEY, JSON.stringify(state), nowIso);
  }

  private buildEnvContext(ensureDirs = false, signal?: AbortSignal): FlowSetupTransportContext {
    const isolatedEnv = buildIsolatedFlowEnv({
      managedRootDir: this.managedRootDir,
      sourceEnv: this.sourceEnv,
      ensureDirs,
    });
    return {
      managedRootDir: this.managedRootDir,
      isolatedEnv,
      release: FLOW_PINNED_RELEASE,
      ...(signal ? { signal } : {}),
    };
  }

  private toSummary(state: StoredFlowSetupState): FlowManagedSetupSummary {
    const safeErrorMsg = state.lastErrorMessage
      ? sanitizeDisplayText(state.lastErrorMessage, 240)
      : null;
    const transportCapabilities: FlowSetupTransportCapabilities = this.transport.getCapabilities
      ? this.transport.getCapabilities()
      : {
          downloadAvailable: true,
          interactiveLoginAvailable: true,
        };
    return {
      phase: state.phase,
      phaseLabel: FLOW_MANAGED_SETUP_PHASE_LABELS[state.phase],
      updatedAt: state.updatedAt,
      release: FLOW_PINNED_RELEASE,
      disclosureAcknowledged: state.disclosureAcknowledged,
      compatibleExistingDetected: state.compatibleExistingDetected,
      existingInstallPreserved: state.existingInstallPreserved,
      existingSourceLabel: state.existingSourceLabel
        ? sanitizeDisplayText(state.existingSourceLabel, 80)
        : null,
      managedInstalled: state.managedInstalled,
      managedRootLabel: FLOW_MANAGED_ROOT_LABEL,
      browserProfileIsolated: true,
      envIsolationVerified: true,
      strippedEnvKeysCount: state.strippedEnvKeysCount,
      cleanWorkingDirVerified: true,
      contractStatus: state.contractStatus,
      contractDigest: state.contractDigest,
      authVerified: state.authVerified,
      loginCommandLabel: FLOW_PINNED_RELEASE.loginCommandLabel,
      loginSeparateFromReadOnlyAllowlist: true,
      verifiedAccountAlias: state.verifiedAccountAlias
        ? sanitizeDisplayText(state.verifiedAccountAlias, 64)
        : null,
      previousAccountAlias: state.previousAccountAlias
        ? sanitizeDisplayText(state.previousAccountAlias, 64)
        : null,
      pendingAccountAlias: state.pendingAccountAlias
        ? sanitizeDisplayText(state.pendingAccountAlias, 64)
        : null,
      accountFingerprint: state.accountFingerprint,
      pendingAccountFingerprint: state.pendingAccountFingerprint,
      balance: state.balance,
      draft:
        state.phase === "account_switch_confirm_required"
          ? null
          : state.draft
            ? { ...state.draft, selectedAssets: [...state.draft.selectedAssets] }
            : null,
      lastErrorCode: state.lastErrorCode,
      lastErrorMessage: safeErrorMsg,
      transportCapabilities,
      retryCount: state.retryCount,
      cancelledFromPhase: state.cancelledFromPhase,
      liveOnlineVerified: this.liveOnlineTransport && state.liveOnlineVerified,
      note: sanitizeDisplayText(state.note, 260),
    };
  }

  getSummary(): FlowManagedSetupSummary {
    return this.toSummary(this.loadState());
  }

  /**
   * Returns a zero-DB-read redacted summary for invalid project scope (`PROJECT_NOT_FOUND`)
   * responses so Global Toolbox or active account drafts/aliases never leak across scope errors.
   */
  getRedactedEmptySummary(note = "项目范围无效，未读取任何账号或草稿信息。"): FlowManagedSetupSummary {
    const emptyState = this.createInitialState(this.clock().toISOString());
    emptyState.note = sanitizeDisplayText(note, 260);
    return this.toSummary(emptyState);
  }

  getManagedRootDir(): string {
    return this.managedRootDir;
  }

  async performAction(
    request: FlowManagedSetupActionRequest,
    callerRole: "panel" | "agent" = "panel",
  ): Promise<FlowManagedSetupActionResult> {
    const nowIso = this.clock().toISOString();
    const state = this.loadState();

    const action: FlowManagedSetupAction = request.action;
    if (!state.draftsByAccount) {
      state.draftsByAccount = {};
    }

    // Preserve draft scoped strictly to the currently authenticated account (or pre-auth slot before first login).
    // Never accept or carry over drafts during account-switch confirmation/rejection, managed removal, or recheck transitions!
    const allowDraftCapture =
      Boolean(request.draft) &&
      action !== "confirm_account_switch" &&
      action !== "reject_account_switch" &&
      action !== "remove" &&
      state.phase !== "account_switch_confirm_required";
    if (allowDraftCapture && request.draft) {
      const targetKey = state.accountFingerprint ?? PRE_AUTH_DRAFT_KEY;
      const existingForKey =
        state.draftsByAccount[targetKey] ??
        (targetKey === PRE_AUTH_DRAFT_KEY && !state.accountFingerprint ? state.draft : null) ??
        null;
      const normalized = normalizeDraftInput(request.draft, existingForKey, nowIso);
      if (normalized) {
        state.draftsByAccount[targetKey] = normalized;
        state.draft = normalized;
      }
    }

    if (action === "save_draft") {
      state.note = state.draft
        ? `已保留 Flow 原稿（${state.draft.mode} · ${state.draft.modelId} · ${state.draft.aspectRatio}）。`
        : "未传入草稿内容。";
      this.saveState(state);
      return this.ok(action, state, state.note, false, "按需打开安装披露");
    }

    if (action === "inspect") {
      const ctx = this.buildEnvContext(false);
      state.strippedEnvKeysCount = ctx.isolatedEnv.strippedKeys.length;
      const existing = await this.transport.detectCompatibleExisting(ctx);
      state.compatibleExistingDetected = existing.detected;
      state.existingInstallPreserved = true;
      state.existingSourceLabel = existing.detected ? existing.sourceLabel : null;
      state.note = existing.detected
        ? `检测到兼容环境（${existing.sourceLabel ?? "本机 gflow"}），绝不覆盖原有安装；账号配置仍强制隔离。`
        : `未检测到本机兼容 gflow-cli，可按需在受管目录隔离准备 ${FLOW_PINNED_RELEASE.packageName}==${FLOW_PINNED_RELEASE.version}。`;
      this.saveState(state);
      return this.ok(action, state, state.note, false, existing.detected ? "核对并隔离连接" : "查看风险披露");
    }

    if (action === "disclose") {
      const ctx = this.buildEnvContext(false);
      state.strippedEnvKeysCount = ctx.isolatedEnv.strippedKeys.length;
      const existing = await this.transport.detectCompatibleExisting(ctx);
      state.compatibleExistingDetected = existing.detected;
      state.existingInstallPreserved = true;
      state.existingSourceLabel = existing.detected ? existing.sourceLabel : null;
      if (state.phase === "idle" || state.phase === "cancelled") {
        state.phase = "disclosed";
      }
      state.lastErrorCode = null;
      state.lastErrorMessage = null;
      state.note =
        "已披露非官方第三方来源与风险（GOOGLE_FLOW_API.md / ACCOUNT_SAFETY.md）、下载体积、受管隔离位置与移除方式；草稿已原地保留。";
      this.saveState(state);
      return this.ok(action, state, state.note, true, "确认并开始隔离安装");
    }

    if (action === "cancel") {
      if (this.activeAbortController) {
        this.activeAbortController.abort();
        this.activeAbortController = null;
      }
      if (state.phase !== "cancelled") {
        state.cancelledFromPhase = state.phase;
      }
      state.phase = "cancelled";
      state.lastErrorCode = null;
      state.lastErrorMessage = null;
      state.note = state.draft
        ? "已安全取消准备/登录流程；原编辑草稿已完整保留，随时可恢复。"
        : "已安全取消准备/登录流程；随时可从当前步骤恢复。";
      this.saveState(state);
      return this.ok(action, state, state.note, false, "恢复准备流程");
    }

    if (action === "resume") {
      const targetPhase: FlowManagedSetupPhase =
        state.cancelledFromPhase && state.cancelledFromPhase !== "installing" && state.cancelledFromPhase !== "rechecking"
          ? state.cancelledFromPhase
          : state.managedInstalled
            ? state.authVerified
              ? "connected_verified"
              : "installed_unauthenticated"
            : state.disclosureAcknowledged
              ? "disclosed"
              : "idle";
      state.phase = targetPhase;
      state.cancelledFromPhase = null;
      state.lastErrorCode = null;
      state.lastErrorMessage = null;
      if (state.draft) {
        state.draft.restoredAfterRecheck = true;
      }
      state.note = `已恢复至「${FLOW_MANAGED_SETUP_PHASE_LABELS[targetPhase]}」，原草稿已完整保留。`;
      this.saveState(state);
      return this.ok(action, state, state.note, false, "继续当前步骤");
    }

    if (action === "install" || action === "retry_install") {
      // Issue #81 Stage 04: Unconditionally reject Agent install/retry_install even when disclosureAcknowledged is true.
      if (callerRole === "agent") {
        state.note = "Agent 不能替本人发起或重试第三方受管安装（即使传入 disclosureAcknowledged=true）；请由本人在右栏确认后执行。";
        this.saveState(state);
        return this.fail(
          action,
          state,
          HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          state.note,
          true,
          "由本人在右栏确认风险披露并安装",
        );
      }

      if (!request.disclosureAcknowledged && !state.disclosureAcknowledged) {
        state.phase = "disclosed";
        state.note = "安装前请先确认非官方第三方来源风险、下载体积、受管位置与隔离策略。";
        this.saveState(state);
        return this.fail(
          action,
          state,
          HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          state.note,
          true,
          "确认风险披露并安装",
        );
      }

      state.disclosureAcknowledged = true;
      if (action === "retry_install") {
        state.retryCount += 1;
      }
      const abortController = new AbortController();
      this.activeAbortController = abortController;
      const ctx = this.buildEnvContext(true, abortController.signal);
      state.strippedEnvKeysCount = ctx.isolatedEnv.strippedKeys.length;
      state.phase = "installing";
      state.lastErrorCode = null;
      state.lastErrorMessage = null;
      this.saveState(state);

      // Detect compatible existing environment without overwriting it
      const existing = await this.transport.detectCompatibleExisting(ctx);
      state.compatibleExistingDetected = existing.detected;
      state.existingInstallPreserved = true;
      state.existingSourceLabel = existing.detected ? existing.sourceLabel : null;

      let installRes: FlowSetupInstallResult;
      try {
        installRes = await this.transport.installManaged(ctx);
      } catch (err) {
        this.activeAbortController = null;
        const msg = err instanceof Error ? err.message : String(err);
        state.phase = "network_retryable";
        state.lastErrorCode = HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
        state.lastErrorMessage = sanitizeDisplayText(msg, 200);
        state.note = "隔离安装过程中发生网络中断，原草稿已保留；可随时点击重试。";
        this.saveState(state);
        return this.fail(action, state, HUB_ERROR_CODES.ADAPTER_UNAVAILABLE, state.note, true, "重试安装");
      }
      this.activeAbortController = null;

      if (installRes.cancelled) {
        state.cancelledFromPhase = "disclosed";
        state.phase = "cancelled";
        state.note = "安装已取消，原草稿已完整保留。";
        this.saveState(state);
        return this.ok(action, state, state.note, false, "恢复准备流程");
      }

      if (installRes.networkInterrupted) {
        state.phase = "network_retryable";
        state.lastErrorCode = installRes.errorCode ?? HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
        state.lastErrorMessage = sanitizeDisplayText(
          installRes.errorMessage ?? "网络中断，下载未完成。",
          200,
        );
        state.note = "下载期间网络中断，已保留原草稿与已确认披露，请点击「重试安装」。";
        this.saveState(state);
        return this.fail(action, state, state.lastErrorCode, state.note, true, "重试安装");
      }

      if (!installRes.ok) {
        state.phase = "disclosed";
        state.lastErrorCode = installRes.errorCode ?? HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
        state.lastErrorMessage = sanitizeDisplayText(
          installRes.errorMessage ?? "隔离安装未完成。",
          200,
        );
        state.note = state.lastErrorMessage;
        this.saveState(state);
        return this.fail(action, state, state.lastErrorCode, state.note, true, "查看边界并重试");
      }

      state.managedInstalled = true;
      state.managedExecutablePath = installRes.executablePath;

      // Post-install contract check: `gflow --help --json`
      const contract = await this.transport.inspectContract(ctx, installRes.executablePath);
      state.contractStatus = contract.status;
      state.contractDigest = contract.helpDigest;

      if (contract.status === "drifted") {
        state.phase = "contract_drifted";
        state.lastErrorCode = "CONTRACT_DRIFTED";
        state.lastErrorMessage = sanitizeDisplayText(
          contract.driftDetails[0] ?? "gflow --help --json 契约与基线 0.124.0 存在漂移。",
          200,
        );
        state.note = "受管组件已安装，但帮助契约与基线 0.124.0 不一致，已阻止进入登录/执行。";
        this.saveState(state);
        return this.fail(action, state, "CONTRACT_DRIFTED", state.note, true, "重新检查契约");
      }

      state.phase = "installed_unauthenticated";
      state.authVerified = false;
      state.note = existing.detected
        ? "已在受管目录完成隔离准备（未覆盖本机已有兼容 gflow）；请在专用隔离窗口完成登录。"
        : "已完成 gflow-cli 0.124.0（Python 3.13）隔离安装并通过帮助契约核对；请在专用隔离窗口完成登录。";
      this.saveState(state);
      return this.ok(action, state, state.note, true, "在专用窗口登录 Flow");
    }

    if (action === "login") {
      if (callerRole === "agent") {
        state.note = "交互式登录必须由本人在专用隔离浏览器窗口完成，Agent 不可代为执行登录。";
        this.saveState(state);
        return this.fail(
          action,
          state,
          HUB_ERROR_CODES.AUTH_REQUIRED,
          state.note,
          true,
          "由本人在右栏发起专用窗口登录",
        );
      }

      if (!state.managedInstalled) {
        // User Story 29 & 32: Returning user with expired session or pre-existing compatible 0.124.0 CLI can log in directly without reinstalling!
        const preCtx = this.buildEnvContext(false);
        const existing = await this.transport.detectCompatibleExisting(preCtx);
        const preContract = existing.executablePath
          ? await this.transport.inspectContract(preCtx, existing.executablePath)
          : await this.transport.inspectContract(preCtx, null);
        if (preContract.status === "verified") {
          state.managedInstalled = true;
          state.compatibleExistingDetected = existing.detected;
          state.existingInstallPreserved = true;
          state.existingSourceLabel = existing.detected ? existing.sourceLabel : state.existingSourceLabel;
          state.managedExecutablePath = existing.executablePath;
          state.contractStatus = preContract.status;
          state.contractDigest = preContract.helpDigest;
        } else {
          state.note = "请先完成受管隔离安装，再发起专用窗口登录。";
          this.saveState(state);
          return this.fail(
            action,
            state,
            HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
            state.note,
            true,
            "先完成隔离安装",
          );
        }
      }

      const abortController = new AbortController();
      this.activeAbortController = abortController;
      const ctx = this.buildEnvContext(true, abortController.signal);
      state.strippedEnvKeysCount = ctx.isolatedEnv.strippedKeys.length;
      state.phase = "login_in_progress";
      state.lastErrorCode = null;
      state.lastErrorMessage = null;
      this.saveState(state);

      const loginRes = await this.transport.launchDedicatedLogin(ctx);
      this.activeAbortController = null;
      if (loginRes.cancelled) {
        state.cancelledFromPhase = "installed_unauthenticated";
        state.phase = "cancelled";
        state.note = "已取消专用窗口登录，原草稿已完整保留。";
        this.saveState(state);
        return this.ok(action, state, state.note, false, "恢复登录");
      }

      if (!loginRes.ok) {
        state.phase = "installed_unauthenticated";
        state.lastErrorCode = loginRes.errorCode ?? HUB_ERROR_CODES.AUTH_REQUIRED;
        state.lastErrorMessage = sanitizeDisplayText(
          loginRes.errorMessage ?? "专用窗口登录未完成。",
          200,
        );
        state.note = state.lastErrorMessage;
        this.saveState(state);
        return this.fail(action, state, state.lastErrorCode, state.note, true, "重试专用窗口登录");
      }

      // Auto-recheck contract, auth status, credits & account identity immediately after login!
      return this.runRecheck(state, ctx, "recheck");
    }

    if (action === "recheck") {
      if (!state.managedInstalled) {
        const ctx = this.buildEnvContext(false);
        const existing = await this.transport.detectCompatibleExisting(ctx);
        state.compatibleExistingDetected = existing.detected;
        state.existingInstallPreserved = true;
        state.existingSourceLabel = existing.detected ? existing.sourceLabel : null;
        state.note = "尚未完成受管隔离安装，无法复查登录与额度；草稿已保留。";
        this.saveState(state);
        return this.ok(action, state, state.note, true, "先查看风险披露并安装");
      }
      const ctx = this.buildEnvContext(true);
      return this.runRecheck(state, ctx, "recheck");
    }

    if (action === "confirm_account_switch") {
      if (callerRole === "agent") {
        state.note = "切换账号必须由本人明确确认，Agent 无权沿用或确认新账号授权。";
        this.saveState(state);
        return this.fail(
          action,
          state,
          HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          state.note,
          true,
          "由本人在右栏确认切换账号",
        );
      }

      if (state.phase !== "account_switch_confirm_required" || !state.pendingAccountFingerprint) {
        state.note = "当前没有待确认的账号切换。";
        this.saveState(state);
        return this.ok(action, state, state.note, false, "返回 Flow 创作");
      }

      state.previousAccountAlias = state.verifiedAccountAlias;
      state.verifiedAccountAlias = state.pendingAccountAlias;
      state.accountFingerprint = state.pendingAccountFingerprint;
      state.pendingAccountAlias = null;
      state.pendingAccountFingerprint = null;
      state.authVerified = true;
      state.phase = "connected_verified";
      state.lastErrorCode = null;
      state.lastErrorMessage = null;
      // Issue #81 User Story 14: NEVER hand the previous account's draft to the newly switched account!
      // Only restore a draft if this specific new account already owned one.
      const nextAccountDraft = state.draftsByAccount?.[state.accountFingerprint] ?? null;
      state.draft = nextAccountDraft
        ? { ...nextAccountDraft, restoredAfterRecheck: true }
        : null;
      if (state.draft) {
        state.draftsByAccount![state.accountFingerprint] = state.draft;
      }
      state.note = state.draft
        ? "已确认切换至新账号（旧会话与旧授权已作废，旧账号草稿已隔离，已恢复新账号自有草稿）。"
        : "已确认切换至新账号（旧会话与旧授权已作废，旧账号草稿已严格隔离，未移交给新账号）。";
      this.saveState(state);
      return this.ok(action, state, state.note, false, "开始新账号创作");
    }

    if (action === "reject_account_switch") {
      // Issue #81 Stage 04: Unconditionally reject Agent decision on account switch.
      if (callerRole === "agent") {
        state.note = "拒绝账号切换决定必须由本人确认，Agent 无权代为拒绝或重置当前会话。";
        this.saveState(state);
        return this.fail(
          action,
          state,
          HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          state.note,
          true,
          "由本人在右栏处理账号切换",
        );
      }
      state.pendingAccountAlias = null;
      state.pendingAccountFingerprint = null;
      state.authVerified = false;
      state.phase = "installed_unauthenticated";
      state.draft = null;
      state.balance = buildUnavailableBalance("已拒绝账号切换，旧会话未沿用，余额重置为未知。");
      state.note = "已拒绝切换账号；旧会话与旧授权未沿用，原账号草稿已按原账号隔离保存。";
      this.saveState(state);
      return this.ok(action, state, state.note, true, "重新在专用窗口登录");
    }

    if (action === "remove") {
      if (callerRole === "agent") {
        state.note = "移除受管组件需由本人在右栏确认执行。";
        this.saveState(state);
        return this.fail(
          action,
          state,
          HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          state.note,
          true,
          "由本人在右栏确认移除",
        );
      }

      const ctx = this.buildEnvContext(false);
      const removed = await this.transport.removeManaged(ctx);
      if (state.accountFingerprint && state.draft) {
        if (!state.draftsByAccount) {
          state.draftsByAccount = {};
        }
        state.draftsByAccount[state.accountFingerprint] = state.draft;
      }
      if (
        state.accountFingerprint ||
        state.pendingAccountFingerprint ||
        state.verifiedAccountAlias ||
        state.previousAccountAlias
      ) {
        // Archive previous account's draft strictly under its own fingerprint; never expose it in idle view or PRE_AUTH_DRAFT_KEY!
        state.draft = null;
        if (state.draftsByAccount) {
          delete state.draftsByAccount[PRE_AUTH_DRAFT_KEY];
        }
      }
      state.managedInstalled = false;
      state.managedExecutablePath = null;
      state.authVerified = false;
      state.verifiedAccountAlias = null;
      state.previousAccountAlias = null;
      state.pendingAccountAlias = null;
      state.accountFingerprint = null;
      state.pendingAccountFingerprint = null;
      state.contractStatus = "not_checked";
      state.contractDigest = null;
      state.disclosureAcknowledged = false;
      state.cancelledFromPhase = null;
      state.liveOnlineVerified = false;
      state.balance = buildUnavailableBalance("受管组件已移除，未查询余额。");
      state.phase = "idle";
      state.lastErrorCode = null;
      state.lastErrorMessage = null;
      state.note = removed.detail;
      this.saveState(state);
      return this.ok(action, state, state.note, false, "按需重新准备");
    }

    return this.fail(
      action,
      state,
      HUB_ERROR_CODES.INVALID_INPUT,
      `不支持的 Flow 受管准备操作：${String(action)}`,
      false,
      "检查操作参数",
    );
  }

  private async runRecheck(
    state: StoredFlowSetupState,
    ctx: FlowSetupTransportContext,
    action: FlowManagedSetupAction,
  ): Promise<FlowManagedSetupActionResult> {
    state.phase = "rechecking";
    state.strippedEnvKeysCount = ctx.isolatedEnv.strippedKeys.length;
    this.saveState(state);

    // 1. Contract recheck (`gflow --help --json`)
    const contract = await this.transport.inspectContract(ctx, state.managedExecutablePath);
    state.contractStatus = contract.status;
    state.contractDigest = contract.helpDigest;
    if (contract.status === "drifted") {
      state.phase = "contract_drifted";
      state.authVerified = false;
      state.lastErrorCode = "CONTRACT_DRIFTED";
      state.lastErrorMessage = sanitizeDisplayText(
        contract.driftDetails[0] ?? "复查发现 gflow --help --json 契约漂移。",
        200,
      );
      state.note = "复查发现命令契约与基线 0.124.0 不一致，已停止后续登录/执行。";
      this.saveState(state);
      return this.fail(action, state, "CONTRACT_DRIFTED", state.note, true, "重新检查契约");
    }

    // 2. Auth status check (`gflow auth status`, NO `--json` flag in 0.124.0!)
    const authCheck = await this.transport.checkAuthStatus(ctx);
    const parsedAuth = parseFlowAuthStatus(authCheck.commandResult);
    if (!parsedAuth.authenticated) {
      state.phase = "installed_unauthenticated";
      state.authVerified = false;
      state.balance = buildUnavailableBalance("当前尚未完成登录，余额保持未知。");
      state.lastErrorCode = HUB_ERROR_CODES.AUTH_REQUIRED;
      state.lastErrorMessage = sanitizeDisplayText(parsedAuth.issue.detail, 200);
      state.note = "复查显示当前专用隔离会话尚未登录，草稿已保留；请在专用窗口完成登录。";
      this.saveState(state);
      return this.fail(action, state, HUB_ERROR_CODES.AUTH_REQUIRED, state.note, true, "在专用窗口登录 Flow");
    }

    const identityRaw = authCheck.rawAccountIdentity ?? parsedAuth.accountAlias;
    const nextFingerprint = computeAccountFingerprint(identityRaw);
    const nextAlias = sanitizeAccountAlias(authCheck.rawAccountIdentity ?? parsedAuth.accountAlias);

    // 3. Credits check (`gflow credits user --json`, honest balance, NEVER guess unknown pools!)
    const creditsRes = await this.transport.queryCreditsUser(ctx);
    state.balance =
      creditsRes.exitCode === 0 && !creditsRes.timedOut
        ? parseHonestFlowBalance(creditsRes.stdout, this.clock().toISOString())
        : buildUnavailableBalance("gflow credits user --json 查询未成功，余额与分池保持未知。");

    // 4. Account switch mandatory re-confirmation guard
    if (
      state.accountFingerprint &&
      nextFingerprint &&
      state.accountFingerprint !== nextFingerprint
    ) {
      state.previousAccountAlias = state.verifiedAccountAlias;
      state.pendingAccountAlias = nextAlias;
      state.pendingAccountFingerprint = nextFingerprint;
      state.authVerified = false;
      state.phase = "account_switch_confirm_required";
      // Isolate previous account's draft under its fingerprint and clear active draft view during switch prompt!
      if (state.draft) {
        if (!state.draftsByAccount) state.draftsByAccount = {};
        state.draftsByAccount[state.accountFingerprint] = state.draft;
      }
      state.draft = null;
      state.lastErrorCode = "ACCOUNT_SWITCH_CONFIRM_REQUIRED";
      state.lastErrorMessage = "检测到专用窗口登录账号已切换；旧会话与旧授权已冻结，必须重新确认后才能继续。";
      state.note = `检测到账号切换（${state.previousAccountAlias ?? "原账号"} -> ${nextAlias}），请由本人明确确认；旧会话、旧授权与旧账号草稿均不跨号沿用。`;
      this.saveState(state);
      return this.ok(action, state, state.note, true, "确认或拒绝切换账号");
    }

    // 5. Verified and bind/restore draft strictly for this authenticated account!
    if (!state.draftsByAccount) {
      state.draftsByAccount = {};
    }
    if (!state.accountFingerprint && nextFingerprint && state.draftsByAccount[PRE_AUTH_DRAFT_KEY]) {
      // First-time pre-login setup draft binds to the initial authenticated account upon first login.
      state.draftsByAccount[nextFingerprint] = state.draftsByAccount[PRE_AUTH_DRAFT_KEY]!;
      delete state.draftsByAccount[PRE_AUTH_DRAFT_KEY];
    }
    state.verifiedAccountAlias = nextAlias;
    state.accountFingerprint = nextFingerprint;
    state.pendingAccountAlias = null;
    state.pendingAccountFingerprint = null;
    state.authVerified = true;
    state.liveOnlineVerified = this.liveOnlineTransport;
    state.phase = "connected_verified";
    state.lastErrorCode = null;
    state.lastErrorMessage = null;
    const boundDraft = nextFingerprint ? (state.draftsByAccount[nextFingerprint] ?? null) : state.draft;
    state.draft = boundDraft ? { ...boundDraft, restoredAfterRecheck: true } : null;
    if (nextFingerprint && state.draft) {
      state.draftsByAccount[nextFingerprint] = state.draft;
    }
    state.note = state.draft
      ? `已完成契约、登录状态与总积分复查（${nextAlias}），并已回到原编辑草稿。`
      : `已完成契约、登录状态与总积分复查（${nextAlias}）。`;
    this.saveState(state);
    return this.ok(action, state, state.note, false, "继续编辑原草稿");
  }

  private ok(
    action: FlowManagedSetupAction,
    state: StoredFlowSetupState,
    message: string,
    requiresUserAction: boolean,
    nextStepLabel: string,
  ): FlowManagedSetupActionResult {
    const summary = this.toSummary(state);
    return {
      ok: true,
      action,
      summary,
      message: sanitizeDisplayText(message, 260),
      restoredDraft: summary.draft,
      requiresUserAction,
      nextStepLabel,
    };
  }

  private fail(
    action: FlowManagedSetupAction,
    state: StoredFlowSetupState,
    errorCode: string,
    message: string,
    requiresUserAction: boolean,
    nextStepLabel: string,
  ): FlowManagedSetupActionResult {
    const summary = this.toSummary(state);
    return {
      ok: false,
      action,
      summary,
      message: sanitizeDisplayText(message, 260),
      errorCode,
      restoredDraft: summary.draft,
      requiresUserAction,
      nextStepLabel,
    };
  }
}
