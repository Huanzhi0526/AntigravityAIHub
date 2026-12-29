import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function buildIsolatedOfflineEnv(isolatedHome: string): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === "PATH" ||
      upper === "USERPROFILE" ||
      upper === "HOME" ||
      upper === "LOCALAPPDATA" ||
      upper === "APPDATA" ||
      upper.startsWith("AI_HUB_")
    ) {
      continue;
    }
    clean[key] = value;
  }
  clean.PATH = path.dirname(process.execPath);
  clean.USERPROFILE = isolatedHome;
  clean.HOME = isolatedHome;
  clean.LOCALAPPDATA = isolatedHome;
  clean.APPDATA = isolatedHome;
  return clean;
}

function buildWavBase64(): string {
  const dataBytes = 128;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf.toString("base64");
}

describe("V24 (#44) stdio MCP experiment flow", () => {
  it("exposes 5-entry matrix, preserves drafts/refs, verifies media & blocks unsafe flags", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-v24-int-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "v24-test-client", version: "0.2.0" });

    try {
      await client.connect(transport);

      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      assert.notEqual(openRes.isError, true);
      const openSnap = openRes.structuredContent as {
        activeProject?: { projectId: string };
        aistudioExperiments?: {
          entries: Array<{ entryId: string; linkOnlyIsDirectVerified: boolean }>;
          safetyGates: {
            autoDeviceEnabled: boolean;
            autoPaidEnabled: boolean;
            autoDeployOrPublish: boolean;
            linkOnlyIsDirectVerified: boolean;
            paidApiFallbackCount: number;
          };
        };
      };
      assert.ok(openSnap.aistudioExperiments);
      assert.equal(openSnap.aistudioExperiments!.entries.length, 5);
      assert.equal(openSnap.aistudioExperiments!.safetyGates.autoDeviceEnabled, false);
      assert.equal(openSnap.aistudioExperiments!.safetyGates.autoPaidEnabled, false);
      assert.equal(openSnap.aistudioExperiments!.safetyGates.autoDeployOrPublish, false);
      assert.equal(openSnap.aistudioExperiments!.safetyGates.linkOnlyIsDirectVerified, false);
      assert.equal(openSnap.aistudioExperiments!.safetyGates.paidApiFallbackCount, 0);

      // 1. experiment_matrix
      const matrixRes = await client.callTool({
        name: "hub_handoff",
        arguments: { platform: "aistudio", action: "experiment_matrix" },
      });
      assert.notEqual(matrixRes.isError, true);
      const matrixPayload = matrixRes.structuredContent as {
        ok: boolean;
        experimentMatrix: Array<{ entryId: string; separatedFromPlatforms: string[] }>;
      };
      assert.equal(matrixPayload.ok, true);
      assert.equal(matrixPayload.experimentMatrix.length, 5);
      const videoEntry = matrixPayload.experimentMatrix.find(
        (e) => e.entryId === "aistudio_video_gen_understand",
      )!;
      assert.ok(videoEntry.separatedFromPlatforms.includes("flow:veo"));

      // 2. experiment_prepare preserves jobId & draftId
      const prepRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "experiment_prepare",
          experimentEntryId: "lyria_music",
          promptText: "轻量器乐配乐，舒缓节奏，用于本地片头草稿",
          jobId: "job-mcp-lyria-1",
        },
      });
      assert.notEqual(prepRes.isError, true);
      const prepPayload = prepRes.structuredContent as {
        ok: boolean;
        experimentRecord: { recordId: string; jobId: string; draftId: string; sanitizedUrl: string };
      };
      assert.equal(prepPayload.ok, true);
      assert.equal(prepPayload.experimentRecord.jobId, "job-mcp-lyria-1");
      assert.ok(prepPayload.experimentRecord.draftId);
      assert.equal(prepPayload.experimentRecord.sanitizedUrl, "https://aistudio.google.com/lyria");

      // 3. experiment_import_result WAV music verification
      const wavRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "experiment_import_result",
          experimentEntryId: "lyria_music",
          experimentMediaKind: "audio_wav",
          experimentMediaBase64: buildWavBase64(),
          jobId: "job-mcp-lyria-1",
        },
      });
      assert.notEqual(wavRes.isError, true);
      const wavPayload = wavRes.structuredContent as {
        ok: boolean;
        experimentRecord: { playableVerified: boolean; mimeType: string };
      };
      assert.equal(wavPayload.ok, true);
      assert.equal(wavPayload.experimentRecord.playableVerified, true);
      assert.equal(wavPayload.experimentRecord.mimeType, "audio/wav");

      // 4. experiment_import_result structured video analysis
      const analysisRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "experiment_import_result",
          experimentEntryId: "aistudio_video_gen_understand",
          experimentMediaKind: "video_analysis",
          experimentAnalysis: {
            summary: "两段画面结构清晰。",
            segments: [{ startMs: 0, endMs: 2000, timestampStatus: "verified", label: "片头" }],
          },
        },
      });
      assert.notEqual(analysisRes.isError, true);
      const analysisPayload = analysisRes.structuredContent as {
        ok: boolean;
        experimentRecord: { playableVerified: boolean; mediaKind: string };
      };
      assert.equal(analysisPayload.experimentRecord.playableVerified, true);
      assert.equal(analysisPayload.experimentRecord.mediaKind, "video_analysis");

      // 5. Reject unsafe flags (mic / paid / deploy / link-only-direct)
      for (const unsafe of [
        { enableMicrophone: true },
        { allowPaidApiFallback: true },
        { autoDeploy: true },
        { treatLinkAsDirectVerified: true },
      ]) {
        const badRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            platform: "aistudio",
            action: "experiment_prepare",
            experimentEntryId: "aistudio_live",
            promptText: "不允许自动启用",
            ...unsafe,
          },
        });
        assert.equal(badRes.isError, true);
      }

      // 6. Strict schema rejects unknown field
      const unknownFieldRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "experiment_matrix",
          bogusFlag: true,
        },
      });
      assert.equal(unknownFieldRes.isError, true);

      // 7. experiment_list_records
      const listRes = await client.callTool({
        name: "hub_handoff",
        arguments: { platform: "aistudio", action: "experiment_list_records" },
      });
      assert.notEqual(listRes.isError, true);
      const listPayload = listRes.structuredContent as {
        experimentRecords: Array<{ recordId: string }>;
      };
      assert.equal(listPayload.experimentRecords.length, 3);
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
