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
  ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN,
  computeFlowVideoEditSpecFingerprint,
  createAiStudioAdapter,
  createColabAdapter,
  encodeValidMp4,
  type ColabCliRunner,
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

describe("R18 (#66) Flow video edit dual-entry parity over MCP stdio & shared HubService", () => {
  it("exposes step disclosure, quote-reuse rejection & R18 summary from bundled ai-hub-server.mjs over stdio", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r18-stdio-data-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r18-stdio-cwd-"));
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
      const client = new Client({ name: "r18-stdio-client", version: "1.0.0" }, {});
      await client.connect(transport);
    try {
        const statusRes = await client.callTool({ name: "hub_status", arguments: {} });
        const statusText = getTextContent(statusRes);
        const snap = statusRes.structuredContent as unknown as HubSnapshot;
        const flow = snap.platforms.find((p) => p.id === "flow");
        assert.ok(flow?.flowVideoEditPipelineSummary);
        assert.equal(flow.flowVideoEditPipelineSummary.originalCreationQuoteReuseBlocked, true);
        assert.equal(flow.flowVideoEditPipelineSummary.localZeroCreditSupported, true);
        assert.equal(flow.flowVideoEditPipelineSummary.liveOnlineVerified, false);
        assert.ok(statusText.includes("Flow 视频编辑流水线"));

        // Agent disclosure check: original creation quote reuse MUST be rejected
        const future = new Date(Date.now() + 3600_000).toISOString();
        const fp = computeFlowVideoEditSpecFingerprint({
          operation: "video_extend",
          sourceVersionId: "v0",
          aspect: "16:9",
          durationSeconds: 5,
          segments: 1,
        });
        const blockedRes = await client.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: {
            action: "disclose_plan",
            sourceVersionId: "v0",
            originalCreationQuoteId: "q_t2v_origin_01",
            steps: [
              { kind: "extract_frame", framePosition: "first" },
              {
                kind: "video_extend",
                prompt: "continue shot",
                aspect: "16:9",
                durationSeconds: 5,
                segments: 1,
                quote: {
                  quoteId: "q_t2v_origin_01",
                  quoteKind: "original_creation_quote",
                  operation: "video_extend",
                  sourceVersionId: "v0",
                  specFingerprint: fp,
                  quotedCredits: 20,
                  authorizedMaxCredits: 30,
                  expiresAt: future,
                },
              },
              { kind: "export_playable_scene", outFile: "exports/final.mp4" },
            ],
          },
        });
        assert.equal(blockedRes.isError, true);
        const blockedText = getTextContent(blockedRes);
        assert.ok(blockedText.includes(ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN));
        assert.ok(blockedText.includes("local_zero_credit"));
        assert.ok(blockedText.includes("cloud_spend"));

        // Valid independent quote passes disclosure cleanly
        const okRes = await client.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: {
            action: "disclose_plan",
            sourceVersionId: "v0",
            originalCreationQuoteId: "q_t2v_origin_01",
            steps: [
              { kind: "extract_frame", framePosition: "first" },
              {
                kind: "video_extend",
                prompt: "continue shot",
                aspect: "16:9",
                durationSeconds: 5,
                segments: 1,
                quote: {
                  quoteId: "q_ext_fresh_02",
                  quoteKind: "independent_extend_quote",
                  operation: "video_extend",
                  sourceVersionId: "v0",
                  specFingerprint: fp,
                  quotedCredits: 20,
                  authorizedMaxCredits: 30,
                  expiresAt: future,
                },
              },
              { kind: "arrange_shots", shotOrderVersionIds: ["v0", "ext1"] },
              { kind: "export_playable_scene", outFile: "exports/final.mp4" },
            ],
          },
        });
        assert.equal(Boolean(okRes.isError), false);
        assert.equal(detectSensitivePatterns(getTextContent(okRes)).length, 0);
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("shares identical local export & zero-regeneration resume state across panel & agent MCP tools", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r18-parity-"));
    const db = new HubDatabase(path.join(dataDir, "hub.sqlite"));
    const [agentClientT, agentServerT] = InMemoryTransport.createLinkedPair();
    const [panelClientT, panelServerT] = InMemoryTransport.createLinkedPair();
    let service: HubService | null = null;
    try {
      const registry = new AdapterRegistry([
        createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
        new FlowReadOnlyAdapter({ disabled: true }),
        createAiStudioAdapter(),
      ]);
      let failOnce = true;
      service = new HubService({ db, adapters: registry });
      service.flowVideoEditPipeline.setBeforeExportWriteHook(() => {
        if (failOnce) {
          failOnce = false;
          throw new Error("模拟导出写入中断");
        }
      });

      const origMp4 = encodeValidMp4({ seed: 42, durationSeconds: 5 });
      service.flowVideoEditPipeline.createPipeline({
        pipelineId: "pipe_parity_1",
        projectId: db.ensureGlobalToolboxProject().projectId,
        title: "双入口共享编辑流水线",
        originalBytes: origMp4,
        originalVersionId: "v0",
        originalDurationSeconds: 5,
        steps: [
          { stepId: "s_frame", kind: "extract_frame", sourceVersionId: "v0", framePosition: "first" },
          { stepId: "s_order", kind: "arrange_shots", shotOrderVersionIds: ["v0"] },
          { stepId: "s_export", kind: "export_playable_scene" },
        ],
      });

      const agentServer = createHubMcpServer({ service });
      const panelServer = createHubMcpServer({ service });
      const agentClient = new Client({ name: "r18-agent", version: "1.0.0" }, {});
      const panelClient = new Client({ name: "r18-panel", version: "1.0.0" }, {});
      await Promise.all([
        agentServer.connect(agentServerT),
        panelServer.connect(panelServerT),
        agentClient.connect(agentClientT),
        panelClient.connect(panelClientT),
      ]);

    try {
        // Agent runs pipeline -> hits transient export failure after s_frame & s_order succeed
        const run1 = await agentClient.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: { action: "run_pipeline", pipelineId: "pipe_parity_1" },
        });
        assert.equal(run1.isError, true);
        const s1 = run1.structuredContent as {
          regeneratedExistingClips: number;
          pipeline?: { status: string; completedStepCount: number };
        };
        assert.equal(s1.regeneratedExistingClips, 0);
        assert.equal(s1.pipeline?.status, "failed");
        assert.equal(s1.pipeline?.completedStepCount, 2);

        // Panel resumes from checkpoint -> skips 2 completed steps, completes local MP4 export!
        const run2 = await panelClient.callTool({
          name: "hub_app_flow_video_edit_r18",
          arguments: { action: "resume_pipeline", pipelineId: "pipe_parity_1" },
        });
        assert.equal(Boolean(run2.isError), false);
        const s2 = run2.structuredContent as {
          regeneratedExistingClips: number;
          skippedCompletedSteps: number;
          pipeline?: { status: string; exportedDeliverablePath: string | null; originalPreserved: boolean };
        };
        assert.equal(s2.regeneratedExistingClips, 0);
        assert.equal(s2.skippedCompletedSteps, 2);
        assert.equal(s2.pipeline?.status, "completed");
        assert.equal(s2.pipeline?.originalPreserved, true);
        assert.ok(s2.pipeline?.exportedDeliverablePath);

        // Agent verifies identical lineage integrity
        const ver = await agentClient.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: { action: "verify_lineage", pipelineId: "pipe_parity_1" },
        });
        assert.equal(Boolean(ver.isError), false);
        assert.ok(getTextContent(ver).includes("原件完好=是"));
      } finally {
        await Promise.all([
          agentClient.close(),
          panelClient.close(),
          agentServer.close(),
          panelServer.close(),
        ]);
      }
    } finally {
      service?.close();
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
