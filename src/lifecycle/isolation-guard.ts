import os from "node:os";
import path from "node:path";
import { HUB_ERROR_CODES, HubError } from "../shared/index.js";

function normalizeForComparison(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const normalized = resolved.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isSameOrChildPath(candidate: string, ancestor: string): boolean {
  const cand = normalizeForComparison(candidate);
  const anc = normalizeForComparison(ancestor);
  if (!anc) return false;
  if (cand === anc) return true;
  const sep = process.platform === "win32" ? "\\" : "/";
  return cand.startsWith(`${anc}${sep}`);
}

/**
 * Returns the real user Antigravity / Gemini primary configuration directories
 * that MUST NEVER be touched by automated scripts, tests, or unconfirmed lifecycle ops.
 */
export function getProtectedUserConfigRoots(): string[] {
  const homes = new Set<string>();
  const candidates = [
    os.homedir(),
    process.env.USERPROFILE,
    process.env.HOME,
  ];
  for (const h of candidates) {
    if (h && h.trim().length > 0) {
      homes.add(path.resolve(h.trim()));
    }
  }

  const roots: string[] = [];
  for (const home of homes) {
    roots.push(path.join(home, ".gemini", "config"));
    roots.push(path.join(home, ".gemini", "config", "plugins"));
    roots.push(path.join(home, ".gemini", "config", "config.json"));
  }
  return roots;
}

/**
 * Hard security barrier:
 * 1. NEVER allows touching any `.gemini/config/config.json` under any circumstance.
 * 2. Refuses any path inside the real user's `~/.gemini/config` or `~/.gemini/config/plugins`
 *    unless explicitly overridden for an interactive manual install (which is ALWAYS false
 *    in automated tests and default lifecycle operations).
 */
export function assertIsolatedTargetPath(
  targetPath: string,
  label: string,
  options: { allowRealUserConfigDir?: boolean } = {},
): string {
  if (!targetPath || !targetPath.trim()) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `${label} 不能为空。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请显式传入独立的隔离临时目录路径。",
    });
  }

  const resolved = path.resolve(targetPath.trim());
  const normalizedLower = resolved.replace(/\\/g, "/").toLowerCase();

  // Absolute redline #1: config.json is NEVER writable by any plugin lifecycle operation
  if (
    normalizedLower.endsWith("/.gemini/config/config.json") ||
    normalizedLower.includes("/.gemini/config/config.json/")
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `安全红线拦截：严禁修改宿主主配置文件 config.json（${label}）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请通过 Antigravity 官方插件管理页面操作，切勿手工或脚本改写 config.json。",
    });
  }

  // Absolute redline #2: user primary ~/.gemini/config & ~/.gemini/config/plugins
  if (!options.allowRealUserConfigDir) {
    const protectedRoots = getProtectedUserConfigRoots();
    for (const root of protectedRoots) {
      if (isSameOrChildPath(resolved, root)) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `安全红线拦截：${label} 命中用户日常主配置目录（~/.gemini/config），自动化与隔离演练严禁触碰主配置目录。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请传入显式隔离临时目录（例如临时目录下的 plugins/ 与 data/ 子目录）。",
        });
      }
    }
  }

  return resolved;
}

/**
 * Guard against accidentally targeting user workspace outputs or external CLI / browser
 * credential directories when removing plugin installation or private state files.
 */
export function assertSafeUninstallDeletionTarget(params: {
  deletionPath: string;
  label: string;
  projectWorkspacePaths?: readonly string[];
  externalToolDirs?: readonly string[];
  allowRealUserConfigDir?: boolean;
}): string {
  const resolved = assertIsolatedTargetPath(params.deletionPath, params.label, {
    allowRealUserConfigDir: params.allowRealUserConfigDir,
  });

  // Never allow deleting filesystem root or home directory itself
  const parsed = path.parse(resolved);
  if (normalizeForComparison(resolved) === normalizeForComparison(parsed.root)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `安全拦截：禁止删除磁盘根目录（${params.label}）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请检查隔离插件安装目录路径。",
    });
  }

  const home = os.homedir();
  if (home && normalizeForComparison(resolved) === normalizeForComparison(home)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `安全拦截：禁止删除用户主目录（${params.label}）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请传入具体的隔离插件子目录。",
    });
  }

  for (const ws of params.projectWorkspacePaths ?? []) {
    if (!ws || !ws.trim()) continue;
    const resolvedWs = path.resolve(ws.trim());
    if (isSameOrChildPath(resolved, resolvedWs) || isSameOrChildPath(resolvedWs, resolved)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `安全拦截：卸载清理目标（${params.label}）与用户项目工作区重叠，已阻止删除以保护用户素材与产物。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "卸载仅可清理独立的隔离插件目录，严禁触碰项目工作区下的 AIHub/outputs。",
      });
    }
  }

  for (const extDir of params.externalToolDirs ?? []) {
    if (!extDir || !extDir.trim()) continue;
    const resolvedExt = path.resolve(extDir.trim());
    if (isSameOrChildPath(resolved, resolvedExt) || isSameOrChildPath(resolvedExt, resolved)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `安全拦截：卸载清理目标（${params.label}）与外部工具凭据目录重叠，已阻止误删外部工具授权。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "外部工具（colab CLI / gflow-cli / 浏览器）的登录凭据应由原工具自行管理，AI Hub 卸载绝不触碰。",
      });
    }
  }

  // Known external tool credential path patterns
  const lowerSlash = resolved.replace(/\\/g, "/").toLowerCase();
  const forbiddenExternalMarkers = [
    "/.config/colab",
    "/.local/share/colab",
    "/colab-cli",
    "/.config/gflow",
    "/gflow-cli",
    "/google/chrome/user data",
    "/microsoft/edge/user data",
  ];
  for (const marker of forbiddenExternalMarkers) {
    if (lowerSlash.includes(marker)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `安全拦截：卸载目标命中受保护的外部工具凭据或浏览器资料目录（${params.label}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请勿将外部工具配置或浏览器目录作为插件安装目录。",
      });
    }
  }

  return resolved;
}

/**
 * Prevents Zip Slip path traversal when extracting archive entries into an isolated plugin directory.
 */
export function resolveSafeZipEntryPath(baseDir: string, entryName: string): string {
  const cleanName = entryName.replace(/\\/g, "/");
  if (
    !cleanName ||
    cleanName.startsWith("/") ||
    cleanName.includes("\0") ||
    /^[a-zA-Z]:/.test(cleanName) ||
    cleanName.split("/").some((segment) => segment === "..")
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `压缩包内包含非法或越界路径条目：${entryName}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请核验安装包完整性与来源，切勿解压未经校验的压缩包。",
    });
  }

  const resolvedBase = path.resolve(baseDir);
  const target = path.resolve(resolvedBase, ...cleanName.split("/"));
  if (!isSameOrChildPath(target, resolvedBase)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `压缩包条目企图逃逸目标安装目录：${entryName}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "已中止解压操作。",
    });
  }
  return target;
}
