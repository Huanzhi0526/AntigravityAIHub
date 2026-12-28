import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import {
  AdapterRegistry,
  FlowReadOnlyAdapter,
  createAiStudioAdapter,
  createColabAdapter,
  flowAdapter,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type HubSnapshot,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

const NOT_INSTALLED_COLAB_RUNNER: ColabCliRunner = {
  async locate() {
    return {
      found: false,
      locationLabel: "未检测到本机 colab 可执行文件",
      checkedHints: ["PATH", "~/.local/bin/"],
    };
  },
  async exec() {
    throw new Error("Should not execute when Colab CLI is not installed");
  },
};

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getTextContent(result: { content?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textBlock = blocks.find(
    (b): b is { type: "text"; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return textBlock?.text ?? "";
}

describe("T03 Flow read-only integration over real MCP interface (bundled stdio + live protocol)", () => {
  it("verifies real host read-only probe (no gflow in PATH), env disable switch, and URL bin rejection on bundled stdio server", async () => {
    const dataDir = createTempDir("ai-hub-flow-stdio-data-");
    const isolatedCwd = createTempDir("ai-hub-flow-stdio-cwd-");

    try {
      // 1. Default host environment (no AI_HUB_GFLOW_BIN, no global install)
      const client = new Client({ name: "t03-stdio-probe", version: "1.0.0" }, {});
      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v !== "string") continue;
        const upper = k.toUpperCase();
        if (
          upper === "PATH" ||
          upper === "USERPROFILE" ||
          upper === "HOME" ||
          upper === "LOCALAPPDATA" ||
          upper === "APPDATA" ||
          upper.startsWith("AI_HUB_GFLOW_") ||
          upper.startsWith("AI_HUB_FLOW_")
        ) {
          continue;
        }
        cleanEnv[k] = v;
      }
      cleanEnv.PATH = path.dirname(process.execPath);
      cleanEnv.USERPROFILE = isolatedCwd;
      cleanEnv.HOME = isolatedCwd;
      cleanEnv.LOCALAPPDATA = isolatedCwd;
      cleanEnv.APPDATA = isolatedCwd;
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntryPath, `--data-dir=${dataDir}`],
        cwd: isolatedCwd,
        env: cleanEnv,
        stderr: "pipe",
      });

      await client.connect(transport);
      try {
        const res = await client.callTool({
          name: "hub_status",
          arguments: { projectAlias: "本机只读探测" },
        });
        assert.equal(res.isError, false);
        const snap = res.structuredContent as unknown as HubSnapshot;
        const text = getTextContent(res);

        const flow = snap.platforms.find((p) => p.id === "flow");
        assert.ok(flow);
        assert.equal(flow.connectionStatus, "unconfigured");
        assert.equal(flow.dependency?.toolName, "gflow-cli");
        assert.equal(flow.dependency?.installed, false);
        assert.equal(flow.dependency?.expectedVersion, "0.124.0");
        assert.equal(flow.officialUrl, "https://labs.google/fx/tools/flow");
        assert.ok(flow.riskNotice?.includes("非官方"));
        assert.ok(flow.metrics.every((m) => m.value === null && m.displayValue === "未知"));
        assert.ok(text.includes("https://labs.google/fx/tools/flow"));
        assert.ok(text.includes("gflow-cli"));
        assert.equal(detectSensitivePatterns(JSON.stringify(snap)).length, 0);
        assert.equal(detectSensitivePatterns(text).length, 0);
      } finally {
        await client.close();
        await transport.close();
      }

      // 2. Individually disable Flow via AI_HUB_FLOW_DISABLED=true on bundled server
      const disabledClient = new Client({ name: "t03-stdio-disabled", version: "1.0.0" }, {});
      const disabledTransport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntryPath, `--data-dir=${dataDir}`],
        cwd: isolatedCwd,
        env: { ...cleanEnv, AI_HUB_FLOW_DISABLED: "true" },
        stderr: "pipe",
      });
      await disabledClient.connect(disabledTransport);
      try {
        const res = await disabledClient.callTool({
          name: "hub_status",
          arguments: { projectAlias: "禁用测试" },
        });
        const snap = res.structuredContent as unknown as HubSnapshot;
        const flow = snap.platforms.find((p) => p.id === "flow");
        assert.equal(flow?.disabled, true);
        assert.equal(flow?.guardState, "disabled");
      } finally {
        await disabledClient.close();
        await disabledTransport.close();
      }

      // 3. Reject invalid URL in AI_HUB_GFLOW_BIN safely without crashing other platforms
      const urlClient = new Client({ name: "t03-stdio-url-guard", version: "1.0.0" }, {});
      const urlTransport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntryPath, `--data-dir=${dataDir}`],
        cwd: isolatedCwd,
        env: { ...cleanEnv, AI_HUB_GFLOW_BIN: "https://evil.example/gflow.exe" },
        stderr: "pipe",
      });
      await urlClient.connect(urlTransport);
      try {
        const res = await urlClient.callTool({
          name: "hub_status",
          arguments: { projectAlias: "非法路径拦截" },
        });
        const snap = res.structuredContent as unknown as HubSnapshot;
        const flow = snap.platforms.find((p) => p.id === "flow");
        const colab = snap.platforms.find((p) => p.id === "colab");
        assert.equal(flow?.dependency?.installed, false);
        assert.ok(flow?.missingPreconditions.some((item) => item.includes("URL")));
        assert.equal(colab?.connectionStatus, "unconfigured");
      } finally {
        await urlClient.close();
        await urlTransport.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(isolatedCwd, { recursive: true, force: true });
    }
  });

  it("exposes multi-pool Flow credits, 429 stale preservation, and challenge halt through hub_open/hub_status MCP tools", async () => {
    let scenario: "full" | "rate_limit" | "challenge" = "full";
    let nowMs = Date.parse("2026-12-28T18:00:00.000Z");
    let execCount = 0;

    const adapter = new FlowReadOnlyAdapter({
      locator: {
        locate: () => ({
          found: true,
          disabled: false,
          executablePath: "C:\\IsolatedFlow\\Scripts\\gflow.exe",
          source: "env_dir",
          locationLabel: "隔离目录 AI_HUB_GFLOW_DIR（Scripts/gflow.exe）",
        }),
      },
      executor: {
        async run(req) {
          execCount += 1;
          if (req.action === "version") {
            return { exitCode: 0, stdout: "gflow-cli 0.124.0", stderr: "", timedOut: false };
          }
          if (req.action === "auth_status") {
            if (scenario === "challenge") {
              return {
                exitCode: 1,
                stdout: "",
                stderr: "Security check: verify you are human (CAPTCHA)",
                timedOut: false,
              };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({ authenticated: true, alias: "flow-studio" }),
              stderr: "",
              timedOut: false,
            };
          }
          if (scenario === "rate_limit") {
            return {
              exitCode: 1,
              stdout: JSON.stringify({ status_code: 429, error: "Rate limit exceeded", retry_after: 120 }),
              stderr: "",
              timedOut: false,
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              daily_flow_credits: { remaining: 50, limit: 50, reset_at: "2026-12-29T00:00:00Z" },
              monthly_flow_credits: { remaining: 750, limit: 1000, reset_at: "2027-01-10T00:00:00Z" },
              other_ai_credits: { remaining: 500 },
              image_quota: { remaining: 12, limit: 20, reset_at: "2026-12-29T00:00:00Z" },
            }),
            stderr: "",
            timedOut: false,
          };
        },
      },
      cache: new flowAdapter.InMemoryFlowReadOnlyCache(),
      now: () => new Date(nowMs),
    });

    const db = new HubDatabase(":memory:");
    const service = new HubService({
      db,
      adapters: new AdapterRegistry([
        createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
        adapter,
        createAiStudioAdapter(),
      ]),
    });
    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "t03-mcp-flow-sim", version: "1.0.0" },
      {
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
            "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
          },
        } as Record<string, unknown>,
      },
    );

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      // 1. Full multi-pool read via hub_open
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "Flow联调项目", refresh: true },
      });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const openText = getTextContent(openRes);
      const flowFull = openSnap.platforms.find((p) => p.id === "flow");
      assert.equal(flowFull?.connectionStatus, "connected");
      assert.equal(flowFull?.capabilityLevel, "readonly");
      assert.equal(flowFull?.metrics.find((m) => m.key === "daily_flow_credits")?.value, 50);
      assert.equal(flowFull?.metrics.find((m) => m.key === "monthly_flow_credits")?.value, 750);
      assert.equal(flowFull?.metrics.find((m) => m.key === "other_ai_credits")?.autoFallbackAllowed, false);
      assert.equal(flowFull?.metrics.find((m) => m.key === "image_quota")?.value, 12);
      assert.ok(openText.includes("每日 Flow 积分: 50 / 50 积分"));
      assert.ok(openText.includes("月度 Flow 积分: 750 / 1000 积分"));

      // 2. 429 rate limit -> stale cached metrics preserved, no hammering during 120s backoff
      nowMs += 30_000;
      scenario = "rate_limit";
      const rlRes = await client.callTool({ name: "hub_status", arguments: { refresh: true } });
      const rlSnap = rlRes.structuredContent as unknown as HubSnapshot;
      const flowRl = rlSnap.platforms.find((p) => p.id === "flow");
      assert.equal(flowRl?.guardState, "rate_limited");
      assert.equal(flowRl?.error?.code, HUB_ERROR_CODES.RATE_LIMITED);
      assert.equal(flowRl?.sampledAt, "2026-12-28T18:00:00.000Z");
      assert.equal(flowRl?.metrics.find((m) => m.key === "monthly_flow_credits")?.freshness, "stale");

      const callsAtBackoff = execCount;
      nowMs += 20_000;
      await client.callTool({ name: "hub_status", arguments: { refresh: true } });
      assert.equal(execCount, callsAtBackoff, "Backoff window must prevent repeated upstream queries");

      // 3. After backoff expires, challenge triggers lockout -> 0 retries afterwards
      nowMs += 130_000;
      scenario = "challenge";
      const chRes = await client.callTool({ name: "hub_status", arguments: { refresh: true } });
      const chSnap = chRes.structuredContent as unknown as HubSnapshot;
      const flowCh = chSnap.platforms.find((p) => p.id === "flow");
      assert.equal(flowCh?.guardState, "verification_halted");
      assert.equal(flowCh?.error?.code, HUB_ERROR_CODES.VERIFICATION_REQUIRED);

      const callsAtLockout = execCount;
      nowMs += 600_000;
      const chAgain = await client.callTool({ name: "hub_status", arguments: { refresh: true } });
      assert.equal(execCount, callsAtLockout, "Challenge lockout must completely halt automatic retries");
      const chAgainSnap = chAgain.structuredContent as unknown as HubSnapshot;
      assert.equal(chAgainSnap.platforms.find((p) => p.id === "colab")?.connectionStatus, "unconfigured");
      assert.equal(chAgainSnap.platforms.find((p) => p.id === "aistudio")?.connectionStatus, "unconfigured");
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });
});
