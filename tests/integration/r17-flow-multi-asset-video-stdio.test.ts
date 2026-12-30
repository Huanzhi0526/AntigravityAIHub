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
  encodeValidPng,
  previewFlowMultiAssetVideoInputs,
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

function createMockFlowAdapterForR17(opts: { authenticated: boolean; removeI2v?: boolean }): FlowReadOnlyAdapter {
  const parsedRaw = JSON.parse(helpFixtureRaw) as { version: string; commands: Array<{ path: string[] }> };
  const sampleJson = opts.removeI2v
    ? JSON.stringify({
        ...parsedRaw,
        commands: parsedRaw.commands.filter((c) => !(c.path[0] === "video" && c.path[1] === "i2v")),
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

function approveFlowVideoPolicy(db: HubDatabase, projectId: string, authDir: string): void {
  const policyEngine = new PolicyEngine({ db });
  const prop = policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId,
      reason: "R17 isolated test policy",
      changes: {
        accountAlias: "Flow测试账号",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_video"],
        addAllowedInputDirs: [{ path: authDir, label: "测试素材目录" }],
        flow: {
          flowCredits: { accountCycleLimit: 500, projectLimit: 500, taskLimit: 100 },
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

describe("R17 (#65) Flow multi-asset video dual-entry parity over MCP stdio", () => {
  it("exposes multi-asset summary, previews all 3 modes & enforces draft/auth/offline guards on bundled ai-hub-server.mjs", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r17-stdio-data-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r17-stdio-cwd-"));
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r17-stdio-auth-"));
    try {
      const startImg = path.join(authDir, "start.png");
      const endImg = path.join(authDir, "end.png");
      const refImg = path.join(authDir, "ref.png");
      fs.writeFileSync(startImg, encodeValidPng(64, 64, 5));
      fs.writeFileSync(endImg, encodeValidPng(64, 64, 6));
      fs.writeFileSync(refImg, encodeValidPng(64, 64, 7));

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
      const client = new Client({ name: "r17-stdio-client", version: "1.0.0" }, {});
      await client.connect(transport);
      try {
        const statusRes = await client.callTool({ name: "hub_status", arguments: {} });
        const snap = statusRes.structuredContent as unknown as HubSnapshot;
        const flow = snap.platforms.find((p) => p.id === "flow");
        assert.ok(flow?.flowMultiAssetVideoSummary);
        assert.equal(flow.flowMultiAssetVideoSummary.neverDowngradeToT2v, true);
        assert.equal(flow.flowMultiAssetVideoSummary.paidApiFallbackAllowed, false);
        assert.deepEqual([...flow.flowMultiAssetVideoSummary.supportedModes], [
          "i2v",
          "first_last_frame",
          "r2v",
        ]);

        // Agent preview before policy approval of authDir MUST be blocked (zero directory escalation)
        const unapprovedPrev = await client.callTool({
          name: "hub_flow_video_multi",
          arguments: {
            action: "preview",
            mode: "i2v",
            draftId: "stdio-unapproved",
            prompt: "camera pan",
            assets: [{ role: "initial_frame", filePath: startImg, draftId: "stdio-unapproved" }],
            authorizedInputDirs: [authDir],
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 50,
          },
        });
        assert.equal(unapprovedPrev.isError, true);

        // Panel confirms policy approving authDir for Flow video inputs
        const propRes = await client.callTool({
          name: "hub_policy",
          arguments: {
            action: "propose",
            reason: "Approve R17 stdio authDir",
            changes: {
              accountAlias: "Flow测试账号",
              allowedPlatforms: ["flow"],
              allowedActions: ["flow:generate_video"],
              addAllowedInputDirs: [{ path: authDir, label: "测试素材目录" }],
            },
          },
        });
        assert.equal(Boolean(propRes.isError), false);
        const propResData = (
          propRes.structuredContent as {
            result: { proposal: { proposalId: string; basePolicyVersion: number } };
          }
        ).result;
        const panelRead = await client.callTool({
          name: "hub_app_confirm_policy",
          arguments: { decision: "approve" },
        });
        const panelSnap = (
          panelRead.structuredContent as {
            snapshot: {
              policy: {
                pendingProposals: Array<{ proposalId: string; challengeToken: string }>;
              };
            };
          }
        ).snapshot;
        const pendingProp = panelSnap.policy.pendingProposals.find(
          (p) => p.proposalId === propResData.proposal.proposalId,
        )!;
        const confirmRes = await client.callTool({
          name: "hub_app_confirm_policy",
          arguments: {
            proposalId: propResData.proposal.proposalId,
            decision: "approve",
            basePolicyVersion: propResData.proposal.basePolicyVersion,
            challengeToken: pendingProp.challengeToken,
          },
        });
        assert.equal(Boolean(confirmRes.isError), false);

        // Agent preview i2v
        const p1 = await client.callTool({
          name: "hub_flow_video_multi",
          arguments: {
            action: "preview",
            mode: "i2v",
            draftId: "stdio-d1",
            prompt: "camera pan",
            assets: [{ role: "initial_frame", filePath: startImg, draftId: "stdio-d1" }],
            authorizedInputDirs: [authDir],
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 50,
          },
        });
        assert.equal(Boolean(p1.isError), false);
        assert.ok(getTextContent(p1).includes("downgradedToT2v=false"));
        assert.ok(getTextContent(p1).includes("generateCalls=0"));
        assert.ok(getTextContent(p1).includes("video i2v"));

        // Agent draft bleed rejected with zero generate calls
        const bleed = await client.callTool({
          name: "hub_flow_video_multi",
          arguments: {
            action: "preview",
            mode: "first_last_frame",
            draftId: "stdio-d2",
            prompt: "transition",
            assets: [
              { role: "initial_frame", filePath: startImg, draftId: "stdio-d2" },
              { role: "end_frame", filePath: endImg, draftId: "foreign-draft" },
            ],
            authorizedInputDirs: [authDir],
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 60,
          },
        });
        assert.equal(bleed.isError, true);
        assert.ok(getTextContent(bleed).includes("DRAFT_BLEED_BLOCKED"));
        assert.ok(getTextContent(bleed).includes("generateCalls=0"));

        // Offline bundled server MUST NOT fake real multi-asset video generation
        const offlineRun = await client.callTool({
          name: "hub_flow_video_multi",
          arguments: {
            action: "run",
            mode: "r2v",
            draftId: "stdio-d3",
            prompt: "character walks",
            assets: [{ role: "reference", filePath: refImg, draftId: "stdio-d3" }],
            authorizedInputDirs: [authDir],
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 60,
            requestKey: "r17-stdio-offline",
          },
        });
        assert.equal(offlineRun.isError, true);
        assert.ok(getTextContent(offlineRun).includes("ADAPTER_UNAVAILABLE"));
        assert.ok(getTextContent(offlineRun).includes("generateCalls=0"));

        assert.equal(detectSensitivePatterns(getTextContent(p1)).length, 0);
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });

  it("verifies panel + Agent parity for all 3 modes with playable MP4 & non-downgrade receipts", async () => {
    const db = new HubDatabase(":memory:");
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r17-parity-auth-"));
    try {
      const startImg = path.join(authDir, "start.png");
      const endImg = path.join(authDir, "end.png");
      const refImg = path.join(authDir, "ref.png");
      fs.writeFileSync(startImg, encodeValidPng(80, 80, 11));
      fs.writeFileSync(endImg, encodeValidPng(80, 80, 12));
      fs.writeFileSync(refImg, encodeValidPng(80, 80, 13));

      const startHash = previewFlowMultiAssetVideoInputs({
        mode: "i2v",
        draftId: "d",
        prompt: "p",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
      }).assets[0]!.sha256;
      const endHash = previewFlowMultiAssetVideoInputs({
        mode: "i2v",
        draftId: "d",
        prompt: "p",
        assets: [{ role: "initial_frame", filePath: endImg, draftId: "d" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
      }).assets[0]!.sha256;
      const refHash = previewFlowMultiAssetVideoInputs({
        mode: "r2v",
        draftId: "d",
        prompt: "p",
        assets: [{ role: "reference", filePath: refImg, draftId: "d" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
      }).assets[0]!.sha256;

      let execCount = 0;
      const executor: FlowRealCliExecutor = {
        async run(req) {
          execCount += 1;
          const outDir = req.argv[req.argv.indexOf("--out-dir") + 1]!;
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(
            path.join(outDir, "multi.mp4"),
            encodeValidMp4({ durationSeconds: 5, width: 1280, height: 720, seed: 21 }),
          );
          const sub = req.argv[1]!;
          const hashes = sub === "r2v" ? [refHash] : req.argv.includes("--end-frame") ? [startHash, endHash] : [startHash];
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              media_id: `media_multi_${execCount}`,
              out_file: "multi.mp4",
              mode: sub,
              referenced_input_sha256s: hashes,
              credits_used: sub === "r2v" ? 36 : 24,
              settlement_status: "settled",
            }),
            stderr: "",
            timedOut: false,
          };
        },
      };

      const projectId = db.ensureGlobalToolboxProject().projectId;
      approveFlowVideoPolicy(db, projectId, authDir);
      const adapters = new AdapterRegistry([
        createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
        createMockFlowAdapterForR17({ authenticated: true }),
        createAiStudioAdapter(),
      ]);
      const service = new HubService({
        db,
        adapters,
        flowVideoCliExecutablePath: "gflow-mock",
        flowVideoCliExecutor: executor,
      });
      const server = createHubMcpServer({ service });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "r17-parity", version: "1.0.0" }, {});
      await server.connect(st);
      await client.connect(ct);

      try {
        // Panel previews & runs first_last_frame with bound previewId + costConfirmed + executionApproved
        const flfArgs = {
          mode: "first_last_frame" as const,
          draftId: "parity-flf",
          prompt: "dawn to dusk",
          assets: [
            { role: "initial_frame" as const, filePath: startImg, draftId: "parity-flf" },
            { role: "end_frame" as const, filePath: endImg, draftId: "parity-flf" },
          ],
          authorizedInputDirs: [authDir],
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 50,
        };
        const flfPrev = await client.callTool({
          name: "hub_app_flow_video_multi",
          arguments: { action: "preview", ...flfArgs },
        });
        assert.equal(Boolean(flfPrev.isError), false);
        const flfPrevId = (flfPrev.structuredContent as { preview?: { previewId?: string } }).preview?.previewId;
        assert.ok(flfPrevId);

        const panelFlf = await client.callTool({
          name: "hub_app_flow_video_multi",
          arguments: {
            action: "run",
            previewId: flfPrevId,
            costConfirmed: true,
            executionApproved: true,
            ...flfArgs,
            requestKey: "r17-parity-flf",
          },
        });
        assert.equal(Boolean(panelFlf.isError), false, getTextContent(panelFlf));
        const flfData = panelFlf.structuredContent as {
          runResult: { jobId: string; downgradedToT2v: boolean; playableVerified: boolean; referencedInputSha256s: string[] };
        };
        assert.equal(flfData.runResult.downgradedToT2v, false);
        assert.equal(flfData.runResult.playableVerified, true);
        assert.equal(flfData.runResult.referencedInputSha256s.length, 2);

        // Agent inspects the exact same job read-only (zero regeneration)
        const agentInspect = await client.callTool({
          name: "hub_flow_video_multi",
          arguments: {
            action: "inspect_result",
            jobId: flfData.runResult.jobId,
          },
        });
        assert.equal(Boolean(agentInspect.isError), false);
        assert.equal(execCount, 1);

        // Agent previews & runs r2v with bound previewId + confirmations
        const r2vArgs = {
          mode: "r2v" as const,
          draftId: "parity-r2v",
          prompt: "hero scene",
          assets: [{ role: "reference" as const, filePath: refImg, draftId: "parity-r2v" }],
          authorizedInputDirs: [authDir],
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 50,
        };
        const r2vPrev = await client.callTool({
          name: "hub_flow_video_multi",
          arguments: { action: "preview", ...r2vArgs },
        });
        assert.equal(Boolean(r2vPrev.isError), false);
        const r2vPrevId = (r2vPrev.structuredContent as { preview?: { previewId?: string } }).preview?.previewId;
        assert.ok(r2vPrevId);

        const agentR2v = await client.callTool({
          name: "hub_flow_video_multi",
          arguments: {
            action: "run",
            previewId: r2vPrevId,
            costConfirmed: true,
            executionApproved: true,
            ...r2vArgs,
            requestKey: "r17-parity-r2v",
          },
        });
        assert.equal(Boolean(agentR2v.isError), false, getTextContent(agentR2v));
        assert.equal(execCount, 2);

        // Issue #81 Stage 05: End-to-end previewId binding over MCP tools
        const prevRes = await client.callTool({
          name: "hub_app_flow_video_multi",
          arguments: {
            action: "preview",
            mode: "i2v",
            draftId: "stage05-d1",
            prompt: "slow zoom in",
            assets: [{ role: "initial_frame", filePath: startImg, draftId: "stage05-d1" }],
            authorizedInputDirs: [authDir],
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 50,
          },
        });
        assert.equal(Boolean(prevRes.isError), false);
        const prevId = (prevRes.structuredContent as { preview?: { previewId?: string } }).preview?.previewId;
        assert.ok(prevId && prevId.startsWith("fvprev_"));

        // Mismatched prompt with bound previewId MUST be rejected with ZERO extra execution
        const driftedRun = await client.callTool({
          name: "hub_flow_video_multi",
          arguments: {
            action: "run",
            previewId: prevId,
            costConfirmed: true,
            executionApproved: true,
            mode: "i2v",
            draftId: "stage05-d1",
            prompt: "slow zoom in TAMPERED",
            assets: [{ role: "initial_frame", filePath: startImg, draftId: "stage05-d1" }],
            authorizedInputDirs: [authDir],
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 50,
            requestKey: "stage05-mcp-key",
          },
        });
        assert.equal(driftedRun.isError, true);
        assert.equal(execCount, 2);

        // Matching previewId succeeds using the SAME requestKey
        const okBoundRun = await client.callTool({
          name: "hub_flow_video_multi",
          arguments: {
            action: "run",
            previewId: prevId,
            costConfirmed: true,
            executionApproved: true,
            mode: "i2v",
            draftId: "stage05-d1",
            prompt: "slow zoom in",
            assets: [{ role: "initial_frame", filePath: startImg, draftId: "stage05-d1" }],
            authorizedInputDirs: [authDir],
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 50,
            requestKey: "stage05-mcp-key",
          },
        });
        assert.equal(Boolean(okBoundRun.isError), false, getTextContent(okBoundRun));
        assert.equal(execCount, 3);
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      db.close();
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });

  it("Issue #81 Codex review 03/05: enforces all 6 independent pre-dispatch gates on BOTH panel & Agent with zero CLI calls and unpoisoned requestKey", async () => {
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r17-gates-auth-"));
    const rogueDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r17-gates-rogue-"));
    try {
      const startImg = path.join(authDir, "start.png");
      const rogueImg = path.join(rogueDir, "rogue.png");
      fs.writeFileSync(startImg, encodeValidPng(80, 80, 19));
      fs.writeFileSync(rogueImg, encodeValidPng(80, 80, 23));

      const startHash = previewFlowMultiAssetVideoInputs({
        mode: "i2v",
        draftId: "gate-d1",
        prompt: "gate test",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "gate-d1" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
      }).assets[0]!.sha256;

      async function withHarness(
        opts: { authenticated: boolean; removeI2v?: boolean; approvePolicy: boolean },
        fn: (client: Client, getExecCount: () => number) => Promise<void>,
      ) {
        const db = new HubDatabase(":memory:");
        const projectId = db.ensureGlobalToolboxProject().projectId;
        if (opts.approvePolicy) {
          approveFlowVideoPolicy(db, projectId, authDir);
        }
        let execCount = 0;
        const executor: FlowRealCliExecutor = {
          async run(req) {
            execCount += 1;
            const outDir = req.argv[req.argv.indexOf("--out-dir") + 1]!;
            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(
              path.join(outDir, "gate.mp4"),
              encodeValidMp4({ durationSeconds: 5, width: 1280, height: 720, seed: 31 }),
            );
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                media_id: "media_gate_ok",
                out_file: "gate.mp4",
                mode: "i2v",
                referenced_input_sha256s: [startHash],
                credits_used: 20,
                settlement_status: "settled",
              }),
              stderr: "",
              timedOut: false,
            };
          },
        };
        const service = new HubService({
          db,
          adapters: new AdapterRegistry([
            createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
            createMockFlowAdapterForR17({ authenticated: opts.authenticated, removeI2v: opts.removeI2v }),
            createAiStudioAdapter(),
          ]),
          flowVideoCliExecutablePath: "gflow-mock",
          flowVideoCliExecutor: executor,
        });
        const server = createHubMcpServer({ service });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "r17-gates", version: "1.0.0" }, {});
        await server.connect(st);
        await client.connect(ct);
        try {
          await fn(client, () => execCount);
        } finally {
          await client.close();
          await server.close();
          db.close();
        }
      }

      const baseArgs = {
        mode: "i2v" as const,
        draftId: "gate-d1",
        prompt: "gate test",
        assets: [{ role: "initial_frame" as const, filePath: startImg, draftId: "gate-d1" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
      };

      const assertBlocked = (
        label: string,
        res: { isError?: boolean; structuredContent?: unknown; content?: unknown },
        expectedCode: string,
      ) => {
        assert.equal(res.isError, true, `${label} must fail`);
        const sc = res.structuredContent as {
          errorCode?: string;
          generateCalls?: number;
          runResult?: { errorCode?: string; submissionPhase?: string; generateCalls?: number; uploadCalls?: number };
        };
        const code = sc.errorCode ?? sc.runResult?.errorCode;
        assert.equal(code, expectedCode, `${label} expected ${expectedCode}, got ${code}`);
        assert.notEqual(code, "SUBMISSION_UNKNOWN", `${label} must never enter SUBMISSION_UNKNOWN`);
        const text = getTextContent(res);
        assert.equal(text.includes("SUBMISSION_UNKNOWN"), false, `${label} text must not mention SUBMISSION_UNKNOWN`);
        if (sc.runResult) {
          assert.equal(sc.runResult.submissionPhase, "unsubmitted", `${label} must stay unsubmitted`);
          assert.equal(sc.runResult.generateCalls, 0, `${label} runResult.generateCalls must be 0`);
          assert.equal(sc.runResult.uploadCalls, 0, `${label} runResult.uploadCalls must be 0`);
        } else {
          assert.equal(sc.generateCalls, 0, `${label} generateCalls must be 0`);
          assert.ok(text.includes("上传=0"), `${label} must report 上传=0`);
          assert.ok(text.includes("生成=0"), `${label} must report 生成=0`);
        }
      };

      // Gate 1: Drifted contract (missing video i2v)
      await withHarness({ authenticated: true, removeI2v: true, approvePolicy: true }, async (client, count) => {
        for (const tool of ["hub_flow_video_multi", "hub_app_flow_video_multi"] as const) {
          const r = await client.callTool({
            name: tool,
            arguments: { action: "run", ...baseArgs, requestKey: `g1-${tool}` },
          });
          assertBlocked(`drifted/${tool}`, r, "CONTRACT_DRIFTED");
        }
        assert.equal(count(), 0);
      });

      // Gate 2: Verified contract + unauthenticated / disconnected
      await withHarness({ authenticated: false, approvePolicy: true }, async (client, count) => {
        for (const tool of ["hub_flow_video_multi", "hub_app_flow_video_multi"] as const) {
          const r = await client.callTool({
            name: tool,
            arguments: { action: "run", ...baseArgs, requestKey: `g2-${tool}` },
          });
          assertBlocked(`unauth/${tool}`, r, "AUTH_REQUIRED");
        }
        assert.equal(count(), 0);
      });

      // Gate 3a: Unapproved project policy
      await withHarness({ authenticated: true, approvePolicy: false }, async (client, count) => {
        for (const tool of ["hub_flow_video_multi", "hub_app_flow_video_multi"] as const) {
          const r = await client.callTool({
            name: tool,
            arguments: { action: "run", ...baseArgs, requestKey: `g3a-${tool}` },
          });
          assertBlocked(`unapproved/${tool}`, r, "AUTH_REQUIRED");
        }
        assert.equal(count(), 0);
      });

      // Gate 3b + 4 + 5 + 6 + unpoisoned requestKey reuse
      await withHarness({ authenticated: true, approvePolicy: true }, async (client, count) => {
        // Gate 3b: Caller-supplied dir outside policy.allowedInputDirs
        for (const tool of ["hub_flow_video_multi", "hub_app_flow_video_multi"] as const) {
          const r = await client.callTool({
            name: tool,
            arguments: {
              action: "run",
              ...baseArgs,
              assets: [{ role: "initial_frame", filePath: rogueImg, draftId: "gate-d1" }],
              authorizedInputDirs: [rogueDir],
              requestKey: "shared-gate-key",
            },
          });
          assertBlocked(`rogue-dir/${tool}`, r, "PATH_FORBIDDEN");
        }

        // Gate 4: Missing previewId
        for (const tool of ["hub_flow_video_multi", "hub_app_flow_video_multi"] as const) {
          const r = await client.callTool({
            name: tool,
            arguments: {
              action: "run",
              ...baseArgs,
              costConfirmed: true,
              executionApproved: true,
              requestKey: "shared-gate-key",
            },
          });
          assertBlocked(`no-preview/${tool}`, r, "CONFIRMATION_REQUIRED");
        }

        const prevRes = await client.callTool({
          name: "hub_app_flow_video_multi",
          arguments: { action: "preview", ...baseArgs },
        });
        const prevId = (prevRes.structuredContent as { preview?: { previewId?: string } }).preview!.previewId!;

        // Gate 5: costConfirmed=false
        for (const tool of ["hub_flow_video_multi", "hub_app_flow_video_multi"] as const) {
          const r = await client.callTool({
            name: tool,
            arguments: {
              action: "run",
              previewId: prevId,
              costConfirmed: false,
              executionApproved: true,
              ...baseArgs,
              requestKey: "shared-gate-key",
            },
          });
          assertBlocked(`no-cost/${tool}`, r, "CONFIRMATION_REQUIRED");
        }

        // Gate 6: executionApproved=false
        for (const tool of ["hub_flow_video_multi", "hub_app_flow_video_multi"] as const) {
          const r = await client.callTool({
            name: tool,
            arguments: {
              action: "run",
              previewId: prevId,
              costConfirmed: true,
              executionApproved: false,
              ...baseArgs,
              requestKey: "shared-gate-key",
            },
          });
          assertBlocked(`no-exec/${tool}`, r, "CONFIRMATION_REQUIRED");
        }
        assert.equal(count(), 0, "All 6 negative gates must invoke CLI 0 times");

        // Now satisfy ALL gates using the SAME requestKey -> succeeds ONCE (proving key was never poisoned!)
        const okRes = await client.callTool({
          name: "hub_flow_video_multi",
          arguments: {
            action: "run",
            previewId: prevId,
            costConfirmed: true,
            executionApproved: true,
            ...baseArgs,
            requestKey: "shared-gate-key",
          },
        });
        assert.equal(Boolean(okRes.isError), false, getTextContent(okRes));
        assert.equal(count(), 1);
      });
    } finally {
      fs.rmSync(authDir, { recursive: true, force: true });
      fs.rmSync(rogueDir, { recursive: true, force: true });
    }
  });
});
