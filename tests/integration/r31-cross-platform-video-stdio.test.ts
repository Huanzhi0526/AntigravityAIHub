// R31 (#79): Built MCP stdio integration test verifying shared SQLite state & dual-entry continuity
// between `hub_app_cross_platform_r31` (panel) and `hub_cross_platform_r31` (agent).
import assert from "node:assert/strict";
import { approveProjectPolicy, buildIsolatedOfflineEnv } from "./scoped-fixture.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { detectSensitivePatterns } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function makeValidPng(width = 48, height = 32): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + width * 3) * height);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("R31 (#79) MCP stdio dual-entry integration", () => {
  it("registers both R31 tools and shares pipeline state across panel and agent entries", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "请先执行 npm run build 生成 build/plugin/bin/ai-hub-server.mjs");

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r31-stdio-"));
    const dbPath = path.join(tmpRoot, "hub.sqlite");
    const managedOutputsDir = path.join(tmpRoot, "outputs");
    fs.mkdirSync(managedOutputsDir, { recursive: true });
    const imgPath = path.join(managedOutputsDir, "frame_01.png");
    fs.writeFileSync(imgPath, makeValidPng());

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: {
        ...buildIsolatedOfflineEnv(tmpRoot),
        AI_HUB_DB_PATH: dbPath,
        AI_HUB_DATA_DIR: tmpRoot,
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "r31-stdio-test", version: "0.3.0" });

    try {
      await client.connect(transport);
      const list = await client.listTools();
      const toolNames = list.tools.map((t) => t.name);
      assert.ok(toolNames.includes("hub_app_cross_platform_r31"));
      assert.ok(toolNames.includes("hub_cross_platform_r31"));

      // Unregistered explicit projectId must be rejected cleanly (zero silent fallback)
      const badStart = (await client.callTool({
        name: "hub_app_cross_platform_r31",
        arguments: {
          action: "start",
          projectId: "proj_a1b2c3d4e5f6",
          accountAlias: "acct_stdio_demo",
          title: "未登记项目应拒绝",
          executionTier: "isolated_controlled",
          selectedImages: [
            {
              filePath: imgPath,
              accountAlias: "acct_stdio_demo",
              projectId: "proj_a1b2c3d4e5f6",
              modelId: "nano-banana",
            },
          ],
        },
      })) as { structuredContent?: Record<string, unknown>; isError?: boolean };
      assert.equal(badStart.isError, true);

      // Register & select a real project A in the session
      const selectProjRes = (await client.callTool({
        name: "hub_app_select_project",
        arguments: { projectAlias: "r31-stdio-project" },
      })) as { structuredContent?: { activeProject?: { projectId: string } }; isError?: boolean };
      assert.equal(Boolean(selectProjRes.isError), false);
      const projectId = selectProjRes.structuredContent!.activeProject!.projectId;
      assert.ok(projectId && projectId !== "proj_000000000000");

      // Panel starts pipeline & completes Stage 1 (explicit Project A)
      const startRes = (await client.callTool({
        name: "hub_app_cross_platform_r31",
        arguments: {
          action: "start",
          projectId,
          accountAlias: "acct_stdio_demo",
          title: "双端共享成片测试",
          executionTier: "isolated_controlled",
          selectedImages: [
            {
              filePath: imgPath,
              accountAlias: "acct_stdio_demo",
              projectId,
              modelId: "nano-banana",
            },
          ],
          colabOwnership: "hub_owned",
          disposition: "release_after_run",
        },
      })) as { structuredContent?: Record<string, unknown>; isError?: boolean };

      assert.equal(Boolean(startRes.isError), false);
      const scStart = startRes.structuredContent!;
      const pipeline = scStart.pipeline as { pipelineId: string; completedStageCount: number };
      assert.equal(pipeline.completedStageCount, 1);

      // Cross-project by-ID access from Global Toolbox must be rejected
      const crossRunRes = (await client.callTool({
        name: "hub_cross_platform_r31",
        arguments: {
          action: "run_all",
          projectId: "proj_000000000000",
          pipelineId: pipeline.pipelineId,
        },
      })) as { structuredContent?: Record<string, unknown>; isError?: boolean };
      assert.equal(crossRunRes.isError, true);
      assert.equal(crossRunRes.structuredContent?.errorCode, "PROJECT_NOT_FOUND");

      // Agent triggers Stage 2..4 with simulated disconnect at Stage 4 (inherits session Project A)
      const discRes = (await client.callTool({
        name: "hub_cross_platform_r31",
        arguments: {
          action: "run_all",
          pipelineId: pipeline.pipelineId,
          simulateFault: "disconnected_stage4",
        },
      })) as { structuredContent?: Record<string, unknown>; isError?: boolean };

      assert.equal(discRes.isError, true);
      const discPipeline = discRes.structuredContent!.pipeline as {
        status: string;
        completedStageCount: number;
      };
      assert.equal(discPipeline.status, "paused_disconnected");
      assert.equal(discPipeline.completedStageCount, 3);

      // A changed image must not silently replace the selected asset during recovery.
      const bytes = fs.readFileSync(imgPath);
      fs.appendFileSync(imgPath, "changed");
      for (const name of ["hub_app_cross_platform_r31", "hub_cross_platform_r31"]) {
        const changed = await client.callTool({ name, arguments: {
          action: "resume", projectId, pipelineId: pipeline.pipelineId,
        } });
        assert.equal(changed.isError, true);
        assert.equal((changed.structuredContent as { errorCode: string }).errorCode, "INVALID_INPUT");
      }
      fs.writeFileSync(imgPath, bytes);

      // Panel resumes the same pipeline & completes with zero duplicate upstream submissions
      const resumeRes = (await client.callTool({
        name: "hub_app_cross_platform_r31",
        arguments: {
          action: "resume",
          pipelineId: pipeline.pipelineId,
        },
      })) as { structuredContent?: Record<string, unknown>; isError?: boolean; content?: Array<{ text?: string }> };

      assert.equal(Boolean(resumeRes.isError), false);
      const finalPipeline = resumeRes.structuredContent!.pipeline as {
        status: string;
        actorsUsed: string[];
        usageSummary: { flowImageSubmissions: number; narrationSubmissions: number; ttsSubmissions: number };
        finalVideoOpenable: boolean;
      };
      assert.equal(finalPipeline.status, "completed");
      assert.equal(finalPipeline.finalVideoOpenable, true);
      assert.deepEqual(finalPipeline.actorsUsed, ["panel", "agent"]);
      assert.equal(finalPipeline.usageSummary.flowImageSubmissions, 1);
      assert.equal(finalPipeline.usageSummary.narrationSubmissions, 1);
      assert.equal(finalPipeline.usageSummary.ttsSubmissions, 1);

      const textOut = resumeRes.content?.map((c) => c.text ?? "").join("\n") ?? "";
      assert.equal(detectSensitivePatterns(textOut).length, 0);

      // Verify production_default remains honestly blocked by R04
      const prodStart = (await client.callTool({
        name: "hub_cross_platform_r31",
        arguments: {
          action: "start",
          projectId,
          accountAlias: "acct_stdio_demo",
          executionTier: "production_default",
          selectedImages: [
            {
              filePath: imgPath,
              accountAlias: "acct_stdio_demo",
              projectId,
            },
          ],
        },
      })) as { structuredContent?: Record<string, unknown>; isError?: boolean };
      const prodPid = (prodStart.structuredContent!.pipeline as { pipelineId: string }).pipelineId;
      const prodRun = (await client.callTool({
        name: "hub_cross_platform_r31",
        arguments: { action: "run_all", pipelineId: prodPid },
      })) as { structuredContent?: Record<string, unknown>; isError?: boolean };
      assert.equal(prodRun.isError, true);
      assert.equal(prodRun.structuredContent!.errorCode, "R04_GATE_BLOCKED");
      await approveProjectPolicy(client, { projectId, accountAlias: "acct_other",
        flowProjectCreditsLimit: 5, flowTaskCreditsLimit: 5 });
      for (const name of ["hub_app_cross_platform_r31", "hub_cross_platform_r31"]) {
        for (const action of ["status", "resume", "export_manifest"]) {
          const hidden = await client.callTool({ name, arguments: {
            projectId, action, pipelineId: pipeline.pipelineId,
          } });
          assert.equal(hidden.isError, true);
          assert.equal((hidden.structuredContent as { errorCode: string }).errorCode, "ACCOUNT_MISMATCH");
          assert.ok(!JSON.stringify(hidden.structuredContent).includes("frame_01.png"));
        }
      }
    } finally {
      await client.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
