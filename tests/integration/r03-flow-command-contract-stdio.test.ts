import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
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
import { detectSensitivePatterns, type HubSnapshot } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const realHelpFixtureRaw = fs.readFileSync(
  path.join(repoRoot, "tests", "fixtures", "gflow-0.124.0-help-sample.json"),
  "utf-8",
);

const NOT_INSTALLED_COLAB_RUNNER: ColabCliRunner = {
  async locate() {
    return {
      found: false,
      locationLabel: "未检测到本机 colab 可执行文件",
      checkedHints: ["PATH"],
    };
  },
  async exec() {
    throw new Error("Should not execute Colab CLI");
  },
};

function getTextContent(result: { content?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textBlock = blocks.find(
    (b): b is { type: "text"; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return textBlock?.text ?? "";
}

describe("R03 (#51) Flow command contract parity over MCP stdio & shared HubService", () => {
  it("reports missing contract & blocked fake 0.2 commands from bundled ai-hub-server.mjs over real stdio", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r03-stdio-data-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r03-stdio-cwd-"));

    try {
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
      cleanEnv.AI_HUB_DATA_DIR = dataDir;
      cleanEnv.AI_HUB_FLOW_DISABLE_PATH_LOOKUP = "true";

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntryPath],
        cwd,
        env: cleanEnv,
      });
      const client = new Client({ name: "r03-stdio-client", version: "1.0.0" }, {});
      await client.connect(transport);

      try {
        const res = await client.callTool({ name: "hub_status", arguments: {} });
        const text = getTextContent(res);
        const snap = res.structuredContent as unknown as HubSnapshot;
        const flow = snap.platforms.find((p) => p.id === "flow");
        assert.ok(flow?.flowCommandContract);
        assert.equal(flow.flowCommandContract.status, "missing");
        assert.equal(flow.flowCommandContract.helpVerifiedDoesNotImplyOnlineReady, true);
        assert.equal(flow.flowCommandContract.onlineReadyClaimed, false);
        assert.equal(flow.capabilityLevel, "unconfigured");

        assert.ok(text.includes("Flow 真实命令契约（missing / 缺失"));
        assert.ok(text.includes("image quote"));
        assert.ok(text.includes("video quote"));
        assert.ok(text.includes("media status"));
        assert.ok(text.includes("--pool"));
        assert.ok(text.includes("--item-index"));
        assert.ok(text.includes("--idempotency-key"));
        assert.equal(detectSensitivePatterns(text).length, 0);
        assert.equal(detectSensitivePatterns(JSON.stringify(snap)).length, 0);
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("matches drifted & verified contract parity across Agent hub_status and never unlocks online execution from --help alone", async () => {
    for (const scenario of ["drifted", "verified"] as const) {
      const db = new HubDatabase(":memory:");
      const parsed = flowAdapter.parseGflowHelpJson(
        scenario === "verified"
          ? realHelpFixtureRaw
          : JSON.stringify({
              ...JSON.parse(realHelpFixtureRaw),
              version: "0.125.0",
            }),
      )!;
      const contractInspector: flowAdapter.FlowCommandContractInspector = {
        async inspect() {
          return flowAdapter.evaluateFlowCommandContract(parsed, {
            checkedAt: "2026-12-30T02:10:00.000Z",
            isolatedHomeUsed: true,
          });
        },
      };

      const adapter = new FlowReadOnlyAdapter({
        locator: {
          locate: () => ({
            found: true,
            disabled: false,
            executablePath: "mock-isolated-gflow",
            source: "option_bin",
            locationLabel: "隔离测试目录（mock）",
          }),
        },
        executor: {
          async run(req) {
            if (req.action === "version") {
              return {
                exitCode: 0,
                stdout: "gflow, version 0.124.0\n",
                stderr: "",
                timedOut: false,
              };
            }
            // Simulate unauthenticated state: help verified != logged in / online ready!
            return {
              exitCode: 1,
              stdout: "",
              stderr: "not logged in: session missing",
              timedOut: false,
            };
          },
        },
        contractInspector,
      });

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
      const client = new Client({ name: `r03-${scenario}-client`, version: "1.0.0" }, {});
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      try {
        // Explicit contract inspection (zero login/upload/generate)
        const inspected = await adapter.inspectCommandContract();
        assert.equal(inspected.status, scenario);

        const res = await client.callTool({ name: "hub_status", arguments: {} });
        const text = getTextContent(res);
        const snap = res.structuredContent as unknown as HubSnapshot;
        const flow = snap.platforms.find((p) => p.id === "flow");
        assert.ok(flow?.flowCommandContract);
        assert.equal(flow.flowCommandContract.status, scenario);
        assert.equal(flow.flowCommandContract.helpVerifiedDoesNotImplyOnlineReady, true);
        assert.equal(flow.flowCommandContract.onlineReadyClaimed, false);

        // Even when help is verified, unauthenticated Flow MUST NOT look online-ready or autonomous!
        assert.equal(flow.connectionStatus, "disconnected");
        assert.equal(flow.capabilityLevel, "unconfigured");
        assert.ok(text.includes(`Flow 真实命令契约（${scenario}`));
        assert.ok(text.includes("绝不代表已登录"));
        assert.equal(detectSensitivePatterns(text).length, 0);
        assert.equal(detectSensitivePatterns(JSON.stringify(snap)).length, 0);
      } finally {
        await client.close();
        await server.close();
        db.close();
      }
    }
  });
});
