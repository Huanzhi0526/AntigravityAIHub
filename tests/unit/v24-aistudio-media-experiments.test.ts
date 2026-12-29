import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AI_STUDIO_EXPERIMENT_ENTRY_IDS,
  AiStudioAdapter,
  AiStudioExperimentsEngine,
  AiStudioStore,
  assertNoUnsafeExperimentFlags,
  ensureAiStudioExperimentsSchema,
  evaluateAiStudioExperimentalMatrix,
  getSanitizedExperimentUrl,
  inspectExperimentAudioBytes,
} from "../../src/adapters/aistudio/index.js";

function buildMinimalValidWav(sampleCount = 64, sampleRate = 16000, channels = 1): Uint8Array {
  const dataBytes = sampleCount * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin(i / 8) * 8000), 44 + i * 2);
  }
  return new Uint8Array(buf);
}

function buildMinimalValidMp3WithId3(): Uint8Array {
  // ID3v2.3 header (10 bytes) + 10-byte dummy tag + valid MPEG1 Layer3 128kbps 44.1kHz frame
  const id3 = Buffer.alloc(20);
  id3.write("ID3", 0, "ascii");
  id3[3] = 3;
  id3[4] = 0;
  id3[5] = 0;
  // synchsafe 10
  id3[9] = 10;
  const frame = Buffer.alloc(128);
  frame[0] = 0xff;
  frame[1] = 0xfb; // MPEG1 Layer III, no CRC
  frame[2] = 0x90; // 128kbps, 44.1kHz
  frame[3] = 0x00;
  return new Uint8Array(Buffer.concat([id3, frame]));
}

function makeBox(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, "ascii");
  return Buffer.concat([header, payload]);
}

function buildMinimalValidMp4(): Uint8Array {
  const ftypPayload = Buffer.alloc(12);
  ftypPayload.write("isom", 0, "ascii");
  ftypPayload.writeUInt32BE(512, 4);
  ftypPayload.write("isom", 8, "ascii");
  const ftyp = makeBox("ftyp", ftypPayload);
  const mvhd = makeBox("mvhd", Buffer.alloc(32));
  const moov = makeBox("moov", mvhd);
  const mdat = makeBox("mdat", Buffer.from("demo-video-payload-bytes"));
  return new Uint8Array(Buffer.concat([ftyp, moov, mdat]));
}

function buildMinimalValidWebm(): Uint8Array {
  // EBML header: 1A 45 DF A3, size=7, DocType(42 82) size=4 "webm"
  const ebml = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);
  // Segment: 18 53 80 67, size=8, Info(15 49 A9 66) + 4 payload bytes
  const segPayload = Buffer.from([0x15, 0x49, 0xa9, 0x66, 0x82, 0x01, 0x02, 0x03]);
  const seg = Buffer.concat([
    Buffer.from([0x18, 0x53, 0x80, 0x67, 0x80 | segPayload.length]),
    segPayload,
  ]);
  return new Uint8Array(Buffer.concat([ebml, seg]));
}

