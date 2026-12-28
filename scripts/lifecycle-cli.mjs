#!/usr/bin/env node
import { register } from "tsx/esm/api";

register();

const lifecycle = await import("../src/lifecycle/index.ts");

function printHelp() {
  process.stdout.write(
    [
      "Antigravity AI Hub 隔离生命周期演练 CLI（严禁触碰用户日常 ~/.gemini/config 主配置目录）",
      "",
      "用法：",
      "  node scripts/lifecycle-cli.mjs verify-package --zip <zipPath>",
      "  node scripts/lifecycle-cli.mjs install --zip <zipPath> --plugins-dir <isolatedPluginsDir>",
      "  node scripts/lifecycle-cli.mjs prepare-upgrade --plugins-dir <isolatedPluginsDir> --data-dir <isolatedDataDir> --backup-dir <isolatedBackupRoot> [--compatible-zip <zipPath>]",
      "  node scripts/lifecycle-cli.mjs rollback --plugins-dir <isolatedPluginsDir> --data-dir <isolatedDataDir> --backup-dir <specificBackupDir> [--compatible-zip <zipPath>]",
      "  node scripts/lifecycle-cli.mjs preflight-uninstall --plugins-dir <isolatedPluginsDir> --data-dir <isolatedDataDir>",
      "  node scripts/lifecycle-cli.mjs uninstall --plugins-dir <isolatedPluginsDir> --data-dir <isolatedDataDir> [--handback-ack-ids id1,id2 --confirm-handback] [--remove-private-data]",
      "",
      "安全红线：所有命令默认拒绝任何位于 %USERPROFILE%\\.gemini\\config 或 config.json 的目标路径。",
    ].join("\n") + "\n",
  );
}

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (!token.startsWith("--")) continue;
    const eqIdx = token.indexOf("=");
    if (eqIdx > 2) {
      flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
    } else {
      const key = token.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    }
  }
  return flags;
}

function requireFlag(flags, key) {
  const val = flags[key];
  if (typeof val !== "string" || !val.trim()) {
    throw new Error(`缺少必需参数 --${key}`);
  }
  return val.trim();
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return;
  }

  const flags = parseFlags(rest);

  if (command === "verify-package") {
    const zipPath = requireFlag(flags, "zip");
    const result = lifecycle.verifyPluginPackageZip(zipPath);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.valid) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "install") {
    const zipPath = requireFlag(flags, "zip");
    const pluginsDir = requireFlag(flags, "plugins-dir");
    const result = lifecycle.installPluginIsolated({
      zipPath,
      pluginsDir,
      overwriteExisting: flags.overwrite !== "false",
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "prepare-upgrade") {
    const pluginsDir = requireFlag(flags, "plugins-dir");
    const dataDir = requireFlag(flags, "data-dir");
    const backupRootDir = requireFlag(flags, "backup-dir");
    const compatibleZipPath =
      typeof flags["compatible-zip"] === "string" ? flags["compatible-zip"] : undefined;
    const result = await lifecycle.prepareUpgrade({
      pluginsDir,
      dataDir,
      backupRootDir,
      compatibleZipPath,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "rollback") {
    const pluginsDir = requireFlag(flags, "plugins-dir");
    const dataDir = requireFlag(flags, "data-dir");
    const backupDir = requireFlag(flags, "backup-dir");
    const compatibleZipPath =
      typeof flags["compatible-zip"] === "string" ? flags["compatible-zip"] : undefined;
    const result = lifecycle.rollbackAfterFailedUpgrade({
      pluginsDir,
      dataDir,
      backupDir,
      compatibleZipPath,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "preflight-uninstall") {
    const pluginsDir = requireFlag(flags, "plugins-dir");
    const dataDir = requireFlag(flags, "data-dir");
    const result = lifecycle.preflightUninstall({ pluginsDir, dataDir });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "uninstall") {
    const pluginsDir = requireFlag(flags, "plugins-dir");
    const dataDir = requireFlag(flags, "data-dir");
    const ackRaw =
      typeof flags["handback-ack-ids"] === "string" ? flags["handback-ack-ids"] : "";
    const ackIds = ackRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const handbackConfirmation =
      flags["confirm-handback"] === true || ackIds.length > 0
        ? {
            confirmedByUser: true,
            acknowledgedResourceIds: ackIds,
            acknowledgedManualReleaseResponsibility: true,
          }
        : undefined;

    const result = lifecycle.executeIsolatedUninstall({
      pluginsDir,
      dataDir,
      handbackConfirmation,
      removePluginPrivateData: flags["remove-private-data"] === true,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  throw new Error(`未知子命令：${command}`);
}

main().catch((error) => {
  const payload =
    error && typeof error === "object" && "toPayload" in error && typeof error.toPayload === "function"
      ? error.toPayload()
      : { code: "LIFECYCLE_ERROR", message: error instanceof Error ? error.message : String(error) };
  process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exit(1);
});
