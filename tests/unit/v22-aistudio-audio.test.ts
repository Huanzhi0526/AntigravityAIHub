import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AISTUDIO_AUDIO_DESTINATION_URL,
  AiStudioStore,
  AudioTranscriberEngine,
  ensureAiStudioAudioSchema,
  inspectAudioInput,
  parseAudioContainerHeader,
  parseTimestampToMs,
  validateTranscriptSegments,
} from "../../src/adapters/aistudio/index.js";
import { HUB_ERROR_CODES } from "../../src/shared/index.js";

function buildValidWavBuffer(durationSeconds = 10, sampleRate = 8000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = Math.round(byteRate * durationSeconds);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function buildValidFlacHeader(durationSeconds = 12, sampleRate = 16000): Buffer {
  const buf = Buffer.alloc(42);
  buf.write("fLaC", 0, "ascii");
  buf[4] = 0x80; // last metadata block, type 0 (STREAMINFO)
  buf[5] = 0;
  buf[6] = 0;
  buf[7] = 34; // STREAMINFO length = 34
  const totalSamples = Math.round(durationSeconds * sampleRate);
  // STREAMINFO starts at offset 8; sampleRate (20b), ch-1 (3b), bps-1 (5b), totalSamples (36b) at +10..+17
  buf[18] = (sampleRate >> 12) & 0xff;
  buf[19] = (sampleRate >> 4) & 0xff;
  buf[20] = ((sampleRate & 0x0f) << 4) | 0x01; // 1 channel (0), 16 bps (15 -> high bit 0 + low 4 bits)
  buf[21] = 0xf0 | Math.floor(totalSamples / 2 ** 32);
  buf.writeUInt32BE(totalSamples >>> 0, 22);
  return buf;
}

describe("V22 (#42) AI Studio Audio Transcriber Unit Tests", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses real container headers for WAV, FLAC, MP3, M4A, and OGG and rejects forged headers", () => {
    const wav = parseAudioContainerHeader(buildValidWavBuffer(6, 8000), "wav");
    assert.ok(wav);
    assert.equal(wav.format, "wav");
    assert.equal(wav.durationMs, 6000);
    assert.equal(wav.durationSource, "container_header");

    const flac = parseAudioContainerHeader(buildValidFlacHeader(12, 16000), "flac");
    assert.ok(flac);
    assert.equal(flac.format, "flac");
    assert.equal(flac.durationMs, 12000);
    assert.equal(flac.durationSource, "container_header");

    const mp3 = parseAudioContainerHeader(Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00"), "mp3");
    assert.ok(mp3);
    assert.equal(mp3.format, "mp3");
    assert.equal(mp3.durationMs, null);
    assert.equal(mp3.durationSource, "unknown");

    const m4a = parseAudioContainerHeader(Buffer.from("\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00"), "m4a");
    assert.ok(m4a);
    assert.equal(m4a.format, "m4a");
    assert.equal(m4a.durationMs, null);

    const ogg = parseAudioContainerHeader(Buffer.from("OggS\x00\x02\x00\x00"), "ogg");
    assert.ok(ogg);
    assert.equal(ogg.format, "ogg");
    assert.equal(ogg.durationMs, null);

    // Forged .wav containing plain text -> strictly null
    assert.equal(parseAudioContainerHeader(Buffer.from("not a real wav file"), "wav"), null);
  });

  it("blocks unauthorized directories, path traversal, sensitive files, symlinks, forged audio, oversized duration, and invalid destinations with zero uploads", () => {
    const authDir = makeTempDir("v22-auth-");
    const outsideDir = makeTempDir("v22-outside-");
    const validWav = path.join(authDir, "meeting.wav");
    fs.writeFileSync(validWav, buildValidWavBuffer(8));

    const okInsp = inspectAudioInput({
      audioPath: validWav,
      authorizedDirs: [authDir],
      accountAlias: "acct-alpha",
      destinationOrigin: AISTUDIO_AUDIO_DESTINATION_URL,
    });
    assert.equal(okInsp.ok, true);
    assert.equal(okInsp.authorized, true);
    assert.equal(okInsp.durationMs, 8000);
    assert.equal(okInsp.externalUploadCount, 0);
    assert.equal(okInsp.paidApiFallbackCount, 0);

    // Outside authorized directory
    const outsideWav = path.join(outsideDir, "secret-outside.wav");
    fs.writeFileSync(outsideWav, buildValidWavBuffer(4));
    const blockedOutside = inspectAudioInput({
      audioPath: outsideWav,
      authorizedDirs: [authDir],
    });
    assert.equal(blockedOutside.ok, false);
    assert.equal(blockedOutside.errorCode, HUB_ERROR_CODES.PATH_FORBIDDEN);
    assert.equal(blockedOutside.externalUploadCount, 0);

    // Missing authorized dir completely
    const blockedNoRoot = inspectAudioInput({
      audioPath: validWav,
    });
    assert.equal(blockedNoRoot.ok, false);
    assert.equal(blockedNoRoot.errorCode, HUB_ERROR_CODES.PATH_FORBIDDEN);
    assert.equal(blockedNoRoot.externalUploadCount, 0);

    // Traversal
    const blockedTraversal = inspectAudioInput({
      audioPath: path.join(authDir, "..", path.basename(outsideDir), "secret-outside.wav"),
      authorizedDirs: [authDir],
    });
    assert.equal(blockedTraversal.ok, false);
    assert.equal(blockedTraversal.errorCode, HUB_ERROR_CODES.PATH_FORBIDDEN);

    // Sensitive filename
    const envFile = path.join(authDir, "client_secret.wav");
    fs.writeFileSync(envFile, buildValidWavBuffer(2));
    const blockedSensitive = inspectAudioInput({
      audioPath: envFile,
      authorizedDirs: [authDir],
    });
    assert.equal(blockedSensitive.ok, false);
    assert.equal(blockedSensitive.errorCode, HUB_ERROR_CODES.PATH_FORBIDDEN);

    // Forged magic bytes
    const fakeWav = path.join(authDir, "fake.wav");
    fs.writeFileSync(fakeWav, Buffer.from("plain text pretending to be wav"));
    const blockedFake = inspectAudioInput({
      audioPath: fakeWav,
      authorizedDirs: [authDir],
    });
    assert.equal(blockedFake.ok, false);
    assert.equal(blockedFake.errorCode, HUB_ERROR_CODES.INVALID_INPUT);

    // Unsupported extension
    const exeFile = path.join(authDir, "clip.exe");
    fs.writeFileSync(exeFile, Buffer.from("MZ"));
    const blockedExt = inspectAudioInput({
      audioPath: exeFile,
      authorizedDirs: [authDir],
    });
    assert.equal(blockedExt.ok, false);
    assert.equal(blockedExt.externalUploadCount, 0);

    // Duration exceeds max limit
    const blockedDuration = inspectAudioInput({
      audioPath: validWav,
      authorizedDirs: [authDir],
      maxDurationMs: 5000,
    });
    assert.equal(blockedDuration.ok, false);
    assert.equal(blockedDuration.externalUploadCount, 0);

    // Non-official / parameterized outbound destination
    const blockedDest = inspectAudioInput({
      audioPath: validWav,
      authorizedDirs: [authDir],
      destinationOrigin: "https://evil.example.com/audio?key=leak",
    });
    assert.equal(blockedDest.ok, false);
    assert.equal(blockedDest.externalUploadCount, 0);

    // Symlink check (best-effort on Windows depending on privileges)
    const linkPath = path.join(authDir, "link.wav");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideWav, linkPath, "file");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const blockedLink = inspectAudioInput({
        audioPath: linkPath,
        authorizedDirs: [authDir],
      });
      assert.equal(blockedLink.ok, false);
      assert.equal(blockedLink.errorCode, HUB_ERROR_CODES.PATH_FORBIDDEN);
      assert.equal(blockedLink.externalUploadCount, 0);
    }
  });

  it("enforces strict timestamp bounds: verified stays in [0, durationMs], invalid/missing/out-of-range/unknown-duration become unknown (NEVER fabricated)", () => {
    assert.equal(parseTimestampToMs("00:05"), 5000);
    assert.equal(parseTimestampToMs("01:02:03.250"), 3723250);
    assert.equal(parseTimestampToMs("2.5s"), 2500);
    assert.equal(parseTimestampToMs(-100), null);
    assert.equal(parseTimestampToMs("00:99"), null);
    assert.equal(parseTimestampToMs("未知"), null);

    const validated = validateTranscriptSegments(
      [
        { label: "开场", startMs: 0, endMs: 3000, text: "合法片段" },
        { label: "字符串时间", timestampText: "00:04 - 00:07", text: "字符串范围合法" },
        { label: "越界", startMs: 5000, endMs: 12000, text: "超过 10 秒总时长" },
        { label: "倒置", startMs: 6000, endMs: 2000, text: "结束早于开始" },
        { label: "负数", startMs: -100, endMs: 1000, text: "负时间" },
        { label: "缺失", text: "无时间信息" },
        { label: "无法解析", timestampText: "大概中间", text: "模糊文本" },
      ],
      10000,
    );

    assert.equal(validated.verifiedCount, 2);
    assert.equal(validated.unknownCount, 5);
    assert.equal(validated.allTimestampsInBounds, false);

    assert.equal(validated.segments[0]!.timestampStatus, "verified");
    assert.deepEqual(validated.segments[0]!.reviewRangeMs, { startMs: 0, endMs: 3000, durationMs: 3000 });
    assert.equal(validated.segments[1]!.timestampStatus, "verified");
    assert.equal(validated.segments[1]!.startMs, 4000);
    assert.equal(validated.segments[1]!.endMs, 7000);

    for (const i of [2, 3, 4, 5, 6]) {
      assert.equal(validated.segments[i]!.timestampStatus, "unknown");
      assert.equal(validated.segments[i]!.timestampDisplay, "未知");
      assert.equal(validated.segments[i]!.startMs, null);
      assert.equal(validated.segments[i]!.endMs, null);
      assert.equal(validated.segments[i]!.reviewRangeMs, null);
    }

    // Unknown container duration (e.g. MP3) -> every segment MUST be marked unknown!
    const unknownDurRes = validateTranscriptSegments(
      [{ startMs: 0, endMs: 2000, text: "无法核验时长上限" }],
      null,
    );
    assert.equal(unknownDurRes.verifiedCount, 0);
    assert.equal(unknownDurRes.unknownCount, 1);
    assert.equal(unknownDurRes.segments[0]!.timestampStatus, "unknown");
    assert.equal(unknownDurRes.segments[0]!.startMs, null);
  });

  it("handles controlled transcribe, error preservation, web handoff import, duplicate receipt idempotency, atomic save, and clip review with honest origin", async () => {
    const authDir = makeTempDir("v22-engine-");
    const outDir = makeTempDir("v22-out-");
    const wavPath = path.join(authDir, "interview.wav");
    fs.writeFileSync(wavPath, buildValidWavBuffer(10));

    const store = new AiStudioStore(":memory:");
    ensureAiStudioAudioSchema(store.getDatabase());
    ensureAiStudioAudioSchema(store.getDatabase()); // idempotent!

    let driverCalls = 0;
    const engine = new AudioTranscriberEngine(store, {
      clock: () => new Date("2026-12-29T09:00:00.000Z"),
    });

    // 1. Without driver -> honest local_draft / waiting_handoff
    const draftRes = await engine.transcribeControlled({
      projectId: "proj_a1b2c3d4e5f6",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "acct-demo",
      requestKey: "req_draft_1",
    });
    assert.equal(draftRes.driverInvoked, false);
    assert.equal(draftRes.record.executionOrigin, "local_draft");
    assert.equal(draftRes.record.status, "waiting_handoff");
    assert.equal(draftRes.externalUploadCount, 0);

    // 2. Unauthorized input never invokes controlled driver
    engine.setControlledDriver(() => {
      driverCalls += 1;
      return {
        transcriptText: "should not run",
        summaryText: "should not run",
        segments: [],
      };
    });
    await assert.rejects(() =>
      engine.transcribeControlled({
        projectId: "proj_a1b2c3d4e5f6",
        audioPath: path.join(authDir, "missing.wav"),
        authorizedDirs: [authDir],
      }),
    );
    assert.equal(driverCalls, 0);

    // 3. Controlled failure preserves failed record without fabricating transcript
    engine.setControlledDriver(() => {
      driverCalls += 1;
      throw new Error("模拟驱动超时");
    });
    const failedRes = await engine.transcribeControlled({
      projectId: "proj_a1b2c3d4e5f6",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "acct-demo",
      requestKey: "req_fail_1",
    });
    assert.equal(failedRes.record.status, "failed");
    assert.equal(failedRes.record.executionOrigin, "controlled_transcribe");
    assert.equal(failedRes.record.transcriptText, "");
    assert.match(failedRes.record.errorMessage ?? "", /模拟驱动超时/);

    // 4. Controlled success + out-of-range segment coerced to unknown + duplicate requestKey idempotency
    engine.setControlledDriver(() => {
      driverCalls += 1;
      return {
        transcriptText: "欢迎来到项目复盘会议。我们先核对第一阶段成果。",
        summaryText: "复盘第一阶段进展。",
        segments: [
          { label: "开场", startMs: 1000, endMs: 4000, text: "欢迎来到项目复盘会议" },
          { label: "越界", startMs: 8000, endMs: 15000, text: "超出十秒的异常时间点" },
        ],
        receiptHash: "rcpt_ctrl_001",
      };
    });
    const ok1 = await engine.transcribeControlled({
      projectId: "proj_a1b2c3d4e5f6",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "acct-demo",
      requestKey: "req_ok_1",
    });
    const ok2 = await engine.transcribeControlled({
      projectId: "proj_a1b2c3d4e5f6",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "acct-demo",
      requestKey: "req_ok_1",
    });
    assert.equal(ok1.idempotent, false);
    assert.equal(ok2.idempotent, true);
    assert.equal(ok1.record.transcriptId, ok2.record.transcriptId);
    assert.equal(ok1.record.executionOrigin, "controlled_transcribe");
    assert.equal(ok1.record.verifiedTimestampCount, 1);
    assert.equal(ok1.record.unknownTimestampCount, 1);

    // 5. Clip review for verified vs unknown anchor
    const clipOk = engine.getReviewClip("proj_a1b2c3d4e5f6", ok1.record.transcriptId, 0);
    assert.equal(clipOk.available, true);
    assert.deepEqual(clipOk.reviewRangeMs, { startMs: 1000, endMs: 4000, durationMs: 3000 });
    const clipUnknown = engine.getReviewClip("proj_a1b2c3d4e5f6", ok1.record.transcriptId, 1);
    assert.equal(clipUnknown.available, false);
    assert.equal(clipUnknown.timestampStatus, "unknown");
    assert.equal(clipUnknown.reviewRangeMs, null);

    // 6. Web handoff import keeps honest origin & deduplicates duplicate receiptHash
    const imp1 = engine.importWebHandoffTranscript({
      projectId: "proj_a1b2c3d4e5f6",
      transcriptId: draftRes.record.transcriptId,
      transcriptText: "网页人工导入转写文本。",
      summaryText: "网页摘要",
      segments: [{ startMs: 0, endMs: 2500, text: "网页导入首句" }],
      receiptHash: "rcpt_web_001",
    });
    const imp2 = engine.importWebHandoffTranscript({
      projectId: "proj_a1b2c3d4e5f6",
      transcriptText: "网页人工导入转写文本。",
      summaryText: "网页摘要",
      segments: [{ startMs: 0, endMs: 2500, text: "网页导入首句" }],
      receiptHash: "rcpt_web_001",
    });
    assert.equal(imp1.idempotent, false);
    assert.equal(imp2.idempotent, true);
    assert.equal(imp1.record.executionOrigin, "web_handoff_import");
    assert.equal(imp2.record.transcriptId, imp1.record.transcriptId);
    assert.equal(engine.listTranscripts("proj_a1b2c3d4e5f6").length, 3); // draft(imported), failed, controlled ok

    // 7. Atomic save (.md and .json) with SHA-256 verification and zero raw path leak
    const savedMd = engine.saveTranscript({
      projectId: "proj_a1b2c3d4e5f6",
      transcriptId: ok1.record.transcriptId,
      outputDir: outDir,
      format: "md",
    });
    const mdBytes = fs.readFileSync(path.join(outDir, savedMd.saved.fileName));
    assert.equal(crypto.createHash("sha256").update(mdBytes).digest("hex"), savedMd.saved.sha256);
    const mdText = mdBytes.toString("utf8");
    assert.ok(mdText.includes("受控转写（离线/驱动）"));
    assert.ok(mdText.includes("00:01 – 00:04"));
    assert.ok(mdText.includes("[未知]"));
    assert.ok(!mdText.includes(authDir));

    const savedJson = engine.saveTranscript({
      projectId: "proj_a1b2c3d4e5f6",
      transcriptId: ok1.record.transcriptId,
      outputDir: outDir,
      format: "json",
    });
    const jsonBytes = fs.readFileSync(path.join(outDir, savedJson.saved.fileName));
    assert.equal(crypto.createHash("sha256").update(jsonBytes).digest("hex"), savedJson.saved.sha256);

    store.close();
  });
});
