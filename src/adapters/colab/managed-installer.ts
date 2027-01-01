import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  COLAB_INSTALL_STRATEGY_LABELS,
  COLAB_MANAGED_INSTALL_STATUS_LABELS,
  detectSensitivePatterns,
  sanitizeDisplayText,
  type ColabInstallDisclosure,
  type ColabInstallFailureKind,
  type ColabInstallStrategy,
  type ColabManagedInstallPlan,
  type ColabManagedInstallReceipt,
  type ColabManagedInstallStatus,
  type ColabManagedInstallSummary,
  type ColabNativeRecognitionSummary,
  type ColabPinnedReleaseManifest,
  type ColabPreservedTaskDraft,
  type ColabSetupOperationResult,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import type { LocateColabCliOptions } from "./locator.js";
import {
  COLAB_TARGET_CLI_VERSION,
  recognizeLocalColabCli,
  type ColabNativeRecognitionReport,
} from "./native-recognition.js";
import { parseColabVersionOutput } from "./parser.js";
import type { ColabCliRunner } from "./types.js";
import {
  ManagedDownloadError,
  ensureUvExecutable,
  fetchVerifiedBytes,
  isLoopbackTestUrl,
  isManagedNetworkInstallerAvailable,
  runIsolatedManagedCommand,
} from "../shared/managed-uv.js";

export const COLAB_PINNED_WHEEL_URL =
  "https://files.pythonhosted.org/packages/9c/d2/0dbeb2f3951169c85f22746c886fc500aab012d3cde71333a96457addbf1/google_colab_cli-0.8.1-py3-none-any.whl";

/**
 * Official pinned candidate release verified against PyPI `google-colab-cli==0.8.1`.
 * Clean-machine Windows x64 live installation remains explicitly marked `NOT_RUN` until
 * executed on a real isolated clean machine.
 */
export const COLAB_PINNED_RELEASE: ColabPinnedReleaseManifest = {
  packageName: "google-colab-cli",
  version: COLAB_TARGET_CLI_VERSION,
  wheelFileName: "google_colab_cli-0.8.1-py3-none-any.whl",
  wheelSha256: "ea7cb8a6a2ec33ac02394dc7be8acd11ca1f31444e1fa529813e8298a1d0b29e",
  sourceUrl: "https://pypi.org/project/google-colab-cli/0.8.1/",
  pythonMinVersion: "3.12",
  targetPlatform: "win32-x64",
  dryRunResolvedPackageCount: 68,
  estimatedDownloadSizeLabel:
    "约 35–60 MB（含锁定依赖轮子与受管 Python 运行时；干净新机精确下载量尚未实测）",
  dryRunEvidenceNote:
    "已完成 Windows x64 + CPython 3.14.8 + PyPI（only-binary）uv pip install --dry-run 依赖解析，含主包共 68 个包（无实际安装）。",
  cleanMachineInstallEvidence: "NOT_RUN",
  upstreamPlatformSupportNote:
    "上游 google-colab-cli 0.8.1 README 仅声明支持 Linux/macOS；Windows 不在上游支持承诺内。",
};

/**
 * Pinned main-package hash requirement entry. Full 68-package transitive SHA-256 lockfile
 * must be generated and audited prior to enabling live unattended downloads.
 */
export const COLAB_PINNED_LOCK_REQUIREMENTS = [
  `${COLAB_PINNED_RELEASE.packageName}==${COLAB_PINNED_RELEASE.version} --hash=sha256:${COLAB_PINNED_RELEASE.wheelSha256}`,
] as const;

export const MANAGED_COLAB_DIR_LABEL =
  "插件隔离数据目录 / managed-tools/colab/（不改系统 PATH，不碰主配置）";

/** Strictly validates that a path does not escape into Antigravity's main user config. */
function assertNotMainConfigPath(targetPath: string): void {
  const normalized = targetPath.replace(/\\/g, "/").toLowerCase();
  if (
    normalized.includes("/.gemini/config") ||
    normalized.endsWith("/.gemini/config") ||
    normalized.includes("/config/plugins/")
  ) {
    throw new Error("安全拦截：受管安装目录严禁指向或修改宿主主配置目录（.gemini/config）。");
  }
}

/** Validates that a child path stays strictly inside the managed root directory. */
function assertContainedInManagedRoot(rootDir: string, childPath: string): void {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedChild = path.resolve(childPath);
  const rel = path.relative(resolvedRoot, resolvedChild);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("安全拦截：受管安装路径越界。");
  }
  assertNotMainConfigPath(resolvedChild);
}

/**
 * Fixed argv builder for dry-run dependency resolution via `uv`.
 * Zero shell interpolation; never accepts arbitrary caller commands.
 */
export function buildColabUvDryRunArgs(lockFilePath: string): string[] {
  return [
    "pip",
    "install",
    "--dry-run",
    "--only-binary",
    ":all:",
    "--require-hashes",
    "--no-deps",
    "-r",
    path.resolve(lockFilePath),
  ];
}

/**
 * Fixed argv builder for isolated staging installation via `uv`.
 * Installs strictly into the temporary staging directory with hash verification.
 */
export function buildColabUvStageInstallArgs(
  stagingDir: string,
  lockFilePath: string,
): string[] {
  return [
    "pip",
    "install",
    "--only-binary",
    ":all:",
    "--require-hashes",
    "--target",
    path.resolve(stagingDir),
    "-r",
    path.resolve(lockFilePath),
  ];
}

/** Builds a sanitized preview of the pinned staging command templates (no raw personal paths). */
export function buildColabStagingCommandsPreview(): string[] {
  return [
    "uv pip install --dry-run --only-binary :all: --require-hashes -r <pinned-colab-0.8.1.lock>",
    "uv pip install --only-binary :all: --require-hashes --target <managed-staging-dir> -r <pinned-colab-0.8.1.lock>",
    "colab version  # 校验受管入口版本 == 0.8.1（仅只读自检）",
  ];
}

/** Builds the full pre-install disclosure required before any managed installation starts. */
export function buildColabInstallDisclosure(
  release: ColabPinnedReleaseManifest = COLAB_PINNED_RELEASE,
): ColabInstallDisclosure {
  return {
    sourceLabel: `PyPI 官方发行版 ${release.packageName}==${release.version}`,
    sourceUrl: release.sourceUrl,
    wheelSha256: release.wheelSha256,
    resolvedPackageCount: release.dryRunResolvedPackageCount,
    estimatedDownloadLabel: release.estimatedDownloadSizeLabel,
    managedInstallLabel: MANAGED_COLAB_DIR_LABEL,
    permissionScope: [
      `仅在本人点击确认后，从 PyPI 获取锁定版本 ${release.packageName}==${release.version} 及其锁定依赖`,
      "仅写入插件隔离数据目录 managed-tools/colab/（先暂存 staging，校验通过后原子切换）",
      "安装后仅执行只读自检（colab version / usage / sessions / whoami）",
      "不要求用户预装 Python 或手改 PATH；不触碰 %USERPROFILE%\\.gemini\\config 或原有 CLI",
      "不包含登录、文件上传、开机、停机或消费授权（executionUnlocked 保持 false）",
    ],
    noPreinstalledPythonRequired: true,
    doesNotTouchMainConfig: true,
    uninstallInstructions:
      "可在当前 Colab 页点击「移除受管安装」，或在后续维护页（R30）安全清理 managed-tools/colab/；移除仅删除受管副本，绝不卸载或改动您原有的系统/uv Colab CLI。",
    risks: [
      release.upstreamPlatformSupportNote,
      "当前仅具备依赖解析预演（dry-run，68 个包）证据；真实干净新机安装验收仍为 NOT_RUN。",
      "若断网、取消、主包/依赖哈希不匹配或自检失败，将自动回滚并清理临时文件，保留原工具与任务草稿。",
    ],
    dryRunEvidence: release.dryRunEvidenceNote,
    cleanMachineEvidence: "NOT_RUN",
  };
}

