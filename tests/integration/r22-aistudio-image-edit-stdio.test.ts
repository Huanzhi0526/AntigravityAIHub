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
import { detectSensitivePatterns, type HubSnapshot } from "../../src/shared/index.js";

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

describe("R22 (#70) AI Studio image member channel stdio MCP parity", () => {
  it("exposes identical R04-blocked status, channel isolation, lineage and reconcile guard across Agent and panel tools", async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r22-stdio-"));
    const dataDir = path.join(tempHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(tempHome),
    });
    const client = new Client({ name: "r22-stdio-client", version: "0.2.0" }, {});

    try {
      await client.connect(transport);

      const openRes = await client.callTool({ name: "hub_open", arguments: { tab: "aistudio" } });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const projectId = openSnap.activeProject?.projectId;
      assert.ok(projectId);

      // 1. hub_status exposes R22 member channel status honestly blocked by R04
      assert.equal(openSnap.aistudio?.imageMemberChannel?.platform, "aistudio");
      assert.equal(openSnap.aistudio?.imageMemberChannel?.channelLocked, "aistudio_web");
      assert.equal(openSnap.aistudio?.imageMemberChannel?.memberGateState, "r04_blocked");
      assert.equal(openSnap.aistudio?.imageMemberChannel?.productionUnlocked, false);
      assert.equal(openSnap.aistudio?.imageMemberChannel?.flowCrossChargeCount, 0);
      assert.equal(
        openSnap.aistudio?.imageMemberChannel?.channelIsolationBadge,
        "AI Studio 独立渠道（不混用 Flow）",
      );

      // 2. Import v0 -> v1 -> v2 lineage via Agent hub_handoff
      const v0 = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_import",
          projectId,
          imageModelId: "nano-banana",
          promptText: "原图 v0",
          imageBytesBase64: makeValidPng(16, 16, [200, 80, 60]).toString("base64"),
        },
      });
      assert.equal(v0.isError, false);
      const v0Data = (v0.structuredContent as { imageVersion: { versionId: string; chainId: string; sha256: string } }).imageVersion;

      const v1 = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_import",
          projectId,
          parentVersionId: v0Data.versionId,
          imageModelId: "nano-banana",
          promptText: "改图 v1",
          imageBytesBase64: makeValidPng(16, 16, [60, 200, 100]).toString("base64"),
        },
      });
      assert.equal(v1.isError, false);
      const v1Data = (v1.structuredContent as { imageVersion: { versionId: string } }).imageVersion;

      const v2 = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_import",
          projectId,
          parentVersionId: v1Data.versionId,
          imageModelId: "nano-banana",
          promptText: "改图 v2",
          imageBytesBase64: makeValidPng(16, 16, [60, 100, 220]).toString("base64"),
        },
      });
      assert.equal(v2.isError, false);

      // 3. Dual-entry parity: Agent hub_handoff vs Panel hub_app_aistudio_image
      const agentStatus = await client.callTool({
        name: "hub_handoff",
        arguments: { platform: "aistudio", action: "image_member_status", projectId },
      });
      const panelStatus = await client.callTool({
        name: "hub_app_aistudio_image",
        arguments: { action: "image_member_status", projectId },
      });
      assert.equal(agentStatus.isError, false);
      assert.equal(panelStatus.isError, false);

      const agentCh = (agentStatus.structuredContent as { imageMemberChannel: Record<string, unknown> }).imageMemberChannel;
      const panelCh = (panelStatus.structuredContent as { imageMemberChannel: Record<string, unknown> }).imageMemberChannel;
      assert.equal(agentCh.memberGateState, "r04_blocked");
      assert.equal(panelCh.memberGateState, "r04_blocked");
      assert.equal(agentCh.flowCrossChargeCount, 0);
      assert.equal(panelCh.flowCrossChargeCount, 0);
      assert.equal(agentCh.totalVerifiedVersions, 3);
      assert.equal(panelCh.totalVerifiedVersions, 3);
      assert.deepEqual(agentCh.lineageChains, panelCh.lineageChains);

      // 4. Reconcile under production R04 gate stays honestly blocked
      const recRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_reconcile_turn",
          projectId,
          remoteSessionRef: "sess_unverified",
        },
      });
      assert.equal(recRes.isError, true);
      const recData = (recRes.structuredContent as { imageReconcile: { outcome: string; blindResubmitPrevented: boolean } }).imageReconcile;
      assert.equal(recData.outcome, "blocked");
      assert.equal(recData.blindResubmitPrevented, true);

      // 5. Reject Flow provider mixing
      const flowMix = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_inspect",
          projectId,
          imageProvider: "flow",
        },
      });
      assert.equal(flowMix.isError, true);
      assert.equal((flowMix.structuredContent as { error?: { code?: string } }).error?.code, "POLICY_CONFLICT");

      // 6. Strict schema rejects undeclared bypass flags
      const badSchema = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "image_member_status",
          projectId,
          bypassR04Gate: true,
        } as Record<string, unknown>,
      });
      assert.equal(badSchema.isError, true);

      // 7. Zero sensitive patterns or local temp home path leaked
      const serialized = JSON.stringify(agentStatus.structuredContent);
      assert.equal(serialized.includes(tempHome), false);
      assert.equal(detectSensitivePatterns(serialized).length, 0);
    } finally {
      await client.close();
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
