import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

function assertNotHostMainConfigDir(targetPath: string): void {
  const norm = path.resolve(targetPath).replace(/\\/g, "/").toLowerCase();
  if (norm.includes("/.gemini/config") || norm.includes("/config/plugins/")) {
    throw new Error("安全拦截：受管工具目录严禁指向或修改宿主主配置目录（.gemini/config）。");
  }
}

export const UV_PINNED_VERSION = "0.12.23";

export interface PinnedUvArchiveAsset {
  version: string;
  fileName: string;
  url: string;
  sha256: string;
  archiveKind: "zip" | "tar.gz";
  binaryRelativeName: string;
}

/**
 * Cryptographically verified official GitHub Release assets for `astral-sh/uv` v0.12.23
 * (dual-licensed Apache-2.0 / MIT). Never executes floating install scripts (`irm | iex` or `curl | sh`).
 */
export const UV_PINNED_ARCHIVES: Readonly<Record<string, PinnedUvArchiveAsset>> = Object.freeze({
  "win32-x64": {
    version: UV_PINNED_VERSION,
    fileName: "uv-x86_64-pc-windows-msvc.zip",
    url: `https://github.com/astral-sh/uv/releases/download/${UV_PINNED_VERSION}/uv-x86_64-pc-windows-msvc.zip`,
    sha256: "75d05de6762778c31ee183398de7dd15093fad0ed90b1f236d8205ea5ec00c90",
    archiveKind: "zip",
    binaryRelativeName: "uv.exe",
  },
  "win32-arm64": {
    version: UV_PINNED_VERSION,
    fileName: "uv-aarch64-pc-windows-msvc.zip",
    url: `https://github.com/astral-sh/uv/releases/download/${UV_PINNED_VERSION}/uv-aarch64-pc-windows-msvc.zip`,
    sha256: "13294e232ececbe709c06b74e6ced06f2a225ea5591476685362f22be56a50d5",
    archiveKind: "zip",
    binaryRelativeName: "uv.exe",
  },
  "linux-x64": {
    version: UV_PINNED_VERSION,
    fileName: "uv-x86_64-unknown-linux-gnu.tar.gz",
    url: `https://github.com/astral-sh/uv/releases/download/${UV_PINNED_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz`,
    sha256: "9167d72b3319674b6303c4cbe071854bba13ebdf3d76b1a7cbdc175471fb66d6",
    archiveKind: "tar.gz",
    binaryRelativeName: "uv",
  },
  "darwin-arm64": {
    version: UV_PINNED_VERSION,
    fileName: "uv-aarch64-apple-darwin.tar.gz",
    url: `https://github.com/astral-sh/uv/releases/download/${UV_PINNED_VERSION}/uv-aarch64-apple-darwin.tar.gz`,
    sha256: "50487ae565ccd96e499056b4674d438f4c53170202617b4c759defe0c6a1b544",
    archiveKind: "tar.gz",
    binaryRelativeName: "uv",
  },
});

