import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { detectSensitivePatterns } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function buildIsolatedEnv(isolatedHome: string): Record<string, string> {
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

describe("R26 (#74) AI Studio original music member channel stdio MCP", () => {
  it("reports honest r04_blocked music status, enforces strict schema, and reconciles without regeneration", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r26-stdio-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: buildIsolatedEnv(isolatedHome),
    });
    const client = new Client({ name: "r26-stdio-client", version: "0.2.0" });

    try {
      await client.connect(transport);

      // 1. hub_open exposes aistudioMusicMemberStatus
      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      assert.notEqual(openRes.isError, true);
      const openStructured = openRes.structuredContent as {
        aistudioMusicMemberStatus?: {
          ticketId: string;
          eligibilityStatus: string;
          productionUnlocked: boolean;
          blankPlaceholderAudioAllowed: boolean;
          paidApiFallbackCount: number;
          flowCreditsUsed: number;
          liveOnlineVerificationStatus: string;
          humanListeningStatus: string;
        };
      };
      const snapMusic = openStructured.aistudioMusicMemberStatus;
      assert.ok(snapMusic);
      assert.equal(snapMusic.ticketId, "R26-issue-74");
      assert.equal(snapMusic.eligibilityStatus, "r04_blocked");
      assert.equal(snapMusic.productionUnlocked, false);
      assert.equal(snapMusic.blankPlaceholderAudioAllowed, false);
      assert.equal(snapMusic.paidApiFallbackCount, 0);
      assert.equal(snapMusic.flowCreditsUsed, 0);
      assert.equal(snapMusic.liveOnlineVerificationStatus, "NOT_RUN");
      assert.equal(snapMusic.humanListeningStatus, "NOT_RUN");

      // 2. Agent hub_handoff music_member_status matches snapshot parity
      const statusRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "music_member_status",
          musicModelId: "lyria-realtime-exp",
        },
      });
      assert.notEqual(statusRes.isError, true);
      const statusStructured = statusRes.structuredContent as {
        ok: boolean;
        summary: string;
        musicEligibility?: {
          eligible: boolean;
          status: string;
          channelSwitched: boolean;
          paidApiFallback: boolean;
          paidApiFallbackCount: number;
          flowCreditsUsed: number;
        };
      };
      assert.equal(statusStructured.ok, true);
      assert.equal(statusStructured.musicEligibility?.eligible, false);
      assert.equal(statusStructured.musicEligibility?.status, "r04_blocked");
      assert.equal(statusStructured.musicEligibility?.channelSwitched, false);
      assert.equal(statusStructured.musicEligibility?.paidApiFallback, false);
      assert.equal(statusStructured.musicEligibility?.paidApiFallbackCount, 0);
      assert.equal(statusStructured.musicEligibility?.flowCreditsUsed, 0);
      assert.match(statusStructured.summary, /R26 原创音乐会员通道/);

      // 3. .strict() schema rejects unauthorized override fields
      const forgedRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "music_member_status",
          allowBlankPlaceholder: true,
        },
      });
      assert.equal(forgedRes.isError, true);

      // 4. music_reconcile queries original record without regenerating
      const recRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "music_reconcile",
          jobId: "job-missing-r26",
          musicStepId: "step-1",
        },
      });
      assert.notEqual(recRes.isError, true);
      const recStructured = recRes.structuredContent as {
        musicReconcile?: {
          ok: boolean;
          reconcileOnlyZeroRegeneration: boolean;
          status: string;
          channelSwitched: boolean;
          paidApiFallback: boolean;
        };
      };
      assert.equal(recStructured.musicReconcile?.ok, false);
      assert.equal(recStructured.musicReconcile?.reconcileOnlyZeroRegeneration, true);
      assert.equal(recStructured.musicReconcile?.status, "still_unknown");
      assert.equal(recStructured.musicReconcile?.channelSwitched, false);
      assert.equal(recStructured.musicReconcile?.paidApiFallback, false);

      // 5. Sensitive info scan = 0
      assert.equal(detectSensitivePatterns(JSON.stringify(statusStructured)).length, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(recStructured)).length, 0);
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      fs.rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
