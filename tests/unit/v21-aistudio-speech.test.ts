import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AI_STUDIO_SPEECH_MODELS,
  AiStudioAdapter,
  AiStudioSpeechStudio,
  AiStudioStore,
  encodeValidWav,
  ensureAiStudioSpeechSchema,
  inspectAudioContainer,
} from "../../src/adapters/aistudio/index.js";
import { CAPABILITY_CATALOG_DESCRIPTORS, searchCapabilities, evaluateCapabilityCatalog } from "../../src/capabilities/index.js";
import { HUB_ERROR_CODES, HubError } from "../../src/shared/index.js";

function createVerifiedFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v21-unit-"));
  const store = new AiStudioStore(tmpDir);
  const adapter = new AiStudioAdapter(store);
  const studio = new AiStudioSpeechStudio(store, {
    outputDir: path.join(tmpDir, "speech-out"),
  });
  const projectId = "proj_000000000021";
  adapter.syncObservation(projectId, {
    accountAlias: "Creator Test",
    selectedModel: "gemini-2.5-flash-preview-tts",
    pageMode: "playground_normal",
    billingIndicator: "free_tier",
    hasPaidApiKey: false,
    hasLinkedBillingProject: false,
    pageStructureVerified: true,
    loginChallengeDetected: false,
    sessionExpired: false,
    dataSourceLabel: "controlled-unit-fixture",
  });
  return {
    tmpDir,
    store,
    adapter,
    studio,
    projectId,
    overview: () => adapter.getOverviewDetail(projectId),
    cleanup: () => {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("V21 (#41) AI Studio single & multi-speaker speech synthesis", () => {
  it("routes capability search '配音' directly to aistudio:speech", () => {
    const catalog = evaluateCapabilityCatalog({
      platforms: [],
      evaluatedAt: "2026-12-29T00:00:00.000Z",
    });
    const matches = searchCapabilities(catalog.entries, "配音", { platform: "aistudio" });
    assert.ok(matches.length > 0, "Expected at least one match for '配音'");
    assert.equal(matches[0]!.entry.id, "aistudio:speech");
    assert.equal(matches[0]!.entry.panelRoute.toolId, "speech");
    assert.ok(
      CAPABILITY_CATALOG_DESCRIPTORS.some((d) => d.id === "aistudio:speech"),
      "Catalog descriptor must include aistudio:speech",
    );
  });

  it("creates idempotent SQLite table aistudio_speech_runs without changing migrations", () => {
    const fx = createVerifiedFixture();
    try {
      ensureAiStudioSpeechSchema(fx.store.getDatabase());
      ensureAiStudioSpeechSchema(fx.store.getDatabase());
      const table = fx.store
        .getDatabase()
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'aistudio_speech_runs'")
        .get() as { name?: string } | undefined;
      assert.equal(table?.name, "aistudio_speech_runs");
    } finally {
      fx.cleanup();
    }
  });

  it("returns identical canonical speaker/voice preview for Manual UI and Agent", () => {
    const fx = createVerifiedFixture();
    try {
      const input = {
        projectId: fx.projectId,
        mode: "multi_speaker" as const,
        modelId: "gemini-2.5-pro-preview-tts",
        stylePrompt: "播客开场，节奏自然",
        scriptText: "旁白：欢迎收听。\n小李：今天聊聊多人配音。",
        speakers: [
          { roleName: "小李", voiceId: "Puck" },
          { roleName: "旁白", voiceId: "Kore" },
        ],
      };
      const manualPreview = fx.studio.previewSpeechPlan(input, fx.overview());
      const agentPreview = fx.studio.previewSpeechPlan(
        {
          ...input,
          // Different declaration order must normalize to the exact same canonical assignment
          speakers: [
            { roleName: "旁白", voiceId: "Kore" },
            { roleName: "小李", voiceId: "Puck" },
          ],
        },
        fx.overview(),
      );
      assert.equal(manualPreview.planHash, agentPreview.planHash);
      assert.deepEqual(manualPreview.speakers, agentPreview.speakers);
      assert.equal(manualPreview.paidApiFallbackCount, 0);
      assert.equal(manualPreview.thirdPartyVendorCalls, 0);
      assert.equal(manualPreview.voiceQualityAudit.status, "NOT_RUN");
      assert.ok(AI_STUDIO_SPEECH_MODELS["gemini-2.5-flash-preview-tts"]);
      assert.ok(AI_STUDIO_SPEECH_MODELS["gemini-2.5-pro-preview-tts"]);
      assert.ok(AI_STUDIO_SPEECH_MODELS["gemini-tts"]);
    } finally {
      fx.cleanup();
    }
  });

  it("inspects WAV, MP3, and OGG container playability and rejects corrupt bytes", () => {
    const wav = encodeValidWav({ durationMs: 320, sampleRate: 16_000, channels: 1 });
    const wavInfo = inspectAudioContainer(wav);
    assert.equal(wavInfo.playable, true);
    assert.equal(wavInfo.format, "wav");
    assert.ok((wavInfo.durationMs ?? 0) >= 300 && (wavInfo.durationMs ?? 0) <= 340);

    // Truncated WAV header must fail
    const truncated = wav.subarray(0, 60);
    assert.equal(inspectAudioContainer(truncated).playable, false);

    // Empty PCM data chunk must fail
    const emptyData = Buffer.from(wav.subarray(0, 44));
    emptyData.writeUInt32LE(36, 4);
    emptyData.writeUInt32LE(0, 40);
    assert.equal(inspectAudioContainer(emptyData).playable, false);

    // Valid ID3 + MPEG payload MP3 magic fixture
    const mp3 = Buffer.alloc(256, 0xaa);
    mp3.write("ID3", 0, 3, "ascii");
    mp3[3] = 3;
    mp3[4] = 0;
    mp3[5] = 0;
    mp3[6] = 0;
    mp3[7] = 0;
    mp3[8] = 0;
    mp3[9] = 16;
    assert.equal(inspectAudioContainer(mp3).playable, true);
    assert.equal(inspectAudioContainer(mp3).format, "mp3");

    // Valid OggS fixture
    const ogg = Buffer.alloc(128, 0x00);
    ogg.write("OggS", 0, 4, "ascii");
    ogg[4] = 0;
    assert.equal(inspectAudioContainer(ogg).playable, true);
    assert.equal(inspectAudioContainer(ogg).format, "ogg");

    // Random text bytes rejected
    assert.equal(inspectAudioContainer(Buffer.from("not an audio file at all")).playable, false);
  });

  it("synthesizes single-speaker and multi-speaker WAV outputs atomically with SHA-256", async () => {
    const fx = createVerifiedFixture();
    try {
      fx.studio.setControlledDriver(async () => ({
        audioBytes: encodeValidWav({ durationMs: 400 }),
        format: "wav",
      }));

      const single = await fx.studio.synthesizeSpeech(
        {
          projectId: fx.projectId,
          jobId: "job_single_1",
          mode: "single",
          modelId: "gemini-2.5-flash-preview-tts",
          stylePrompt: "沉稳播报",
          scriptText: "欢迎使用 AI Hub 语音合成。",
          speakers: [{ roleName: "旁白", voiceId: "Kore" }],
        },
        fx.overview(),
      );
      assert.equal(single.ok, true);
      assert.equal(single.run.playableVerified, true);
      assert.equal(single.run.format, "wav");
      assert.equal(single.run.executionOrigin, "controlled_local");
      assert.equal(single.paidApiFallbackCount, 0);
      assert.equal(single.thirdPartyVendorCalls, 0);
      assert.equal(single.run.voiceQualityAudit.status, "NOT_RUN");
      assert.ok(single.run.sha256 && single.run.sha256.length === 64);
      const singleAbs = fx.studio.resolveAudioFilePath(single.run);
      assert.ok(singleAbs && fs.existsSync(singleAbs));

      const multi = await fx.studio.synthesizeSpeech(
        {
          projectId: fx.projectId,
          jobId: "job_multi_1",
          mode: "multi_speaker",
          modelId: "gemini-2.5-pro-preview-tts",
          stylePrompt: "轻松对话",
          scriptText: "旁白：大家好。\n小李：我们开始吧。",
          speakers: [
            { roleName: "旁白", voiceId: "Kore" },
            { roleName: "小李", voiceId: "Puck" },
          ],
        },
        fx.overview(),
      );
      assert.equal(multi.ok, true);
      assert.equal(multi.run.speakers.length, 2);
      assert.equal(multi.run.playableVerified, true);
      const multiAbs = fx.studio.resolveAudioFilePath(multi.run);
      assert.ok(multiAbs && fs.existsSync(multiAbs));
    } finally {
      fx.cleanup();
    }
  });

  it("strictly preserves script and speaker/voice/style settings on billing block, limit exceeded, driver error, and corrupt audio", async () => {
    const fx = createVerifiedFixture();
    try {
      const scriptText = "旁白：这是不能丢失的重要台词。";
      const stylePrompt = "沉稳温柔";
      const speakers = [{ roleName: "旁白", voiceId: "Charon" }];

      // 1. Corrupt audio output from driver
      fx.studio.setControlledDriver(async () => ({
        audioBytes: Buffer.from("CORRUPT_AUDIO_BYTES"),
      }));
      const corruptRes = await fx.studio.synthesizeSpeech(
        { projectId: fx.projectId, mode: "single", modelId: "gemini-tts", stylePrompt, scriptText, speakers },
        fx.overview(),
      );
      assert.equal(corruptRes.ok, false);
      assert.equal(corruptRes.run.status, "failed");
      assert.equal(corruptRes.run.playableVerified, false);
      assert.equal(corruptRes.preservedInput.scriptText, scriptText);
      assert.equal(corruptRes.preservedInput.stylePrompt, stylePrompt);
      assert.equal(corruptRes.preservedInput.speakers[0]!.voiceId, "Charon");

      // 2. Driver throws runtime error
      fx.studio.setControlledDriver(async () => {
        throw new Error("controlled driver boom");
      });
      const throwRes = await fx.studio.synthesizeSpeech(
        { projectId: fx.projectId, mode: "single", modelId: "gemini-tts", stylePrompt, scriptText, speakers },
        fx.overview(),
      );
      assert.equal(throwRes.ok, false);
      assert.equal(throwRes.run.scriptText, scriptText);
      assert.equal(throwRes.run.stylePrompt, stylePrompt);
      assert.equal(throwRes.paidApiFallbackCount, 0);

      // 3. Exceeds char limit
      const longScript = "字".repeat(3500);
      const limitRes = await fx.studio.synthesizeSpeech(
        { projectId: fx.projectId, mode: "single", modelId: "gemini-tts", stylePrompt, scriptText: longScript, speakers },
        fx.overview(),
      );
      assert.equal(limitRes.ok, false);
      assert.equal(limitRes.preservedInput.scriptText, longScript);
      assert.equal(limitRes.error?.code, HUB_ERROR_CODES.INVALID_INPUT);

      // 4. Paid billing risk blocks synthesis while preserving script/settings
      fx.adapter.syncObservation(fx.projectId, {
        accountAlias: "Creator Test",
        selectedModel: "gemini-tts",
        pageMode: "playground_normal",
        billingIndicator: "paid_billing",
        hasPaidApiKey: true,
        hasLinkedBillingProject: true,
        pageStructureVerified: true,
        loginChallengeDetected: false,
        sessionExpired: false,
        dataSourceLabel: "controlled-paid-fixture",
      });
      const billingRes = await fx.studio.synthesizeSpeech(
        { projectId: fx.projectId, mode: "single", modelId: "gemini-tts", stylePrompt, scriptText, speakers },
        fx.overview(),
      );
      assert.equal(billingRes.ok, false);
      assert.equal(billingRes.error?.code, HUB_ERROR_CODES.BILLING_RISK_BLOCKED);
      assert.equal(billingRes.preservedInput.scriptText, scriptText);
      assert.equal(billingRes.paidApiFallbackCount, 0);
      assert.equal(billingRes.thirdPartyVendorCalls, 0);
    } finally {
      fx.cleanup();
    }
  });

  it("enforces strict runId/jobId attribution on web handoff import and rejects mismatches with HANDOFF_MISMATCH", async () => {
    const fx = createVerifiedFixture();
    try {
      const created = await fx.studio.synthesizeSpeech(
        {
          projectId: fx.projectId,
          runId: "sp_handoff_orig",
          jobId: "job_orig_1",
          mode: "multi_speaker",
          modelId: "gemini-2.5-flash-preview-tts",
          stylePrompt: "新闻播报",
          scriptText: "主播：头条消息。\n记者：现场连线。",
          createWaitingRun: true,
        },
        fx.overview(),
      );
      assert.equal(created.ok, true);
      assert.equal(created.run.status, "waiting_handoff");

      const validWavPath = path.join(fx.tmpDir, "handoff.wav");
      fs.writeFileSync(validWavPath, encodeValidWav({ durationMs: 600 }));

      // Wrong jobId -> HANDOFF_MISMATCH
      assert.throws(
        () =>
          fx.studio.importSpeechAudio(
            {
              projectId: fx.projectId,
              runId: "sp_handoff_orig",
              jobId: "job_WRONG",
              audioFilePath: validWavPath,
            },
            fx.overview(),
          ),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.HANDOFF_MISMATCH,
      );

      // Unknown runId -> HANDOFF_MISMATCH
      assert.throws(
        () =>
          fx.studio.importSpeechAudio(
            {
              projectId: fx.projectId,
              runId: "sp_nonexistent",
              jobId: "job_orig_1",
              audioFilePath: validWavPath,
            },
            fx.overview(),
          ),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.HANDOFF_MISMATCH,
      );

      // Corrupt file rejected while keeping run intact
      const badPath = path.join(fx.tmpDir, "bad.wav");
      fs.writeFileSync(badPath, "not-a-wav");
      assert.throws(
        () =>
          fx.studio.importSpeechAudio(
            {
              projectId: fx.projectId,
              runId: "sp_handoff_orig",
              jobId: "job_orig_1",
              audioFilePath: badPath,
            },
            fx.overview(),
          ),
        (err: unknown) =>
          err instanceof HubError && err.code === HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      );

      // Matching runId + jobId + valid WAV succeeds
      const imported = fx.studio.importSpeechAudio(
        {
          projectId: fx.projectId,
          runId: "sp_handoff_orig",
          jobId: "job_orig_1",
          audioFilePath: validWavPath,
        },
        fx.overview(),
      );
      assert.equal(imported.status, "succeeded");
      assert.equal(imported.executionOrigin, "web_handoff");
      assert.equal(imported.playableVerified, true);
      assert.equal(imported.paidApiFallbackCount, 0);
      assert.equal(imported.thirdPartyVendorCalls, 0);
      assert.equal(imported.voiceQualityAudit.status, "NOT_RUN");
    } finally {
      fx.cleanup();
    }
  });
});
