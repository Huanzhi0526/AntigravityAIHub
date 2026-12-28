import os from "node:os";
import path from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  AdapterRegistry,
  AiStudioAdapter,
  AiStudioStore,
  CompositePlatformStepDriver,
  FlowImageStepDriver,
  createColabAdapter,
  createFlowAdapter,
} from "../adapters/index.js";
import { PolicyEngine } from "../policy/index.js";
import { HubDatabase } from "../storage/index.js";
import { SimulatedStepDriver } from "../worker/index.js";
import { createHubMcpServer } from "./mcp-server.js";
import { HUB_VERSION, HubService } from "./snapshot.js";

function resolveServiceClock(): (() => Date) | undefined {
  const rawIso = process.env.AI_HUB_TEST_CLOCK_ISO?.trim();
  if (!rawIso) {
    return undefined;
  }
  const parsedMs = Date.parse(rawIso);
  if (!Number.isFinite(parsedMs)) {
    return undefined;
  }
  const startedRealMs = Date.now();
  return () => new Date(parsedMs + (Date.now() - startedRealMs));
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

  const db = new HubDatabase(config.dataDir);
  const aiStudioStore = new AiStudioStore(config.dataDir);
  const aiStudioAdapter = new AiStudioAdapter(aiStudioStore);
  const adapters = new AdapterRegistry([
    createColabAdapter({
      cacheFilePath: path.join(config.dataDir, "colab-readonly-cache.json"),
    }),
    createFlowAdapter(),
    aiStudioAdapter,
  ]);
  const serviceClock = resolveServiceClock();
  const policyEngine = new PolicyEngine({
    db,
    clock: serviceClock,
  });
  const simulatedDriver = new SimulatedStepDriver({
    remoteStorePath: path.join(config.dataDir, "simulated-remote-ledger.json"),
  });
  const flowImageDriver = new FlowImageStepDriver({
    db,
    policyEngine,
    now: serviceClock,
  });
  const stepDriver = new CompositePlatformStepDriver({
    flowImageDriver,
    fallbackDriver: simulatedDriver,
  });
  const service = new HubService({
    db,
    adapters,
    aiStudio: aiStudioAdapter,
    policyEngine,
    stepDriver,
    clock: serviceClock,
    trustedWorkspaceEnv: process.env.AI_HUB_TRUSTED_WORKSPACE,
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
