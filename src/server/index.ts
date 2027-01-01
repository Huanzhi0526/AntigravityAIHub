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
  ColabManagedInstaller,
  COLAB_PINNED_RELEASE,
  NodeColabManagedInstallerTransport,
  ColabReadOnlyAdapter,
  ColabRuntimeLedger,
  ColabShortJobDriver,
  ColabStartEligibilityEvaluator,
  // R08 (#56)
  ColabSupervisedVerifyService,
  // R09 (#57)
  ColabDailyRuntimeManager,
  // R11 (#59)
  ColabScriptNotebookRunner,
  // V10 (#30)
  ColabStandaloneRuntimeDriver,
  // V11 (#31)
  ColabFileBrowserService,
  // R10 (#58)
  ColabRealFileRoundtripService,
  // V12 (#32)
  ColabRuntimeReuseDriver,
  // Issue #81 Stage 03: Unified Flow command selector & formal packaged wiring
  FlowCommandSelector,
  FlowCombinedStepDriver,
  FlowImageQuotaManager,
  FlowImageStepDriver,
  FlowVideoStepDriver,
  NodeFlowManagedSetupTransport,
  ProcessColabExecRunner,
  createColabAdapter,
  createFlowAdapter,
  createLoopbackPlaygroundBridgeFromEnv,
  createNodeFlowImageEditorDriver,
  createNodeFlowRealEditDriver,
  createNodeFlowVideoEditCloudExecutor,
  evaluateFlowVideoLimitAndPoolGuard,
  locateColabCli,
  resolveColabLocatorOptions,
} from "../adapters/index.js";
import { syncLifecycleStateFromDiskToDb } from "../lifecycle/lockdown.js";
import { PolicyEngine, isColabLongJobStep } from "../policy/index.js";
import {
  EXECUTION_CHANNEL_KIND_LABELS,
  HUB_ERROR_CODES,
  type StepExecutionChannelInfo,
} from "../shared/index.js";
import { HubDatabase } from "../storage/index.js";
import {
  CompositeStepDriver,
  SimulatedStepDriver,
  buildDefaultStepExecutionChannel,
} from "../worker/index.js";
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
  const rawTargetPlatform = process.env.AI_HUB_COLAB_TARGET_PLATFORM?.trim();
  const targetPlatform =
    rawTargetPlatform === "win32" || rawTargetPlatform === "linux" || rawTargetPlatform === "darwin"
      ? rawTargetPlatform
      : process.platform;

  // R02 (#50) + 0.4 Stage 03 (#82): Single unified Colab locator used by server startup, read-only adapter, and runners.
  // Reuses compatible local CLI first (PATH / user-local / uv tools) and auto-discovers Hub managed install without restart.
  const managedColabRootDir = path.join(config.dataDir, "managed-tools", "colab");
  const sharedColabLocateOptions = resolveColabLocatorOptions({
    env: process.env,
    platform: targetPlatform,
    explicitExecutablePath: explicitColabCliPath,
    managedColabRootDir,
  });

  const colabReadOnlyRunner = new ProcessColabExecRunner({
    locateOptions: sharedColabLocateOptions,
    readOnlyStrict: true,
  });
  const colabExecRunner = new ProcessColabExecRunner({
    locateOptions: sharedColabLocateOptions,
    readOnlyStrict: false,
  });

  // Issue #81 Stage 02: Single authoritative Colab start eligibility evaluator shared by
  // PolicyEngine, CompositeStepDriver, standalone, daily, short-job, long-job, and HubService.
  const colabVerifyMode =
    process.env.AI_HUB_COLAB_VERIFY_MODE?.trim().toLowerCase() === "controlled_fake_cli"
      ? "controlled_fake_cli"
      : "real_live_verified";
  const colabEligibilityEvaluator = new ColabStartEligibilityEvaluator({
    db,
    policyEngine,
    runner: colabExecRunner,
    allowControlledTestEvidence: colabVerifyMode === "controlled_fake_cli",
    clock,
  });
  const colabAdapter = createColabAdapter({
    runner: colabReadOnlyRunner,
    ownedRuntimeLookup: colabRuntimeLedger.asOwnedRuntimeLookup(),
    cacheFilePath: path.join(config.dataDir, "colab-readonly-cache.json"),
    freshTtlMs: explicitColabCliPath ? 0 : undefined,
    platform: targetPlatform,
  });

  policyEngine.setColabEligibilityChecker((req) => {
    const liveLocated = locateColabCli(sharedColabLocateOptions);
    const cliDetected = liveLocated.found || Boolean(explicitColabCliPath);
    const colabExecPath =
      (liveLocated.found ? liveLocated.executablePath : null) ?? explicitColabCliPath ?? null;
    const observedVer =
      colabAdapter instanceof ColabReadOnlyAdapter
        ? colabAdapter.getLastObservedVersion(colabExecPath)
        : { probed: false, version: null };
    const elig = colabEligibilityEvaluator.evaluateSync({
      projectId: req.projectId,
      requiredAction: req.requiredAction,
      requestedHardware: req.requestedHardware,
      legacyWindowsBooleanFlag: req.legacyWindowsBooleanFlag,
      locatedCli: cliDetected
        ? {
            found: true,
            executablePath: colabExecPath,
            source: liveLocated.found ? liveLocated.source : null,
            version: observedVer.probed ? observedVer.version : null,
            versionProbeAttempted: observedVer.probed,
          }
        : { found: false, executablePath: null, source: null, version: null },
    });
    return {
      canLaunchNormal: elig.canLaunchNormal,
      blockingCode: elig.blockingCode,
      blockingReason: elig.blockingReason,
      nextAction: elig.nextAction,
    };
  });

  // Issue #81 Stage 03: Single authoritative Flow command selector & shared quota manager.
  // Default packaged server ALWAYS selects `gflow_0_124_0` (legacy_0_2 only via explicit opt-in).
  const managedFlowRootDir = path.join(config.dataDir, "managed-tools", "flow");
  const flowCommandSelector = new FlowCommandSelector({
    env: process.env,
    platform: targetPlatform,
    managedFlowRootDir,
  });
  const flowSelected = flowCommandSelector.resolveExecutable();
  const flowRealCliExecutor = flowSelected.found ? flowCommandSelector.createCliExecutor() : undefined;
  const flowRealExePath = flowSelected.found
    ? (flowSelected.nodeScriptPath ?? flowSelected.executablePath)
    : null;
  const flowImageQuotaManager = new FlowImageQuotaManager({ db, now: clock });
  const flowImageEditR15OutDir = path.join(config.dataDir, "artifacts", "flow-image-edits-r15");
  const flowImageEditDriver =
    flowRealExePath && flowRealCliExecutor
      ? createNodeFlowImageEditorDriver({
          executablePath: flowRealExePath,
          executor: flowRealCliExecutor,
          managedRootDir: managedFlowRootDir,
          outRootDir: flowImageEditR15OutDir,
        })
      : undefined;
  const flowImageEditR15Driver =
    flowRealExePath && flowRealCliExecutor
      ? createNodeFlowRealEditDriver({
          executablePath: flowRealExePath,
          executor: flowRealCliExecutor,
          managedRootDir: managedFlowRootDir,
          outRootDir: flowImageEditR15OutDir,
        })
      : null;
  const flowVideoEditCloudExecutor =
    flowRealExePath && flowRealCliExecutor
      ? createNodeFlowVideoEditCloudExecutor({
          executablePath: flowRealExePath,
          executor: flowRealCliExecutor,
          managedRootDir: managedFlowRootDir,
        })
      : null;

  const flowAdapter = createFlowAdapter({
    locator: flowCommandSelector,
    managedRootDir: managedFlowRootDir,
    contractMode: flowCommandSelector.contractMode,
    platform: targetPlatform,
    env: process.env,
  });
  const adapters = new AdapterRegistry([
    colabAdapter,
    flowAdapter,
    aiStudioAdapter,
  ]);
  const simulatedFallback = new SimulatedStepDriver({
    remoteStorePath: path.join(config.dataDir, "simulated-remote-ledger.json"),
  });

  // Read-only auto-discovery MUST NEVER unlock execution/start/stop automatically (pending R08 verification).
  const forceColabCliDriver =
    process.env.AI_HUB_COLAB_EXEC_DRIVER?.trim().toLowerCase() === "cli" ||
    Boolean(explicitColabCliPath);

  const colabShortJobDriver = new ColabShortJobDriver({
    db,
    policyEngine,
    runtimeLedger: colabRuntimeLedger,
    eligibilityEvaluator: colabEligibilityEvaluator,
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
    eligibilityEvaluator: colabEligibilityEvaluator,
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

  // V10 (#30): Standalone script-less Colab runtime driver
  const colabStandaloneDriver = new ColabStandaloneRuntimeDriver({
    db,
    policyEngine,
    runtimeLedger: colabRuntimeLedger,
    eligibilityEvaluator: colabEligibilityEvaluator,
    runner: colabExecRunner,
    targetPlatform,
    controlTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_CONTROL_TIMEOUT_MS"),
    provisionTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_PROVISION_TIMEOUT_MS"),
    stopTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_STOP_TIMEOUT_MS"),
    clock,
  });

  // V12 (#32): Manual Colab runtime reuse driver (scripts & notebooks, zero silent re-provision!)
  const colabReuseDriver = new ColabRuntimeReuseDriver({
    db,
    policyEngine,
    runtimeLedger: colabRuntimeLedger,
    standaloneDriver: colabStandaloneDriver,
    runner: colabExecRunner,
    stagingRootDir: path.join(config.dataDir, "colab-reuse-staging"),
    targetPlatform,
    controlTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_CONTROL_TIMEOUT_MS"),
    transferTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_TRANSFER_TIMEOUT_MS"),
    execTimeoutMsOverride: parseOptionalPositiveIntEnv("AI_HUB_COLAB_EXEC_TIMEOUT_MS"),
    clock,
  });

  const colabCombinedDriver = new ColabCombinedStepDriver({
    shortDriver: colabShortJobDriver,
    longDriver: colabLongJobDriver,
    runtimeLedger: colabRuntimeLedger,
    // V10 (#30)
    standaloneDriver: colabStandaloneDriver,
    // V12 (#32)
    reuseDriver: colabReuseDriver,
  });

  // V11 (#31): Verified Colab runtime file browser & transfer service
  const colabFileBrowser = new ColabFileBrowserService({
    db,
    policyEngine,
    standaloneLedger: colabStandaloneDriver.standaloneLedger,
    runner: colabExecRunner,
    controlTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_CONTROL_TIMEOUT_MS"),
    transferTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_TRANSFER_TIMEOUT_MS"),
    clock,
  });

  // R10 (#58): Real google-colab-cli 0.8.1 plain-text ls, safe roundtrip & independent Drive auth
  const colabFileRoundtripService = new ColabRealFileRoundtripService({
    db,
    policyEngine,
    runner: colabExecRunner,
    controlTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_CONTROL_TIMEOUT_MS"),
    transferTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_TRANSFER_TIMEOUT_MS"),
    clock,
  });

  // R07 (#55) + 0.4 Stage 03 (#82): Isolated managed Colab CLI (google-colab-cli==0.8.1) staged installer.
  // Never downloads automatically on startup; executes SHA-256 verified staging install only after explicit user confirmation.
  const loopbackWheelOverride = process.env.AI_HUB_COLAB_INSTALLER_WHEEL_URL?.trim();
  const loopbackWheelShaOverride = process.env.AI_HUB_COLAB_INSTALLER_LOOPBACK_SHA256?.trim();
  const isLoopbackColabMirror =
    Boolean(loopbackWheelOverride) &&
    /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(loopbackWheelOverride ?? "");
  const colabManagedInstaller = new ColabManagedInstaller({
    db,
    dataDir: config.dataDir,
    transport: new NodeColabManagedInstallerTransport({
      dataDir: config.dataDir,
      env: process.env,
      targetPlatform,
    }),
    pinnedRelease:
      isLoopbackColabMirror && loopbackWheelShaOverride && /^[0-9a-f]{64}$/i.test(loopbackWheelShaOverride)
        ? { ...COLAB_PINNED_RELEASE, wheelSha256: loopbackWheelShaOverride.toLowerCase() }
        : COLAB_PINNED_RELEASE,
    locatorOptions: sharedColabLocateOptions,
    recognitionRunner: colabReadOnlyRunner,
    targetPlatform,
    clock,
  });

  // R08 (#56): One-time supervised Colab first-launch verification service sharing unified locator runner.
  const colabSupervisedVerifyService = new ColabSupervisedVerifyService({
    db,
    runner: colabExecRunner,
    runtimeLedger: colabRuntimeLedger,
    targetPlatform,
    verificationMode: colabVerifyMode,
    controlTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_CONTROL_TIMEOUT_MS"),
    provisionTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_PROVISION_TIMEOUT_MS"),
    stopTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_STOP_TIMEOUT_MS"),
    clock,
  });

  // R09 (#57): Daily Colab runtime manager sharing unified locator runner, unified eligibility & R06 ledger.
  const colabDailyRuntimeManager = new ColabDailyRuntimeManager({
    db,
    runner: colabExecRunner,
    supervisedVerifyService: colabSupervisedVerifyService,
    policyEngine,
    eligibilityEvaluator: colabEligibilityEvaluator,
    runtimeLedger: colabRuntimeLedger,
    controlTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_CONTROL_TIMEOUT_MS"),
    provisionTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_PROVISION_TIMEOUT_MS"),
    stopTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_STOP_TIMEOUT_MS"),
    clock,
  });

  // R11 (#59): Approved Python script (.py) & Notebook (.ipynb) runner with live logs & mandatory disposition.
  const colabScriptNotebookRunner = new ColabScriptNotebookRunner({
    db,
    runner: colabExecRunner,
    runtimeLedger: colabRuntimeLedger,
    controlTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_CONTROL_TIMEOUT_MS"),
    transferTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_TRANSFER_TIMEOUT_MS"),
    execTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_EXEC_TIMEOUT_MS"),
    stopTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_COLAB_STOP_TIMEOUT_MS"),
    clock,
  });

  const flowImageDriver = new FlowImageStepDriver({
    db,
    policyEngine,
    locator: flowCommandSelector,
    managedRootDir: managedFlowRootDir,
    quotaManager: flowImageQuotaManager,
    contractMode: flowCommandSelector.contractMode,
    getCommandContract: () => flowAdapter.getLastCommandContract(),
    ensureCommandContract: async () => {
      const liveSel = flowCommandSelector.resolveExecutable();
      if (
        liveSel.found &&
        (!liveSel.isTestRecorder || Boolean(process.env.AI_HUB_FLOW_CLI_SCRIPT?.trim()))
      ) {
        return flowAdapter.refreshCommandContractIfLive();
      }
      return flowAdapter.getLastCommandContract();
    },
    now: clock,
  });

  const flowVideoDriver = new FlowVideoStepDriver({
    db,
    policyEngine,
    locator: flowCommandSelector,
    managedRootDir: managedFlowRootDir,
    contractMode: flowCommandSelector.contractMode,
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
      if (
        step?.executionChannel === "simulated" ||
        step?.executionChannel === "draft_only" ||
        step?.executionChannel === "readonly"
      ) {
        return false;
      }
      if (platform === "colab") {
        // V10 (#30): Route standalone script-less runtime provisioning to ColabStandaloneRuntimeDriver
        if (
          step?.action &&
          step.action !== "colab:run_script" &&
          step.action !== "colab:provision_runtime"
        ) {
          return false;
        }
        if (
          step?.action === "colab:provision_runtime" ||
          step?.executionChannel === "colab_cli" ||
          // V12 (#32): Route reuseRuntimeId steps to ColabRuntimeReuseDriver
          Boolean(step?.reuseRuntimeId) ||
          forceColabCliDriver ||
          isColabLongJobStep(step)
        ) {
          return true;
        }
        if (!projectId) {
          return false;
        }
        return colabEligibilityEvaluator.evaluateSync({
          projectId,
          requiredAction: "colab:run_script",
          requestedHardware: step?.hardware,
        }).canLaunchNormal;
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
    resolveChannelInfo: ({ ctx, routedToPlatformDriver }): StepExecutionChannelInfo => {
      const { step, projectId, policy, billingStatus } = ctx;
      const checkedAt = ctx.checkedAt ?? new Date().toISOString();
      const hasPolicyAccount = Boolean(policy?.accountAlias);

      // V10 (#30) & Issue #81 Stage 02: Unified Colab start eligibility for standalone runtime launch
      if (step.platform === "colab" && step.action === "colab:provision_runtime") {
        if (!routedToPlatformDriver) {
          return buildDefaultStepExecutionChannel(ctx);
        }
        const liveLocated = locateColabCli(sharedColabLocateOptions);
        const cliDetected = liveLocated.found || forceColabCliDriver || Boolean(explicitColabCliPath);
        const colabExecPath = (liveLocated.found ? liveLocated.executablePath : null) ?? explicitColabCliPath ?? null;
        const observedVer =
          colabAdapter instanceof ColabReadOnlyAdapter
            ? colabAdapter.getLastObservedVersion(colabExecPath)
            : { probed: false, version: null };
        const elig = colabEligibilityEvaluator.evaluateSync({
          projectId,
          requiredAction: "colab:provision_runtime",
          requestedHardware: step.hardware,
          legacyWindowsBooleanFlag: Boolean(policy?.colab.windowsExecutionVerified),
          locatedCli: cliDetected
            ? {
                found: true,
                executablePath: colabExecPath,
                source: liveLocated.found ? liveLocated.source : null,
                version: observedVer.probed ? observedVer.version : null,
                versionProbeAttempted: observedVer.probed,
              }
            : { found: false, executablePath: null, source: null, version: null },
        });
        if (!cliDetected) {
          return {
            stepId: step.stepId,
            platform: step.platform,
            action: step.action,
            channelKind: "real_exec",
            channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
            driverId: "colab_cli",
            possibleCharge: true,
            chargeSummary: "本机未检测到可用 Colab CLI，已阻止开机（禁止静默回退模拟）。",
            channelVerified: false,
            identityVerified: hasPolicyAccount,
            billingVerified: true,
            blockingCode: HUB_ERROR_CODES.CHANNEL_UNAVAILABLE,
            blockingReason: "Colab CLI 执行渠道当前不可用，拒绝静默回退模拟。",
            checkedAt,
          };
        }
        if (!elig.canLaunchNormal) {
          return {
            stepId: step.stepId,
            platform: step.platform,
            action: step.action,
            channelKind: "real_exec",
            channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
            driverId: "colab_cli",
            possibleCharge: true,
            chargeSummary: "独立启动 Colab 运行时可能消耗账号 CU；当前不具备普通开机资格。",
            channelVerified: false,
            identityVerified: hasPolicyAccount,
            billingVerified: false,
            blockingCode: elig.blockingCode ?? HUB_ERROR_CODES.READ_ONLY_BLOCKED,
            blockingReason: elig.blockingReason ?? "当前不具备普通 Colab 开机资格，已阻塞真实开机。",
            checkedAt,
          };
        }
        return {
          stepId: step.stepId,
          platform: step.platform,
          action: step.action,
          channelKind: "real_exec",
          channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
          driverId: "colab_cli",
          possibleCharge: true,
          chargeSummary: "将通过本机 Colab CLI 独立启动运行时，按时长消耗账号 CU。",
          channelVerified: true,
          identityVerified: hasPolicyAccount,
          billingVerified: true,
          checkedAt,
        };
      }

      if (step.platform === "colab" && step.action === "colab:run_script") {
        if (!routedToPlatformDriver) {
          return {
            stepId: step.stepId,
            platform: step.platform,
            action: step.action,
            channelKind: "simulated",
            channelLabel: EXECUTION_CHANNEL_KIND_LABELS.simulated,
            driverId: "simulated_driver",
            possibleCharge: false,
            chargeSummary: "未路由至真实 Colab CLI，当前为模拟演示，零真实 CU 扣费。",
            channelVerified: true,
            identityVerified: true,
            billingVerified: true,
            checkedAt,
          };
        }
        const liveLocated = locateColabCli(sharedColabLocateOptions);
        const cliDetected = liveLocated.found || forceColabCliDriver || Boolean(explicitColabCliPath);
        if (!cliDetected) {
          return {
            stepId: step.stepId,
            platform: step.platform,
            action: step.action,
            channelKind: "real_exec",
            channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
            driverId: "colab_cli",
            possibleCharge: true,
            chargeSummary: "本机未检测到可用 Colab CLI，已阻止派发（禁止静默回退为模拟）。",
            channelVerified: false,
            identityVerified: hasPolicyAccount,
            billingVerified: true,
            blockingCode: HUB_ERROR_CODES.CHANNEL_UNAVAILABLE,
            blockingReason: "Colab CLI 执行渠道当前不可用，拒绝静默回退为模拟演示。",
            checkedAt,
          };
        }
        const colabExecPath = (liveLocated.found ? liveLocated.executablePath : null) ?? explicitColabCliPath ?? null;
        const observedVer =
          colabAdapter instanceof ColabReadOnlyAdapter
            ? colabAdapter.getLastObservedVersion(colabExecPath)
            : { probed: false, version: null };
        const elig = colabEligibilityEvaluator.evaluateSync({
          projectId,
          requiredAction: "colab:run_script",
          requestedHardware: step.hardware,
          legacyWindowsBooleanFlag: Boolean(policy?.colab.windowsExecutionVerified),
          locatedCli: {
            found: true,
            executablePath: colabExecPath,
            source: liveLocated.found ? liveLocated.source : null,
            version: observedVer.probed ? observedVer.version : null,
            versionProbeAttempted: observedVer.probed,
          },
        });
        if (!elig.canLaunchNormal) {
          return {
            stepId: step.stepId,
            platform: step.platform,
            action: step.action,
            channelKind: "real_exec",
            channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
            driverId: "colab_cli",
            possibleCharge: true,
            chargeSummary: "真实 Colab CLI 执行可能消耗账号 CU；当前不具备普通开机资格。",
            channelVerified: false,
            identityVerified: hasPolicyAccount,
            billingVerified: false,
            blockingCode: elig.blockingCode ?? HUB_ERROR_CODES.READ_ONLY_BLOCKED,
            blockingReason: elig.blockingReason ?? "当前不具备普通 Colab 开机资格，已阻塞真实执行。",
            checkedAt,
          };
        }
        return {
          stepId: step.stepId,
          platform: step.platform,
          action: step.action,
          channelKind: "real_exec",
          channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
          driverId: "colab_cli",
          possibleCharge: true,
          chargeSummary: "将通过本机 Colab CLI 真实申请并执行算力，可能消耗账号 CU。",
          channelVerified: true,
          identityVerified: hasPolicyAccount,
          billingVerified: true,
          checkedAt,
        };
      }

      if (step.platform === "flow") {
        const isVideo = step.action === "flow:generate_video";
        const subDriver = isVideo ? flowVideoDriver : flowImageDriver;
        if (subDriver.isDisabled()) {
          return {
            stepId: step.stepId,
            platform: step.platform,
            action: step.action,
            channelKind: "real_exec",
            channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
            driverId: "flow_gflow_cli",
            possibleCharge: false,
            chargeSummary: isVideo
              ? (flowVideoDriver.getDisabledReason() ?? "Flow 视频生成渠道当前已停用。")
              : "Flow 图片生成渠道当前已停用。",
            channelVerified: false,
            identityVerified: hasPolicyAccount,
            billingVerified: false,
            blockingCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
            blockingReason: isVideo
              ? (flowVideoDriver.getDisabledReason() ?? "Flow 视频渠道已被禁用，拒绝静默回退为模拟。")
              : "Flow 图片渠道已被禁用，拒绝静默回退为模拟。",
            checkedAt,
          };
        }
        if (subDriver.isConfigured() && routedToPlatformDriver) {
          if (flowCommandSelector.contractMode === "gflow_0_124_0") {
            const lastFlowContract = flowAdapter.getLastCommandContract();
            if (lastFlowContract) {
              const selectorAction = isVideo
                ? "video_t2v"
                : step.inputs && step.inputs.length > 0
                  ? "image_i2i"
                  : "image_t2i";
              const reqActionId = isVideo
                ? "video.t2v"
                : step.inputs && step.inputs.length > 0
                  ? "image.i2i"
                  : "image.t2i";
              const actionReadiness = flowCommandSelector.evaluateActionReadiness({
                contract: lastFlowContract,
              })[selectorAction];
              const subcmdUnsupported =
                lastFlowContract.unsupportedActions.some((a) => a.actionId === reqActionId) ||
                (lastFlowContract.actions.length > 0 &&
                  !lastFlowContract.actions.some(
                    (a) => a.actionId === reqActionId && a.status === "supported",
                  ));
              if (!actionReadiness.ready || lastFlowContract.status === "drifted" || subcmdUnsupported) {
                const driftReason =
                  lastFlowContract.status === "drifted"
                    ? `Flow 命令契约与基线 0.124.0 存在漂移（${lastFlowContract.driftDetails[0] ?? actionReadiness.reason}），已阻止派发。`
                    : subcmdUnsupported
                      ? `Flow 命令契约缺少所需子命令 ${reqActionId}，已阻止派发。`
                      : actionReadiness.reason;
                return {
                  stepId: step.stepId,
                  platform: step.platform,
                  action: step.action,
                  channelKind: "real_exec",
                  channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
                  driverId: "flow_gflow_cli",
                  possibleCharge: false,
                  chargeSummary: driftReason,
                  channelVerified: false,
                  identityVerified: hasPolicyAccount,
                  billingVerified: false,
                  blockingCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
                  blockingReason: driftReason,
                  checkedAt,
                };
              }
            }
          }
          // Issue #81 Codex review 03: Generic flow:generate_video MUST NOT claim canDispatch=true
          // when default gflow_0_124_0 cannot guarantee cost/model/pool (and legacy video quote is forbidden).
          if (isVideo && flowCommandSelector.contractMode === "gflow_0_124_0") {
            const modeMap: Record<string, string> = {
              text_to_video: "t2v",
              image_to_video: "i2v",
              first_last_frame: "i2v",
              reference_assets: "r2v",
            };
            const limitCheck = evaluateFlowVideoLimitAndPoolGuard(
              {
                model: step.modelId ?? "omni-1.2-flash",
                durationSeconds: step.durationSeconds ?? 5,
                resolution: step.resolution ?? "720p",
                count: step.count ?? 1,
                inputMode: modeMap[step.videoInputMode ?? "text_to_video"] ?? "t2v",
                aspect: step.aspectRatio ?? "16:9",
                prompt: step.prompt ?? undefined,
                authorizedMaxCredits: step.creditsPerItemUpperBound ?? null,
                onlyPool: step.creditPool ?? null,
              },
              clock ? clock() : new Date(),
            );
            const blockCode = !limitCheck.ok
              ? (limitCheck.hubErrorCode ?? HUB_ERROR_CODES.COST_UNKNOWN)
              : HUB_ERROR_CODES.COST_UNKNOWN;
            const blockReason = !limitCheck.ok
              ? (limitCheck.reason ??
                  "gflow-cli 0.124.0 无法核实当前视频规格费用或分池隔离（禁止发送旧版 video quote）。")
              : "通用 flow:generate_video 任务尚未接入 gflow-cli 0.124.0 在线实时报价命令（禁止发送旧版 video quote），请改用专用工具 hub_flow_video_t2v / hub_flow_video_multi 先预览并确认。";
            return {
              stepId: step.stepId,
              platform: step.platform,
              action: step.action,
              channelKind: "real_exec",
              channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
              driverId: "flow_gflow_cli",
              possibleCharge: false,
              chargeSummary: blockReason,
              channelVerified: false,
              identityVerified: hasPolicyAccount,
              billingVerified: false,
              blockingCode: blockCode,
              blockingReason: blockReason,
              checkedAt,
            };
          }
          const isDriverSimulated = subDriver.mode === "simulated";
          return {
            stepId: step.stepId,
            platform: step.platform,
            action: step.action,
            channelKind: isDriverSimulated ? "simulated" : "real_exec",
            channelLabel: isDriverSimulated
              ? EXECUTION_CHANNEL_KIND_LABELS.simulated
              : EXECUTION_CHANNEL_KIND_LABELS.real_exec,
            driverId: isDriverSimulated ? "simulated_driver" : "flow_gflow_cli",
            possibleCharge: !isDriverSimulated,
            chargeSummary: isDriverSimulated
              ? "受控本地 Flow CLI 测试驱动（零真实积分扣费）。"
              : isVideo
                ? "将通过 Flow gflow-cli 真实生成视频，按模型/时长/分辨率报价可能扣用 Flow 积分。"
                : "将通过 Flow gflow-cli 真实生成图片，可能扣用 Flow 积分或每日张数限额。",
            channelVerified: true,
            identityVerified: hasPolicyAccount,
            billingVerified: true,
            checkedAt,
          };
        }
        return buildDefaultStepExecutionChannel(ctx);
      }

      if (step.platform === "aistudio") {
        const autoCap = aiStudioAutoDriver.getAutomationCapability(projectId || null);
        const projectState = projectId ? aiStudioStore.getProjectState(projectId) : null;
        const obs = projectState?.observation ?? null;
        const expectedObsAccount = projectState?.expectedAccountAlias ?? obs?.nextExpectedAccountAlias ?? null;
        const obsAccountMismatch = Boolean(
          obs?.riskBlocks.some((b) => b.category === "account_mismatch") ||
            (expectedObsAccount &&
              obs?.accountAlias &&
              obs.accountAlias !== expectedObsAccount) ||
            (policy?.accountAlias &&
              obs?.accountAlias &&
              obs.accountAlias !== "未核实" &&
              obs.accountAlias !== policy.accountAlias),
        );
        const effectiveBilling =
          billingStatus ??
          step.billingStatus ??
          (obs?.billingState === "paid_key_detected"
            ? "paid_key"
            : obs?.billingState === "free_tier_verified"
              ? "free_playground_verified"
              : "unknown");

        if (step.executionChannel === "web_handoff" || step.handoffMode === "manual_handoff") {
          return {
            stepId: step.stepId,
            platform: step.platform,
            action: step.action,
            channelKind: "web_handoff",
            channelLabel: EXECUTION_CHANNEL_KIND_LABELS.web_handoff,
            driverId: "aistudio_handoff",
            possibleCharge: false,
            chargeSummary: "人工在普通网页端操作并导入结果；本机零自动上传/提交，按本机计数。",
            channelVerified: true,
            identityVerified: hasPolicyAccount && !obsAccountMismatch,
            billingVerified: effectiveBilling === "free_playground_verified",
            ...(obsAccountMismatch
              ? {
                  blockingCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
                  blockingReason: "当前 AI Studio 观测账号与期望绑定账号不符，请人工核对后再操作。",
                }
              : {}),
            checkedAt,
          };
        }

        if (step.executionChannel === "playground_auto" || step.handoffMode === "auto_or_handoff") {
          if (obsAccountMismatch) {
            return {
              stepId: step.stepId,
              platform: step.platform,
              action: step.action,
              channelKind: autoCap.autoRunEnabled ? "real_exec" : "web_handoff",
              channelLabel: autoCap.autoRunEnabled
                ? EXECUTION_CHANNEL_KIND_LABELS.real_exec
                : EXECUTION_CHANNEL_KIND_LABELS.web_handoff,
              driverId: autoCap.autoRunEnabled ? "aistudio_playground_auto" : "aistudio_handoff",
              possibleCharge: false,
              chargeSummary: "检测到 AI Studio 账号不匹配，已拦截提交。",
              channelVerified: autoCap.autoRunEnabled,
              identityVerified: false,
              billingVerified: false,
              blockingCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
              blockingReason: "AI Studio 观测账号与绑定期望账号不一致（ACCOUNT_MISMATCH）。",
              checkedAt,
            };
          }
          if (effectiveBilling === "paid_key") {
            if (!autoCap.autoRunEnabled && step.handoffMode === "auto_or_handoff") {
              return {
                stepId: step.stepId,
                platform: step.platform,
                action: step.action,
                channelKind: "web_handoff",
                channelLabel: EXECUTION_CHANNEL_KIND_LABELS.web_handoff,
                driverId: "aistudio_handoff",
                possibleCharge: false,
                chargeSummary:
                  "检测到付费 API Key 风险，自动桥接已禁用；仅保留本地草稿转为网页人工接手（零自动外发、零付费 API 回退）。",
                channelVerified: true,
                identityVerified: hasPolicyAccount,
                billingVerified: false,
                checkedAt,
              };
            }
            return {
              stepId: step.stepId,
              platform: step.platform,
              action: step.action,
              channelKind: autoCap.autoRunEnabled ? "real_exec" : "web_handoff",
              channelLabel: autoCap.autoRunEnabled
                ? EXECUTION_CHANNEL_KIND_LABELS.real_exec
                : EXECUTION_CHANNEL_KIND_LABELS.web_handoff,
              driverId: autoCap.autoRunEnabled ? "aistudio_playground_auto" : "aistudio_handoff",
              possibleCharge: true,
              chargeSummary: "检测到付费 API Key / 计费风险，已禁止自动外发或回退开发者付费 API。",
              channelVerified: autoCap.autoRunEnabled,
              identityVerified: hasPolicyAccount,
              billingVerified: false,
              blockingCode: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
              blockingReason: "检测到付费 API Key / 结算项目风险，已硬性拦截自动提交。",
              checkedAt,
            };
          }
          if (autoCap.autoRunEnabled && routedToPlatformDriver) {
            return {
              stepId: step.stepId,
              platform: step.platform,
              action: step.action,
              channelKind: "real_exec",
              channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
              driverId: "aistudio_playground_auto",
              possibleCharge: false,
              chargeSummary:
                "通过已核实的 Playground 自动桥接执行普通非付费会话（按本机计数，不回退付费 API）。",
              channelVerified: true,
              identityVerified: hasPolicyAccount,
              billingVerified: effectiveBilling === "free_playground_verified",
              checkedAt,
            };
          }
          if (step.handoffMode === "auto_or_handoff") {
            return {
              stepId: step.stepId,
              platform: step.platform,
              action: step.action,
              channelKind: "web_handoff",
              channelLabel: EXECUTION_CHANNEL_KIND_LABELS.web_handoff,
              driverId: "aistudio_handoff",
              possibleCharge: false,
              chargeSummary:
                "自动桥接未连接或未核实，安全转为网页人工接手（零自动外发、零真实扣费）。",
              channelVerified: true,
              identityVerified: hasPolicyAccount,
              billingVerified: effectiveBilling === "free_playground_verified",
              checkedAt,
            };
          }
          return {
            stepId: step.stepId,
            platform: step.platform,
            action: step.action,
            channelKind: "real_exec",
            channelLabel: EXECUTION_CHANNEL_KIND_LABELS.real_exec,
            driverId: "aistudio_playground_auto",
            possibleCharge: false,
            chargeSummary: "自动 Playground 桥接当前不可用，已阻止提交（禁止静默回退模拟）。",
            channelVerified: false,
            identityVerified: hasPolicyAccount,
            billingVerified: effectiveBilling === "free_playground_verified",
            blockingCode: HUB_ERROR_CODES.CHANNEL_UNAVAILABLE,
            blockingReason:
              autoCap.disabledReason ?? "AI Studio 自动桥接当前不可用，拒绝静默回退模拟。",
            checkedAt,
          };
        }

        return buildDefaultStepExecutionChannel(ctx);
      }

      return buildDefaultStepExecutionChannel(ctx);
    },
  });

  const service = new HubService({
    db,
    adapters,
    aiStudio: aiStudioAdapter,
    policyEngine,
    stepDriver,
    colabRuntimeLedger,
    // V10 (#30)
    colabStandaloneDriver,
    // V12 (#32)
    colabReuseDriver,
    colabTargetPlatform: targetPlatform,
    // V11 (#31)
    colabFileBrowser,
    // R10 (#58)
    colabFileRoundtripService,
    // R07 (#55)
    colabManagedInstaller,
    // R08 (#56)
    colabSupervisedVerifyService,
    // R09 (#57)
    colabDailyRuntimeManager,
    // Issue #81 Stage 02
    colabEligibilityEvaluator,
    // R11 (#59)
    colabScriptNotebookRunner,
    // Issue #81 Stage 03 + 0.4 Stage 04 (#82): Default packaged formal Flow 0.124.0 wiring + one-click managed setup & live hot-reload
    flowSetupTransport: new NodeFlowManagedSetupTransport({
      dataDir: config.dataDir,
      env: process.env,
      targetPlatform,
      loginTimeoutMs: parseOptionalPositiveIntEnv("AI_HUB_FLOW_LOGIN_TIMEOUT_MS"),
    }),
    flowCommandSelector,
    flowImageQuotaManager,
    flowVideoCliExecutablePath: flowRealExePath,
    flowVideoCliExecutor: flowRealCliExecutor,
    flowImageEditDriver,
    flowImageEditR15Driver,
    flowVideoEditCloudExecutor,
    flowAssetCliExecutablePath: flowRealExePath,
    flowAssetCliExecutor: flowRealCliExecutor,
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
