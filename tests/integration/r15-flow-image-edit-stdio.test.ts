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
  FlowRealImageEditRunner,
  createAiStudioAdapter,
  createColabAdapter,
  encodeValidPng,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import {
  detectSensitivePatterns,
  type FlowImageEditActionResult,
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

describe("R15 (#63) Flow image edit MCP stdio & dual-entry parity", () => {
  it("exposes real 0.124.0 edit matrix, local-free guard & argv preview over bundled stdio MCP", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r15-stdio-"));
    const dataDir = path.join(tmpDir, "hub-data");
    fs.mkdirSync(dataDir, { recursive: true });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: {
        ...process.env,
        AI_HUB_DATA_DIR: dataDir,
        AI_HUB_FLOW_DISABLED: "false",
      },
    });
    const client = new Client({ name: "r15-stdio-agent", version: "1.0.0" });

    try {
      await client.connect(transport);

      const toolsList = await client.listTools();
      const toolNames = new Set(toolsList.tools.map((t) => t.name));
      assert.ok(toolNames.has("hub_flow_image_edit_matrix"), "Agent tool must exist");
      assert.ok(toolNames.has("hub_app_flow_image_edit_r15"), "Panel tool must exist");

      // 1. Check hub_status includes flowImageEditMatrix
      const statusRes = await client.callTool({
        name: "hub_status",
        arguments: { refresh: false },
      });
      const statusText = getTextContent(statusRes);
      const snap = (statusRes.structuredContent as { snapshot?: HubSnapshot })?.snapshot ??
        (statusRes.structuredContent as unknown as HubSnapshot);
      const flowPlat = snap.platforms.find((p) => p.id === "flow");
      assert.ok(flowPlat?.flowImageEditMatrix, "flowImageEditMatrix must be exposed in hub_status");
      assert.equal(flowPlat.flowImageEditMatrix.cliVersion, "0.124.0");
      assert.equal(flowPlat.flowImageEditMatrix.unverifiedCloudNeverMarkedLocalFree, true);
      assert.equal(flowPlat.flowImageEditMatrix.realOnlineStatus, "NOT_RUN");
      assert.ok(statusText.includes("Flow 图像编辑真实支持矩阵"));

      // 2. Query hub_flow_image_edit_matrix(action="matrix")
      const matrixRes = await client.callTool({
        name: "hub_flow_image_edit_matrix",
        arguments: { action: "matrix" },
      });
      assert.equal(matrixRes.isError, false);
      const matrixData = matrixRes.structuredContent as unknown as FlowImageEditActionResult;
      assert.equal(matrixData.ok, true);
      assert.equal(matrixData.realOnlineStatus, "NOT_RUN");
      assert.equal(matrixData.unverifiedCloudNeverMarkedLocalFree, true);
      const entries = matrixData.matrix?.entries ?? [];
      assert.equal(entries.length, 6);
      const layers = entries.find((e) => e.opId === "extract_layers")!;
      assert.equal(layers.executionLocality, "cloud_upload");
      assert.equal(layers.quotaSource, "unverified_cloud_op");
      const pptx = entries.find((e) => e.opId === "svg_to_pptx")!;
      assert.equal(pptx.executionLocality, "local_only");
      assert.equal(pptx.quotaSource, "local_free");

      // 3. Build argv for valid image i2i & image layers
      const i2iRes = await client.callTool({
        name: "hub_flow_image_edit_matrix",
        arguments: {
          action: "build_argv",
          opId: "reference_edit",
          prompt: "增强光影层次",
          sourceRef: "original.png",
          modelId: "nano-banana-pro",
          aspect: "16:9",
          outDir: "out-dir",
        },
      });
      assert.equal(i2iRes.isError, false);
      const i2iData = i2iRes.structuredContent as unknown as FlowImageEditActionResult;
      assert.deepEqual(i2iData.argv?.slice(0, 3), ["image", "i2i", "增强光影层次"]);
      assert.ok(i2iData.argv?.includes("--provider") && i2iData.argv?.includes("flow"));
      assert.ok(i2iData.argv?.includes("nano3"));

      // 4. Reject local_inpaint CLI substitution via Agent MCP
      const badLocal = await client.callTool({
        name: "hub_flow_image_edit_matrix",
        arguments: {
          action: "build_argv",
          opId: "local_inpaint",
          prompt: "只改右上角",
        },
      });
      assert.equal(badLocal.isError, true);
      assert.ok(getTextContent(badLocal).includes("局部遮罩编辑参数"));

      assert.equal(detectSensitivePatterns(statusText).length, 0);
      assert.equal(detectSensitivePatterns(getTextContent(matrixRes)).length, 0);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("maintains panel vs Agent parity on lineage v0 -> v1 -> v2 and R06 outcome_unknown lock", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r15-parity-"));
    const db = new HubDatabase(path.join(tmpDir, "hub-data"));
    const outRoot = path.join(tmpDir, "edits");
    fs.mkdirSync(outRoot, { recursive: true });
    const srcPath = path.join(tmpDir, "orig.png");
    fs.writeFileSync(srcPath, encodeValidPng(64, 64, 15));

    const runner = new FlowRealImageEditRunner({
      db,
      outRootDir: outRoot,
      driver: {
        async execute(inv) {
          if (inv.requestKey === "rk_timeout") {
            return { outcome: "outcome_unknown", errorMessage: "模拟断线超时" };
          }
          return {
            outcome: "completed",
            bytes: encodeValidPng(inv.opId === "upscale" ? 128 : 64, inv.opId === "upscale" ? 128 : 64, 88),
          };
        },
      },
    });

    const projectId = db.ensureGlobalToolboxProject().projectId;
    const v0 = runner.registerOriginal({ projectId, sourceFilePath: srcPath });
    const v1 = await runner.runEdit({
      projectId,
      parentVersionId: v0.versionId,
      opId: "reference_edit",
      prompt: "参考改图",
      requestKey: "rk_v1",
    });
    assert.equal(v1.ok, true);
    const v2 = await runner.runEdit({
      projectId,
      parentVersionId: v1.record.versionId,
      opId: "upscale",
      prompt: "放大至 2K",
      scale: "2k",
      requestKey: "rk_v2",
    });
    assert.equal(v2.ok, true);
    const unk = await runner.runEdit({
      projectId,
      parentVersionId: v2.record.versionId,
      opId: "reference_edit",
      prompt: "超时测试",
      requestKey: "rk_timeout",
    });
    assert.equal(unk.ok, false);
    assert.equal(unk.record.status, "outcome_unknown");

    const registry = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      new FlowReadOnlyAdapter({ env: {} }),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({
      db,
      adapters: registry,
      flowImageEditR15Runner: runner,
    });
    const mcp = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r15-parity-client", version: "1.0.0" });

    try {
      await mcp.connect(serverTransport);
      await client.connect(clientTransport);

      const panelLineage = await client.callTool({
        name: "hub_app_flow_image_edit_r15",
        arguments: { action: "inspect_lineage", lineageId: v0.lineageId },
      });
      const agentLineage = await client.callTool({
        name: "hub_flow_image_edit_matrix",
        arguments: { action: "inspect_lineage", lineageId: v0.lineageId },
      });

      const pList = (panelLineage.structuredContent as unknown as FlowImageEditActionResult).lineage ?? [];
      const aList = (agentLineage.structuredContent as unknown as FlowImageEditActionResult).lineage ?? [];
      assert.equal(pList.length, 4);
      assert.deepEqual(
        pList.map((r) => ({ label: r.versionLabel, status: r.status, sha: r.originalSha256 })),
        aList.map((r) => ({ label: r.versionLabel, status: r.status, sha: r.originalSha256 })),
      );

      const outcomeRes = await client.callTool({
        name: "hub_flow_image_edit_matrix",
        arguments: { action: "check_outcome", requestKey: "rk_timeout" },
      });
      const outcomeData = outcomeRes.structuredContent as unknown as FlowImageEditActionResult;
      assert.equal(outcomeRes.isError, true);
      assert.equal(outcomeData.resubmitBlocked, true);
      assert.equal(outcomeData.errorCode, "SUBMISSION_UNKNOWN");
    } finally {
      await client.close();
      await mcp.close();
      service.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
