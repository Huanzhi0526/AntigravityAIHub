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

  it("Issue #81 Stage 01: session bound to Project A returns A/A (never Global G list + A snapshot) when projectId is omitted", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r18-scope-ga-"));
    const db = new HubDatabase(path.join(dataDir, "hub.sqlite"));
    const [agentClientT, agentServerT] = InMemoryTransport.createLinkedPair();
    const [panelClientT, panelServerT] = InMemoryTransport.createLinkedPair();
    let service: HubService | null = null;
    try {
      const globalProj = db.ensureGlobalToolboxProject();
      const projA = db.upsertAliasProject({ projectAlias: "Project-A-Scope" });
      const projB = db.upsertAliasProject({ projectAlias: "Project-B-Scope" });
      const registry = new AdapterRegistry([
        createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
        new FlowReadOnlyAdapter({ disabled: true }),
        createAiStudioAdapter(),
      ]);
      service = new HubService({ db, adapters: registry });

      const origMp4G = encodeValidMp4({ seed: 11, durationSeconds: 4 });
      const origMp4A = encodeValidMp4({ seed: 22, durationSeconds: 5 });
      const origMp4B = encodeValidMp4({ seed: 33, durationSeconds: 6 });
      service.flowVideoEditPipeline.createPipeline({
        pipelineId: "pipe_global_g",
        projectId: globalProj.projectId,
        title: "全局任务 G",
        originalBytes: origMp4G,
        originalVersionId: "v0_g",
        originalDurationSeconds: 4,
        steps: [{ stepId: "s1", kind: "extract_frame", sourceVersionId: "v0_g", framePosition: "first" }],
      });
      service.flowVideoEditPipeline.createPipeline({
        pipelineId: "pipe_proj_a",
        projectId: projA.projectId,
        title: "项目任务 A",
        originalBytes: origMp4A,
        originalVersionId: "v0_a",
        originalDurationSeconds: 5,
        steps: [{ stepId: "s1", kind: "extract_frame", sourceVersionId: "v0_a", framePosition: "first" }],
      });
      service.flowVideoEditPipeline.createPipeline({
        pipelineId: "pipe_proj_b",
        projectId: projB.projectId,
        title: "项目任务 B",
        originalBytes: origMp4B,
        originalVersionId: "v0_b",
        originalDurationSeconds: 6,
        steps: [{ stepId: "s1", kind: "extract_frame", sourceVersionId: "v0_b", framePosition: "first" }],
      });

      const sessionId = "sess_scope_test";
      db.selectSessionProject(sessionId, projA.projectId);

      const agentServer = createHubMcpServer({ service });
      const panelServer = createHubMcpServer({ service });
      const agentClient = new Client({ name: "r18-scope-agent", version: "1.0.0" }, {});
      const panelClient = new Client({ name: "r18-scope-panel", version: "1.0.0" }, {});
      await Promise.all([
        agentServer.connect(agentServerT),
        panelServer.connect(panelServerT),
        agentClient.connect(agentClientT),
        panelClient.connect(panelClientT),
      ]);

      try {
        for (const [label, client, toolName] of [
          ["agent", agentClient, "hub_flow_video_edit_r18"],
          ["panel", panelClient, "hub_app_flow_video_edit_r18"],
        ] as const) {
          const res = await client.callTool({
            name: toolName,
            arguments: { action: "list_pipelines", sessionId },
          });
          assert.equal(Boolean(res.isError), false);
          const payload = res.structuredContent as {
            pipelines: Array<{ pipelineId: string; projectId: string }>;
            snapshot: HubSnapshot;
          };
          const listIds = payload.pipelines.map((p) => p.pipelineId);
          const snapFlow = payload.snapshot.platforms.find((p) => p.id === "flow");
          const snapIds = (snapFlow?.flowVideoEditPipelineSummary?.pipelines ?? []).map((p) => p.pipelineId);
          assert.equal(
            payload.snapshot.activeProject?.projectId,
            projA.projectId,
            `${label} snapshot activeProject must be Project A`,
          );
          assert.deepEqual(
            listIds,
            ["pipe_proj_a"],
            `${label} list_pipelines must return Project A tasks (not Global G)`,
          );
          assert.deepEqual(
            snapIds,
            ["pipe_proj_a"],
            `${label} snapshot pipelines must match Project A`,
          );
        }

        // Explicit Project A -> A/A
        const expA = await agentClient.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: { action: "list_pipelines", sessionId, projectId: projA.projectId },
        });
        const expAPayload = expA.structuredContent as {
          pipelines: Array<{ pipelineId: string }>;
          snapshot: HubSnapshot;
        };
        assert.deepEqual(expAPayload.pipelines.map((p) => p.pipelineId), ["pipe_proj_a"]);
        assert.equal(expAPayload.snapshot.activeProject?.projectId, projA.projectId);

        // Explicit Global G -> G/G without mutating session A
        const expG = await agentClient.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: { action: "list_pipelines", sessionId, projectId: globalProj.projectId },
        });
        const expGPayload = expG.structuredContent as {
          pipelines: Array<{ pipelineId: string }>;
          snapshot: HubSnapshot;
        };
        assert.deepEqual(expGPayload.pipelines.map((p) => p.pipelineId), ["pipe_global_g"]);
        assert.equal(expGPayload.snapshot.activeProject?.projectId, globalProj.projectId);
        assert.equal(
          db.getSession(sessionId)?.activeProjectId,
          projA.projectId,
          "explicit Global query must not overwrite session's selected Project A",
        );

        // Invalid projectId -> explicit error on BOTH entries, zero silent fallback AND zero cross-project data leakage
        for (const [label, client, toolName] of [
          ["agent", agentClient, "hub_flow_video_edit_r18"],
          ["panel", panelClient, "hub_app_flow_video_edit_r18"],
        ] as const) {
          const badProj = await client.callTool({
            name: toolName,
            arguments: { action: "list_pipelines", sessionId, projectId: "proj_deadbeef0000" },
          });
          assert.equal(badProj.isError, true, `${label} invalid projectId must return isError=true`);
          const badPayload = badProj.structuredContent as {
            errorCode?: string;
            snapshot: HubSnapshot;
          };
          assert.equal(badPayload.errorCode, "PROJECT_NOT_FOUND", `${label} must return PROJECT_NOT_FOUND`);
          const badFlow = badPayload.snapshot.platforms.find((p) => p.id === "flow");
          assert.deepEqual(
            badFlow?.flowVideoEditPipelineSummary?.pipelines ?? [],
            [],
            `${label} error snapshot must NOT leak G/A/B pipelines`,
          );
          const serializedBad = JSON.stringify(badPayload);
          for (const leaked of [
            "pipe_global_g",
            "pipe_proj_a",
            "pipe_proj_b",
            "全局任务 G",
            "项目任务 A",
            "项目任务 B",
          ]) {
            assert.equal(
              serializedBad.includes(leaked),
              false,
              `${label} error payload leaked forbidden token: ${leaked}`,
            );
          }
        }

        // Unbound session -> G/G
        const unbound = await agentClient.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: { action: "list_pipelines", sessionId: "sess_unbound_new" },
        });
        const unboundPayload = unbound.structuredContent as {
          pipelines: Array<{ pipelineId: string }>;
          snapshot: HubSnapshot;
        };
        assert.deepEqual(unboundPayload.pipelines.map((p) => p.pipelineId), ["pipe_global_g"]);
        assert.equal(unboundPayload.snapshot.activeProject?.projectId, globalProj.projectId);

        // Cross-project by-ID access while session is bound to A -> rejected
        const crossGet = await agentClient.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: { action: "get_pipeline", sessionId, pipelineId: "pipe_global_g" },
        });
        assert.equal(crossGet.isError, true);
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

  it("Issue #81 Stage 01: bundled ai-hub-server.mjs stdio verifies G/A scope consistency & cross-project rejection", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r18-stdio-ga-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r18-stdio-ga-cwd-"));
    try {
      // Seed Global G and Project A pipelines before launching bundled server
      const seedDb = new HubDatabase(dataDir);
      const globalProj = seedDb.ensureGlobalToolboxProject();
      const projA = seedDb.upsertAliasProject({ projectAlias: "Stdio-Project-A" });
      const seedService = new HubService({
        db: seedDb,
        adapters: new AdapterRegistry([
          createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
          new FlowReadOnlyAdapter({ disabled: true }),
          createAiStudioAdapter(),
        ]),
      });
      seedService.flowVideoEditPipeline.createPipeline({
        pipelineId: "pipe_stdio_g",
        projectId: globalProj.projectId,
        title: "全局任务 G",
        originalBytes: encodeValidMp4({ seed: 101, durationSeconds: 4 }),
        originalVersionId: "v0_sg",
        originalDurationSeconds: 4,
        steps: [{ stepId: "s1", kind: "extract_frame", sourceVersionId: "v0_sg", framePosition: "first" }],
      });
      seedService.flowVideoEditPipeline.createPipeline({
        pipelineId: "pipe_stdio_a",
        projectId: projA.projectId,
        title: "项目任务 A",
        originalBytes: encodeValidMp4({ seed: 202, durationSeconds: 5 }),
        originalVersionId: "v0_sa",
        originalDurationSeconds: 5,
        steps: [{ stepId: "s1", kind: "extract_frame", sourceVersionId: "v0_sa", framePosition: "first" }],
      });
      const sessionId = "sess_stdio_ga";
      seedDb.selectSessionProject(sessionId, projA.projectId);
      seedService.close();
      seedDb.close();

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
      const client = new Client({ name: "r18-stdio-ga-client", version: "1.0.0" }, {});
      await client.connect(transport);
      try {
        // Both Agent & panel tools return A/A when projectId is omitted
        for (const toolName of ["hub_flow_video_edit_r18", "hub_app_flow_video_edit_r18"] as const) {
          const res = await client.callTool({
            name: toolName,
            arguments: { action: "list_pipelines", sessionId },
          });
          assert.equal(Boolean(res.isError), false);
          const payload = res.structuredContent as {
            pipelines: Array<{ pipelineId: string }>;
            snapshot: HubSnapshot;
          };
          assert.deepEqual(payload.pipelines.map((p) => p.pipelineId), ["pipe_stdio_a"]);
          assert.equal(payload.snapshot.activeProject?.projectId, projA.projectId);
          const snapFlow = payload.snapshot.platforms.find((p) => p.id === "flow");
          assert.deepEqual(
            (snapFlow?.flowVideoEditPipelineSummary?.pipelines ?? []).map((p) => p.pipelineId),
            ["pipe_stdio_a"],
          );
        }

        // Explicit Global returns G/G without changing session A
        const gRes = await client.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: { action: "list_pipelines", sessionId, projectId: globalProj.projectId },
        });
        assert.equal(Boolean(gRes.isError), false);
        const gPayload = gRes.structuredContent as {
          pipelines: Array<{ pipelineId: string }>;
          snapshot: HubSnapshot;
        };
        assert.deepEqual(gPayload.pipelines.map((p) => p.pipelineId), ["pipe_stdio_g"]);
        assert.equal(gPayload.snapshot.activeProject?.projectId, globalProj.projectId);

        // Cross-project get_pipeline from session A rejected
        const crossRes = await client.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: { action: "get_pipeline", sessionId, pipelineId: "pipe_stdio_g" },
        });
        assert.equal(crossRes.isError, true);

        // Invalid projectId rejected
        const badRes = await client.callTool({
          name: "hub_flow_video_edit_r18",
          arguments: { action: "list_pipelines", sessionId, projectId: "proj_deadbeef0000" },
        });
        assert.equal(badRes.isError, true);
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