const SAFE_PASSTHROUGH_ENV_KEYS = new Set([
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

export function sha256HexBuffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Allows local loopback HTTP test mirrors (`127.0.0.1` / `localhost` / `[::1]`) for hermetic
 * packaged stdio testing while strictly forbidding arbitrary non-loopback HTTP overrides.
 */
export function isLoopbackTestUrl(rawUrl: string | undefined | null): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function locateExistingUvExecutable(options: {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const exeNames = platform === "win32" ? ["uv.exe", "uv"] : ["uv"];

  const explicitUv = env.AI_HUB_UV_EXECUTABLE_PATH?.trim();
  if (explicitUv && fs.existsSync(explicitUv)) {
    return explicitUv;
  }

  const candidates: string[] = [];
  if (options.dataDir) {
    for (const exe of exeNames) {
      candidates.push(path.join(options.dataDir, "managed-tools", "uv", exe));
    }
  }

  const rawPath = env.PATH ?? env.Path ?? "";
  const delim = platform === "win32" ? ";" : ":";
  for (const dir of rawPath.split(delim)) {
    const trimmed = dir.trim().replace(/^"(.*)"$/, "$1");
    if (!trimmed || !pathMod.isAbsolute(trimmed)) continue;
    for (const exe of exeNames) {
      candidates.push(pathMod.join(trimmed, exe));
    }
  }

  const home =
    platform === "win32"
      ? env.USERPROFILE || env.HOME || os.homedir()
      : env.HOME || env.USERPROFILE || os.homedir();
  if (home && pathMod.isAbsolute(home)) {
    for (const exe of exeNames) {
      candidates.push(pathMod.join(home, ".local", "bin", exe));
      candidates.push(pathMod.join(home, ".cargo", "bin", exe));
    }
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore unreadable candidate path
    }
  }
  return null;
}

/**
 * Determines whether the current packaged server process has online/managed installer capability.
 * - Normal Windows/POSIX desktop environments (with standard OS `PATH` or local `uv`) report `available: true`.
 * - Stripped air-gapped test harnesses (where `PATH` is reduced solely to `node`'s directory and no `uv` or
 *   loopback test mirror is provided) or `AI_HUB_OFFLINE_INSTALLER_DISABLED=1` report `available: false`.
 */
export function isManagedNetworkInstallerAvailable(options: {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): { available: boolean; reason?: string } {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  if (
    env.AI_HUB_OFFLINE_INSTALLER_DISABLED?.trim() === "1" ||
    env.AI_HUB_OFFLINE_SAFE_MODE?.trim() === "1"
  ) {
    return {
      available: false,
      reason: "当前运行环境已通过离线安全策略禁用在线受管安装通道。",
    };
  }

  if (
    env.AI_HUB_MANAGED_INSTALLER_ENABLED?.trim() === "1" ||
    Boolean(env.AI_HUB_UV_EXECUTABLE_PATH?.trim()) ||
    isLoopbackTestUrl(env.AI_HUB_COLAB_INSTALLER_WHEEL_URL) ||
    isLoopbackTestUrl(env.AI_HUB_FLOW_INSTALLER_WHEEL_URL)
  ) {
    return { available: true };
  }

  if (locateExistingUvExecutable({ dataDir: options.dataDir, env, platform })) {
    return { available: true };
  }

  const rawPath = (env.PATH ?? env.Path ?? "").toLowerCase();
  const hasStandardSystemPath =
    platform === "win32"
      ? rawPath.includes("system32")
      : rawPath.includes("/usr/bin") || rawPath.includes("/bin");

  if (!hasStandardSystemPath) {
    return {
      available: false,
      reason: "当前受限离线运行环境未提供系统运行路径或在线受管下载通道。",
    };
  }

  return { available: true };
}

export interface FetchVerifiedBytesOptions {
  url: string;
  expectedSha256?: string;
  maxBytes?: number;
  signal?: AbortSignal;
  onProgressBytes?: (downloadedBytes: number, totalBytes: number | null) => void;
}

export class ManagedDownloadError extends Error {
  readonly kind: "network_error" | "hash_mismatch" | "cancelled";
  constructor(kind: "network_error" | "hash_mismatch" | "cancelled", message: string) {
    super(message);
    this.name = "ManagedDownloadError";
    this.kind = kind;
  }
}

export async function fetchVerifiedBytes(
  options: FetchVerifiedBytesOptions,
): Promise<{ bytes: Buffer; sha256: string }> {
  const maxBytes = options.maxBytes ?? 120 * 1024 * 1024;
  if (options.signal?.aborted) {
    throw new ManagedDownloadError("cancelled", "下载已在启动前取消。");
  }

  let response: Response;
  try {
    response = await fetch(options.url, {
      method: "GET",
      redirect: "follow",
      signal: options.signal,
    });
  } catch (err) {
    if (options.signal?.aborted) {
      throw new ManagedDownloadError("cancelled", "用户已取消下载。");
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new ManagedDownloadError("network_error", `受管安装包下载连接失败：${detail}`);
  }

  if (!response.ok) {
    throw new ManagedDownloadError(
      "network_error",
      `受管安装包下载返回异常 HTTP 状态码 ${response.status}。`,
    );
  }

  const contentLengthHeader = response.headers.get("content-length");
  const totalBytes =
    contentLengthHeader && /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : null;
  if (totalBytes !== null && totalBytes > maxBytes) {
    throw new ManagedDownloadError("network_error", "受管安装包体积超出安全上限，已中止下载。");
  }

  const chunks: Buffer[] = [];
  let totalRead = 0;

  try {
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        if (options.signal?.aborted) {
          await reader.cancel().catch(() => undefined);
          throw new ManagedDownloadError("cancelled", "下载过程中收到取消指令。");
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          totalRead += value.byteLength;
          if (totalRead > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new ManagedDownloadError("network_error", "下载数据体积超出安全上限，已中止。");
          }
          chunks.push(Buffer.from(value));
          options.onProgressBytes?.(totalRead, totalBytes);
        }
      }
    } else {
      const arr = await response.arrayBuffer();
      totalRead = arr.byteLength;
      if (totalRead > maxBytes) {
        throw new ManagedDownloadError("network_error", "下载数据体积超出安全上限，已中止。");
      }
      chunks.push(Buffer.from(arr));
      options.onProgressBytes?.(totalRead, totalBytes);
    }
  } catch (err) {
    if (err instanceof ManagedDownloadError) throw err;
    if (options.signal?.aborted) {
      throw new ManagedDownloadError("cancelled", "下载过程中收到取消指令。");
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new ManagedDownloadError("network_error", `下载传输中断：${detail}`);
  }

  const bytes = Buffer.concat(chunks, totalRead);
  const sha256 = sha256HexBuffer(bytes);
  if (options.expectedSha256 && sha256.toLowerCase() !== options.expectedSha256.toLowerCase()) {
    throw new ManagedDownloadError(
      "hash_mismatch",
      `安装包 SHA-256 校验失败（期望 ${options.expectedSha256.slice(0, 12)}…，实际 ${sha256.slice(0, 12)}…）。`,
    );
  }
  return { bytes, sha256 };
}

/**
 * Pure-Node standard ZIP extractor (`store` + `deflate`) using Central Directory entries.
 * Zero external shell/PowerShell calls; enforces strict zip-slip containment and byte caps.
 */
export function extractZipBufferToDir(
  zipBuffer: Buffer,
  targetDir: string,
  maxTotalUncompressedBytes = 128 * 1024 * 1024,
): string[] {
  const resolvedTarget = path.resolve(targetDir);
  fs.mkdirSync(resolvedTarget, { recursive: true });

  // Locate End of Central Directory (EOCD: 0x06054b50) within last 65 KiB
  const minEocdOffset = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minEocdOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("ZIP 归档缺少有效的 EOCD 目录头。");
  }

  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > zipBuffer.length) {
    throw new Error("ZIP 中央目录偏移超出缓冲区边界。");
  }

  const extractedFiles: string[] = [];
  let totalUncompressed = 0;
  let ptr = cdOffset;

  for (let idx = 0; idx < entryCount; idx += 1) {
    if (ptr + 46 > zipBuffer.length || zipBuffer.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error("ZIP 中央目录条目签名无效。");
    }
    const method = zipBuffer.readUInt16LE(ptr + 10);
    const compressedSize = zipBuffer.readUInt32LE(ptr + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(ptr + 24);
    const fileNameLen = zipBuffer.readUInt16LE(ptr + 28);
    const extraLen = zipBuffer.readUInt16LE(ptr + 30);
    const commentLen = zipBuffer.readUInt16LE(ptr + 32);
    const externalAttrs = zipBuffer.readUInt32LE(ptr + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(ptr + 42);

    const rawName = zipBuffer.subarray(ptr + 46, ptr + 46 + fileNameLen).toString("utf8");
    ptr += 46 + fileNameLen + extraLen + commentLen;

    // Reject UNIX symlink entries in ZIP central directory (S_IFLNK = 0o120000)
    const unixModeType = (externalAttrs >>> 16) & 0o170000;
    if (unixModeType === 0o120000) {
      throw new Error(`ZIP 条目包含不允许的符号链接：${rawName}`);
    }

    const normalizedEntry = rawName.replace(/\\/g, "/");
    if (
      !normalizedEntry ||
      normalizedEntry.startsWith("/") ||
      /^[A-Za-z]:/.test(normalizedEntry) ||
      normalizedEntry.split("/").some((seg) => seg === "..")
    ) {
      throw new Error(`ZIP 条目路径存在越界风险：${normalizedEntry}`);
    }

    const destPath = path.resolve(resolvedTarget, normalizedEntry);
    const rel = path.relative(resolvedTarget, destPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`ZIP 解压目标越界：${normalizedEntry}`);
    }

    if (normalizedEntry.endsWith("/")) {
      fs.mkdirSync(destPath, { recursive: true });
      continue;
    }

    if (
      localHeaderOffset + 30 > zipBuffer.length ||
      zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error("ZIP 本地文件头签名无效。");
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error("ZIP 压缩数据块超出归档末尾。");
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalUncompressedBytes) {
      throw new Error("ZIP 解压后总大小超出安全上限。");
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      content = Buffer.from(compressedSlice);
    } else if (method === 8) {
      content = zlib.inflateRawSync(compressedSlice, { maxOutputLength: maxTotalUncompressedBytes });
    } else {
      throw new Error(`不支持的 ZIP 压缩算法（method=${method}）。`);
    }

    if (content.length !== uncompressedSize) {
      throw new Error(`ZIP 条目解压长度不匹配（${normalizedEntry}）。`);
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, content);
    extractedFiles.push(destPath);
  }

  return extractedFiles;
}

export interface SubprocessExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function killChildTree(child: ChildProcess, platform: NodeJS.Platform): void {
  const pid = child.pid;
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore already exited
  }
  if (platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      const killer = execFile("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 3000,
      });
      killer.unref();
    } catch {
      // Ignore
    }
  }
}

