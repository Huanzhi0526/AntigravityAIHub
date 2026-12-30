import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { detectSensitivePatterns, type AiStudioSpeechMemberStatusView, type HubSnapshot } from "../../src/shared/index.js";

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

describe("R24 (#72) AI Studio speech member channel stdio MCP parity", () => {
  it("reports honest R04-blocked member status, NOT_RUN human listening, and strict schema over bundled MCP stdio", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "Run npm run build before integration tests.");
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r24-stdio-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "r24-stdio-test", version: "0.3.0" });

    try {
      await client.connect(transport);

      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      assert.ok(openSnap.aistudioSpeechMemberStatus, "hub_open must include aistudioSpeechMemberStatus");
      assert.equal(openSnap.aistudioSpeechMemberStatus.memberGateState, "r04_blocked");
      assert.equal(openSnap.aistudioSpeechMemberStatus.productionUnlocked, false);
      assert.equal(openSnap.aistudioSpeechMemberStatus.humanListeningEvaluation.naturalness, "NOT_RUN");
      assert.equal(openSnap.aistudioSpeechMemberStatus.humanListeningEvaluation.speakerDistinction, "NOT_RUN");
      assert.equal(openSnap.aistudioSpeechMemberStatus.humanListeningEvaluation.humanAudited, false);

      // Agent queries speech_member_status directly via hub_handoff
      const statusRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "speech_member_status",
        },
      });
      assert.equal(statusRes.isError, false);
      const statusPayload = statusRes.structuredContent as {
        speechMemberStatus: AiStudioSpeechMemberStatusView;
      };
      const ms = statusPayload.speechMemberStatus;
      assert.deepEqual(ms.supportedModes, ["single_narrator", "multi_speaker"]);
      assert.equal(ms.memberGateState, "r04_blocked");
      assert.equal(ms.productionUnlocked, false);
      assert.equal(ms.nonDestructiveVersionedSaving, true);
      assert.equal(ms.reconcileOnlyOnUnknownOutcome, true);
      assert.equal(ms.paidApiFallbackCount, 0);
      assert.equal(ms.loopbackBridgeFallbackCount, 0);
      assert.equal(ms.humanListeningEvaluation.humanAudited, false);

      const statusText = (statusRes.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
      assert.match(statusText, /R24 语音会员通道/);
      assert.match(statusText, /人工试听=NOT_RUN/);
      assert.match(statusText, /付费API回退=0/);

      // Agent preview preserves per-role readingStyle and canonical planHash
      const previewRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "speech_preview",
          speechMode: "multi_speaker",
          targetModel: "gemini-2.5-pro-preview-tts",
          speechScriptText: "旁白：欢迎收听。\n小李：今天检验 R24 配音双入口。",
          speechSpeakers: [
            { roleName: "旁白", voiceId: "Kore", readingStyle: "温和播客" },
            { roleName: "小李", voiceId: "Puck", readingStyle: "明快自然" },
          ],
        },
      });
      const previewStruct = previewRes.structuredContent as {
        speechPlan: {
          planHash: string;
          paidApiFallbackCount: number;
          voiceQualityAudit: { status: string };
          speakers: Array<{ roleName: string; readingStyle?: string }>;
        };
      };
      assert.ok(previewStruct.speechPlan.planHash.length > 0);
      assert.equal(previewStruct.speechPlan.paidApiFallbackCount, 0);
      assert.equal(previewStruct.speechPlan.voiceQualityAudit.status, "NOT_RUN");
      const narrator = previewStruct.speechPlan.speakers.find((s) => s.roleName === "旁白");
      assert.equal(narrator?.readingStyle, "温和播客");

      // Strict schema must reject forged human listening flags
      const badRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "speech_member_status",
          forceHumanAudited: true,
        },
      });
      assert.equal(badRes.isError, true, "Strict schema must reject forceHumanAudited");

      // Zero sensitive pattern leakage across all responses
      assert.equal(detectSensitivePatterns(JSON.stringify(statusPayload)).length, 0);
      assert.equal(detectSensitivePatterns(statusText).length, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(previewStruct)).length, 0);
    } finally {
      await client.close();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
