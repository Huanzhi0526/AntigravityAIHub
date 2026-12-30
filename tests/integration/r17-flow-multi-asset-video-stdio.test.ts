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

      const adapters = new AdapterRegistry([
        createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
        new FlowReadOnlyAdapter({ allowPathFallback: false }),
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
        // Panel runs first_last_frame
        const panelFlf = await client.callTool({
          name: "hub_app_flow_video_multi",
          arguments: {
            action: "run",
            mode: "first_last_frame",
            draftId: "parity-flf",
            prompt: "dawn to dusk",
            assets: [
              { role: "initial_frame", filePath: startImg, draftId: "parity-flf" },
              { role: "end_frame", filePath: endImg, draftId: "parity-flf" },
            ],
            authorizedInputDirs: [authDir],
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 50,
            requestKey: "r17-parity-flf",
          },
        });
        assert.equal(Boolean(panelFlf.isError), false);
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

        // Agent runs r2v
        const agentR2v = await client.callTool({
          name: "hub_flow_video_multi",
          arguments: {
            action: "run",
            mode: "r2v",
            draftId: "parity-r2v",
            prompt: "hero scene",
            assets: [{ role: "reference", filePath: refImg, draftId: "parity-r2v" }],
            authorizedInputDirs: [authDir],
            model: "omni-1.2-flash",
            durationSeconds: 5,
            resolution: "720p",
            aspect: "16:9",
            count: 1,
            authorizedMaxCredits: 50,
            requestKey: "r17-parity-r2v",
          },
        });
        assert.equal(Boolean(agentR2v.isError), false);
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
        assert.equal(Boolean(okBoundRun.isError), false);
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
});
