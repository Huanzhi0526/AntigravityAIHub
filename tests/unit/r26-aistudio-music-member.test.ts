import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AiStudioMemberConnector,
  AiStudioStore,
  BLANK_PLACEHOLDER_AUDIO_REJECTED_CODE,
  CHROME_NM_PROTOCOL_VERSION,
  PerUserIpcClient,
  PerUserIpcServer,
  createNamedPipeMusicTransport,
  derivePerUserPipePath,
  encodeValidWav,
  getMusicMemberChannelStatus,
  inspectRealMusicAudioBuffer,
  listMusicMemberModelUsage,
  listMusicMemberVersions,
  reconcileMemberMusicRun,
  runMemberMusicCreation,
  verifyMusicMemberEligibility,
  type MusicEligibilityProbeResponse,
  type MusicMemberTransport,
  type SessionObservationResponse,
} from "../../src/adapters/aistudio/index.js";
import { HUB_ERROR_CODES, HubError, detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const PROJ_PROD = "proj_aabbccdd0001";
const PROJ_ISO = "proj_aabbccdd0002";
const PROJ_BLOCKS = "proj_aabbccdd0003";
const PROJ_R06 = "proj_aabbccdd0004";

const VALID_EXT_ID = "abcdefghijklmnopabcdefghijklmnop";

function buildSilentWav(durationMs = 400, sampleRate = 16000): Buffer {
  const frameCount = Math.round((sampleRate * durationMs) / 1000);
  const dataSize = frameCount * 2;
  const buf = Buffer.alloc(44 + dataSize, 0);
  buf.write("RIFF", 0, 4, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, 4, "ascii");
  buf.write("fmt ", 12, 4, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, 4, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function buildConstantDcWav(dcValue = 1200, durationMs = 300, sampleRate = 16000): Buffer {
  const buf = buildSilentWav(durationMs, sampleRate);
  for (let i = 44; i + 2 <= buf.length; i += 2) {
    buf.writeInt16LE(dcValue, i);
  }
  return buf;
}

function buildMp3Fixture(varied: boolean): Buffer {
  // Valid ID3v2 header (10 bytes, size 0) + MPEG1 Layer3 128kbps 44.1kHz frame header (0xFF 0xFB 0x90 0x00) + body
  const frameHeader = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const bodySize = 413; // approx 1 frame at 128kbps/44.1kHz
  const body = Buffer.alloc(bodySize * 4);
  if (varied) {
    for (let i = 0; i < body.length; i += 1) {
      body[i] = (i * 37 + (i >> 3) * 19 + 11) & 0xff;
    }
  }
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  return Buffer.concat([id3, frameHeader, body]);
}

function buildOggFixture(varied: boolean): Buffer {
  // Valid single OggS page with segment table and granule position
  const bodyLen = 255;
  const page = Buffer.alloc(27 + 1 + bodyLen, 0);
  page.write("OggS", 0, 4, "ascii");
  page[4] = 0; // version 0
  page[5] = 0x06; // BOS + EOS
  // granule position at offset 6..13 (44100 samples ~ 1000ms)
  page.writeBigUInt64LE(44100n, 6);
  page.writeUInt32LE(1, 14); // serial
  page.writeUInt32LE(0, 18); // page seq
  page.writeUInt32LE(0, 22); // checksum placeholder
  page[26] = 1; // 1 segment
  page[27] = bodyLen;
  if (varied) {
    for (let i = 0; i < bodyLen; i += 1) {
      page[28 + i] = (i * 53 + 7) & 0xff;
    }
  }
  return page;
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("R26 (#74) AI Studio original music member channel", () => {
  it("keeps production strictly r04_blocked and rejects prohibited channels", async () => {
    const store = new AiStudioStore(":memory:");
    const connector = new AiStudioMemberConnector({
      store,
      executionMode: "production",
    });
    const hubDb = new HubDatabase(":memory:");
    try {
      const status = getMusicMemberChannelStatus({
        projectId: PROJ_PROD,
        store,
        memberConnector: connector,
      });
      assert.equal(status.eligibilityStatus, "r04_blocked");
      assert.equal(status.productionUnlocked, false);
      assert.equal(status.r04Verdict, "blocked");
      assert.equal(status.blankPlaceholderAudioAllowed, false);
      assert.equal(status.channelSwitched, false);
      assert.equal(status.paidApiFallback, false);
      assert.equal(status.paidApiFallbackCount, 0);
      assert.equal(status.flowCreditsUsed, 0);
      assert.equal(status.liveOnlineVerificationStatus, "NOT_RUN");
      assert.equal(status.humanListeningStatus, "NOT_RUN");

      const elig = await verifyMusicMemberEligibility(
        { projectId: PROJ_PROD, modelId: "lyria-realtime-exp" },
        { memberConnector: connector, transport: null },
      );
      assert.equal(elig.eligible, false);
      assert.equal(elig.status, "r04_blocked");
      assert.equal(elig.channelSwitched, false);
      assert.equal(elig.paidApiFallback, false);

      // Prohibited channels must be hard rejected
      for (const badChannel of ["loopback_http_bridge", "developer_api", "manual_copy_paste"]) {
        const res = await runMemberMusicCreation(
          {
            projectId: PROJ_PROD,
            jobId: `job-bad-${badChannel}`,
            stepId: "step-1",
            requestKey: `rk-${badChannel}`,
            operation: "generate",
            style: { genre: "ambient", mood: "calm", description: "测试禁止回退渠道" },
            executionChannel: badChannel,
          },
          { store, hubDb, memberConnector: connector, transport: null },
        );
        assert.equal(res.ok, false);
        assert.equal(res.status, "blocked_eligibility");
        assert.equal(res.draftRetained, true);
        assert.equal(res.stayedInOriginalTask, true);
        assert.equal(res.blankPlaceholderUsed, false);
        assert.equal(res.channelSwitched, false);
        assert.equal(res.paidApiFallback, false);
      }

      assert.equal(detectSensitivePatterns(JSON.stringify(status)).length, 0);
    } finally {
      store.close();
      hubDb.close();
    }
  });

  it("validates real WAV/MP3/OGG containers and strictly rejects blank/silent placeholder audio", () => {
    // Valid real non-silent audio
    const validWav = encodeValidWav({ durationMs: 400, frequencyHz: 440, amplitude: 0.3 });
    const wavCheck = inspectRealMusicAudioBuffer(validWav);
    assert.equal(wavCheck.ok, true);
    assert.equal(wavCheck.format, "wav");
    assert.ok((wavCheck.durationMs ?? 0) >= 350);
    assert.equal(wavCheck.nonSilentVerified, true);
    assert.equal(wavCheck.blankPlaceholderRejected, false);

    const validMp3 = buildMp3Fixture(true);
    const mp3Check = inspectRealMusicAudioBuffer(validMp3);
    assert.equal(mp3Check.ok, true);
    assert.equal(mp3Check.format, "mp3");
    assert.ok((mp3Check.durationMs ?? 0) > 0);
    assert.equal(mp3Check.nonSilentVerified, true);

    const validOgg = buildOggFixture(true);
    const oggCheck = inspectRealMusicAudioBuffer(validOgg);
    assert.equal(oggCheck.ok, true);
    assert.equal(oggCheck.format, "ogg");
    assert.ok((oggCheck.durationMs ?? 0) > 0);
    assert.equal(oggCheck.nonSilentVerified, true);

    // Reject empty / HTML / silent / constant DC / blank compressed payloads
    assert.equal(inspectRealMusicAudioBuffer(Buffer.alloc(0)).ok, false);
    assert.equal(inspectRealMusicAudioBuffer(Buffer.from("<html>error</html>")).ok, false);

    const silentWav = inspectRealMusicAudioBuffer(buildSilentWav(400));
    assert.equal(silentWav.ok, false);
    assert.equal(silentWav.code, BLANK_PLACEHOLDER_AUDIO_REJECTED_CODE);
    assert.equal(silentWav.blankPlaceholderRejected, true);

    const dcWav = inspectRealMusicAudioBuffer(buildConstantDcWav(1024, 300));
    assert.equal(dcWav.ok, false);
    assert.equal(dcWav.code, BLANK_PLACEHOLDER_AUDIO_REJECTED_CODE);
    assert.equal(dcWav.blankPlaceholderRejected, true);

    const blankMp3 = inspectRealMusicAudioBuffer(buildMp3Fixture(false));
    assert.equal(blankMp3.ok, false);
    assert.equal(blankMp3.code, BLANK_PLACEHOLDER_AUDIO_REJECTED_CODE);
    assert.equal(blankMp3.blankPlaceholderRejected, true);

    const blankOgg = inspectRealMusicAudioBuffer(buildOggFixture(false));
    assert.equal(blankOgg.ok, false);
    assert.equal(blankOgg.code, BLANK_PLACEHOLDER_AUDIO_REJECTED_CODE);
    assert.equal(blankOgg.blankPlaceholderRejected, true);
  });

  it("supports isolated Named Pipe IPC generate + variation lineage (v0 -> var1), per-model usage & rejects blank placeholder return", async () => {
    const tmpDir = makeTempDir("aihub-r26-ipc-");
    const outputDir = path.join(tmpDir, "music-out");
    const pipePath = derivePerUserPipePath({
      scopeId: "r26-unit",
      testNamespace: `r26${process.pid}`,
    });

    let activeModel = "lyria-realtime-exp";
    let returnBlankNext = false;
    let submitCallCount = 0;

    const validWavV0 = encodeValidWav({ durationMs: 500, frequencyHz: 330, amplitude: 0.3 });
    const validWavVar1 = encodeValidWav({ durationMs: 650, frequencyHz: 494, amplitude: 0.35 });
    const validWavVar2 = encodeValidWav({ durationMs: 700, frequencyHz: 587, amplitude: 0.28 });

    const server = new PerUserIpcServer({
      endpoint: pipePath,
      handler: async (req) => {
        const op = String(req.payload.operation ?? "");
        if (op === "music_eligibility_probe") {
          const probe: MusicEligibilityProbeResponse = {
            modelId: String(req.payload.modelId ?? activeModel),
            regionCode: "US",
            modelAvailable: true,
            regionSupported: true,
            nonPaidEligible: true,
            requiresPaidProject: false,
            quotaRemaining: 8,
            quotaDailyLimit: 10,
          };
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: req.id,
            type: "session_observe_result",
            origin: `chrome-extension://${VALID_EXT_ID}/`,
            timestamp: "2026-12-30T03:00:00.000Z",
            payload: { ...probe },
          };
        }
        if (op === "music_submit") {
          submitCallCount += 1;
          if (returnBlankNext) {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: req.id,
              type: "session_observe_result",
              origin: `chrome-extension://${VALID_EXT_ID}/`,
              timestamp: "2026-12-30T03:00:02.000Z",
              payload: {
                status: "completed",
                audioBase64: buildSilentWav(500).toString("base64"),
                remoteArtifactRef: "remote-blank-01",
                remoteSessionRef: "sess-music-01",
              },
            };
          }
          const musicOp = String(req.payload.musicOperation ?? "generate");
          const audio =
            musicOp === "generate"
              ? validWavV0
              : req.payload.modelId === "lyria-2"
                ? validWavVar2
                : validWavVar1;
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: req.id,
            type: "session_observe_result",
            origin: `chrome-extension://${VALID_EXT_ID}/`,
            timestamp: "2026-12-30T03:00:01.000Z",
            payload: {
              status: "completed",
              audioBase64: audio.toString("base64"),
              remoteArtifactRef: `remote-mus-${submitCallCount}`,
              remoteSessionRef: "sess-music-01",
              regionCode: "US",
            },
          };
        }
        const obs: SessionObservationResponse = {
          tabId: "tab-music-01",
          pageUrl: "https://aistudio.google.com/lyria",
          remoteSessionRef: "sess-music-01",
          sessionActive: true,
          accountAlias: "member-music-a",
          membershipConfirmed: true,
          billingState: "member_web_free_verified",
          billingEvidence: "member_web_lyria_quota_verified",
          activeModel,
        };
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: req.id,
          type: "session_observe_result",
          origin: `chrome-extension://${VALID_EXT_ID}/`,
          timestamp: "2026-12-30T03:00:00.000Z",
          payload: { ...obs },
        };
      },
    });

    const client = new PerUserIpcClient({
      endpoint: pipePath,
      origin: `chrome-extension://${VALID_EXT_ID}/`,
    });
    const transport = createNamedPipeMusicTransport(client, {
      expectedOrigin: `chrome-extension://${VALID_EXT_ID}/`,
    });

    await server.start();
    const store = new AiStudioStore(path.join(tmpDir, "aistudio.sqlite"));
    const hubDb = new HubDatabase(path.join(tmpDir, "hub.sqlite"));
    const connector = new AiStudioMemberConnector({
      store,
      executionMode: "isolated_protocol_harness",
      ipcClient: client,
      allowedExtensionIds: [VALID_EXT_ID],
    });

    try {
      const bindRes = await connector.verifyAndBindSession(PROJ_ISO, {
        expectedAccountAlias: "member-music-a",
      });
      assert.equal(bindRes.ok, true);
      assert.equal(bindRes.productionUnlocked, false); // R04 still strictly false!

      // 1. Original generation (v0)
      const genRes = await runMemberMusicCreation(
        {
          projectId: PROJ_ISO,
          jobId: "job-mus-1",
          stepId: "step-v0",
          requestKey: "rk-mus-v0",
          operation: "generate",
          modelId: "lyria-realtime-exp",
          style: {
            genre: "Lo-Fi",
            mood: "温暖放松",
            tempoBpm: 88,
            instruments: ["电钢琴", "轻鼓点"],
            description: "适合夜晚写作的轻柔器乐配乐",
          },
          outputDir,
        },
        { store, hubDb, memberConnector: connector, transport },
      );
      assert.equal(genRes.ok, true);
      assert.equal(genRes.status, "completed");
      assert.ok(genRes.version);
      const v0 = genRes.version!;
      assert.equal(v0.versionLabel, "v0");
      assert.equal(v0.parentVersionId, null);
      assert.equal(v0.rootVersionId, v0.versionId);
      assert.equal(v0.platformOrigin, "aistudio_web");
      assert.equal(v0.format, "wav");
      assert.ok(v0.durationMs >= 450);
      assert.equal(v0.nonSilentVerified, true);
      assert.equal(v0.sha256, crypto.createHash("sha256").update(validWavV0).digest("hex"));
      assert.equal(fs.existsSync(v0.audioPath), true);

      // 2. Variation (var1) linked to v0
      const var1Res = await runMemberMusicCreation(
        {
          projectId: PROJ_ISO,
          jobId: "job-mus-1",
          stepId: "step-var1",
          requestKey: "rk-mus-var1",
          operation: "variation",
          modelId: "lyria-realtime-exp",
          parentVersionId: v0.versionId,
          style: {
            genre: "Lo-Fi",
            mood: "更明亮轻快",
            tempoBpm: 96,
            description: "保留原旋律动机，增强节奏感",
          },
          outputDir,
        },
        { store, hubDb, memberConnector: connector, transport },
      );
      assert.equal(var1Res.ok, true);
      assert.ok(var1Res.version);
      const var1 = var1Res.version!;
      assert.equal(var1.versionLabel, "var1");
      assert.equal(var1.parentVersionId, v0.versionId);
      assert.equal(var1.rootVersionId, v0.versionId);
      assert.equal(var1.variationIndex, 1);
      assert.notEqual(var1.audioPath, v0.audioPath);
      assert.equal(fs.existsSync(v0.audioPath), true);
      assert.equal(fs.existsSync(var1.audioPath), true);

      // 3. Rebind to second model (lyria-2) and create var2 -> verify separate per-model usage ledger
      activeModel = "lyria-2";
      await connector.verifyAndBindSession(PROJ_ISO, {
        expectedAccountAlias: "member-music-a",
      });
      const var2Res = await runMemberMusicCreation(
        {
          projectId: PROJ_ISO,
          jobId: "job-mus-1",
          stepId: "step-var2",
          requestKey: "rk-mus-var2",
          operation: "variation",
          modelId: "lyria-2",
          parentVersionId: v0.versionId,
          style: {
            genre: "Ambient",
            mood: "宏大电影感",
            description: "使用第二音乐模型生成变体",
          },
          outputDir,
        },
        { store, hubDb, memberConnector: connector, transport },
      );
      assert.equal(var2Res.ok, true);
      assert.equal(var2Res.version?.versionLabel, "var2");

      const usage = listMusicMemberModelUsage(store, PROJ_ISO);
      const lyriaExpUsage = usage.find((u) => u.modelId === "lyria-realtime-exp");
      const lyria2Usage = usage.find((u) => u.modelId === "lyria-2");
      assert.ok(lyriaExpUsage);
      assert.equal(lyriaExpUsage.generateCount, 1);
      assert.equal(lyriaExpUsage.variationCount, 1);
      assert.equal(lyriaExpUsage.totalRuns, 2);
      assert.ok(lyria2Usage);
      assert.equal(lyria2Usage.generateCount, 0);
      assert.equal(lyria2Usage.variationCount, 1);
      assert.equal(lyria2Usage.totalRuns, 1);

      // 4. Remote returning blank silent audio MUST be rejected & must NOT save version or increment usage
      returnBlankNext = true;
      const blankRes = await runMemberMusicCreation(
        {
          projectId: PROJ_ISO,
          jobId: "job-mus-blank",
          stepId: "step-blank",
          requestKey: "rk-mus-blank",
          operation: "generate",
          modelId: "lyria-2",
          style: { genre: "Pop", mood: "轻快", description: "测试空白占位拦截" },
          outputDir,
        },
        { store, hubDb, memberConnector: connector, transport },
      );
      assert.equal(blankRes.ok, false);
      assert.equal(blankRes.status, "rejected_invalid_audio");
      assert.equal(blankRes.code, BLANK_PLACEHOLDER_AUDIO_REJECTED_CODE);
      assert.equal(blankRes.blankPlaceholderUsed, false);
      assert.equal(blankRes.draftRetained, true);
      assert.equal(blankRes.draft.status, "retained_on_block");
      assert.equal(blankRes.version, null);

      const lineage = listMusicMemberVersions(store, PROJ_ISO, { rootVersionId: v0.versionId });
      assert.equal(lineage.length, 3);
      assert.deepEqual(lineage.map((v) => v.versionLabel), ["v0", "var1", "var2"]);

      const usageAfterBlank = listMusicMemberModelUsage(store, PROJ_ISO).find(
        (u) => u.modelId === "lyria-2",
      );
      assert.equal(usageAfterBlank?.totalRuns, 1);

      assert.equal(detectSensitivePatterns(JSON.stringify(lineage)).length, 0);
    } finally {
      store.close();
      hubDb.close();
      await server.close().catch(() => {});
    }
  });

  it("retains draft in original task with zero channel/API switch on quota/model/region/paid blocks", async () => {
    const tmpDir = makeTempDir("aihub-r26-blocks-");
    const store = new AiStudioStore(path.join(tmpDir, "aistudio.sqlite"));
    const hubDb = new HubDatabase(path.join(tmpDir, "hub.sqlite"));
    const pipePath = derivePerUserPipePath({
      scopeId: "r26-blocks",
      testNamespace: `r26b${process.pid}`,
    });

    const server = new PerUserIpcServer({
      endpoint: pipePath,
      handler: async (req) => ({
        protocolVersion: CHROME_NM_PROTOCOL_VERSION,
        id: req.id,
        type: "session_observe_result",
        origin: `chrome-extension://${VALID_EXT_ID}/`,
        timestamp: "2026-12-30T03:05:00.000Z",
        payload: {
          tabId: "tab-mus-b1",
          pageUrl: "https://aistudio.google.com/lyria",
          remoteSessionRef: "sess-mus-b1",
          sessionActive: true,
          accountAlias: "member-b",
          membershipConfirmed: true,
          billingState: "member_web_free_verified",
          billingEvidence: "member_quota_verified",
          activeModel: "lyria-realtime-exp",
        },
      }),
    });
    const client = new PerUserIpcClient({
      endpoint: pipePath,
      origin: `chrome-extension://${VALID_EXT_ID}/`,
    });
    await server.start();
    const connector = new AiStudioMemberConnector({
      store,
      executionMode: "isolated_protocol_harness",
      ipcClient: client,
      allowedExtensionIds: [VALID_EXT_ID],
    });

    try {
      await connector.verifyAndBindSession(PROJ_BLOCKS, { expectedAccountAlias: "member-b" });

      const cases: Array<{
        expectedCode: string;
        probe: MusicEligibilityProbeResponse;
      }> = [
        {
          expectedCode: "quota_exhausted",
          probe: {
            modelId: "lyria-realtime-exp",
            regionCode: "US",
            modelAvailable: true,
            regionSupported: true,
            nonPaidEligible: true,
            requiresPaidProject: false,
            quotaRemaining: 0,
            quotaDailyLimit: 5,
          },
        },
        {
          expectedCode: "model_unavailable",
          probe: {
            modelId: "lyria-realtime-exp",
            regionCode: "US",
            modelAvailable: false,
            regionSupported: true,
            nonPaidEligible: true,
            requiresPaidProject: false,
            quotaRemaining: 5,
            quotaDailyLimit: 5,
          },
        },
        {
          expectedCode: "region_unavailable",
          probe: {
            modelId: "lyria-realtime-exp",
            regionCode: "XX",
            modelAvailable: true,
            regionSupported: false,
            nonPaidEligible: true,
            requiresPaidProject: false,
            quotaRemaining: null,
            quotaDailyLimit: null,
          },
        },
        {
          expectedCode: "paid_project_required",
          probe: {
            modelId: "lyria-realtime-exp",
            regionCode: "US",
            modelAvailable: true,
            regionSupported: true,
            nonPaidEligible: false,
            requiresPaidProject: true,
            quotaRemaining: null,
            quotaDailyLimit: null,
          },
        },
      ];

      for (const c of cases) {
        let submitCalled = false;
        const transport: MusicMemberTransport = {
          transportKind: "native_messaging_ipc",
          async probeEligibility() {
            return c.probe;
          },
          async submitMusic() {
            submitCalled = true;
            throw new Error("should not submit when ineligible");
          },
          async queryMusicOutcome() {
            return { status: "still_unknown", reason: "noop" };
          },
        };
        const res = await runMemberMusicCreation(
          {
            projectId: PROJ_BLOCKS,
            jobId: `job-${c.expectedCode}`,
            stepId: "step-1",
            requestKey: `rk-${c.expectedCode}`,
            operation: "generate",
            style: { genre: "Jazz", mood: "慵懒", description: `保留草稿验证-${c.expectedCode}` },
          },
          { store, hubDb, memberConnector: connector, transport },
        );
        assert.equal(submitCalled, false);
        assert.equal(res.ok, false);
        assert.equal(res.status, "blocked_eligibility");
        assert.equal(res.code, c.expectedCode);
        assert.equal(res.stayedInOriginalTask, true);
        assert.equal(res.draftRetained, true);
        assert.equal(res.draft.status, "retained_on_block");
        assert.equal(res.draft.style.description, `保留草稿验证-${c.expectedCode}`);
        assert.equal(res.blankPlaceholderUsed, false);
        assert.equal(res.channelSwitched, false);
        assert.equal(res.paidApiFallback, false);
        assert.equal(res.paidApiFallbackCount, 0);
        assert.equal(res.flowCreditsUsed, 0);
      }
    } finally {
      store.close();
      hubDb.close();
      await server.close().catch(() => {});
    }
  });

  it("enforces R06 outcome_unknown anti-resubmit and recovers via read-only reconcile without regenerating", async () => {
    const tmpDir = makeTempDir("aihub-r26-r06-");
    const outputDir = path.join(tmpDir, "reconcile-out");
    const store = new AiStudioStore(path.join(tmpDir, "aistudio.sqlite"));
    const hubDb = new HubDatabase(path.join(tmpDir, "hub.sqlite"));
    const pipePath = derivePerUserPipePath({
      scopeId: "r26-r06",
      testNamespace: `r26r${process.pid}`,
    });

    const server = new PerUserIpcServer({
      endpoint: pipePath,
      handler: async (req) => ({
        protocolVersion: CHROME_NM_PROTOCOL_VERSION,
        id: req.id,
        type: "session_observe_result",
        origin: `chrome-extension://${VALID_EXT_ID}/`,
        timestamp: "2026-12-30T03:10:00.000Z",
        payload: {
          tabId: "tab-mus-r06",
          pageUrl: "https://aistudio.google.com/lyria",
          remoteSessionRef: "sess-mus-r06",
          sessionActive: true,
          accountAlias: "member-r06",
          membershipConfirmed: true,
          billingState: "member_web_free_verified",
          billingEvidence: "member_quota_verified",
          activeModel: "lyria-realtime-exp",
        },
      }),
    });
    const client = new PerUserIpcClient({
      endpoint: pipePath,
      origin: `chrome-extension://${VALID_EXT_ID}/`,
    });
    await server.start();
    const connector = new AiStudioMemberConnector({
      store,
      executionMode: "isolated_protocol_harness",
      ipcClient: client,
      allowedExtensionIds: [VALID_EXT_ID],
    });

    let submitCount = 0;
    let queryCount = 0;
    const recoveredWav = encodeValidWav({ durationMs: 550, frequencyHz: 523, amplitude: 0.3 });

    const transport: MusicMemberTransport = {
      transportKind: "native_messaging_ipc",
      async probeEligibility() {
        return {
          modelId: "lyria-realtime-exp",
          regionCode: "US",
          modelAvailable: true,
          regionSupported: true,
          nonPaidEligible: true,
          requiresPaidProject: false,
          quotaRemaining: 3,
          quotaDailyLimit: 5,
        };
      },
      async submitMusic() {
        submitCount += 1;
        return {
          status: "outcome_unknown",
          remoteRef: "remote-mus-unknown-01",
          reason: "提交窗口断连，结果不明。",
        };
      },
      async queryMusicOutcome() {
        queryCount += 1;
        return {
          status: "recovered_completed",
          audioBytes: recoveredWav,
          remoteArtifactRef: "remote-mus-recovered-01",
          regionCode: "US",
        };
      },
    };

    try {
      await connector.verifyAndBindSession(PROJ_R06, { expectedAccountAlias: "member-r06" });

      const first = await runMemberMusicCreation(
        {
          projectId: PROJ_R06,
          jobId: "job-mus-r06",
          stepId: "step-1",
          requestKey: "rk-mus-r06",
          operation: "generate",
          style: { genre: "Synth", mood: "未来感", description: "失联防重投测试" },
          outputDir,
        },
        { store, hubDb, memberConnector: connector, transport },
      );
      assert.equal(first.ok, false);
      assert.equal(first.status, "outcome_unknown");
      assert.equal(first.submissionPhase, "outcome_unknown");
      assert.equal(first.draft.status, "reconciling");
      assert.equal(submitCount, 1);

      // Blind retry on same (jobId, stepId) MUST throw SUBMISSION_UNKNOWN!
      await assert.rejects(
        () =>
          runMemberMusicCreation(
            {
              projectId: PROJ_R06,
              jobId: "job-mus-r06",
              stepId: "step-1",
              requestKey: "rk-mus-r06-retry",
              operation: "generate",
              style: { genre: "Synth", mood: "未来感", description: "盲目重试应被拦截" },
              outputDir,
            },
            { store, hubDb, memberConnector: connector, transport },
          ),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      );
      assert.equal(submitCount, 1);

      // Read-only reconcile recovers saved real audio without regenerating!
      const rec = await reconcileMemberMusicRun(
        {
          projectId: PROJ_R06,
          jobId: "job-mus-r06",
          stepId: "step-1",
          outputDir,
        },
        { store, hubDb, memberConnector: connector, transport },
      );
      assert.equal(rec.ok, true);
      assert.equal(rec.reconcileOnlyZeroRegeneration, true);
      assert.equal(rec.status, "recovered_saved");
      assert.equal(rec.submissionPhase, "saved");
      assert.equal(queryCount, 1);
      assert.equal(submitCount, 1);
      assert.ok(rec.version);
      assert.equal(fs.existsSync(rec.version!.audioPath), true);
    } finally {
      store.close();
      hubDb.close();
      await server.close().catch(() => {});
    }
  });
});
