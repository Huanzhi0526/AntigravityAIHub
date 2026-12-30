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
  encodeValidMp4,
  type ColabCliRunner,
  type FlowRealCliExecutor,
} from "../../src/adapters/index.js";
import {
  evaluateFlowCommandContract,
  parseGflowHelpJson,
  type FlowCommandContractInspector,
} from "../../src/adapters/flow/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import { detectSensitivePatterns, type HubSnapshot } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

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

const helpFixturePath = path.join(repoRoot, "tests", "fixtures", "gflow-0.124.0-help-sample.json");
const helpFixtureRaw = fs.readFileSync(helpFixturePath, "utf-8");

function createMockFlowAdapterForR16(opts: { authenticated: boolean; removeT2v?: boolean }): FlowReadOnlyAdapter {
  const parsedRaw = JSON.parse(helpFixtureRaw) as { version: string; commands: Array<{ path: string[] }> };
  const sampleJson = opts.removeT2v
    ? JSON.stringify({
        ...parsedRaw,
        commands: parsedRaw.commands.filter((c) => !(c.path[0] === "video" && c.path[1] === "t2v")),
      })
    : helpFixtureRaw;
  const parsed = parseGflowHelpJson(sampleJson)!;
  const contractInspector: FlowCommandContractInspector = {
    async inspect() {
      return evaluateFlowCommandContract(parsed, {
        checkedAt: "2026-12-30T02:10:00.000Z",
        isolatedHomeUsed: true,
      });
    },
  };
  return new FlowReadOnlyAdapter({
    allowPathFallback: false,
    locator: {
      locate: () => ({
        found: true,
        disabled: false,
        executablePath: "gflow-mock",
        source: "option_bin",
        locationLabel: "隔离测试 mock",
      }),
    },
    executor: {
      async run(req) {
        if (req.action === "version") {
          return { exitCode: 0, stdout: "gflow, version 0.124.0\n", stderr: "", timedOut: false };
        }
        if (!opts.authenticated) {
          return { exitCode: 1, stdout: "", stderr: "not logged in: session missing", timedOut: false };
        }
        if (req.action === "auth_status") {
          return { exitCode: 0, stdout: "Status: authenticated\nProfile: default\n", stderr: "", timedOut: false };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ provider: "flow", credits: 200, profile: "default" }),
          stderr: "",
          timedOut: false,
        };
      },
    },
    contractInspector,
  });
}

