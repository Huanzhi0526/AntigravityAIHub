import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ColabCliLocateResult } from "./types.js";

export interface LocateColabCliOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  explicitExecutablePath?: string;
  managedColabRootDir?: string;
  existsSync?: (targetPath: string) => boolean;
}

/**
 * Builds the single shared locator options object used by Hub server startup,
 * read-only adapter, native recognition, and controlled execution runners.
 * Never requires `AI_HUB_COLAB_CLI_PATH` — falls back cleanly to PATH, standard user-local installs,
 * and isolated Hub managed installs (`<dataDir>/managed-tools/colab/current`).
 */
export function resolveColabLocatorOptions(
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    homeDir?: string;
    explicitExecutablePath?: string;
    managedColabRootDir?: string;
  } = {},
): LocateColabCliOptions {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const explicitFromEnv = env.AI_HUB_COLAB_CLI_PATH?.trim() || undefined;
  const explicitExecutablePath = options.explicitExecutablePath?.trim() || explicitFromEnv;
  const managedColabRootDir = options.managedColabRootDir?.trim() || undefined;
  return {
    env,
    platform,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(explicitExecutablePath ? { explicitExecutablePath } : {}),
    ...(managedColabRootDir ? { managedColabRootDir } : {}),
  };
}

interface CandidatePath {
  filePath: string;
  locationLabel: string;
  source: "injected" | "path" | "user_local" | "managed";
}

function getPathModule(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

/**
 * Discovers the local `colab` CLI executable using PATH and standard user-local install conventions.
 * Never hardcodes usernames or personal directory paths, and returns only sanitized location labels.
 */
export function locateColabCli(options: LocateColabCliOptions = {}): ColabCliLocateResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathMod = getPathModule(platform);
  const exists = options.existsSync ?? fs.existsSync;

  const candidates: CandidatePath[] = [];

  if (options.explicitExecutablePath && options.explicitExecutablePath.trim().length > 0) {
    const trimmed = options.explicitExecutablePath.trim();
    const baseName = pathMod.basename(trimmed) || "colab";
    candidates.push({
      filePath: trimmed,
      locationLabel: `指定配置中的 ${baseName}`,
      source: "injected",
    });
  }

  const managedCandidates: CandidatePath[] = [];
  let prioritizeManagedOverIncompatibleLocal = false;
  if (options.managedColabRootDir && pathMod.isAbsolute(options.managedColabRootDir)) {
    const managedRoot = options.managedColabRootDir.trim();
    const currentDir = pathMod.join(managedRoot, "current");
    const receiptFile = pathMod.join(managedRoot, "receipt.json");
    if (!options.existsSync && fs.existsSync(receiptFile)) {
      try {
        const parsedReceipt = JSON.parse(fs.readFileSync(receiptFile, "utf8")) as {
          status?: string;
          strategy?: string;
        };
        if (
          parsedReceipt?.status === "active" &&
          parsedReceipt?.strategy === "install_managed_parallel_keep_user"
        ) {
          prioritizeManagedOverIncompatibleLocal = true;
        }
      } catch {
        // Ignore unreadable receipt metadata during locator scan
      }
    }
    const managedRelPaths =
      platform === "win32"
        ? [
            pathMod.join(currentDir, "venv", "Scripts", "colab.exe"),
            pathMod.join(currentDir, "Scripts", "colab.exe"),
            pathMod.join(currentDir, "colab.exe"),
          ]
        : [
            pathMod.join(currentDir, "venv", "bin", "colab"),
            pathMod.join(currentDir, "bin", "colab"),
            pathMod.join(currentDir, "colab"),
          ];
    for (const mp of managedRelPaths) {
      managedCandidates.push({
        filePath: mp,
        locationLabel: "插件受管目录（managed-tools/colab/current）",
        source: "managed",
      });
    }
  }

  if (prioritizeManagedOverIncompatibleLocal) {
    candidates.push(...managedCandidates);
  }

  const executableNames =
    platform === "win32" ? ["colab.exe", "colab.cmd", "colab"] : ["colab"];

  const rawPath = env.PATH ?? env.Path ?? "";
  const delimiter = platform === "win32" ? ";" : ":";
  const pathDirs = rawPath
    .split(delimiter)
    .map((segment) => segment.trim().replace(/^"(.*)"$/, "$1"))
    .filter((segment) => segment.length > 0 && pathMod.isAbsolute(segment));

  for (const dir of pathDirs) {
    for (const exeName of executableNames) {
      candidates.push({
        filePath: pathMod.join(dir, exeName),
        locationLabel: `PATH 中的 ${exeName}`,
        source: "path",
      });
    }
  }

  const resolvedHome =
    options.homeDir ??
    (platform === "win32"
      ? env.USERPROFILE || env.HOME || os.homedir()
      : env.HOME || env.USERPROFILE || os.homedir());

  if (resolvedHome && pathMod.isAbsolute(resolvedHome)) {
    if (platform === "win32") {
      candidates.push({
        filePath: pathMod.join(resolvedHome, ".local", "bin", "colab.exe"),
        locationLabel: "用户工具目录（~/.local/bin/colab.exe）",
        source: "user_local",
      });
      candidates.push({
        filePath: pathMod.join(resolvedHome, ".local", "bin", "colab.cmd"),
        locationLabel: "用户工具目录（~/.local/bin/colab.cmd）",
        source: "user_local",
      });
    } else {
      candidates.push({
        filePath: pathMod.join(resolvedHome, ".local", "bin", "colab"),
        locationLabel: "用户工具目录（~/.local/bin/colab）",
        source: "user_local",
      });
      candidates.push({
        filePath: "/usr/local/bin/colab",
        locationLabel: "系统工具目录（/usr/local/bin/colab）",
        source: "user_local",
      });
    }
  }

  if (platform === "win32") {
    const uvBaseDirs: Array<{ dir: string | undefined; label: string }> = [
      { dir: env.APPDATA, label: "uv 工具目录（AppData/uv/tools/google-colab-cli）" },
      { dir: env.LOCALAPPDATA, label: "uv 工具目录（LocalAppData/uv/tools/google-colab-cli）" },
    ];
    for (const item of uvBaseDirs) {
      if (item.dir && pathMod.isAbsolute(item.dir)) {
        candidates.push({
          filePath: pathMod.join(item.dir, "uv", "tools", "google-colab-cli", "Scripts", "colab.exe"),
          locationLabel: item.label,
          source: "user_local",
        });
      }
    }
  }

  if (!prioritizeManagedOverIncompatibleLocal && managedCandidates.length > 0) {
    candidates.push(...managedCandidates);
  }

  const seen = new Set<string>();
  const usingDefaultExists = !options.existsSync;
  for (const candidate of candidates) {
    const key = platform === "win32" ? candidate.filePath.toLowerCase() : candidate.filePath;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    try {
      if (exists(candidate.filePath)) {
        if (usingDefaultExists) {
          try {
            if (!fs.statSync(candidate.filePath).isFile()) {
              continue;
            }
          } catch {
            continue;
          }
        }
        return {
          found: true,
          executablePath: candidate.filePath,
          locationLabel: candidate.locationLabel,
          source: candidate.source,
        };
      }
    } catch {
      // Ignore inaccessible directories during discovery
    }
  }

  return {
    found: false,
    locationLabel: "未检测到本机 colab 可执行文件",
    checkedHints: platform === "win32" ? ["PATH", "~/.local/bin/", "uv tools"] : ["PATH", "~/.local/bin/", "/usr/local/bin/"],
  };
}
