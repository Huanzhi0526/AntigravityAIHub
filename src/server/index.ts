import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  AdapterRegistry,
  AiStudioAdapter,
  AiStudioAutoPlaygroundDriver,
  AiStudioStore,
  ColabCombinedStepDriver,
  ColabLongJobDriver,
  ColabRuntimeLedger,
  ColabShortJobDriver,
  FlowCombinedStepDriver,
  FlowImageStepDriver,
  FlowVideoStepDriver,
  ProcessColabExecRunner,
  createColabAdapter,
  createFlowAdapter,
  createLoopbackPlaygroundBridgeFromEnv,
} from "../adapters/index.js";
import { syncLifecycleStateFromDiskToDb } from "../lifecycle/lockdown.js";
import { PolicyEngine, isColabLongJobStep } from "../policy/index.js";
import { HubDatabase } from "../storage/index.js";
import { CompositeStepDriver, SimulatedStepDriver } from "../worker/index.js";
import { createHubMcpServer } from "./mcp-server.js";
import { HUB_VERSION, HubService } from "./snapshot.js";

function resolveServiceClock(): (() => Date) | undefined {
  const rawIso = process.env.AI_HUB_TEST_CLOCK_ISO?.trim();
  const offsetFile = process.env.AI_HUB_TEST_CLOCK_OFFSET_FILE?.trim();
  if (!rawIso && !offsetFile) {
    return undefined;
  }
  const parsedMs = rawIso ? Date.parse(rawIso) : Date.now();
  const baseMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
  const startedRealMs = Date.now();
  return () => {
    let extraOffsetMs = 0;
    if (offsetFile && fs.existsSync(offsetFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(offsetFile, "utf-8")) as {
          offsetMs?: unknown;
        };
        if (typeof parsed.offsetMs === "number" && Number.isFinite(parsed.offsetMs)) {
          extraOffsetMs = parsed.offsetMs;
        }
      } catch {
        // Ignore transient write while test updates offset file
      }
    }
    return new Date(baseMs + (Date.now() - startedRealMs) + extraOffsetMs);
  };
}

function parseOptionalPositiveIntEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export interface CliConfig {
  dataDir: string;
  panelHtmlPath?: string;
  showHelp: boolean;
  showVersion: boolean;
}

export function parseCliArgs(argv: readonly string[]): CliConfig {
  let dataDir = process.env.AI_HUB_DATA_DIR?.trim() || "";
  let panelHtmlPath = process.env.AI_HUB_PANEL_HTML?.trim() || undefined;
  let showHelp = false;
  let showVersion = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      showHelp = true;
    } else if (arg === "--version" || arg === "-v") {
      showVersion = true;
    } else if (arg.startsWith("--data-dir=") || arg.startsWith("--data_dir=")) {
      dataDir = arg.slice(arg.indexOf("=") + 1).trim();
    } else if ((arg === "--data-dir" || arg === "--data_dir") && i + 1 < argv.length) {
      dataDir = (argv[i + 1] ?? "").trim();
      i += 1;
    } else if (arg.startsWith("--panel-html=")) {
      panelHtmlPath = arg.slice("--panel-html=".length).trim();
    } else if (arg === "--panel-html" && i + 1 < argv.length) {
      panelHtmlPath = (argv[i + 1] ?? "").trim();
      i += 1;
    }
  }

  if (!dataDir) {
    dataDir = path.join(os.tmpdir(), "antigravity-ai-hub-data");
  }

  return {
    dataDir: path.resolve(dataDir),
    panelHtmlPath: panelHtmlPath ? path.resolve(panelHtmlPath) : undefined,
    showHelp,
    showVersion,
  };
}

