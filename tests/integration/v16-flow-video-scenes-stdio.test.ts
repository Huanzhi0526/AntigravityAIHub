import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { encodeValidMp4 } from "../../src/adapters/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

describe("V16 (#36) Stdio MCP Integration: hub_artifacts Flow Video Edit & Scene Delivery", () => {
  it("runs register -> inspect boundaries -> quote-gate extend -> web handoff import -> extract frame -> arrange scene -> export parity -> missing clip diagnostic via public hub_artifacts", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v16-stdio-"));
    const dataDir = path.join(tempRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      const u = k.toUpperCase();
      if (u.startsWith("AI_HUB_") || u.startsWith("COLAB_") || u.startsWith("GFLOW_") || u.startsWith("GEMINI_") || u.startsWith("GOOGLE_")) continue;
      cleanEnv[k] = v;
    }
    cleanEnv.AI_HUB_DATA_DIR = dataDir;
    cleanEnv.AI_HUB_COLAB_DISABLE_PATH_LOOKUP = "true";
    cleanEnv.AI_HUB_FLOW_DISABLE_PATH_LOOKUP = "true";

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: cleanEnv,
    });
    const client = new Client({ name: "v16-stdio-test", version: "1.0.0" });

    try {
      await client.connect(transport);

      const opened = await client.callTool({ name: "hub_open", arguments: { tab: "flow" } });
      const openSnap = opened.structuredContent as { flowVideoScenes?: { capabilities: Array<{ operation: string }> } };
      assert.equal(openSnap.flowVideoScenes?.capabilities.length, 5);

      const mp4Base64 = Buffer.from(encodeValidMp4({ durationSeconds: 5, seed: 7 })).toString("base64");
      const editedBase64 = Buffer.from(encodeValidMp4({ durationSeconds: 5, seed: 9 })).toString("base64");

      // Register original clip via public hub_artifacts
      const regRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_inspect_video_edit",
          registerOriginal: {
            versionId: "fv_stdio_orig_1",
            title: "Stdio 原片 1",
            videoBase64: mp4Base64,
            durationSeconds: 5,
            remoteId: "rm_stdio_1",
            remoteArtifactRef: "rm_stdio_1#mp4",
          },
        },
      });
      assert.equal(regRes.isError, false);

      // Extend without quote MUST be rejected
      const noQuoteRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_video_edit_op",
          editOperation: "extend_clip",
          sourceVersionId: "fv_stdio_orig_1",
        },
      });
      assert.equal(noQuoteRes.isError, true);
      const noQuoteBody = noQuoteRes.structuredContent as { flowVideoEditResult?: { quoteRequired?: boolean; cloudCreditsUsed?: number } };
      assert.equal(noQuoteBody.flowVideoEditResult?.quoteRequired, true);
      assert.equal(noQuoteBody.flowVideoEditResult?.cloudCreditsUsed, 0);

      // Third-party provider MUST be rejected
      const thirdPartyRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_video_edit_op",
          editOperation: "extend_clip",
          sourceVersionId: "fv_stdio_orig_1",
          provider: "openai-sora",
          quotedCredits: 10,
        },
      });
      assert.equal(thirdPartyRes.isError, true);

      // Extract frame locally (0 credits)
      const frameRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_video_edit_op",
          editOperation: "extract_frame",
          sourceVersionId: "fv_stdio_orig_1",
          framePosition: "first",
        },
      });
      assert.equal(frameRes.isError, false);
      const frameBody = frameRes.structuredContent as {
        flowVideoEditResult: { boundaryKind: string; cloudCreditsUsed: number; derivedVersion: { versionId: string } };
      };
      assert.equal(frameBody.flowVideoEditResult.boundaryKind, "local_processing");
      assert.equal(frameBody.flowVideoEditResult.cloudCreditsUsed, 0);
      const frameVerId = frameBody.flowVideoEditResult.derivedVersion.versionId;

      // Web handoff import (0 credits, original preserved)
      const importRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_video_edit_op",
          editOperation: "edit_video",
          sourceVersionId: "fv_stdio_orig_1",
          boundaryKind: "web_handoff",
          resultBase64: editedBase64,
        },
      });
      assert.equal(importRes.isError, false);
      const importBody = importRes.structuredContent as {
        flowVideoEditResult: { derivedVersion: { versionId: string; relativePath: string } };
      };
      const editedVerId = importBody.flowVideoEditResult.derivedVersion.versionId;
      const editedRelPath = importBody.flowVideoEditResult.derivedVersion.relativePath;

      // Create scene and reorder clips
      const sceneRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_manage_scene",
          sceneAction: "create_scene",
          sceneId: "scene_stdio_1",
          title: "Stdio 场景交付",
          versionIds: ["fv_stdio_orig_1", frameVerId, editedVerId],
        },
      });
      assert.equal(sceneRes.isError, false);

      // Export scene & verify preview === export parity
      const expRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_export_scene",
          sceneId: "scene_stdio_1",
        },
      });
      assert.equal(expRes.isError, false);
      const expBody = expRes.structuredContent as {
        flowSceneExportResult: { previewMatchesExport: boolean; regenerateCalls: number; cloudCreditsUsed: number; previewOrder: string[]; exportOrder: string[] };
      };
      assert.equal(expBody.flowSceneExportResult.previewMatchesExport, true);
      assert.equal(expBody.flowSceneExportResult.regenerateCalls, 0);
      assert.equal(expBody.flowSceneExportResult.cloudCreditsUsed, 0);
      assert.deepEqual(expBody.flowSceneExportResult.previewOrder, expBody.flowSceneExportResult.exportOrder);

      // Delete edited clip from disk -> export must fail and pinpoint missing clip with 0 regeneration
      const projectDir = path.join(dataDir, "flow-video-scenes");
      const firstProj = fs.readdirSync(projectDir)[0]!;
      fs.unlinkSync(path.join(projectDir, firstProj, editedRelPath));

      const missingRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_export_scene",
          sceneId: "scene_stdio_1",
        },
      });
      assert.equal(missingRes.isError, true);
      const missingBody = missingRes.structuredContent as {
        flowSceneExportResult: {
          regenerateCalls: number;
          missingClips: Array<{ versionId: string; remoteArtifactRef: string | null }>;
        };
      };
      assert.equal(missingBody.flowSceneExportResult.regenerateCalls, 0);
      assert.equal(missingBody.flowSceneExportResult.missingClips.length, 1);
      assert.equal(missingBody.flowSceneExportResult.missingClips[0]?.versionId, editedVerId);
      assert.equal(missingBody.flowSceneExportResult.missingClips[0]?.remoteArtifactRef, "rm_stdio_1#mp4");
    } finally {
      await client.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
