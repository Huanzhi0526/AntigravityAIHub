import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { computeCrc32 } from "../../src/adapters/flow/image-inspector.js";
import type { HubSnapshot } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(computeCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeValidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y += 1) {
    const start = y * rowStride;
    raw[start] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[start + 1 + x * 3] = rgb[0];
      raw[start + 1 + x * 3 + 1] = rgb[1];
      raw[start + 1 + x * 3 + 2] = rgb[2];
    }
  }
  return Buffer.concat([
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", zlib.deflateSync(raw)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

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

describe("V20 (#40) AI Studio Nano Banana stdio MCP flow", () => {
  it("supports image_inspect, draft-only safety, provider lock, web handoff import, selection, preview and snapshot hydration", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v20-stdio-"));
    const dataDir = path.join(tempHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(tempHome),
    });
    const client = new Client({ name: "v20-test-client", version: "0.2.0" }, {});

    try {
      await client.connect(transport);

      // 1. Open Hub & grab global toolbox projectId
      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const projectId = openSnap.activeProject?.projectId;
      assert.ok(projectId);

      // 2. Sync verified non-paid specialized tool observation
      await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "sync_observation",
          projectId,
          accountAlias: "acct-stdio-demo",
          selectedModel: "nano-banana",
          pageMode: "specialized_tool",
          observedPageUrl: "https://aistudio.google.com/generate-image",
          billingIndicator: "free_tier",
        },
      });

      // 3. Inspect models & channel lock
      const inspectRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_inspect",
          projectId,
          imageModelId: "nano-banana-pro",
          imageAspectRatio: "16:9",
          imageCount: 2,
        },
      });
      assert.equal(inspectRes.isError, false);
      const inspectData = inspectRes.structuredContent as Record<string, unknown>;
      assert.equal(inspectData.providerLocked, "aistudio_web");
      assert.equal(inspectData.flowFallbackCount, 0);
      assert.equal(inspectData.paidApiFallbackCount, 0);

      // 4. Reject Flow / developer API provider switch with POLICY_CONFLICT
      const blockedProvider = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_inspect",
          projectId,
          imageProvider: "flow",
        },
      });
      assert.equal(blockedProvider.isError, true);
      const errPayload = (blockedProvider.structuredContent as { error?: { code?: string } }).error;
      assert.equal(errPayload?.code, "POLICY_CONFLICT");

      // 5. Generate without controlled driver -> honest draft (never marked generated!)
      const draftRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_generate",
          projectId,
          promptText: "无桥接时应诚实保存为草稿",
          imageAspectRatio: "1:1",
        },
      });
      const draftData = draftRes.structuredContent as {
        imageVersion?: { versionId: string; executionOrigin: string; isVerifiedReal: boolean };
      };
      assert.equal(draftData.imageVersion?.executionOrigin, "draft");
      assert.equal(draftData.imageVersion?.isVerifiedReal, false);

      // 6. Reject fake HTML bytes on image_import
      const fakeImport = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_import",
          projectId,
          imageBytesBase64: Buffer.from("<html>bad</html>").toString("base64"),
        },
      });
      assert.equal(fakeImport.isError, true);

      // 7. Import real PNG as v0, then import 2 consecutive linked edits (v0 -> v1 -> v2)
      const v0 = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_import",
          projectId,
          promptText: "原图 v0",
          imageBytesBase64: makeValidPng(16, 16, [200, 100, 50]).toString("base64"),
        },
      });
      assert.equal(v0.isError, false);
      const v0Obj = (v0.structuredContent as {
        imageVersion: { versionId: string; chainId: string; executionOrigin: string; sha256: string };
      }).imageVersion;
      assert.equal(v0Obj.executionOrigin, "imported_web_handoff");

      const v1 = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_import",
          projectId,
          parentVersionId: v0Obj.versionId,
          promptText: "改图 v1",
          imageBytesBase64: makeValidPng(16, 16, [50, 200, 100]).toString("base64"),
        },
      });
      const v1Obj = (v1.structuredContent as {
        imageVersion: { versionId: string; chainId: string; parentVersionId: string; revisionIndex: number };
      }).imageVersion;
      assert.equal(v1Obj.chainId, v0Obj.chainId);
      assert.equal(v1Obj.parentVersionId, v0Obj.versionId);
      assert.equal(v1Obj.revisionIndex, 1);

      const v2 = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_import",
          projectId,
          parentVersionId: v1Obj.versionId,
          promptText: "改图 v2",
          imageBytesBase64: makeValidPng(16, 16, [80, 100, 240]).toString("base64"),
        },
      });
      const v2Obj = (v2.structuredContent as {
        imageVersion: { versionId: string; chainId: string; parentVersionId: string; revisionIndex: number };
        snapshot: HubSnapshot;
      });
      assert.equal(v2Obj.imageVersion.chainId, v0Obj.chainId);
      assert.equal(v2Obj.imageVersion.parentVersionId, v1Obj.versionId);
      assert.equal(v2Obj.imageVersion.revisionIndex, 2);
      assert.ok((v2Obj.snapshot.aistudioImageVersions?.length ?? 0) >= 3);

      // 8. List, select v1, and preview v0
      const listRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_list_versions",
          projectId,
          imageChainId: v0Obj.chainId,
        },
      });
      assert.equal(listRes.isError, false);
      const versions = (listRes.structuredContent as { imageVersions: unknown[] }).imageVersions;
      assert.equal(versions.length, 3);

      const selRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_select_version",
          projectId,
          imageVersionId: v1Obj.versionId,
        },
      });
      assert.equal(selRes.isError, false);

      const prevRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_preview",
          projectId,
          imageVersionId: v0Obj.versionId,
        },
      });
      assert.equal(prevRes.isError, false);
      const prev = (prevRes.structuredContent as { imagePreview: { dataUrl: string; sha256: string } })
        .imagePreview;
      assert.ok(prev.dataUrl.startsWith("data:image/png;base64,"));
      assert.equal(prev.sha256, v0Obj.sha256);

      // Verify zero absolute local user path leaked
      const serialized = JSON.stringify(prevRes.structuredContent);
      assert.equal(serialized.includes(tempHome), false);
    } finally {
      await client.close();
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