describe("V24 (#44) AI Studio music, video, live & experiments", () => {
  it("evaluates full 5-entry matrix with honest billing, device & deploy gates", () => {
    const adapter = new AiStudioAdapter();
    try {
      const unknownOverview = adapter.getOverviewDetail("proj_000000000001");
      const unknownMatrix = evaluateAiStudioExperimentalMatrix(unknownOverview);
      assert.equal(unknownMatrix.length, 5);
      assert.deepEqual(
        unknownMatrix.map((e) => e.entryId),
        [...AI_STUDIO_EXPERIMENT_ENTRY_IDS],
      );

      for (const entry of unknownMatrix) {
        assert.equal(entry.autoDeviceEnabled, false);
        assert.equal(entry.autoPaidEnabled, false);
        assert.equal(entry.autoDeployOrPublish, false);
        assert.equal(entry.linkOnlyIsDirectVerified, false);
        assert.equal(entry.paidApiFallbackCount, 0);
        assert.equal(entry.devicePermissions.microphone, false);
        assert.equal(entry.devicePermissions.camera, false);
        assert.equal(entry.devicePermissions.screenShare, false);
        assert.equal(entry.devicePermissions.defaultState, "denied");
        assert.equal(entry.billingBoundary, "ai_studio_web_membership");
        assert.ok(entry.inputs.length > 0);
        assert.ok(entry.outputs.length > 0);
        assert.ok(entry.retestCondition.length > 0);
        assert.ok(entry.handoffPath.length > 0);
        assert.ok(entry.blockedReason);
        assert.notEqual(entry.manualAvailability, "direct");
      }

      // Video entry strictly separated from Flow Veo
      const videoEntry = unknownMatrix.find((e) => e.entryId === "aistudio_video_gen_understand")!;
      assert.ok(videoEntry.separatedFromPlatforms.includes("flow:veo"));
      assert.ok(videoEntry.separatedFromPlatforms.includes("flow_credits"));
      assert.ok(videoEntry.separatedFromPlatforms.includes("developer_paid_api"));

      // Paid risk blocks ALL 5 entries
      const { overview: paidOverview } = adapter.syncObservation("proj_000000000002", {
        accountAlias: "acct-demo",
        selectedModel: "gemini-2.5-pro",
        pageMode: "api_key_page",
        billingIndicator: "paid_billing",
        hasPaidApiKey: true,
        pageStructureVerified: true,
      });
      const paidMatrix = evaluateAiStudioExperimentalMatrix(paidOverview, {
        controlledDirectEntries: ["lyria_music", "aistudio_video_gen_understand"],
      });
      for (const entry of paidMatrix) {
        assert.equal(entry.manualAvailability, "blocked");
        assert.equal(entry.agentAvailability, "blocked");
      }

      // Free tier verified without controlled driver -> web_handoff (never fake direct from bare URL!)
      const { overview: freeOverview } = adapter.syncObservation("proj_000000000003", {
        accountAlias: "acct-demo",
        selectedModel: "gemini-2.5-pro",
        pageMode: "playground_normal",
        billingIndicator: "free_tier",
        hasPaidApiKey: false,
        pageStructureVerified: true,
      });
      const freeNoDriver = evaluateAiStudioExperimentalMatrix(freeOverview);
      assert.equal(
        freeNoDriver.find((e) => e.entryId === "lyria_music")!.manualAvailability,
        "web_handoff",
      );
      assert.equal(
        freeNoDriver.find((e) => e.entryId === "aistudio_live")!.manualAvailability,
        "blocked",
      );
      assert.equal(
        freeNoDriver.find((e) => e.entryId === "aistudio_build")!.agentAvailability,
        "blocked",
      );
      assert.equal(
        freeNoDriver.find((e) => e.entryId === "aistudio_agents")!.agentAvailability,
        "blocked",
      );

      // Controlled driver unlocks only music & video; live/build/agents stay strictly gated
      const freeControlled = evaluateAiStudioExperimentalMatrix(freeOverview, {
        controlledDirectEntries: ["lyria_music", "aistudio_video_gen_understand"],
      });
      assert.equal(
        freeControlled.find((e) => e.entryId === "lyria_music")!.manualAvailability,
        "direct",
      );
      assert.equal(
        freeControlled.find((e) => e.entryId === "aistudio_video_gen_understand")!.manualAvailability,
        "direct",
      );
      assert.equal(
        freeControlled.find((e) => e.entryId === "aistudio_live")!.manualAvailability,
        "blocked",
      );
      assert.equal(
        freeControlled.find((e) => e.entryId === "aistudio_build")!.agentAvailability,
        "blocked",
      );
      assert.equal(
        freeControlled.find((e) => e.entryId === "aistudio_agents")!.agentAvailability,
        "blocked",
      );
    } finally {
      adapter.close();
    }
  });

  it("enforces hard safety gates and URL sanitization", () => {
    const blockedFlags = [
      { enableMicrophone: true },
      { enableCamera: true },
      { enableScreenShare: true },
      { autoDeviceEnabled: true },
      { allowPaidApiFallback: true },
      { autoPaidEnabled: true },
      { autoDeploy: true },
      { autoPublish: true },
      { autoDeployOrPublish: true },
      { treatLinkAsDirectVerified: true },
      { claimDirectFromUrlOnly: true },
    ];
    for (const flags of blockedFlags) {
      assert.throws(() => assertNoUnsafeExperimentFlags(flags));
    }

    assert.equal(
      getSanitizedExperimentUrl("lyria_music", "https://aistudio.google.com/lyria?key=AIza123#frag"),
      "https://aistudio.google.com/lyria",
    );
    assert.throws(() =>
      getSanitizedExperimentUrl("lyria_music", "https://evil.example.com/lyria"),
    );
  });

  it("verifies real WAV/MP3 audio magic bytes and rejects corrupt/fake files", () => {
    const wav = buildMinimalValidWav();
    const wavCheck = inspectExperimentAudioBytes(wav);
    assert.equal(wavCheck.ok, true);
    assert.equal(wavCheck.format, "wav");
    assert.equal(wavCheck.sampleRateHz, 16000);
    assert.equal(wavCheck.channels, 1);

    const mp3 = buildMinimalValidMp3WithId3();
    const mp3Check = inspectExperimentAudioBytes(mp3);
    assert.equal(mp3Check.ok, true);
    assert.equal(mp3Check.format, "mp3");

    // Reject empty, truncated, HTML disguised as audio, wrong SHA-256
    assert.equal(inspectExperimentAudioBytes(new Uint8Array(0)).ok, false);
    assert.equal(inspectExperimentAudioBytes(wav.subarray(0, 20)).ok, false);
    assert.equal(
      inspectExperimentAudioBytes(Buffer.from("<!doctype html><html>error</html>")).ok,
      false,
    );
    assert.equal(
      inspectExperimentAudioBytes(wav, { expectedSha256: "0".repeat(64) }).ok,
      false,
    );
  });

  it("persists drafts, verified media, structured analysis, web handoff & isolates projects", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-v24-unit-"));
    const store = new AiStudioStore(tmpDir);
    const adapter = new AiStudioAdapter(store);
    try {
      ensureAiStudioExperimentsSchema(store.getDatabase());
      ensureAiStudioExperimentsSchema(store.getDatabase()); // idempotent

      const engine = new AiStudioExperimentsEngine(store, {
        clock: () => new Date("2026-12-29T09:00:00.000Z"),
        controlledDirectEntries: ["lyria_music", "aistudio_video_gen_understand"],
      });

      const projA = "proj_aaaaaaaaaaaa";
      const projB = "proj_bbbbbbbbbbbb";
      const { overview } = adapter.syncObservation(projA, {
        accountAlias: "acct-demo",
        selectedModel: "gemini-2.5-pro",
        pageMode: "playground_normal",
        billingIndicator: "free_tier",
        hasPaidApiKey: false,
        pageStructureVerified: true,
      });

      // Prepare web handoff draft preserving jobId & handoffRef
      const prepared = engine.prepareEntry(projA, overview, {
        entryId: "aistudio_build",
        promptText: "准备一个只读原型说明草稿",
        jobId: "job-v24-001",
      });
      assert.equal(prepared.record.jobId, "job-v24-001");
      assert.ok(prepared.record.handoffRef);
      assert.ok(prepared.record.draftId);
      assert.equal(prepared.record.sanitizedUrl, "https://aistudio.google.com/apps");
      assert.equal(prepared.record.linkOnlyIsDirectVerified, false);

      // Import verified WAV from disk — persists basename only (zero full path leakage!)
      const wavBytes = buildMinimalValidWav();
      const wavPath = path.join(tmpDir, "demo-lyria.wav");
      fs.writeFileSync(wavPath, wavBytes);
      const wavImported = engine.importResult(projA, overview, {
        entryId: "lyria_music",
        jobId: "job-music-01",
        mediaKind: "audio_wav",
        mediaPath: wavPath,
        executionOrigin: "controlled_direct",
      });
      assert.equal(wavImported.record.playableVerified, true);
      assert.equal(wavImported.record.mediaPath, "demo-lyria.wav");
      assert.equal(
        wavImported.record.sha256,
        crypto.createHash("sha256").update(wavBytes).digest("hex"),
      );

      // Import verified MP4 & WebM (reusing inspectFlowVideoBytes)
      const mp4Imported = engine.importResult(projA, overview, {
        entryId: "aistudio_video_gen_understand",
        mediaKind: "video_mp4",
        mediaBase64: Buffer.from(buildMinimalValidMp4()).toString("base64"),
        executionOrigin: "controlled_direct",
      });
      assert.equal(mp4Imported.record.playableVerified, true);
      assert.equal(mp4Imported.record.mimeType, "video/mp4");

      const webmImported = engine.importResult(projA, overview, {
        entryId: "aistudio_video_gen_understand",
        mediaKind: "video_webm",
        mediaBase64: Buffer.from(buildMinimalValidWebm()).toString("base64"),
      });
      assert.equal(webmImported.record.playableVerified, true);
      assert.equal(webmImported.record.mimeType, "video/webm");

      // Reject HTML disguised as MP4
      assert.throws(() =>
        engine.importResult(projA, overview, {
          entryId: "aistudio_video_gen_understand",
          mediaKind: "video_mp4",
          mediaBase64: Buffer.from("<html><body>502 Bad Gateway</body></html>").toString("base64"),
        }),
      );

      // Structured video analysis import (with verified + unknown timestamp)
      const analysisImported = engine.importResult(projA, overview, {
        entryId: "aistudio_video_gen_understand",
        mediaKind: "video_analysis",
        analysis: {
          summary: "视频共含两段场景切换。",
          segments: [
            { startMs: 0, endMs: 4000, timestampStatus: "verified", label: "开场镜头" },
            { startMs: null, endMs: null, timestampStatus: "unknown", label: "待核对片段" },
          ],
          tags: ["storyboard", "demo"],
        },
      });
      assert.equal(analysisImported.record.playableVerified, true);
      assert.equal(analysisImported.record.analysis?.segments?.length, 2);
      assert.equal(analysisImported.record.analysis?.segments?.[1]?.timestampStatus, "unknown");

      // Web handoff draft import is NEVER marked playableVerified/direct
      const handoffImported = engine.importResult(projA, overview, {
        entryId: "aistudio_agents",
        mediaKind: "web_handoff_draft",
        resultText: "人工已在官方网页审阅实验约束，未发布。",
      });
      assert.equal(handoffImported.record.executionOrigin, "web_handoff");
      assert.equal(handoffImported.record.playableVerified, false);

      // Reject bare-link / mediaKind=none import
      assert.throws(() =>
        engine.importResult(projA, overview, {
          entryId: "lyria_music",
          mediaKind: "none",
          targetUrl: "https://aistudio.google.com/lyria",
        }),
      );

      // Strict project isolation
      assert.equal(engine.listRecords(projB).length, 0);
      assert.equal(engine.listRecords(projA).length, 6);
    } finally {
      adapter.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