async function main(): Promise<void> {
  const config = parseCliArgs(process.argv.slice(2));

  if (config.showVersion) {
    process.stdout.write(`ai-hub-server ${HUB_VERSION}\n`);
    return;
  }
  if (config.showHelp) {
    process.stdout.write(
      [
        `Antigravity AI Hub MCP Server v${HUB_VERSION}`,
        "Usage: node ai-hub-server.mjs [--data-dir=<dir>] [--panel-html=<file>]",
      ].join("\n") + "\n",
    );
    return;
  }

  const clock = resolveServiceClock();
  const db = new HubDatabase(config.dataDir);
  syncLifecycleStateFromDiskToDb(db);
  const colabRuntimeLedger = new ColabRuntimeLedger(db);
  const policyEngine = new PolicyEngine({ db, clock });
  const aiStudioStore = new AiStudioStore(config.dataDir);
  const aiStudioAdapter = new AiStudioAdapter(aiStudioStore);

  const explicitColabCliPath = process.env.AI_HUB_COLAB_CLI_PATH?.trim() || undefined;
  const colabReadOnlyRunner = explicitColabCliPath
    ? new ProcessColabExecRunner({
        locateOptions: { explicitExecutablePath: explicitColabCliPath },
        readOnlyStrict: true,
      })
    : undefined;
  const colabExecRunner = new ProcessColabExecRunner({
    locateOptions: explicitColabCliPath ? { explicitExecutablePath: explicitColabCliPath } : undefined,
    readOnlyStrict: false,
  });

  const adapters = new AdapterRegistry([
    createColabAdapter({
      ...(colabReadOnlyRunner ? { runner: colabReadOnlyRunner } : {}),
      ownedRuntimeLookup: colabRuntimeLedger.asOwnedRuntimeLookup(),
      cacheFilePath: path.join(config.dataDir, "colab-readonly-cache.json"),
      freshTtlMs: explicitColabCliPath ? 0 : undefined,
    }),
    createFlowAdapter(),
    aiStudioAdapter,
  ]);
  const simulatedFallback = new SimulatedStepDriver({
    remoteStorePath: path.join(config.dataDir, "simulated-remote-ledger.json"),
  });

  const forceColabCliDriver =
    process.env.AI_HUB_COLAB_EXEC_DRIVER?.trim().toLowerCase() === "cli" ||
    Boolean(explicitColabCliPath);

  const rawTargetPlatform = process.env.AI_HUB_COLAB_TARGET_PLATFORM?.trim();
  const targetPlatform =
    rawTargetPlatform === "win32" || rawTargetPlatform === "linux" || rawTargetPlatform === "darwin"
      ? rawTargetPlatform
      : process.platform;

  const colabShortJobDriver = new ColabShortJobDriver({
    db,
    policyEngine,
    runtimeLedger: colabRuntimeLedger,
    runner: colabExecRunner,
    stagingRootDir: path.join(config.dataDir, "colab-staging"),
    targetPlatform,
    controlTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_CONTROL_TIMEOUT_MS"),
    provisionTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_PROVISION_TIMEOUT_MS"),
    transferTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_TRANSFER_TIMEOUT_MS"),
    execTimeoutMsOverride: parseOptionalPositiveIntEnv("AI_HUB_COLAB_EXEC_TIMEOUT_MS"),
    stopTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_STOP_TIMEOUT_MS"),
    clock,
  });

  const colabLongJobDriver = new ColabLongJobDriver({
    db,
    policyEngine,
    runtimeLedger: colabRuntimeLedger,
    runner: colabExecRunner,
    stagingRootDir: path.join(config.dataDir, "colab-long-staging"),
    targetPlatform,
    controlTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_CONTROL_TIMEOUT_MS"),
    provisionTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_PROVISION_TIMEOUT_MS"),
    transferTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_TRANSFER_TIMEOUT_MS"),
    stopTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_STOP_TIMEOUT_MS"),
    heartbeatIntervalMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_HEARTBEAT_MS"),
    gracefulSaveWindowMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_GRACEFUL_SAVE_MS"),
    boundedDownloadWindowMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_BOUNDED_DOWNLOAD_MS"),
    sleepJumpThresholdMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_SLEEP_JUMP_THRESHOLD_MS"),
    clock,
  });

  const colabCombinedDriver = new ColabCombinedStepDriver({
    shortDriver: colabShortJobDriver,
    longDriver: colabLongJobDriver,
    runtimeLedger: colabRuntimeLedger,
  });

  const flowImageDriver = new FlowImageStepDriver({
    db,
    policyEngine,
    now: clock,
  });

  const flowVideoDriver = new FlowVideoStepDriver({
    db,
    policyEngine,
    now: clock,
  });

  const flowStepDriver = new FlowCombinedStepDriver({
    imageDriver: flowImageDriver,
    videoDriver: flowVideoDriver,
    fallbackDriver: simulatedFallback,
  });

  // T14 / T17: Default production bridge = null so live online AI Studio auto-submit stays SAFELY DISABLED
  // and honestly reports `handoff_required` unless an explicit 127.0.0.1 loopback test bridge env is configured!
  const loopbackPlaygroundBridge = createLoopbackPlaygroundBridgeFromEnv(process.env);
  const aiStudioAutoDriver = new AiStudioAutoPlaygroundDriver({
    store: aiStudioStore,
    policyEngine,
    bridge: loopbackPlaygroundBridge,
    clock,
  });
  aiStudioAdapter.setAutomationCapabilityProvider((pid) =>
    aiStudioAutoDriver.getAutomationCapability(pid),
  );

  const stepDriver = new CompositeStepDriver({
    fallback: simulatedFallback,
    drivers: {
      colab: colabCombinedDriver,
      flow: flowStepDriver,
      aistudio: aiStudioAutoDriver,
    },
    shouldRoute: ({ platform, projectId, step }) => {
      if (step?.executionChannel === "simulated") {
        return false;
      }
      if (platform === "colab") {
        if (step?.action && step.action !== "colab:run_script") {
          return false;
        }
        if (
          step?.executionChannel === "colab_cli" ||
          forceColabCliDriver ||
          isColabLongJobStep(step)
        ) {
          return true;
        }
        if (!projectId) {
          return false;
        }
        try {
          const storedPolicy = policyEngine.getStoredPolicyState(projectId);
          return Boolean(storedPolicy.colab.windowsExecutionVerified);
        } catch {
          return false;
        }
      }
      if (platform === "flow") {
        if (step?.action === "flow:generate_video") {
          return flowVideoDriver.isConfigured() || flowVideoDriver.isDisabled();
        }
        if (step?.action !== undefined && step.action !== "flow:generate_image") {
          return false;
        }
        return flowImageDriver.isConfigured() || flowImageDriver.isDisabled();
      }
      if (platform === "aistudio") {
        if (!step) {
          return false;
        }
        return aiStudioAutoDriver.shouldHandleStep(step);
      }
      return false;
    },
  });

  const service = new HubService({
    db,
    adapters,
    aiStudio: aiStudioAdapter,
    policyEngine,
    stepDriver,
    colabRuntimeLedger,
    clock,
    trustedWorkspaceEnv: process.env.AI_HUB_TRUSTED_WORKSPACE,
    getFlowVideoDisabledState: () => ({
      disabled: flowVideoDriver.isDisabled(),
      reason: flowVideoDriver.getDisabledReason() ?? undefined,
    }),
  });

  // Startup reconciliation hook MUST execute BEFORE serving/scheduling new tasks!
  await service.reconcileOnStartup();

  const handle = serveStdio(
    () =>
      createHubMcpServer({
        service,
        panelLoader: { panelHtmlPath: config.panelHtmlPath },
      }),
    {
      legacy: "serve",
      onerror: (error) => {
        process.stderr.write(`[ai-hub] transport error: ${error.message}\n`);
      },
    },
  );

  let closing = false;
  const shutdown = async (exitReason = "宿主连接断开或进程退出信号"): Promise<void> => {
    if (closing) {
      return;
    }
    closing = true;
    try {
      // Immediately halt all new step dispatch and give in-flight supervision a bounded grace window to reclaim & settle
      await service.handleHostExiting(exitReason, 4000);
    } catch {
      // Best-effort host exit supervision cleanup before transport close
    }
    try {
      await handle.close();
    } finally {
      service.close();
      aiStudioStore.close();
      db.close();
    }
  };

  process.once("SIGINT", () => {
    void shutdown("收到 SIGINT 退出信号").finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown("收到 SIGTERM 退出信号").finally(() => process.exit(0));
  });
  process.stdin.once("end", () => {
    void shutdown("宿主 stdio 连接已断开（EOF）").finally(() => process.exit(0));
  });
}

void main().catch((error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[ai-hub] fatal startup error: ${msg}\n`);
  process.exit(1);
});