describe("R16 (#64) Flow text-to-video dual-entry parity over MCP stdio & shared HubService", () => {
  it("exposes 5-dim real-contract summary & pool-isolation guard from bundled ai-hub-server.mjs over stdio", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r16-stdio-data-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r16-stdio-cwd-"));
    try {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntryPath],
        cwd,
        env: {
          ...process.env,
          AI_HUB_DATA_DIR: dataDir,
          AI_HUB_FLOW_DISABLE_PATH_LOOKUP: "true",
        },
      });
      const client = new Client({ name: "r16-stdio-client", version: "1.0.0" }, {});
      await client.connect(transport);
      try {
        const statusRes = await client.callTool({ name: "hub_status", arguments: {} });
        const statusText = getTextContent(statusRes);
        const snap = statusRes.structuredContent as unknown as HubSnapshot;
        const flow = snap.platforms.find((p) => p.id === "flow");
        assert.ok(flow?.flowVideoContractSummary);
        assert.equal(flow.flowVideoContractSummary.cliVersion, "0.124.0");
        assert.equal(flow.flowVideoContractSummary.paidApiFallbackAllowed, false);
        assert.ok(statusText.includes("Flow 视频 5 维控费契约"));

        // Agent 5-dim check_limits passes for valid spec
        const okCheck = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "check_limits",
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            inputMode: "t2v",
            authorizedMaxCredits: 30,
          },
        });
        assert.equal(Boolean(okCheck.isError), false);
        const okText = getTextContent(okCheck);
        assert.ok(okText.includes("--max-credits"));
        assert.ok(okText.includes("video t2v"));

        // Agent restricted single-pool check is hard-blocked
        const poolBlocked = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "check_limits",
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 30,
            onlyPool: "daily_flow_credits",
          },
        });
        assert.equal(poolBlocked.isError, true);
        assert.ok(getTextContent(poolBlocked).includes("CREDIT_POOL_UNVERIFIABLE"));

        // Offline bundled server MUST NOT fake real video generation
        const offlineRun = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            prompt: "offline boundary check",
            authorizedMaxCredits: 30,
            requestKey: "r16-stdio-offline-run",
          },
        });
        assert.equal(offlineRun.isError, true);
        assert.ok(getTextContent(offlineRun).includes("ADAPTER_UNAVAILABLE"));

        assert.equal(detectSensitivePatterns(statusText).length, 0);
        assert.equal(detectSensitivePatterns(okText).length, 0);
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("verifies Agent + panel parity on playable video retrieval, pool-isolation block, and timeout anti-resubmit", async () => {
    const db = new HubDatabase(":memory:");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r16-parity-"));
    try {
      let execCount = 0;
      let shouldTimeout = false;
      const fakeExecutor: FlowRealCliExecutor = {
        async run(req) {
          execCount += 1;
          if (shouldTimeout) {
            return { exitCode: null, stdout: "", stderr: "timeout", timedOut: true };
          }
          const outDir = req.argv[req.argv.indexOf("--out-dir") + 1]!;
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(
            path.join(outDir, "parity.mp4"),
            encodeValidMp4({ durationSeconds: 5, width: 1280, height: 720, seed: 3 }),
          );
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              media_id: "media_parity_001",
              out_file: "parity.mp4",
              credits_used: 24,
              settlement_status: "settled",
            }),
            stderr: "",
            timedOut: false,
          };
        },
      };

      const projectId = db.ensureGlobalToolboxProject().projectId;
      const policyEngine = new PolicyEngine({ db });
      const prop = policyEngine.handlePolicyRequest(
        {
          action: "propose",
          projectId,
          reason: "R16 parity test policy",
          changes: {
            accountAlias: "Flow测试账号",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_video"],
            flow: {
              flowCredits: { accountCycleLimit: 500, projectLimit: 500, taskLimit: 50 },
              videoCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10 },
              allowedCreditPools: ["daily_flow_credits"],
            },
          },
        },
        "panel",
      );
      policyEngine.confirmPolicyProposal({
        projectId,
        proposalId: prop.proposal!.proposalId,
        decision: "approve",
        basePolicyVersion: prop.policy.policyVersion,
        challengeToken: prop.proposal!.challengeToken,
      });

      const adapters = new AdapterRegistry([
        createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
        createMockFlowAdapterForR16({ authenticated: true }),
        createAiStudioAdapter(),
      ]);
      const service = new HubService({
        db,
        adapters,
        flowVideoCliExecutablePath: "gflow-mock",
        flowVideoCliExecutor: fakeExecutor,
      });

      const server = createHubMcpServer({ service });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "r16-parity-client", version: "1.0.0" }, {});
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      try {
        // Panel checks limits
        const panelCheck = await client.callTool({
          name: "hub_app_flow_video_t2v",
          arguments: {
            action: "check_limits",
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 30,
          },
        });
        assert.equal(Boolean(panelCheck.isError), false);
        const panelStructured = panelCheck.structuredContent as {
          limitCheck: { specFingerprint: string };
        };

        // Agent gets identical fingerprint
        const agentCheck = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "check_limits",
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 30,
          },
        });
        const agentStructured = agentCheck.structuredContent as {
          limitCheck: { specFingerprint: string };
        };
        assert.equal(agentStructured.limitCheck.specFingerprint, panelStructured.limitCheck.specFingerprint);

        // Agent executes t2v & retrieves playable MP4
        const runRes = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            prompt: "ocean wave slow motion",
            authorizedMaxCredits: 30,
            requestKey: "r16-parity-ok",
          },
        });
        assert.equal(Boolean(runRes.isError), false);
        const runStructured = runRes.structuredContent as {
          runResult: {
            jobId: string;
            mediaId: string;
            playableVerified: boolean;
            durationVerifiedSeconds: number;
            resolutionVerified: string;
            settlementStatus: string;
          };
        };
        assert.equal(runStructured.runResult.playableVerified, true);
        assert.equal(runStructured.runResult.mediaId, "media_parity_001");
        assert.equal(runStructured.runResult.durationVerifiedSeconds, 5);
        assert.equal(runStructured.runResult.resolutionVerified, "1280x720");
        assert.equal(runStructured.runResult.settlementStatus, "settled");
        assert.equal(execCount, 1);

        // Panel inspects the same job record (read-only, zero regeneration)
        const inspectRes = await client.callTool({
          name: "hub_app_flow_video_t2v",
          arguments: {
            action: "inspect_result",
            jobId: runStructured.runResult.jobId,
          },
        });
        assert.equal(Boolean(inspectRes.isError), false);
        assert.equal(execCount, 1);

        // Timeout enters outcome_unknown; repeat call from either entry NEVER regenerates
        shouldTimeout = true;
        const toRes = await client.callTool({
          name: "hub_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            prompt: "night street neon",
            authorizedMaxCredits: 30,
            requestKey: "r16-parity-timeout",
          },
        });
        assert.equal(toRes.isError, true);
        assert.ok(getTextContent(toRes).includes("outcome_unknown"));
        assert.equal(execCount, 2);

        const panelRetry = await client.callTool({
          name: "hub_app_flow_video_t2v",
          arguments: {
            action: "run_t2v",
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            prompt: "night street neon",
            authorizedMaxCredits: 30,
            requestKey: "r16-parity-timeout",
          },
        });
        assert.equal(panelRetry.isError, true);
        assert.equal(execCount, 2); // ZERO duplicate generation!
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("blocks t2v dispatch when contract drifted, unauthenticated, or policy unapproved (zero CLI calls)", async () => {
    for (const scenario of [
      { name: "drifted", authenticated: true, removeT2v: true, approve: true, code: "CONTRACT_DRIFTED" },
      { name: "unauth", authenticated: false, removeT2v: false, approve: true, code: "AUTH_REQUIRED" },
      { name: "unapproved", authenticated: true, removeT2v: false, approve: false, code: "AUTH_REQUIRED" },
    ] as const) {
      const db = new HubDatabase(":memory:");
      let execCount = 0;
      const projectId = db.ensureGlobalToolboxProject().projectId;
      if (scenario.approve) {
        const policyEngine = new PolicyEngine({ db });
        const prop = policyEngine.handlePolicyRequest(
          {
            action: "propose",
            projectId,
            reason: `R16 ${scenario.name}`,
            changes: {
              accountAlias: "Flow测试账号",
              allowedPlatforms: ["flow"],
              allowedActions: ["flow:generate_video"],
              flow: {
                flowCredits: { accountCycleLimit: 500, projectLimit: 500, taskLimit: 50 },
                videoCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10 },
                allowedCreditPools: ["daily_flow_credits"],
              },
            },
          },
          "panel",
        );
        policyEngine.confirmPolicyProposal({
          projectId,
          proposalId: prop.proposal!.proposalId,
          decision: "approve",
          basePolicyVersion: prop.policy.policyVersion,
          challengeToken: prop.proposal!.challengeToken,
        });
      }
      const service = new HubService({
        db,
        adapters: new AdapterRegistry([
          createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
          createMockFlowAdapterForR16({ authenticated: scenario.authenticated, removeT2v: scenario.removeT2v }),
          createAiStudioAdapter(),
        ]),
        flowVideoCliExecutablePath: "gflow-mock",
        flowVideoCliExecutor: {
          async run() {
            execCount += 1;
            return { exitCode: 1, stdout: "", stderr: "must not run", timedOut: false };
          },
        },
      });
      const server = createHubMcpServer({ service });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: `r16-${scenario.name}`, version: "1.0.0" }, {});
      await server.connect(st);
      await client.connect(ct);
      try {
        for (const tool of ["hub_flow_video_t2v", "hub_app_flow_video_t2v"] as const) {
          const res = await client.callTool({
            name: tool,
            arguments: {
              action: "run_t2v",
              model: "omni-1.2-flash",
              durationSeconds: 5,
              resolution: "720p",
              aspect: "16:9",
              count: 1,
              prompt: "must not run",
              authorizedMaxCredits: 30,
              requestKey: `r16-neg-${scenario.name}`,
            },
          });
          assert.equal(res.isError, true, `${scenario.name}/${tool} must fail`);
          assert.equal((res.structuredContent as { errorCode?: string }).errorCode, scenario.code);
        }
        assert.equal(execCount, 0, `${scenario.name} must invoke CLI 0 times`);
      } finally {
        await client.close();
        await server.close();
        db.close();
      }
    }
  });
});
