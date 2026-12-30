import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type {
  AiStudioAudioInspectionResult,
  AiStudioAudioSaveResult,
  AiStudioAudioTranscriptView,
  HubSnapshot,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function buildValidWavBuffer(durationSeconds = 8, sampleRate = 8000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const dataSize = Math.round(byteRate * durationSeconds);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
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

describe("V22 (#42) AI Studio Audio Transcriber stdio MCP integration", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("exposes audio_* actions via hub_handoff and hub_app_aistudio_audio with strict pre-check, honest origin, timestamp bounds, idempotent receipt, and atomic save", async () => {
    const homeDir = makeTempDir("v22-mcp-home-");
    const dataDir = makeTempDir("v22-mcp-data-");
    const authDir = makeTempDir("v22-mcp-audio-");
    const outsideDir = makeTempDir("v22-mcp-outside-");
    const wavPath = path.join(authDir, "standup.wav");
    const outsideWav = path.join(outsideDir, "unauth.wav");
    fs.writeFileSync(wavPath, buildValidWavBuffer(8));
    fs.writeFileSync(outsideWav, buildValidWavBuffer(4));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: {
        ...buildIsolatedOfflineEnv(homeDir),
        AI_HUB_DATA_DIR: dataDir,
      },
    });
    const client = new Client({ name: "v22-audio-test-client", version: "1.0.0" });
    await client.connect(transport);

    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      assert.ok(tools.includes("hub_handoff"));
      assert.ok(tools.includes("hub_app_aistudio_audio"));

      // 0. Agent self-asserting unapproved authorizedAudioDirs MUST be blocked BEFORE policy approval
      const selfAuthBlocked = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_inspect",
          audioPath: outsideWav,
          authorizedAudioDirs: [outsideDir],
          accountAlias: "acct-demo",
        },
      });
      assert.equal(selfAuthBlocked.isError, true);
      assert.equal(
        (selfAuthBlocked.structuredContent as { error?: { code?: string } }).error?.code,
        "PATH_FORBIDDEN",
      );

      // Panel approves authDir into policy allowedInputDirs
      const prop = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          reason: "授权 V22 测试音频目录",
          changes: {
            accountAlias: "acct-demo",
            allowedPlatforms: ["aistudio"],
            addAllowedInputDirs: [{ path: authDir, label: "V22 授权音频目录" }],
          },
        },
      });
      const propId = (prop.structuredContent as { result: { proposal: { proposalId: string; basePolicyVersion: number } } }).result.proposal.proposalId;
      const baseVer = (prop.structuredContent as { result: { proposal: { proposalId: string; basePolicyVersion: number } } }).result.proposal.basePolicyVersion;
      const panelRead = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: { decision: "approve" },
      });
      const token = (panelRead.structuredContent as { snapshot: { policy: { pendingProposals: Array<{ challengeToken: string }> } } }).snapshot.policy.pendingProposals[0]!.challengeToken;
      const confirmed = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: { proposalId: propId, basePolicyVersion: baseVer, decision: "approve", challengeToken: token },
      });
      assert.equal(Boolean(confirmed.isError), false);

      // 1. Blocked unauthorized audio -> isError: true, externalUploadCount === 0
      const blockedRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_inspect",
          audioPath: outsideWav,
          authorizedAudioDirs: [authDir],
          accountAlias: "acct-demo",
        },
      });
      assert.equal(blockedRes.isError, true);
      const blockedData = blockedRes.structuredContent as {
        ok: boolean;
        audioInspection: AiStudioAudioInspectionResult;
        error?: { code: string };
      };
      assert.equal(blockedData.ok, false);
      assert.equal(blockedData.audioInspection.externalUploadCount, 0);
      assert.equal(blockedData.error?.code, "PATH_FORBIDDEN");

      // 2. Authorized audio pre-check -> ok: true, real duration parsed
      const inspectRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_inspect",
          audioPath: wavPath,
          authorizedAudioDirs: [authDir],
          accountAlias: "acct-demo",
        },
      });
      assert.equal(inspectRes.isError, false);
      const inspectData = inspectRes.structuredContent as {
        ok: boolean;
        audioInspection: AiStudioAudioInspectionResult;
      };
      assert.equal(inspectData.ok, true);
      assert.equal(inspectData.audioInspection.durationMs, 8000);
      assert.equal(inspectData.audioInspection.destinationOrigin, "https://aistudio.google.com/audio");
      assert.equal(inspectData.audioInspection.externalUploadCount, 0);

      // 3. Without live/controlled driver -> audio_transcribe honestly creates local_draft / waiting_handoff
      const draftRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_transcribe",
          audioPath: wavPath,
          authorizedAudioDirs: [authDir],
          accountAlias: "acct-demo",
          requestKey: "mcp_req_draft_1",
        },
      });
      assert.equal(draftRes.isError, false);
      const draftData = draftRes.structuredContent as {
        audioTranscript: AiStudioAudioTranscriptView;
      };
      assert.equal(draftData.audioTranscript.executionOrigin, "local_draft");
      assert.equal(draftData.audioTranscript.status, "waiting_handoff");
      assert.equal(draftData.audioTranscript.externalUploadCount, 0);

      // 4. Import web handoff result with 1 verified + 1 out-of-range + 1 missing timestamp
      const importRes1 = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_import_transcript",
          transcriptId: draftData.audioTranscript.transcriptId,
          transcriptText: "站会同步：接口联调已完成，下一步安排验收。",
          summaryText: "联调完成，待验收。",
          audioSegments: [
            { label: "进展", startMs: 1000, endMs: 5000, text: "接口联调已完成" },
            { label: "越界", startMs: 6000, endMs: 15000, text: "超出8秒录音长度" },
            { label: "缺失", text: "无时间锚点备注" },
          ],
          audioReceiptHash: "rcpt_mcp_001",
        },
      });
      assert.equal(importRes1.isError, false);
      const imp1Data = importRes1.structuredContent as {
        idempotent?: boolean;
        audioTranscript: AiStudioAudioTranscriptView;
        snapshot: HubSnapshot;
      };
      assert.equal(imp1Data.idempotent, false);
      assert.equal(imp1Data.audioTranscript.executionOrigin, "web_handoff_import");
      assert.equal(imp1Data.audioTranscript.verifiedTimestampCount, 1);
      assert.equal(imp1Data.audioTranscript.unknownTimestampCount, 2);
      assert.equal(imp1Data.audioTranscript.segments[1]!.timestampStatus, "unknown");
      assert.equal(imp1Data.audioTranscript.segments[1]!.startMs, null);
      assert.ok((imp1Data.snapshot.aistudioAudioTranscripts?.length ?? 0) === 1);

      // 5. Duplicate receipt replay -> idempotent: true, zero duplicate rows
      const importRes2 = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_import_transcript",
          transcriptText: "站会同步：接口联调已完成，下一步安排验收。",
          summaryText: "联调完成，待验收。",
          audioReceiptHash: "rcpt_mcp_001",
        },
      });
      assert.equal(importRes2.isError, false);
      const imp2Data = importRes2.structuredContent as {
        idempotent?: boolean;
        audioTranscripts: AiStudioAudioTranscriptView[];
      };
      assert.equal(imp2Data.idempotent, true);
      assert.equal(imp2Data.audioTranscripts.length, 1);

      // 6. Save Markdown & JSON via hub_handoff
      const saveMdRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_save_transcript",
          transcriptId: draftData.audioTranscript.transcriptId,
          audioSaveFormat: "md",
        },
      });
      assert.equal(saveMdRes.isError, false);
      const saveMdData = saveMdRes.structuredContent as {
        audioSaveResult: AiStudioAudioSaveResult;
      };
      assert.equal(saveMdData.audioSaveResult.format, "md");
      assert.match(saveMdData.audioSaveResult.sha256, /^[a-f0-9]{64}$/);

      // 7. List via app-only tool
      const listRes = await client.callTool({
        name: "hub_app_aistudio_audio",
        arguments: {
          action: "audio_list_transcripts",
        },
      });
      assert.equal(listRes.isError, false);
      const listData = listRes.structuredContent as {
        audioTranscripts: AiStudioAudioTranscriptView[];
      };
      assert.equal(listData.audioTranscripts.length, 1);
      assert.equal(listData.audioTranscripts[0]!.savedFormat, "md");
    } finally {
      await client.close();
      await transport.close();
    }
  });
});