export function buildIsolatedManagedToolEnv(options: {
  dataDir: string;
  sourceEnv?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
}): Record<string, string> {
  assertNotHostMainConfigDir(options.dataDir);
  const sourceEnv = options.sourceEnv ?? process.env;
  const managedToolsRoot = path.join(path.resolve(options.dataDir), "managed-tools");
  const uvCacheDir = path.join(managedToolsRoot, "uv-cache");
  const uvPythonDir = path.join(managedToolsRoot, "uv-python");
  fs.mkdirSync(uvCacheDir, { recursive: true });
  fs.mkdirSync(uvPythonDir, { recursive: true });

  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (typeof val !== "string") continue;
    if (SAFE_PASSTHROUGH_ENV_KEYS.has(key) || SAFE_PASSTHROUGH_ENV_KEYS.has(key.toUpperCase())) {
      env[key] = val;
    }
  }

  env.UV_CACHE_DIR = uvCacheDir;
  env.UV_PYTHON_INSTALL_DIR = uvPythonDir;
  env.UV_NO_CONFIG = "1";
  env.PIP_NO_CONFIG = "1";
  env.PYTHONNOUSERSITE = "1";
  env.PYTHONUTF8 = "1";
  env.NO_COLOR = "1";

  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      env[k] = v;
    }
  }
  return env;
}

