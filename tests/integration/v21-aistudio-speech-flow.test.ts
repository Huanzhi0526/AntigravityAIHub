import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { encodeValidWav } from "../../src/adapters/aistudio/speech-studio.js";
import type {
  AiStudioSpeechCatalogView,
  AiStudioSpeechPlanPreview,
  AiStudioSpeechRunView,
  HubSnapshot,
} from "../../src/shared/index.js";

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

describe("V21 (#41) AI Studio speech synthesis over packaged stdio MCP server", () => {
  it("routes '配音' to aistudio:speech, enforces Manual/Agent preview parity, preserves script on error, and validates web handoff attribution", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v21-stdio-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    fs.mkdirSync(homeDir, { recursive: true });

    const speechOutDir = path.join(dataDir, "outputs", "speech-samples");
    fs.mkdirSync(speechOutDir, { recursive: true });
    const validWavPath = path.join(speechOutDir, "verified-sample.wav");
    fs.writeFileSync(validWavPath, encodeValidWav({ durationMs: 450 }));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(homeDir),
    });
    const client = new Client({ name: "v21-stdio-test", version: "1.0.0" });

    try {
      await client.connect(transport);

      // 1. Search capability "配音" -> routes directly to aistudio:speech
      const statusRes = await client.callTool({
        name: "hub_status",
        arguments: { capabilityQuery: "配音", capabilityPlatform: "aistudio" },
      });
      const statusSnap = statusRes.structuredContent as unknown as HubSnapshot;
      assert.equal(statusSnap.capabilitySearchResults?.[0]?.id, "aistudio:speech");

      // 2. Fetch speech catalog via hub_handoff
      const catRes = await client.callTool({
        name: "hub_handoff",
        arguments: { action: "speech_catalog" },
      });
      assert.equal(catRes.isError ?? false, false);
      const catBody = catRes.structuredContent as {
        ok: boolean;
        speechCatalog: AiStudioSpeechCatalogView;
      };
      assert.equal(catBody.ok, true);
      assert.equal(catBody.speechCatalog.paidApiFallbackCount, 0);
      assert.equal(catBody.speechCatalog.thirdPartyVendorCalls, 0);
      assert.ok(catBody.speechCatalog.models.length >= 3);

      // 3. Deterministic Manual vs Agent preview parity (multi-speaker)
      const previewArgs = {
        action: "speech_preview",
        targetModel: "gemini-2.5-pro-preview-tts",
        speechMode: "multi_speaker",
        speechStylePrompt: "温和对话",
        speechScriptText: "旁白：欢迎。\n小李：开始测试。",
        speechSpeakers: [
          { roleName: "旁白", voiceId: "Kore" },
          { roleName: "小李", voiceId: "Puck" },
        ],
      };
      const prevA = await client.callTool({ name: "hub_handoff", arguments: previewArgs });
      const prevB = await client.callTool({
        name: "hub_handoff",
        arguments: {
          ...previewArgs,
          speechSpeakers: [
            { roleName: "小李", voiceId: "Puck" },
            { roleName: "旁白", voiceId: "Kore" },
          ],
        },
      });
      const planA = (prevA.structuredContent as { speechPlan: AiStudioSpeechPlanPreview }).speechPlan;
      const planB = (prevB.structuredContent as { speechPlan: AiStudioSpeechPlanPreview }).speechPlan;
      assert.equal(planA.planHash, planB.planHash);
      assert.deepEqual(planA.speakers, planB.speakers);
      assert.equal(planA.voiceQualityAudit.status, "NOT_RUN");

      // 4. Attempting direct synthesis without verified free session fails safely & preserves script
      const synthFail = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "speech_synthesize",
          targetModel: "gemini-2.5-flash-preview-tts",
          speechMode: "single",
          speechStylePrompt: "清晰朗读",
          speechScriptText: "保留我不要丢失",
          speechSpeakers: [{ roleName: "旁白", voiceId: "Kore" }],
        },
      });
      assert.equal(synthFail.isError, true);
      const failBody = synthFail.structuredContent as {
        speechPreservedInput: { scriptText: string; stylePrompt: string };
        speechRun: AiStudioSpeechRunView;
      };
      assert.equal(failBody.speechPreservedInput.scriptText, "保留我不要丢失");
      assert.equal(failBody.speechPreservedInput.stylePrompt, "清晰朗读");
      assert.equal(failBody.speechRun.paidApiFallbackCount, 0);

      // 5. Create waiting handoff run -> reject wrong jobId -> import valid WAV with matching runId/jobId
      const waitingRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "speech_synthesize",
          speechRunId: "sp_stdio_01",
          jobId: "job_stdio_01",
          targetModel: "gemini-2.5-flash-preview-tts",
          speechMode: "multi_speaker",
          speechScriptText: "旁白：大家好。\n小李：你好。",
          speechCreateWaitingRun: true,
        },
      });
      assert.equal(waitingRes.isError ?? false, false);

      const mismatchRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "speech_import_audio",
          speechRunId: "sp_stdio_01",
          jobId: "job_OTHER_TASK",
          speechAudioPath: validWavPath,
        },
      });
      assert.equal(mismatchRes.isError, true);
      const mismatchErr = (mismatchRes.structuredContent as { error?: { code?: string } }).error;
      assert.equal(mismatchErr?.code, "HANDOFF_MISMATCH");

      const importOk = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "speech_import_audio",
          speechRunId: "sp_stdio_01",
          jobId: "job_stdio_01",
          speechAudioPath: validWavPath,
        },
      });
      assert.equal(importOk.isError ?? false, false);
      const importBody = importOk.structuredContent as {
        speechRun: AiStudioSpeechRunView;
        snapshot: HubSnapshot;
      };
      assert.equal(importBody.speechRun.status, "succeeded");
      assert.equal(importBody.speechRun.executionOrigin, "web_handoff");
      assert.equal(importBody.speechRun.playableVerified, true);
      assert.equal(importBody.speechRun.paidApiFallbackCount, 0);
      assert.equal(importBody.speechRun.thirdPartyVendorCalls, 0);
      assert.equal(importBody.speechRun.voiceQualityAudit.status, "NOT_RUN");
      assert.ok(
        importBody.snapshot.aistudioSpeechRuns?.some((r) => r.runId === "sp_stdio_01"),
        "HubSnapshot must expose aistudioSpeechRuns",
      );

      // 6. List runs persists cleanly
      const listRes = await client.callTool({
        name: "hub_handoff",
        arguments: { action: "speech_list_runs" },
      });
      const listBody = listRes.structuredContent as { speechRuns: AiStudioSpeechRunView[] };
      assert.ok(listBody.speechRuns.length >= 2);
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
