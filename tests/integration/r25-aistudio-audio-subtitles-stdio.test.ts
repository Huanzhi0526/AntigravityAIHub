import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  detectSensitivePatterns,
  type AiStudioAudioMemberRunResult,
  type AiStudioAudioSaveResult,
  type AiStudioAudioTranscriptView,
  type AiStudioAudioUploadDisclosure,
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

describe("R25 (#73) AI Studio 录音转写与字幕 stdio MCP 集成测试", () => {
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

  it("双入口（hub_handoff 与 hub_app_aistudio_audio）一致强制上传披露、拒权零上传、R04 生产门禁及 SRT/VTT/纪要导出", async () => {
    const homeDir = makeTempDir("r25-mcp-home-");
    const dataDir = makeTempDir("r25-mcp-data-");
    const authDir = makeTempDir("r25-mcp-auth-");
    const wavPath = path.join(authDir, "review-meeting.wav");
    fs.writeFileSync(wavPath, buildValidWavBuffer(8));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: {
        ...buildIsolatedOfflineEnv(homeDir),
        AI_HUB_DATA_DIR: dataDir,
      },
    });
    const client = new Client({ name: "r25-audio-stdio-client", version: "1.0.0" });
    await client.connect(transport);

    try {
      const prop = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          reason: "授权 R25 测试音频输入目录",
          changes: {
            accountAlias: "acct-r25-demo",
            allowedPlatforms: ["aistudio"],
            addAllowedInputDirs: [{ path: authDir, label: "R25 授权音频目录" }],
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

      // 1. Agent 入口：上传前披露（拒绝授权 -> uploadAllowed=false, uploadCalls=0）
      const refusedRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_upload_disclosure",
          audioPath: wavPath,
          authorizedAudioDirs: [authDir],
          accountAlias: "acct-r25-demo",
          audioUserConsentGranted: false,
        },
      });
      assert.equal(refusedRes.isError, true);
      const refusedData = refusedRes.structuredContent as {
        audioUploadDisclosure: AiStudioAudioUploadDisclosure;
      };
      assert.equal(refusedData.audioUploadDisclosure.uploadAllowed, false);
      assert.equal(refusedData.audioUploadDisclosure.uploadCalls, 0);
      assert.equal(refusedData.audioUploadDisclosure.consentState, "refused");
      assert.equal(refusedData.audioUploadDisclosure.memberGateState, "r04_blocked");
      assert.ok(refusedData.audioUploadDisclosure.uploadScopeSummary.includes("review-meeting.wav"));

      // 2. 面板入口同源校验：即使勾选授权，生产默认仍严格受 R04/R20 阻塞，零上传
      const panelMemberRes = await client.callTool({
        name: "hub_app_aistudio_audio",
        arguments: {
          action: "audio_member_transcribe",
          audioPath: wavPath,
          authorizedAudioDirs: [authDir],
          accountAlias: "acct-r25-demo",
          audioUserConsentGranted: true,
          requestKey: "r25_mcp_member_1",
        },
      });
      assert.equal(panelMemberRes.isError, true);
      const panelMemberData = panelMemberRes.structuredContent as {
        audioMemberRun: AiStudioAudioMemberRunResult;
      };
      assert.equal(panelMemberData.audioMemberRun.status, "r04_blocked");
      assert.equal(panelMemberData.audioMemberRun.productionUnlocked, false);
      assert.equal(panelMemberData.audioMemberRun.uploadCalls, 0);
      assert.equal(panelMemberData.audioMemberRun.paidApiFallbackCount, 0);

      // 3. .strict() 拒绝越权字段
      const strictReject = await client.callTool({
        name: "hub_app_aistudio_audio",
        arguments: {
          action: "audio_member_transcribe",
          audioPath: wavPath,
          bypassR04Gate: true,
        },
      });
      assert.equal(strictReject.isError, true);

      // 4. 导入含已核验、越界（强制未知）与 [不可辨识] 片段的结果，并导出真实 SRT / VTT / 纪要
      const impRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_import_transcript",
          audioPath: wavPath,
          authorizedAudioDirs: [authDir],
          accountAlias: "acct-r25-demo",
          transcriptText: "会议确认：完成联调。[不可辨识] 下周核验字幕。",
          summaryText: "联调通过，待字幕核验。",
          audioSegments: [
            { label: "主持", startMs: 1000, endMs: 4250, text: "已完成联调。" },
            { label: "杂音", startMs: 5000, endMs: 7000, text: "这一句听不清。", unintelligible: true },
            { label: "越界", startMs: 6000, endMs: 19000, text: "超过8秒应标记未知。" },
          ],
          audioReceiptHash: "rcpt_r25_mcp_001",
        },
      });
      assert.equal(impRes.isError, false);
      const impData = impRes.structuredContent as {
        audioTranscript: AiStudioAudioTranscriptView;
      };
      const tid = impData.audioTranscript.transcriptId;
      assert.equal(impData.audioTranscript.verifiedTimestampCount, 2);
      assert.equal(impData.audioTranscript.unknownTimestampCount, 1);
      assert.equal(impData.audioTranscript.unintelligibleCount, 1);

      // 导出 SRT / VTT / minutes_md
      for (const fmt of ["srt", "vtt", "minutes_md"] as const) {
        const saveRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "audio_save_transcript",
            transcriptId: tid,
            audioSaveFormat: fmt,
          },
        });
        assert.equal(saveRes.isError, false);
        const saveData = saveRes.structuredContent as {
          audioSaveResult: AiStudioAudioSaveResult;
        };
        assert.equal(saveData.audioSaveResult.format, fmt);
        assert.match(saveData.audioSaveResult.sha256, /^[a-f0-9]{64}$/);
        if (fmt === "srt" || fmt === "vtt") {
          assert.equal(saveData.audioSaveResult.cueCount, 2);
          assert.equal(saveData.audioSaveResult.skippedUnknownCount, 1);
          assert.equal(saveData.audioSaveResult.unintelligibleCount, 1);
        }
      }

      // 校验输出磁盘文件及零敏感泄露
      const savedDir = path.join(dataDir, "toolbox-outputs", "audio-transcripts");
      const srtPath = path.join(savedDir, `audio-transcript-${tid}.srt`);
      const vttPath = path.join(savedDir, `audio-transcript-${tid}.vtt`);
      const minPath = path.join(savedDir, `audio-transcript-${tid}.minutes.md`);
      assert.ok(fs.existsSync(srtPath));
      assert.ok(fs.existsSync(vttPath));
      assert.ok(fs.existsSync(minPath));
      const srtText = fs.readFileSync(srtPath, "utf8");
      const vttText = fs.readFileSync(vttPath, "utf8");
      const minText = fs.readFileSync(minPath, "utf8");
      assert.ok(srtText.includes("00:00:01,000 --> 00:00:04,250"));
      assert.ok(vttText.startsWith("WEBVTT"));
      assert.ok(vttText.includes("00:00:01.000 --> 00:00:04.250"));
      assert.ok(vttText.includes("NOTE 时间未知"));
      assert.ok(minText.includes("不可辨识"));
      assert.equal(detectSensitivePatterns(srtText + "\n" + vttText + "\n" + minText).length, 0);

      // 5. Issue #81 Stage 06: Agent 自断言 audioUserConsentGranted=true 必须被 CONFIRMATION_REQUIRED 拦截（零上传）
      const agentDiscTrue = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_upload_disclosure",
          audioPath: wavPath,
          authorizedAudioDirs: [authDir],
          accountAlias: "acct-r25-demo",
          audioUserConsentGranted: true,
        },
      });
      assert.equal(agentDiscTrue.isError, true);
      const agentDiscData = agentDiscTrue.structuredContent as {
        error?: { code?: string };
        audioUploadDisclosure: AiStudioAudioUploadDisclosure;
      };
      assert.equal(agentDiscData.error?.code, "CONFIRMATION_REQUIRED");
      assert.equal(agentDiscData.audioUploadDisclosure.consentState, "pending");
      assert.equal(agentDiscData.audioUploadDisclosure.uploadCalls, 0);

      const agentMemberTrue = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_member_transcribe",
          audioPath: wavPath,
          authorizedAudioDirs: [authDir],
          accountAlias: "acct-r25-demo",
          audioUserConsentGranted: true,
          requestKey: "r25_stage06_agent_assert",
        },
      });
      assert.equal(agentMemberTrue.isError, true);
      const agentMemberData = agentMemberTrue.structuredContent as {
        error?: { code?: string };
        audioMemberRun: AiStudioAudioMemberRunResult;
      };
      assert.equal(agentMemberData.error?.code, "CONFIRMATION_REQUIRED");
      assert.equal(agentMemberData.audioMemberRun.uploadCalls, 0);
      assert.equal(agentMemberData.audioMemberRun.paidApiFallbackCount, 0);

      // 6. Issue #81 Stage 06: 重复保存默认 rename 生成 -v2（不覆盖原文件），fail 返回 POLICY_CONFLICT
      const saveV2 = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_save_transcript",
          transcriptId: tid,
          audioSaveFormat: "srt",
        },
      });
      assert.equal(saveV2.isError, false);
      const saveV2Data = saveV2.structuredContent as { audioSaveResult: AiStudioAudioSaveResult };
      assert.ok(saveV2Data.audioSaveResult.fileName.includes("-v2.srt"));
      assert.equal(fs.readFileSync(srtPath, "utf8"), srtText);

      const saveFail = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "audio_save_transcript",
          transcriptId: tid,
          audioSaveFormat: "srt",
          audioExportConflictStrategy: "fail",
        },
      });
      assert.equal(saveFail.isError, true);
      const saveFailData = saveFail.structuredContent as { error?: { code?: string } };
      assert.equal(saveFailData.error?.code, "POLICY_CONFLICT");
      assert.equal(fs.readFileSync(srtPath, "utf8"), srtText);
    } finally {
      await client.close();
      await transport.close();
    }
  });
});
