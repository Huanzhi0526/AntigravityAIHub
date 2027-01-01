import fs from "node:fs";
import path from "node:path";
import { sanitizeDisplayText } from "../../shared/index.js";
import { FLOW_ENV_KEYS, GFLOW_BASELINE_VERSION } from "./constants.js";
import type {
  FlowAdapterOptions,
  FlowExecutableLocator,
  FlowExecutableProbeResult,
  FlowVersionCheckResult,
} from "./types.js";

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const SHELL_WRAPPER_EXT_RE = /\.(?:cmd|bat|ps1|vbs|js|mjs|sh)$/i;
const SEMVER_RE = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/;

function isTruthyFlag(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function isFalsyFlag(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off";
}

function isFlowDisabled(options: FlowAdapterOptions, env: NodeJS.ProcessEnv): boolean {
  if (options.disabled === true) {
    return true;
  }
  if (options.disabled === false) {
    return false;
  }
  if (isTruthyFlag(env[FLOW_ENV_KEYS.DISABLED])) {
    return true;
  }
  if (isFalsyFlag(env[FLOW_ENV_KEYS.ENABLED])) {
    return true;
  }
  return false;
}

function validateSafeLocalPath(raw: string): { valid: boolean; reason?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, reason: "配置路径为空。" };
  }
  if (URL_SCHEME_RE.test(trimmed)) {
    return { valid: false, reason: "拒绝 URL 形式的 gflow 路径配置。" };
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { valid: false, reason: "配置路径包含非法控制字符。" };
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes("..")) {
    return { valid: false, reason: "拒绝包含上级目录穿越（..）的 gflow 路径配置。" };
  }
  return { valid: true };
}

function isExistingRegularFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function checkExecutableCandidate(
  candidatePath: string,
  platform: NodeJS.Platform,
): { ok: boolean; warning?: string } {
  if (!isExistingRegularFile(candidatePath)) {
    return { ok: false };
  }
  if (platform === "win32" && SHELL_WRAPPER_EXT_RE.test(candidatePath)) {
    return {
      ok: false,
      warning:
        "检测到脚本包装器后缀（.cmd/.bat/.ps1 等），出于安全与禁用 shell 约束已拒绝；Windows 请指向 uv/venv 隔离生成的原生 gflow.exe。",
    };
  }
  return { ok: true };
}

function probeDirectoryForGflow(
  dirPath: string,
  platform: NodeJS.Platform,
): { executablePath: string | null; relativeLabel: string | null; warning?: string } {
  const relCandidates =
    platform === "win32"
      ? [
          ["current", "Scripts", "gflow.exe"],
          ["current", "venv", "Scripts", "gflow.exe"],
          ["venv", "Scripts", "gflow.exe"],
          ["Scripts", "gflow.exe"],
          ["bin", "gflow.exe"],
          ["gflow.exe"],
        ]
      : [
          ["current", "bin", "gflow"],
          ["current", "venv", "bin", "gflow"],
          ["venv", "bin", "gflow"],
          ["bin", "gflow"],
          ["gflow"],
        ];

  for (const parts of relCandidates) {
    const full = path.join(dirPath, ...parts);
    const check = checkExecutableCandidate(full, platform);
    if (check.ok) {
      return {
        executablePath: path.resolve(full),
        relativeLabel: parts.join("/"),
      };
    }
    if (check.warning) {
      return {
        executablePath: null,
        relativeLabel: null,
        warning: check.warning,
      };
    }
  }

  return { executablePath: null, relativeLabel: null };
}

function probePathEnvForGflow(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): { executablePath: string | null; filename: string | null } {
  const rawPath = env.PATH ?? env.Path ?? "";
  if (!rawPath) {
    return { executablePath: null, filename: null };
  }
  const delimiter = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? ["gflow.exe"] : ["gflow"];

  for (const dir of rawPath.split(delimiter)) {
    const trimmed = dir.trim().replace(/^"+|"+$/g, "");
    if (!trimmed) {
      continue;
    }
    for (const name of names) {
      const full = path.join(trimmed, name);
      if (checkExecutableCandidate(full, platform).ok) {
        return { executablePath: path.resolve(full), filename: name };
      }
    }
  }
  return { executablePath: null, filename: null };
}

export class DefaultFlowExecutableLocator implements FlowExecutableLocator {
  private readonly options: FlowAdapterOptions;

  constructor(options: FlowAdapterOptions = {}) {
    this.options = options;
  }

