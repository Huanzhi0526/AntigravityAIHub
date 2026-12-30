import assert from "node:assert/strict";
import crypto from "node:crypto";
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
  assertFlowArgsMatchRealContract,
  createAiStudioAdapter,
  createColabAdapter,
  encodeValidMp4,
  type ColabCliRunner,
  type FlowRealCliExecutor,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import {
  detectSensitivePatterns,
  type FlowAssetsR19ActionResult,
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

describe("R19 (#67) Flow assets & zero-regen recovery dual-entry parity over MCP stdio", () => {
  it("exposes account-scoped summary, reusable character preview & pending_reconcile guard from bundled ai-hub-server.mjs", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r19-stdio-data-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r19-stdio-cwd-"));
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
      const client = new Client({ name: "r19-stdio-client", version: "1.0.0" }, {});
      await client.connect(transport);
      try {
        const statusRes = await client.callTool({ name: "hub_status", arguments: {} });
        const statusText = getTextContent(statusRes);
        const snap = statusRes.structuredContent as unknown as HubSnapshot;
        const flow = snap.platforms.find((p) => p.id === "flow");
        assert.ok(flow?.flowAssetsRecoverySummary);
        assert.equal(flow.flowAssetsRecoverySummary.localRequestKeyIsNotRemoteDedupProof, true);
        assert.equal(flow.flowAssetsRecoverySummary.zeroRegenerationPolicy, true);
        assert.ok(statusText.includes("Flow 素材与补下载"));

        // Persist assets across two separate accounts via Agent MCP tool
        const upA = await client.callTool({
          name: "hub_flow_assets_r19",
          arguments: {
            action: "upsert_asset",
            accountId: "acct_alpha",
            jobId: "job_stdio_a1",
            mediaId: "media_stdio_a1",
            assetKind: "video",
            title: "Alpha Stdio Video",
          },
        });
        assert.equal(Boolean(upA.isError), false);
        const upB = await client.callTool({
          name: "hub_flow_assets_r19",
          arguments: {
            action: "upsert_asset",
            accountId: "acct_beta",
            jobId: "job_stdio_b1",
            mediaId: "media_stdio_b1",
            assetKind: "image",
            title: "Beta Stdio Image",
          },
        });
        assert.equal(Boolean(upB.isError), false);

        const assetAId = (upA.structuredContent as unknown as FlowAssetsR19ActionResult).asset!.assetId;
        const assetBId = (upB.structuredContent as unknown as FlowAssetsR19ActionResult).asset!.assetId;

        // Register reusable character on Alpha
        const charRes = await client.callTool({
          name: "hub_flow_assets_r19",
          arguments: {
            action: "register_character",
            accountId: "acct_alpha",
            name: "测试主角",
            sourceJobId: "job_stdio_a1",
            sourceMediaId: "media_stdio_a1",
            tags: ["主角"],
          },
        });
        assert.equal(Boolean(charRes.isError), false);

        // Cross-account preview MUST be rejected cleanly
        const crossPreview = await client.callTool({
          name: "hub_flow_assets_r19",
          arguments: {
            action: "preview_scope",
            accountId: "acct_alpha",
            assetIds: [assetAId, assetBId],
          },
        });
        assert.equal(Boolean(crossPreview.isError), true);
        const crossParsed = crossPreview.structuredContent as unknown as FlowAssetsR19ActionResult;
        assert.equal(crossParsed.preview?.crossAccountBlockedCount, 1);
        assert.equal(crossParsed.localRequestKeyIsNotRemoteDedupProof, true);
        assert.equal(crossParsed.regenerateCalls, 0);

        // Missing mediaId + outcome_unknown MUST hold in pending_reconcile
        const unknownRes = await client.callTool({
          name: "hub_flow_assets_r19",
          arguments: {
            action: "recover_media",
            accountId: "acct_alpha",
            jobId: "job_stdio_unknown",
            mediaId: null,
            requestKey: "local-only-key-123",
            submissionPhase: "outcome_unknown",
            assetKind: "video",
          },
        });
        assert.equal(Boolean(unknownRes.isError), true);
        const unknownParsed = unknownRes.structuredContent as unknown as FlowAssetsR19ActionResult;
        assert.equal(unknownParsed.recovery?.outcome, "pending_reconcile");
        assert.equal(unknownParsed.recovery?.localRequestKeyIsNotRemoteDedupProof, true);
        assert.equal(unknownParsed.recovery?.regenerateCalls, 0);
        assert.deepEqual(detectSensitivePatterns(getTextContent(unknownRes)), []);
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("shares identical zero-regen recovery behavior between Agent (hub_flow_assets_r19) and Panel (hub_app_flow_assets_r19)", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r19-parity-"));
    const db = new HubDatabase(path.join(tmpRoot, "hub.sqlite"));
    const validMp4 = encodeValidMp4({ width: 1280, height: 720, durationSeconds: 4 });
    const expectedSha = crypto.createHash("sha256").update(validMp4).digest("hex");
    let downloadCalls = 0;

    const mockExecutor: FlowRealCliExecutor = {
      async run(req) {
        assertFlowArgsMatchRealContract(req.argv);
        if (req.argv[0] === "data" && req.argv[1] === "media") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ media_id: req.argv[2], status: "succeeded", available: true }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.argv[0] === "data" && req.argv[1] === "download") {
          downloadCalls += 1;
          const outIdx = req.argv.indexOf("--out");
          const outDir = req.argv[outIdx + 1]!;
          const outFile = path.join(outDir, "video.mp4");
          fs.writeFileSync(outFile, validMp4);
          return {
            exitCode: 0,
            stdout: JSON.stringify({ media_id: req.argv[2], path: outFile }),
            stderr: "",
            timedOut: false,
          };
        }
        throw new Error(`Unexpected command: ${req.argv.join(" ")}`);
      },
    };

    try {
      const registry = new AdapterRegistry([
        createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
        new FlowReadOnlyAdapter({ allowPathFallback: false }),
        createAiStudioAdapter(),
      ]);
      const service = new HubService({
        db,
        adapters: registry,
        flowAssetCliExecutablePath: "mock-gflow",
        flowAssetCliExecutor: mockExecutor,
      });
      const mcp = createHubMcpServer({ service });
      const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
      await mcp.connect(serverTx);
      const client = new Client({ name: "r19-parity-client", version: "1.0.0" }, {});
      await client.connect(clientTx);
      try {
        // Panel creates missing video entry
        const panelUp = await client.callTool({
          name: "hub_app_flow_assets_r19",
          arguments: {
            action: "upsert_asset",
            accountId: "acct_shared",
            jobId: "job_parity_1",
            mediaId: "media_parity_vid",
            assetKind: "video",
            relativePath: "shared/clip.mp4",
            expectedSha256: expectedSha,
            expectedSizeBytes: validMp4.length,
          },
        });
        assert.equal(Boolean(panelUp.isError), false);
        const assetId = (panelUp.structuredContent as unknown as FlowAssetsR19ActionResult).asset!.assetId;

        // Agent recovers via real data media --check + data download
        const agentRec = await client.callTool({
          name: "hub_flow_assets_r19",
          arguments: {
            action: "recover_media",
            accountId: "acct_shared",
            assetId,
          },
        });
        assert.equal(Boolean(agentRec.isError), false);
        const agentParsed = agentRec.structuredContent as unknown as FlowAssetsR19ActionResult;
        assert.equal(agentParsed.recovery?.outcome, "recovered");
        assert.equal(agentParsed.recovery?.regenerateCalls, 0);
        assert.equal(downloadCalls, 1);

        // Panel retries same item -> preserves existing valid file without second download!
        const panelRec = await client.callTool({
          name: "hub_app_flow_assets_r19",
          arguments: {
            action: "recover_media",
            accountId: "acct_shared",
            assetId,
          },
        });
        assert.equal(Boolean(panelRec.isError), false);
        const panelParsed = panelRec.structuredContent as unknown as FlowAssetsR19ActionResult;
        assert.equal(panelParsed.recovery?.outcome, "preserved_existing");
        assert.equal(panelParsed.recovery?.preservedExistingFile, true);
        assert.equal(panelParsed.recovery?.regenerateCalls, 0);
        assert.equal(downloadCalls, 1);
      } finally {
        await client.close();
        await mcp.close();
      }
    } finally {
      db.close();
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {
        // Windows SQLite WAL handle may release asynchronously after close
      }
    }
  });
});