export async function runIsolatedManagedCommand(options: {
  executablePath: string;
  args: readonly string[];
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
  cwd?: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<SubprocessExecResult> {
  const platform = options.platform ?? process.platform;
  const timeoutMs = Math.max(500, options.timeoutMs ?? 180_000);
  if (options.signal?.aborted) {
    return { exitCode: null, stdout: "", stderr: "cancelled", timedOut: false };
  }

  const ext = path.extname(options.executablePath).toLowerCase();
  const isNodeScript = ext === ".mjs" || ext === ".js" || ext === ".cjs";
  const cmd = isNodeScript ? process.execPath : options.executablePath;
  const spawnArgs = isNodeScript ? [options.executablePath, ...options.args] : [...options.args];
  const childEnv = buildIsolatedManagedToolEnv({
    dataDir: options.dataDir,
    sourceEnv: options.env,
    extraEnv: options.extraEnv,
  });

  return new Promise<SubprocessExecResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    const maxBytes = 512 * 1024;

    let child: ChildProcess | null = null;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        timedOut,
      });
    };

    const onAbort = () => {
      if (child) killChildTree(child, platform);
      setTimeout(() => finish(null), 350).unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (child) killChildTree(child, platform);
      setTimeout(() => finish(null), 350).unref();
    }, timeoutMs);
    timer.unref();

    try {
      child = spawn(cmd, spawnArgs, {
        cwd: options.cwd ?? path.join(path.resolve(options.dataDir), "managed-tools"),
        env: childEnv,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      errChunks.push(Buffer.from(err instanceof Error ? err.message : String(err)));
      finish(null);
      return;
    }

    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outLen < maxBytes) {
        const slice = chunk.subarray(0, maxBytes - outLen);
        outChunks.push(slice);
        outLen += slice.length;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errLen < maxBytes) {
        const slice = chunk.subarray(0, maxBytes - errLen);
        errChunks.push(slice);
        errLen += slice.length;
      }
    });
    child.on("error", (err) => {
      errChunks.push(Buffer.from(err.message));
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

/**
 * Reuses an existing healthy `uv` binary if present, or bootstraps the pinned SHA-256-verified
 * `uv 0.12.23` release into `<dataDir>/managed-tools/uv/` without modifying system PATH or user config.
 */
export async function ensureUvExecutable(options: {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  const existing = locateExistingUvExecutable({
    dataDir: options.dataDir,
    env,
    platform,
  });
  if (existing) {
    const check = await runIsolatedManagedCommand({
      executablePath: existing,
      args: ["--version"],
      dataDir: options.dataDir,
      env,
      platform,
      timeoutMs: 15_000,
      signal: options.signal,
    });
    if (!check.timedOut && check.exitCode === 0) {
      return existing;
    }
  }

  const assetKey = `${platform}-${arch}`;
  const pinnedAsset = UV_PINNED_ARCHIVES[assetKey];
  const loopbackOverrideUrl = isLoopbackTestUrl(env.AI_HUB_UV_ARCHIVE_URL)
    ? env.AI_HUB_UV_ARCHIVE_URL!.trim()
    : null;
  const expectedSha256 =
    loopbackOverrideUrl && env.AI_HUB_UV_ARCHIVE_SHA256?.trim()
      ? env.AI_HUB_UV_ARCHIVE_SHA256.trim()
      : pinnedAsset?.sha256;
  const downloadUrl = loopbackOverrideUrl ?? pinnedAsset?.url;

  if (!downloadUrl || !expectedSha256) {
    throw new ManagedDownloadError(
      "network_error",
      `当前平台架构（${assetKey}）暂无内置锁定 uv 发行版映射，请先安装 uv 后重试。`,
    );
  }

  assertNotHostMainConfigDir(options.dataDir);
  const uvRootDir = path.join(path.resolve(options.dataDir), "managed-tools", "uv");
  const uvStageDir = path.join(uvRootDir, `stage-${Date.now()}-${randomBytes(4).toString("hex")}`);
  fs.mkdirSync(uvStageDir, { recursive: true });

  try {
    const { bytes } = await fetchVerifiedBytes({
      url: downloadUrl,
      expectedSha256,
      maxBytes: 64 * 1024 * 1024,
      signal: options.signal,
    });

    const binaryName = platform === "win32" ? "uv.exe" : "uv";
    if (downloadUrl.endsWith(".zip") || (pinnedAsset?.archiveKind === "zip" && !downloadUrl.endsWith(".tar.gz"))) {
      const files = extractZipBufferToDir(bytes, uvStageDir);
      const foundBin = files.find((f) => path.basename(f).toLowerCase() === binaryName.toLowerCase());
      if (!foundBin) {
        throw new Error("已校验的 uv 压缩包内未找到 uv 可执行文件。");
      }
      const finalUvPath = path.join(uvRootDir, binaryName);
      const partUvPath = `${finalUvPath}.${randomBytes(4).toString("hex")}.part`;
      fs.copyFileSync(foundBin, partUvPath);
      if (platform !== "win32") {
        fs.chmodSync(partUvPath, 0o755);
      }
      fs.renameSync(partUvPath, finalUvPath);
      const verify = await runIsolatedManagedCommand({
        executablePath: finalUvPath,
        args: ["--version"],
        dataDir: options.dataDir,
        env,
        platform,
        timeoutMs: 15_000,
        signal: options.signal,
      });
      if (verify.timedOut || verify.exitCode !== 0) {
        fs.rmSync(finalUvPath, { force: true });
        throw new Error(`受管 uv 自检失败：${verify.stderr || verify.stdout}`);
      }
      return finalUvPath;
    }

    // POSIX .tar.gz extraction via /usr/bin/tar or tar with shell: false
    const archivePath = path.join(uvStageDir, "uv.tar.gz");
    fs.writeFileSync(archivePath, bytes);
    const tarRes = await runIsolatedManagedCommand({
      executablePath: fs.existsSync("/usr/bin/tar") ? "/usr/bin/tar" : "tar",
      args: ["-xzf", archivePath, "-C", uvStageDir],
      dataDir: options.dataDir,
      env,
      platform,
      timeoutMs: 30_000,
      signal: options.signal,
    });
    if (tarRes.timedOut || tarRes.exitCode !== 0) {
      throw new Error(`解压受管 uv 归档失败：${tarRes.stderr}`);
    }
    const walkFind = (dir: string): string | null => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isFile() && entry.name === binaryName) return full;
        if (entry.isDirectory()) {
          const nested = walkFind(full);
          if (nested) return nested;
        }
      }
      return null;
    };
    const foundPosixBin = walkFind(uvStageDir);
    if (!foundPosixBin) {
      throw new Error("已解压的 uv 归档内未找到 uv 可执行文件。");
    }
    const finalPosixPath = path.join(uvRootDir, binaryName);
    fs.copyFileSync(foundPosixBin, finalPosixPath);
    fs.chmodSync(finalPosixPath, 0o755);
    return finalPosixPath;
  } finally {
    fs.rmSync(uvStageDir, { recursive: true, force: true });
  }
}