  locate(): FlowExecutableProbeResult {
    const env = this.options.env ?? process.env;
    const platform = this.options.platform ?? process.platform;

    if (isFlowDisabled(this.options, env)) {
      return {
        found: false,
        disabled: true,
        executablePath: null,
        source: "disabled",
        locationLabel: "已按配置单独禁用 Flow 接入",
      };
    }

    const warnings: string[] = [];

    // 1. Explicit executablePath option or AI_HUB_GFLOW_BIN env
    const explicitBin = this.options.executablePath?.trim() || env[FLOW_ENV_KEYS.BIN]?.trim();
    const explicitBinSource = this.options.executablePath?.trim() ? "option_bin" : "env_bin";
    if (explicitBin) {
      const valid = validateSafeLocalPath(explicitBin);
      if (!valid.valid) {
        return {
          found: false,
          disabled: false,
          executablePath: null,
          source: "none",
          locationLabel: `隔离可执行路径配置无效（${FLOW_ENV_KEYS.BIN}）`,
          warning: valid.reason,
        };
      }
      const resolved = path.resolve(explicitBin);
      const check = checkExecutableCandidate(resolved, platform);
      if (check.ok) {
        const base = sanitizeDisplayText(path.basename(resolved), 48);
        return {
          found: true,
          disabled: false,
          executablePath: resolved,
          source: explicitBinSource,
          locationLabel:
            explicitBinSource === "env_bin"
              ? `隔离环境变量 ${FLOW_ENV_KEYS.BIN}（${base}）`
              : `隔离配置指定可执行文件（${base}）`,
        };
      }
      warnings.push(
        check.warning ??
          `配置的 ${FLOW_ENV_KEYS.BIN} 指向的可执行文件不存在，未回退执行任意命令。`,
      );
      return {
        found: false,
        disabled: false,
        executablePath: null,
        source: "none",
        locationLabel: `隔离配置路径未找到可执行文件（${FLOW_ENV_KEYS.BIN}）`,
        warning: warnings.join(" "),
      };
    }

    // 2. Explicit isolatedDir option or AI_HUB_GFLOW_DIR env
    const isolatedDir = this.options.isolatedDir?.trim() || env[FLOW_ENV_KEYS.DIR]?.trim();
    const isolatedDirSource = this.options.isolatedDir?.trim() ? "option_dir" : "env_dir";
    if (isolatedDir) {
      const valid = validateSafeLocalPath(isolatedDir);
      if (!valid.valid) {
        return {
          found: false,
          disabled: false,
          executablePath: null,
          source: "none",
          locationLabel: `隔离目录配置无效（${FLOW_ENV_KEYS.DIR}）`,
          warning: valid.reason,
        };
      }
      const probed = probeDirectoryForGflow(path.resolve(isolatedDir), platform);
      if (probed.executablePath) {
        return {
          found: true,
          disabled: false,
          executablePath: probed.executablePath,
          source: isolatedDirSource,
          locationLabel:
            isolatedDirSource === "env_dir"
              ? `隔离目录 ${FLOW_ENV_KEYS.DIR}（${probed.relativeLabel}）`
              : `隔离安装目录（${probed.relativeLabel}）`,
        };
      }
      return {
        found: false,
        disabled: false,
        executablePath: null,
        source: "none",
        locationLabel: `隔离目录中未找到 gflow 可执行文件（${FLOW_ENV_KEYS.DIR}）`,
        warning:
          probed.warning ??
          "指定的隔离目录内未找到 gflow 可执行文件（预期位于 Scripts/gflow.exe 或 bin/gflow）。",
      };
    }

    // 3. Optional read-only PATH probe (never installs or launches browser)
    const allowPathFallback =
      this.options.allowPathFallback !== false &&
      !isTruthyFlag(env[FLOW_ENV_KEYS.DISABLE_PATH_LOOKUP]);

    if (allowPathFallback) {
      const fromPath = probePathEnvForGflow(env, platform);
      if (fromPath.executablePath) {
        return {
          found: true,
          disabled: false,
          executablePath: fromPath.executablePath,
          source: "path",
          locationLabel: `本机 PATH（${fromPath.filename}，建议迁移至 uv 隔离环境）`,
        };
      }
    }

    return {
      found: false,
      disabled: false,
      executablePath: null,
      source: "none",
      locationLabel: allowPathFallback
        ? "未在隔离配置或本机 PATH 中检测到 gflow-cli"
        : "未配置隔离版 gflow-cli 路径",
    };
  }
}

export function parseGflowVersionOutput(
  stdout: string,
  stderr: string,
  expectedVersion = GFLOW_BASELINE_VERSION,
): FlowVersionCheckResult {
  const combined = `${stdout}\n${stderr}`.trim();
  const match = SEMVER_RE.exec(combined);
  if (!match || !match[1]) {
    return {
      detectedVersion: null,
      versionStatus: "version_unknown",
      warning: `无法从 gflow --version 输出解析版本号（预期评估基线 v${expectedVersion}）。`,
    };
  }

  const detectedVersion = match[1];
  if (detectedVersion === expectedVersion) {
    return {
      detectedVersion,
      versionStatus: "pinned_match",
    };
  }

  return {
    detectedVersion,
    versionStatus: "version_mismatch",
    warning: `检测到 gflow-cli v${detectedVersion}，与已评估基线 v${expectedVersion} 不一致；上游输出结构或行为可能发生变化，请对照官网核对。`,
  };
}