function sha256Hex(input: Buffer | string): string {
  return createHash("sha256").update(input).digest("hex");
}

function sanitizeDraft(draft?: Partial<ColabPreservedTaskDraft> | null): ColabPreservedTaskDraft | null {
  if (!draft) {
    return null;
  }
  const cleanText = (v: unknown, maxLen: number): string | undefined => {
    if (typeof v !== "string") return undefined;
    const trimmed = v.trim();
    if (!trimmed) return undefined;
    const sanitized = sanitizeDisplayText(trimmed, maxLen);
    return detectSensitivePatterns(sanitized).length > 0 ? "[已脱敏草稿内容]" : sanitized;
  };
  const taskId = cleanText(draft.taskId, 64);
  const capabilityId = cleanText(draft.capabilityId, 64);
  const prompt = cleanText(draft.prompt, 500);
  const hardware = cleanText(draft.hardware, 24);
  const durationMinutes = cleanText(draft.durationMinutes, 16);
  const highMem = typeof draft.highMem === "boolean" ? draft.highMem : undefined;
  if (!taskId && !capabilityId && !prompt && !hardware && !durationMinutes && highMem === undefined) {
    return null;
  }
  return {
    ...(taskId ? { taskId } : {}),
    ...(capabilityId ? { capabilityId } : {}),
    ...(prompt ? { prompt } : {}),
    ...(hardware ? { hardware } : {}),
    ...(durationMinutes ? { durationMinutes } : {}),
    ...(highMem !== undefined ? { highMem } : {}),
    savedAt: typeof draft.savedAt === "string" && draft.savedAt ? draft.savedAt : new Date().toISOString(),
  };
}

export interface ColabStagingPrepareContext {
  installId: string;
  stagingDir: string;
  release: ColabPinnedReleaseManifest;
  lockRequirements: readonly string[];
  signal: AbortSignal;
}

export interface ColabStagingPrepareResult {
  wheelBytes: Buffer;
  dependencyLockVerified: boolean;
  resolvedPackageCount: number;
  executablePath: string;
}

export interface ColabStagingVerifyContext {
  installId: string;
  stagingDir: string;
  executablePath: string;
  expectedVersion: string;
  signal: AbortSignal;
}

export interface ColabStagingVerifyResult {
  ok: boolean;
  detectedVersion: string | null;
  message: string;
}

export class ColabInstallTransportError extends Error {
  readonly kind: ColabInstallFailureKind;
  constructor(kind: ColabInstallFailureKind, message: string) {
    super(message);
    this.name = "ColabInstallTransportError";
    this.kind = kind;
  }
}

/**
 * Injectable transport boundary for staged Colab CLI installation.
 * Real unattended downloading is intentionally disabled by default in offline/unapproved mode
 * so production never fakes installation or silently downloads software without approval.
 */
export interface ColabInstallerTransportCapabilities {
  downloadAvailable: boolean;
  managedInstallAvailable: boolean;
  reason?: string;
}

export interface ColabInstallerTransport {
  getCapabilities?(): ColabInstallerTransportCapabilities;
  prepareStagingArtifacts(ctx: ColabStagingPrepareContext): Promise<ColabStagingPrepareResult>;
  verifyStagedExecutable(ctx: ColabStagingVerifyContext): Promise<ColabStagingVerifyResult>;
}

/**
 * Default truthful transport when no verified clean-machine download runner is configured.
 * Refuses to simulate success or silently run unverified downloads.
 * Issue #81 Stage 04: Reports explicit `capability_unavailable` instead of `network_error`.
 */
export class UnconfiguredColabInstallerTransport implements ColabInstallerTransport {
  getCapabilities(): ColabInstallerTransportCapabilities {
    return {
      downloadAvailable: false,
      managedInstallAvailable: false,
      reason: "当前构建未启用在线受管下载通道（真实干净新机安装尚未验收）。",
    };
  }

  async prepareStagingArtifacts(): Promise<ColabStagingPrepareResult> {
    throw new ColabInstallTransportError(
      "capability_unavailable",
      "当前构建未启用在线受管下载通道（真实干净新机安装尚未验收，状态：NOT_RUN）；已保留您原有环境与任务草稿。",
    );
  }

  async verifyStagedExecutable(): Promise<ColabStagingVerifyResult> {
    return {
      ok: false,
      detectedVersion: null,
      message: "未配置受管安装自检通道。",
    };
  }
}

export interface NodeColabManagedInstallerTransportOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  targetPlatform?: NodeJS.Platform;
}

/**
 * 0.4 Stage 03 (#82): Packaged Node managed installer transport for official `google-colab-cli==0.8.1`.
 * - Verifies exact wheel SHA-256 BEFORE unpacking or running `uv pip install`.
 * - Creates a `--relocatable` isolated venv inside `<stagingDir>/venv` using isolated `UV_CACHE_DIR`
 *   and `UV_PYTHON_INSTALL_DIR` under `<dataDir>/managed-tools/` (never touches system Python, PATH, or `.gemini/config`).
 * - Runs read-only `colab version` self-check inside staging before atomic `staging -> current` switch.
 */
export class NodeColabManagedInstallerTransport implements ColabInstallerTransport {
  private readonly dataDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly targetPlatform: NodeJS.Platform;

  constructor(options: NodeColabManagedInstallerTransportOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.env = options.env ?? process.env;
    this.targetPlatform = options.targetPlatform ?? process.platform;
  }

  getCapabilities(): ColabInstallerTransportCapabilities {
    const check = isManagedNetworkInstallerAvailable({
      dataDir: this.dataDir,
      env: this.env,
      platform: this.targetPlatform,
    });
    return {
      downloadAvailable: check.available,
      managedInstallAvailable: check.available,
      ...(check.reason ? { reason: check.reason } : {}),
    };
  }

  async prepareStagingArtifacts(ctx: ColabStagingPrepareContext): Promise<ColabStagingPrepareResult> {
    const caps = this.getCapabilities();
    if (!caps.downloadAvailable) {
      throw new ColabInstallTransportError(
        "capability_unavailable",
        caps.reason ?? "当前离线受限环境未启用在线受管下载通道。",
      );
    }

    const rawWheelOverride = this.env.AI_HUB_COLAB_INSTALLER_WHEEL_URL?.trim();
    if (rawWheelOverride && !isLoopbackTestUrl(rawWheelOverride)) {
      throw new ColabInstallTransportError(
        "hash_mismatch",
        "安全拦截：禁止指向非官方非本机回环的 Colab 安装源 URL。",
      );
    }
    const wheelUrl = rawWheelOverride || COLAB_PINNED_WHEEL_URL;

    let wheelBytes: Buffer;
    try {
      const dl = await fetchVerifiedBytes({
        url: wheelUrl,
        expectedSha256: ctx.release.wheelSha256,
        maxBytes: 24 * 1024 * 1024,
        signal: ctx.signal,
      });
      wheelBytes = dl.bytes;
    } catch (err) {
      if (err instanceof ManagedDownloadError) {
        throw new ColabInstallTransportError(err.kind, err.message);
      }
      throw new ColabInstallTransportError(
        "network_error",
        err instanceof Error ? err.message : String(err),
      );
    }

    const wheelsDir = path.join(ctx.stagingDir, "wheels");
    fs.mkdirSync(wheelsDir, { recursive: true });
    const stagedWheelPath = path.join(wheelsDir, ctx.release.wheelFileName);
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
      if (err instanceof ManagedDownloadError) {
        throw new ColabInstallTransportError(err.kind, err.message);
      }
      throw new ColabInstallTransportError(
        "network_error",
        `准备受管 uv 工具链失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const venvDir = path.join(ctx.stagingDir, "venv");
    const venvRes = await runIsolatedManagedCommand({
      executablePath: uvPath,
      args: ["venv", venvDir, "--relocatable", "--no-project", "--python", `>=${ctx.release.pythonMinVersion}`],
      dataDir: this.dataDir,
      env: this.env,
      platform: this.targetPlatform,
      cwd: ctx.stagingDir,
      timeoutMs: 180_000,
      signal: ctx.signal,
    });
    if (ctx.signal.aborted) {
      throw new ColabInstallTransportError("cancelled", "创建受管虚拟环境时已取消。");
    }
    if (venvRes.timedOut || venvRes.exitCode !== 0) {
      throw new ColabInstallTransportError(
        "network_error",
        `创建受管 Python 隔离环境失败：${(venvRes.stderr || venvRes.stdout).trim() || "uv venv exit non-zero"}`,
      );
    }

    const venvPython =
      this.targetPlatform === "win32"
        ? path.join(venvDir, "Scripts", "python.exe")
        : path.join(venvDir, "bin", "python");

    const rawFindLinks = this.env.AI_HUB_COLAB_INSTALLER_FIND_LINKS?.trim();
    const safeLocalFindLinks =
      rawFindLinks &&
      (isLoopbackTestUrl(rawFindLinks) ||
        (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawFindLinks) &&
          path.isAbsolute(rawFindLinks) &&
          fs.existsSync(rawFindLinks)))
        ? rawFindLinks
        : null;
    if (rawFindLinks && !safeLocalFindLinks) {
      throw new ColabInstallTransportError(
        "hash_mismatch",
        "安全拦截：禁止向受管安装器传入非本机目录或非回环的依赖查找源。",
      );
    }
    const pipArgs = [
      "pip",
      "install",
      "--python",
      venvPython,
      "--only-binary",
      ":all:",
      ...(safeLocalFindLinks
        ? ["--no-index", "--find-links", safeLocalFindLinks]
        : []),
      stagedWheelPath,
    ];
    const pipRes = await runIsolatedManagedCommand({
      executablePath: uvPath,
      args: pipArgs,
      dataDir: this.dataDir,
      env: this.env,
      platform: this.targetPlatform,
      cwd: ctx.stagingDir,
      timeoutMs: 240_000,
      signal: ctx.signal,
    });
    if (ctx.signal.aborted) {
      throw new ColabInstallTransportError("cancelled", "安装锁定依赖时已取消。");
    }
    if (pipRes.timedOut || pipRes.exitCode !== 0) {
      throw new ColabInstallTransportError(
        "network_error",
        `安装 google-colab-cli 依赖失败：${(pipRes.stderr || pipRes.stdout).trim() || "uv pip install exit non-zero"}`,
      );
    }

    const executablePath =
      this.targetPlatform === "win32"
        ? path.join(venvDir, "Scripts", "colab.exe")
        : path.join(venvDir, "bin", "colab");
    if (!fs.existsSync(executablePath)) {
      throw new ColabInstallTransportError(
        "post_check_failed",
        "受管隔离环境安装后未生成 colab 可执行入口，已触发回滚。",
      );
    }

    return {
      wheelBytes,
      dependencyLockVerified: true,
      resolvedPackageCount: ctx.release.dryRunResolvedPackageCount,
      executablePath,
    };
  }

  async verifyStagedExecutable(ctx: ColabStagingVerifyContext): Promise<ColabStagingVerifyResult> {
    const res = await runIsolatedManagedCommand({
      executablePath: ctx.executablePath,
      args: ["version"],
      dataDir: this.dataDir,
      env: this.env,
      platform: this.targetPlatform,
      cwd: ctx.stagingDir,
      timeoutMs: 15_000,
      signal: ctx.signal,
    });
    if (ctx.signal.aborted) {
      return { ok: false, detectedVersion: null, message: "自检已取消。" };
    }
    if (res.timedOut || res.exitCode !== 0) {
      return {
        ok: false,
        detectedVersion: null,
        message: (res.stderr || res.stdout).trim() || `exit=${String(res.exitCode)}`,
      };
    }
    const detected = parseColabVersionOutput(res.stdout, res.stderr);
    return {
      ok: detected === ctx.expectedVersion,
      detectedVersion: detected,
      message:
        detected === ctx.expectedVersion
          ? `受管 colab version 自检通过（${detected}）。`
          : `版本不匹配（期望 ${ctx.expectedVersion}，实测 ${detected ?? "未知"}）。`,
    };
  }
}

export interface ColabManagedInstallInventory {
  packageName: string;
  pinnedVersion: string;
  managedDirLabel: string;
  hasActiveManagedInstall: boolean;
  activeReceipt: ColabManagedInstallReceipt | null;
  history: ColabManagedInstallReceipt[];
  touchesMainConfig: false;
  preservesUserCli: boolean;
  cleanMachineInstallEvidence: "NOT_RUN";
}

interface PersistedInstallerState {
  status: ColabManagedInstallStatus;
  strategy: ColabInstallStrategy | null;
  activeReceipt: ColabManagedInstallReceipt | null;
  history: ColabManagedInstallReceipt[];
  pendingPlan: ColabManagedInstallPlan | null;
  preservedDraft: ColabPreservedTaskDraft | null;
  userCliPreserved: boolean;
  lastFailureKind: ColabInstallFailureKind | null;
  lastFailureMessage: string | null;
  lastRollbackCleanedStaging: boolean;
  postLoginRecheckStatus: ColabManagedInstallSummary["postLoginRecheckStatus"];
  postLoginAccountVerified: boolean;
  postLoginReturnedToDraft: boolean;
  updatedAt: string;
  nextAction: string;
}

function createEmptyState(nowIso: string): PersistedInstallerState {
  return {
    status: "idle",
    strategy: null,
    activeReceipt: null,
    history: [],
    pendingPlan: null,
    preservedDraft: null,
    userCliPreserved: true,
    lastFailureKind: null,
    lastFailureMessage: null,
    lastRollbackCleanedStaging: false,
    postLoginRecheckStatus: null,
    postLoginAccountVerified: false,
    postLoginReturnedToDraft: false,
    updatedAt: nowIso,
    nextAction: "点击「安装并连接 Colab」查看官方 0.8.1 安装前披露并决定是否继续。",
  };
}

/**
 * Idempotent SQLite bootstrap inside the module itself (ZERO changes to `src/storage/migrations.ts`).
 */
export function ensureColabManagedInstallSchema(db: HubDatabase): void {
  db.getConnection().exec(`
    CREATE TABLE IF NOT EXISTS colab_managed_installs (
      install_id TEXT PRIMARY KEY,
      package_name TEXT NOT NULL,
      version TEXT NOT NULL,
      wheel_sha256 TEXT NOT NULL,
      wheel_sha256_verified INTEGER NOT NULL DEFAULT 0,
      dependency_lock_verified INTEGER NOT NULL DEFAULT 0,
      resolved_package_count INTEGER NOT NULL DEFAULT 0,
      strategy TEXT NOT NULL,
      managed_dir_label TEXT NOT NULL,
      executable_fingerprint TEXT,
      path_fingerprint TEXT,
      status TEXT NOT NULL,
      preserves_user_cli INTEGER NOT NULL DEFAULT 1,
      touches_main_config INTEGER NOT NULL DEFAULT 0,
      clean_machine_evidence TEXT NOT NULL DEFAULT 'NOT_RUN',
      installed_at TEXT NOT NULL,
      removed_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS colab_managed_install_state (
      state_key TEXT PRIMARY KEY,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

function receiptFromRow(row: Record<string, unknown>): ColabManagedInstallReceipt {
  return {
    installId: String(row.install_id),
    packageName: String(row.package_name),
    version: String(row.version),
    wheelSha256: String(row.wheel_sha256),
    wheelSha256Verified: Number(row.wheel_sha256_verified) === 1,
    dependencyLockVerified: Number(row.dependency_lock_verified) === 1,
    resolvedPackageCount: Number(row.resolved_package_count),
    strategy: String(row.strategy) as ColabInstallStrategy,
    managedOnly: true,
    managedDirLabel: String(row.managed_dir_label),
    executableFingerprint:
      typeof row.executable_fingerprint === "string" ? row.executable_fingerprint : null,
    pathFingerprint: typeof row.path_fingerprint === "string" ? row.path_fingerprint : null,
    installedAt: String(row.installed_at),
    removedAt: typeof row.removed_at === "string" ? row.removed_at : null,
    status: row.status === "removed" ? "removed" : "active",
    preservesUserCli: Number(row.preserves_user_cli) === 1,
    touchesMainConfig: false,
    cleanMachineInstallEvidence: "NOT_RUN",
  };
}

/**
 * Clean read-only inventory API exported for **R30 (#78)** uninstall/upgrade/diagnostic audit.
 * Never leaks personal filesystem paths and never touches user's existing CLI.
 */
export function buildColabManagedInstallInventory(options: {
  db?: HubDatabase;
  dataDir?: string | null;
}): ColabManagedInstallInventory {
  let history: ColabManagedInstallReceipt[] = [];
  if (options.db) {
    ensureColabManagedInstallSchema(options.db);
    const rows = options.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_managed_installs ORDER BY installed_at DESC LIMIT 50`,
      )
      .all() as Array<Record<string, unknown>>;
    history = rows.map(receiptFromRow);
  } else if (options.dataDir) {
    const receiptPath = path.join(options.dataDir, "managed-tools", "colab", "receipt.json");
    if (fs.existsSync(receiptPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(receiptPath, "utf-8")) as ColabManagedInstallReceipt;
        if (parsed && typeof parsed.installId === "string") {
          history = [parsed];
        }
      } catch {
        history = [];
      }
    }
  }
  const activeReceipt = history.find((r) => r.status === "active") ?? null;
  return {
    packageName: COLAB_PINNED_RELEASE.packageName,
    pinnedVersion: COLAB_PINNED_RELEASE.version,
    managedDirLabel: MANAGED_COLAB_DIR_LABEL,
    hasActiveManagedInstall: activeReceipt !== null,
    activeReceipt,
    history,
    touchesMainConfig: false,
    preservesUserCli: true,
    cleanMachineInstallEvidence: "NOT_RUN",
  };
}

/** Determines safe install strategy from an existing local recognition report. */
export function selectColabInstallStrategy(
  recognition: ColabNativeRecognitionSummary,
): ColabInstallStrategy {
  if (recognition.status === "not_found") {
    return "install_managed_fresh";
  }
  const exactCompatible =
    recognition.detectedVersion === COLAB_PINNED_RELEASE.version ||
    recognition.versionCompatibility === "exact_match";
  if (
    exactCompatible &&
    (recognition.status === "readonly_only" ||
      recognition.status === "not_logged_in" ||
      recognition.status === "verified_executable")
  ) {
    return "skip_reuse_compatible";
  }
  // Never overwrite user's existing CLI when version differs or local state is incompatible.
  return "install_managed_parallel_keep_user";
}

export interface ColabManagedInstallerOptions {
  db?: HubDatabase;
  dataDir: string;
  transport?: ColabInstallerTransport;
  locatorOptions?: LocateColabCliOptions;
  recognitionRunner?: ColabCliRunner;
  recognizeFn?: (opts?: {
    explicitExecutablePath?: string;
  }) => Promise<ColabNativeRecognitionReport>;
  targetPlatform?: NodeJS.Platform;
  clock?: () => Date;
  /** Defaults strictly to official `COLAB_PINNED_RELEASE` (`google-colab-cli==0.8.1`). */
  pinnedRelease?: ColabPinnedReleaseManifest;
}

export interface BuildColabInstallPlanInput {
  draft?: Partial<ColabPreservedTaskDraft> | null;
  recognitionReport?: ColabNativeRecognitionReport;
}

export interface ConfirmColabInstallInput {
  callerRole: "panel" | "agent";
  planId: string;
  confirmationToken: string;
  userConfirmed: boolean;
  draft?: Partial<ColabPreservedTaskDraft> | null;
}

export interface CancelColabInstallInput {
  reason?: string;
  draft?: Partial<ColabPreservedTaskDraft> | null;
}

export interface RecheckAfterLoginInput {
  draft?: Partial<ColabPreservedTaskDraft> | null;
  recognitionReport?: ColabNativeRecognitionReport;
}

export interface RemoveManagedColabInput {
  callerRole: "panel" | "agent";
  userConfirmed: boolean;
}

const STATE_ROW_KEY = "default";

/**
 * Transactional staged installer for official `google-colab-cli==0.8.1` inside an isolated
 * plugin data directory (`dataDir/managed-tools/colab/`).
 *
 * Security & truthfulness invariants:
 * - Zero silent install on startup; requires explicit user confirmation in the panel (`callerRole === "panel"`).
 * - Compatible existing `0.8.1` CLI is ALWAYS reused and never reinstalled or stripped of login.
 * - Incompatible existing CLI is preserved; managed install happens in parallel inside `managed-tools/colab/`.
 * - Strict SHA-256 verification of the official wheel + dependency lock check in staging BEFORE atomic switch.
 * - Cancellation / network error / hash mismatch / post-check failure rolls back & deletes staging while
 *   preserving old CLI, previous managed install, and original task draft.
 * - Post-login auto-recheck calls `recognizeLocalColabCli` and returns to preserved draft with
 *   `executionUnlocked: false` (never unlocks start/stop/exec).
 * - Safe removal deletes ONLY files under `dataDir/managed-tools/colab/`.
 */
export class ColabManagedInstaller {
  private readonly db?: HubDatabase;
  private readonly dataDir: string;
  private readonly managedRootDir: string;
  private readonly stagingParentDir: string;
  private readonly currentDir: string;
  private readonly receiptPath: string;
  private readonly stateFilePath: string;
  private readonly transport: ColabInstallerTransport;
  private readonly locatorOptions?: LocateColabCliOptions;
  private readonly recognitionRunner?: ColabCliRunner;
  private readonly recognizeFn?: (opts?: {
    explicitExecutablePath?: string;
  }) => Promise<ColabNativeRecognitionReport>;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly clock: () => Date;
  private readonly release: ColabPinnedReleaseManifest;
  private state: PersistedInstallerState;
  private activeAbortController: AbortController | null = null;
  private lastManagedExecutablePath: string | null = null;

  constructor(options: ColabManagedInstallerOptions) {
    this.db = options.db;
    this.dataDir = path.resolve(options.dataDir);
    this.managedRootDir = path.join(this.dataDir, "managed-tools", "colab");
    this.stagingParentDir = path.join(this.managedRootDir, "staging");
    this.currentDir = path.join(this.managedRootDir, "current");
    this.receiptPath = path.join(this.managedRootDir, "receipt.json");
    this.stateFilePath = path.join(this.managedRootDir, "installer-state.json");
    assertNotMainConfigPath(this.managedRootDir);
    assertContainedInManagedRoot(this.dataDir, this.managedRootDir);

    this.transport = options.transport ?? new UnconfiguredColabInstallerTransport();
    this.locatorOptions = options.locatorOptions;
    this.recognitionRunner = options.recognitionRunner;
    this.recognizeFn = options.recognizeFn;
    this.targetPlatform = options.targetPlatform ?? process.platform;
    this.clock = options.clock ?? (() => new Date());
    this.release = options.pinnedRelease ?? COLAB_PINNED_RELEASE;

    if (this.db) {
      ensureColabManagedInstallSchema(this.db);
    }
    this.state = this.loadState();
  }

  getManagedRootDir(): string {
    return this.managedRootDir;
  }

  getStagingParentDir(): string {
    return this.stagingParentDir;
  }

  getCurrentInstallDir(): string {
    return this.currentDir;
  }

  getInventory(): ColabManagedInstallInventory {
    if (this.db) {
      return buildColabManagedInstallInventory({ db: this.db });
    }
    const activeReceipt =
      this.state.activeReceipt?.status === "active" ? this.state.activeReceipt : null;
    return {
      packageName: COLAB_PINNED_RELEASE.packageName,
      pinnedVersion: COLAB_PINNED_RELEASE.version,
      managedDirLabel: MANAGED_COLAB_DIR_LABEL,
      hasActiveManagedInstall: activeReceipt !== null,
      activeReceipt,
      history: [...this.state.history],
      touchesMainConfig: false,
      preservesUserCli: this.state.userCliPreserved,
      cleanMachineInstallEvidence: "NOT_RUN",
    };
  }

  getStatus(): ColabManagedInstallSummary {
    return this.toSummary();
  }

  private nowIso(): string {
    return this.clock().toISOString();
  }

  private loadState(): PersistedInstallerState {
    if (this.db) {
      const row = this.db
        .getConnection()
        .prepare(`SELECT state_json FROM colab_managed_install_state WHERE state_key = ?`)
        .get(STATE_ROW_KEY) as { state_json?: string } | undefined;
      if (row?.state_json) {
        try {
          const parsed = JSON.parse(row.state_json) as PersistedInstallerState;
          if (parsed && typeof parsed.status === "string") {
            return {
              ...createEmptyState(this.nowIso()),
              ...parsed,
              history: Array.isArray(parsed.history) ? parsed.history : [],
            };
          }
        } catch {
          // Fall through to clean state if persisted JSON is corrupted.
        }
      }
    } else if (fs.existsSync(this.stateFilePath)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(this.stateFilePath, "utf-8"),
        ) as PersistedInstallerState;
        if (parsed && typeof parsed.status === "string") {
          return {
            ...createEmptyState(this.nowIso()),
            ...parsed,
            history: Array.isArray(parsed.history) ? parsed.history : [],
          };
        }
      } catch {
        // Ignore corrupted fallback file.
      }
    }
    return createEmptyState(this.nowIso());
  }

  private persistState(): void {
    const nowIso = this.nowIso();
    this.state.updatedAt = nowIso;
    const serialized = JSON.stringify(this.state, null, 2);
    if (this.db) {
      this.db
        .getConnection()
        .prepare(
          `INSERT INTO colab_managed_install_state (state_key, state_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(state_key) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
        )
        .run(STATE_ROW_KEY, serialized, nowIso);
    } else {
      fs.mkdirSync(this.managedRootDir, { recursive: true });
      fs.writeFileSync(this.stateFilePath, serialized, "utf-8");
    }
  }

  private persistReceipt(receipt: ColabManagedInstallReceipt): void {
    assertContainedInManagedRoot(this.managedRootDir, this.receiptPath);
    fs.mkdirSync(this.managedRootDir, { recursive: true });
    fs.writeFileSync(this.receiptPath, JSON.stringify(receipt, null, 2), "utf-8");

    if (this.db) {
      const nowIso = this.nowIso();
      this.db
        .getConnection()
        .prepare(
          `INSERT INTO colab_managed_installs (
             install_id, package_name, version, wheel_sha256,
             wheel_sha256_verified, dependency_lock_verified, resolved_package_count,
             strategy, managed_dir_label, executable_fingerprint, path_fingerprint,
             status, preserves_user_cli, touches_main_config, clean_machine_evidence,
             installed_at, removed_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(install_id) DO UPDATE SET
             status = excluded.status,
             removed_at = excluded.removed_at,
             updated_at = excluded.updated_at`,
        )
        .run(
          receipt.installId,
          receipt.packageName,
          receipt.version,
          receipt.wheelSha256,
          receipt.wheelSha256Verified ? 1 : 0,
          receipt.dependencyLockVerified ? 1 : 0,
          receipt.resolvedPackageCount,
          receipt.strategy,
          receipt.managedDirLabel,
          receipt.executableFingerprint,
          receipt.pathFingerprint,
          receipt.status,
          receipt.preservesUserCli ? 1 : 0,
          0,
          "NOT_RUN",
          receipt.installedAt,
          receipt.removedAt,
          nowIso,
        );
    }
  }

  private cleanupStagingDir(stagingDir: string): boolean {
    try {
      assertContainedInManagedRoot(this.stagingParentDir, stagingDir);
      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
      return !fs.existsSync(stagingDir);
    } catch {
      return false;
    }
  }

  private toSummary(): ColabManagedInstallSummary {
    const strategy = this.state.strategy;
    const transportCapabilities: ColabInstallerTransportCapabilities = this.transport.getCapabilities
      ? this.transport.getCapabilities()
      : {
          downloadAvailable: true,
          managedInstallAvailable: true,
        };
    return {
      status: this.state.status,
      statusLabel: COLAB_MANAGED_INSTALL_STATUS_LABELS[this.state.status],
      pinnedRelease: { ...COLAB_PINNED_RELEASE },
      strategy,
      strategyLabel: strategy ? COLAB_INSTALL_STRATEGY_LABELS[strategy] : null,
      activeReceipt: this.state.activeReceipt ? { ...this.state.activeReceipt } : null,
      pendingPlan: this.state.pendingPlan
        ? {
            ...this.state.pendingPlan,
            disclosure: {
              ...this.state.pendingPlan.disclosure,
              permissionScope: [...this.state.pendingPlan.disclosure.permissionScope],
              risks: [...this.state.pendingPlan.disclosure.risks],
            },
            stagingCommandsPreview: [...this.state.pendingPlan.stagingCommandsPreview],
          }
        : null,
      preservedDraft: this.state.preservedDraft ? { ...this.state.preservedDraft } : null,
      userCliPreserved: this.state.userCliPreserved,
      existingConfigPreserved: true,
      executionUnlocked: false,
      lastFailureKind: this.state.lastFailureKind,
      lastFailureMessage: this.state.lastFailureMessage,
      lastRollbackCleanedStaging: this.state.lastRollbackCleanedStaging,
      postLoginRecheckStatus: this.state.postLoginRecheckStatus,
      postLoginAccountVerified: this.state.postLoginAccountVerified,
      postLoginReturnedToDraft: this.state.postLoginReturnedToDraft,
      dryRunResolvedPackageCount: COLAB_PINNED_RELEASE.dryRunResolvedPackageCount,
      transportCapabilities,
      cleanMachineInstallEvidence: "NOT_RUN",
      updatedAt: this.state.updatedAt,
      nextAction: this.state.nextAction,
    };
  }

  private async runRecognition(explicitExecutablePath?: string): Promise<ColabNativeRecognitionReport> {
    if (this.recognizeFn) {
      return this.recognizeFn(explicitExecutablePath ? { explicitExecutablePath } : undefined);
    }
    return recognizeLocalColabCli({
      locatorOptions: {
        ...this.locatorOptions,
        platform: this.targetPlatform,
        ...(explicitExecutablePath ? { explicitExecutablePath } : {}),
      },
      runner: this.recognitionRunner,
      platform: this.targetPlatform,
      expectedVersion: COLAB_PINNED_RELEASE.version,
      now: this.clock,
    });
  }

  /**
   * Builds a pre-install disclosure plan and persists the user's current task draft.
   * NEVER downloads, installs, logs in, or overwrites any existing CLI.
   */
  async buildColabInstallPlan(
    input: BuildColabInstallPlanInput = {},
  ): Promise<ColabSetupOperationResult> {
    const cleanDraft = sanitizeDraft(input.draft);
    if (cleanDraft) {
      this.state.preservedDraft = cleanDraft;
    }

    const report = input.recognitionReport ?? (await this.runRecognition());
    const rec = report.recognition;
    const strategy = selectColabInstallStrategy(rec);
    const nowIso = this.nowIso();

    if (strategy === "skip_reuse_compatible") {
      this.state.status = "skipped_existing_compatible";
      this.state.strategy = strategy;
      this.state.pendingPlan = null;
      this.state.userCliPreserved = true;
      this.state.lastFailureKind = null;
      this.state.lastFailureMessage = null;
      this.state.lastRollbackCleanedStaging = false;
      this.state.postLoginRecheckStatus = rec.status;
      this.state.postLoginAccountVerified = Boolean(rec.permissionScope?.accountVerified);
      this.state.nextAction =
        rec.status === "not_logged_in"
          ? "已检测到兼容的本机 google-colab-cli 0.8.1，已跳过安装并保留原配置；请本人完成登录后点击「我已完成登录，重新检查」。"
          : "已检测到兼容且健康的本机 google-colab-cli 0.8.1，已自动跳过安装并复用原有登录（仍仅只读，不自动解锁执行/开机）。";
      this.persistState();
      return {
        action: "plan_install",
        ok: true,
        summary: this.toSummary(),
        recognition: rec,
        restoredDraft: this.state.preservedDraft,
        executionUnlocked: false,
        message: this.state.nextAction,
      };
    }

    const planId = `colab-plan-${randomBytes(6).toString("hex")}`;
    const confirmationToken = `colab-ack-${randomBytes(12).toString("hex")}`;
    const plan: ColabManagedInstallPlan = {
      planId,
      strategy,
      strategyLabel: COLAB_INSTALL_STRATEGY_LABELS[strategy],
      requiresUserConfirmation: true,
      targetVersion: COLAB_PINNED_RELEASE.version,
      existingCliDetected: report.located.found,
      existingCliVersion: rec.detectedVersion,
      existingCliLocationLabel: report.located.found
        ? sanitizeDisplayText(report.located.locationLabel, 96)
        : null,
      existingCliCompatibility: rec.versionCompatibility,
      willPreserveExistingCli: true,
      willPreserveLoginState: true,
      disclosure: buildColabInstallDisclosure(this.release),
      confirmationToken,
      stagingCommandsPreview: buildColabStagingCommandsPreview(),
      createdAt: nowIso,
    };

    this.state.status = "planned";
    this.state.strategy = strategy;
    this.state.pendingPlan = plan;
    this.state.userCliPreserved = true;
    this.state.lastFailureKind = null;
    this.state.lastFailureMessage = null;
    this.state.postLoginReturnedToDraft = false;
    this.state.nextAction =
      strategy === "install_managed_parallel_keep_user"
        ? `检测到本机版本（${rec.detectedVersion ?? "不兼容"}）与基线 0.8.1 不一致。请核对披露信息后确认并行准备受管版本，绝不覆盖您原有 CLI。`
        : "请核对官方来源、SHA-256、68 个依赖预演信息、权限与风险后，勾选确认并点击「确认并开始受管安装」。";
    this.persistState();

    return {
      action: "plan_install",
      ok: true,
      summary: this.toSummary(),
      recognition: rec,
      restoredDraft: this.state.preservedDraft,
      executionUnlocked: false,
      message: this.state.nextAction,
    };
  }

  /**
   * Executes the transactional staged installation ONLY after explicit panel user confirmation.
   * Rejects Agent calls immediately (`user_confirmation_required`).
   */
  async confirmAndInstall(input: ConfirmColabInstallInput): Promise<ColabSetupOperationResult> {
    if (input.draft) {
      const cleaned = sanitizeDraft(input.draft);
      if (cleaned) {
        this.state.preservedDraft = cleaned;
      }
    }

    if (input.callerRole !== "panel") {
      return {
        action: "confirm_install",
        ok: false,
        errorCode: "user_confirmation_required",
        summary: this.toSummary(),
        restoredDraft: this.state.preservedDraft,
        executionUnlocked: false,
        message: "安全拦截：Agent 不可替本人确认安装或扩权，请由用户在右侧栏核对披露信息后亲自确认。",
      };
    }

    const plan = this.state.pendingPlan;
    if (!plan) {
      return {
        action: "confirm_install",
        ok: false,
        errorCode: "no_pending_plan",
        summary: this.toSummary(),
        restoredDraft: this.state.preservedDraft,
        executionUnlocked: false,
        message: "当前没有待确认的受管安装方案，请先点击「安装并连接 Colab」生成安装前披露。",
      };
    }

    if (
      !input.userConfirmed ||
      input.planId !== plan.planId ||
      input.confirmationToken !== plan.confirmationToken
    ) {
      return {
        action: "confirm_install",
        ok: false,
        errorCode: "user_confirmation_required",
        summary: this.toSummary(),
        restoredDraft: this.state.preservedDraft,
        executionUnlocked: false,
        message: "确认凭证无效或未勾选确认框，已阻止启动下载与安装。",
      };
    }

    if (plan.strategy === "skip_reuse_compatible") {
      this.state.status = "skipped_existing_compatible";
      this.state.pendingPlan = null;
      this.persistState();
      return {
        action: "confirm_install",
        ok: true,
        summary: this.toSummary(),
        restoredDraft: this.state.preservedDraft,
        executionUnlocked: false,
        message: "已检测到兼容版本 0.8.1，自动跳过安装并复用现有登录。",
      };
    }

    const installId = `colab-managed-${randomBytes(6).toString("hex")}`;
    const stagingDir = path.join(this.stagingParentDir, installId);
    const backupDir = path.join(this.managedRootDir, `backup-${Date.now()}`);
    assertContainedInManagedRoot(this.stagingParentDir, stagingDir);
    assertContainedInManagedRoot(this.managedRootDir, backupDir);

    const abortController = new AbortController();
    this.activeAbortController = abortController;

    const rollback = (kind: ColabInstallFailureKind, message: string): ColabSetupOperationResult => {
      const cleaned = this.cleanupStagingDir(stagingDir);
      // Clean up backup if it was never promoted
      if (fs.existsSync(backupDir) && fs.existsSync(this.currentDir)) {
        try {
          fs.rmSync(backupDir, { recursive: true, force: true });
        } catch {
          // Ignore best-effort backup cleanup
        }
      }
      this.activeAbortController = null;
      this.state.status = "rolled_back";
      this.state.lastFailureKind = kind;
      this.state.lastFailureMessage = sanitizeDisplayText(message, 260);
      this.state.lastRollbackCleanedStaging = cleaned;
      this.state.userCliPreserved = true;
      this.state.nextAction = `安装未完成（${kind}），已自动回滚并清理暂存目录；旧工具与原任务草稿已完整保留，可点击「重试安装」或稍后继续。`;
      this.persistState();
      return {
        action: "confirm_install",
        ok: false,
        errorCode: kind,
        rollbackPerformed: true,
        stagingCleaned: cleaned,
        summary: this.toSummary(),
        restoredDraft: this.state.preservedDraft,
        executionUnlocked: false,
        message: this.state.lastFailureMessage,
      };
    };

    try {
      fs.mkdirSync(stagingDir, { recursive: true });
      this.state.status = "staging";
      this.state.lastFailureKind = null;
      this.state.lastFailureMessage = null;
      this.state.lastRollbackCleanedStaging = false;
      this.state.nextAction = "正在隔离暂存目录准备锁定依赖，不会覆盖原有 CLI……";
      this.persistState();

      if (abortController.signal.aborted) {
        return rollback("cancelled", "用户已取消安装，已清理临时暂存文件并保留原草稿。");
      }

      const prepared = await this.transport.prepareStagingArtifacts({
        installId,
        stagingDir,
        release: this.release,
        lockRequirements: COLAB_PINNED_LOCK_REQUIREMENTS,
        signal: abortController.signal,
      });

      if (abortController.signal.aborted) {
        return rollback("cancelled", "用户已取消安装，已清理临时暂存文件并保留原草稿。");
      }

      // Strict SHA-256 verification of the official wheel bytes!
      const actualSha256 = sha256Hex(prepared.wheelBytes);
      if (actualSha256.toLowerCase() !== this.release.wheelSha256.toLowerCase()) {
        return rollback(
          "hash_mismatch",
          `主包 SHA-256 校验失败（期望 ${this.release.wheelSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…），已拒绝切换并自动回滚清理暂存目录。`,
        );
      }

      if (!prepared.dependencyLockVerified) {
        return rollback(
          "hash_mismatch",
          "锁定依赖清单完整性校验未通过，已拒绝切换并自动回滚清理暂存目录。",
        );
      }

      if (
        !prepared.executablePath ||
        !path.resolve(prepared.executablePath).startsWith(path.resolve(stagingDir))
      ) {
        return rollback(
          "post_check_failed",
          "暂存目录内的受管可执行文件路径异常或越界，已拒绝切换并回滚。",
        );
      }

      // Verify inside staging BEFORE atomic commit
      this.state.status = "verifying";
      this.state.nextAction = "SHA-256 校验通过，正在暂存目录执行只读自检……";
      this.persistState();

      const verifyRes = await this.transport.verifyStagedExecutable({
        installId,
        stagingDir,
        executablePath: prepared.executablePath,
        expectedVersion: this.release.version,
        signal: abortController.signal,
      });

      if (abortController.signal.aborted) {
        return rollback("cancelled", "自检阶段收到取消指令，已回滚并清理暂存目录。");
      }

      if (!verifyRes.ok || verifyRes.detectedVersion !== this.release.version) {
        return rollback(
          "post_check_failed",
          `受管安装只读自检失败（实测版本：${verifyRes.detectedVersion ?? "未知"}，说明：${verifyRes.message}），已自动回滚并保留旧工具与草稿。`,
        );
      }

      // Compute sanitized fingerprints before moving staging -> current
      let exeFingerprint: string | null = null;
      if (fs.existsSync(prepared.executablePath)) {
        try {
          exeFingerprint = sha256Hex(fs.readFileSync(prepared.executablePath)).slice(0, 12);
        } catch {
          exeFingerprint = null;
        }
      }
      const relativeExe = path.relative(stagingDir, prepared.executablePath);
      const promotedExePath = path.join(this.currentDir, relativeExe);
      const normalizedPromoted =
        this.targetPlatform === "win32" ? promotedExePath.toLowerCase() : promotedExePath;
      const pathFingerprint = sha256Hex(normalizedPromoted).slice(0, 12);

      // Atomic directory switch with backup rollback
      fs.mkdirSync(this.managedRootDir, { recursive: true });
      const hadPreviousCurrent = fs.existsSync(this.currentDir);
      if (hadPreviousCurrent) {
        fs.renameSync(this.currentDir, backupDir);
      }
      try {
        fs.renameSync(stagingDir, this.currentDir);
      } catch (switchErr) {
        if (hadPreviousCurrent && fs.existsSync(backupDir) && !fs.existsSync(this.currentDir)) {
          fs.renameSync(backupDir, this.currentDir);
        }
        throw switchErr;
      }
      if (hadPreviousCurrent && fs.existsSync(backupDir)) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }

      this.lastManagedExecutablePath = promotedExePath;
      this.activeAbortController = null;

      const receipt: ColabManagedInstallReceipt = {
        installId,
        packageName: COLAB_PINNED_RELEASE.packageName,
        version: COLAB_PINNED_RELEASE.version,
        wheelSha256: actualSha256,
        wheelSha256Verified: true,
        dependencyLockVerified: true,
        resolvedPackageCount: prepared.resolvedPackageCount,
        strategy: plan.strategy,
        managedOnly: true,
        managedDirLabel: MANAGED_COLAB_DIR_LABEL,
        executableFingerprint: exeFingerprint,
        pathFingerprint,
        installedAt: this.nowIso(),
        removedAt: null,
        status: "active",
        preservesUserCli: true,
        touchesMainConfig: false,
        cleanMachineInstallEvidence: "NOT_RUN",
      };
      this.persistReceipt(receipt);
      this.state.activeReceipt = receipt;
      this.state.history = [receipt, ...this.state.history.filter((h) => h.installId !== installId)];
      this.state.pendingPlan = null;
      this.state.lastFailureKind = null;
      this.state.lastFailureMessage = null;
      this.state.lastRollbackCleanedStaging = false;
      this.state.userCliPreserved = true;

      // Immediately run read-only recognition against managed install to detect whether login is needed
      const postRecReport = await this.runRecognition(promotedExePath);
      const postRec = postRecReport.recognition;
      this.state.postLoginRecheckStatus = postRec.status;
      this.state.postLoginAccountVerified = Boolean(postRec.permissionScope?.accountVerified);

      if (postRec.status === "readonly_only" || postRec.status === "verified_executable") {
        this.state.status = "installed_readonly_ready";
        this.state.postLoginReturnedToDraft = true;
        this.state.nextAction =
          "受管 google-colab-cli 0.8.1 已完成校验并只读就绪；已回到原任务草稿（不自动解锁执行或开机）。";
      } else {
        this.state.status = "installed_awaiting_login";
        this.state.postLoginReturnedToDraft = false;
        this.state.nextAction =
          "受管 google-colab-cli 0.8.1 已安全安装并保留原工具；请本人完成必要登录后点击「我已完成登录，重新检查」自动返回原草稿。";
      }
      this.persistState();

      return {
        action: "confirm_install",
        ok: true,
        summary: this.toSummary(),
        recognition: postRec,
        restoredDraft: this.state.preservedDraft,
        rollbackPerformed: false,
        stagingCleaned: true,
        executionUnlocked: false,
        message: this.state.nextAction,
      };
    } catch (err) {
      if (err instanceof ColabInstallTransportError) {
        return rollback(err.kind, err.message);
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (abortController.signal.aborted) {
        return rollback("cancelled", "用户已取消安装，已清理临时暂存文件并保留原草稿。");
      }
      return rollback("internal_error", `受管安装异常并已回滚：${msg}`);
    }
  }

  /**
   * Cancels any in-flight staging install or pending plan while preserving user CLI and draft.
   */
  async cancel(input: CancelColabInstallInput = {}): Promise<ColabSetupOperationResult> {
    if (input.draft) {
      const cleaned = sanitizeDraft(input.draft);
      if (cleaned) {
        this.state.preservedDraft = cleaned;
      }
    }
    let cleanedStaging = true;
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    if (fs.existsSync(this.stagingParentDir)) {
      cleanedStaging = this.cleanupStagingDir(this.stagingParentDir);
    }
    this.state.status = "rolled_back";
    this.state.pendingPlan = null;
    this.state.lastFailureKind = "cancelled";
    this.state.lastFailureMessage = sanitizeDisplayText(
      input.reason ?? "已取消受管安装，临时暂存目录已清理，原有 CLI 与任务草稿均已保留。",
      220,
    );
    this.state.lastRollbackCleanedStaging = cleanedStaging;
    this.state.userCliPreserved = true;
    this.state.nextAction = "您已取消本次安装；原有输入草稿已保留，可随时重新发起。";
    this.persistState();

    return {
      action: "cancel",
      ok: true,
      rollbackPerformed: true,
      stagingCleaned: cleanedStaging,
      summary: this.toSummary(),
      restoredDraft: this.state.preservedDraft,
      executionUnlocked: false,
      message: this.state.lastFailureMessage,
    };
  }

  /**
   * Re-runs read-only `recognizeLocalColabCli` after the user completes necessary login,
   * verifies account & read-only status, and returns the exact preserved draft WITHOUT
   * unlocking start/stop/exec (`executionUnlocked: false`).
   */
  async recheckAfterLogin(
    input: RecheckAfterLoginInput = {},
  ): Promise<ColabSetupOperationResult> {
    if (input.draft) {
      const cleaned = sanitizeDraft(input.draft);
      if (cleaned) {
        this.state.preservedDraft = cleaned;
      }
    }

    const explicitPath =
      this.state.activeReceipt?.status === "active" &&
      this.lastManagedExecutablePath &&
      fs.existsSync(this.lastManagedExecutablePath)
        ? this.lastManagedExecutablePath
        : undefined;

    const report = input.recognitionReport ?? (await this.runRecognition(explicitPath));
    const rec = report.recognition;
    const accountVerified = Boolean(rec.permissionScope?.accountVerified);

    this.state.postLoginRecheckStatus = rec.status;
    this.state.postLoginAccountVerified = accountVerified;
    this.state.userCliPreserved = true;

    if (rec.status === "readonly_only" || rec.status === "verified_executable") {
      if (this.state.activeReceipt?.status === "active") {
        this.state.status = "installed_readonly_ready";
      } else {
        this.state.status = "skipped_existing_compatible";
      }
      this.state.postLoginReturnedToDraft = true;
      this.state.lastFailureKind = null;
      this.state.lastFailureMessage = null;
      this.state.nextAction = accountVerified
        ? "登录复查通过（仅只读，未解锁执行/开机），已自动回到发起任务的原位置并恢复原草稿。"
        : "只读复查通过（账号待进一步核对，未解锁执行/开机），已保留并回到原草稿。";
    } else if (rec.status === "not_logged_in") {
      this.state.status =
        this.state.activeReceipt?.status === "active"
          ? "installed_awaiting_login"
          : this.state.status;
      this.state.postLoginReturnedToDraft = false;
      this.state.nextAction =
        "仍未检测到有效登录态；请本人完成 Colab 登录后再点击「我已完成登录，重新检查」。";
    } else {
      this.state.postLoginReturnedToDraft = false;
      this.state.nextAction = `复查状态：${rec.statusLabel}。${rec.nextAction}`;
    }

    this.persistState();
    return {
      action: "recheck_after_login",
      ok: rec.status === "readonly_only" || rec.status === "verified_executable",
      summary: this.toSummary(),
      recognition: rec,
      restoredDraft: this.state.preservedDraft,
      executionUnlocked: false,
      message: this.state.nextAction,
    };
  }

  /**
   * Safely removes ONLY the isolated managed Colab installation under `dataDir/managed-tools/colab/`.
   * NEVER touches the user's system/uv CLI or `%USERPROFILE%\.gemini\config`, and keeps drafts intact!
   */
  async removeManagedColabInstall(
    input: RemoveManagedColabInput,
  ): Promise<ColabSetupOperationResult> {
    if (input.callerRole !== "panel" || !input.userConfirmed) {
      return {
        action: "remove_managed",
        ok: false,
        errorCode: "user_confirmation_required",
        summary: this.toSummary(),
        restoredDraft: this.state.preservedDraft,
        executionUnlocked: false,
        message: "安全拦截：移除受管安装必须由本人在右侧栏确认，Agent 不可静默卸载。",
      };
    }

    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }

    assertContainedInManagedRoot(this.dataDir, this.managedRootDir);
    if (fs.existsSync(this.currentDir)) {
      fs.rmSync(this.currentDir, { recursive: true, force: true });
    }
    if (fs.existsSync(this.stagingParentDir)) {
      fs.rmSync(this.stagingParentDir, { recursive: true, force: true });
    }
    this.lastManagedExecutablePath = null;

    if (this.state.activeReceipt) {
      const removedReceipt: ColabManagedInstallReceipt = {
        ...this.state.activeReceipt,
        status: "removed",
        removedAt: this.nowIso(),
      };
      this.persistReceipt(removedReceipt);
      this.state.activeReceipt = null;
      this.state.history = [
        removedReceipt,
        ...this.state.history.filter((h) => h.installId !== removedReceipt.installId),
      ];
    } else if (fs.existsSync(this.receiptPath)) {
      fs.rmSync(this.receiptPath, { force: true });
    }

    this.state.status = "removed";
    this.state.pendingPlan = null;
    this.state.strategy = null;
    this.state.userCliPreserved = true;
    this.state.lastFailureKind = null;
    this.state.lastFailureMessage = null;
    this.state.postLoginRecheckStatus = null;
    this.state.postLoginAccountVerified = false;
    this.state.postLoginReturnedToDraft = false;
    this.state.nextAction =
      "已仅移除受管目录中的 google-colab-cli 0.8.1；您原有的系统/uv CLI 与任务草稿未受任何影响。";
    this.persistState();

    return {
      action: "remove_managed",
      ok: true,
      summary: this.toSummary(),
      restoredDraft: this.state.preservedDraft,
      executionUnlocked: false,
      message: this.state.nextAction,
    };
  }
}
