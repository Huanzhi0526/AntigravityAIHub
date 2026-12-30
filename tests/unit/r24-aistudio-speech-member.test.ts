import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AiStudioMemberConnector,
  AiStudioStore,
  CHROME_NM_PROTOCOL_VERSION,
  PerUserIpcClient,
  PerUserIpcServer,
  assertHonestHumanListeningEvaluation,
  buildOrderedSpeechScript,
  derivePerUserPipePath,
  createNamedPipeSpeechTransport,
  encodeAttachmentChunks,
  encodeValidWav,
  getSpeechMemberChannelStatus,
  inspectMemberAudioContainer,
  reconcileMemberSpeechRun,
  resolveMemberAudioFilePath,
  runControlledMemberSpeechSynthesis,
  type NativeMessageEnvelope,
  type SessionObservationResponse,
} from "../../src/adapters/aistudio/index.js";
import { HUB_ERROR_CODES, detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { SubmissionGuardLedger } from "../../src/worker/submission-guard.js";

function encodeMinimalValidMp3WithId3(payloadFrames = 8): Buffer {
  // ID3v2.3 header (10 bytes) + 0-byte tag body
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  // MPEG-1 Layer III, 128 kbps (0x90), 44100 Hz (0x00), stereo -> frame size 417 bytes
  const frameSize = 417;
  const frames: Buffer[] = [];
  for (let i = 0; i < payloadFrames; i += 1) {
    const f = Buffer.alloc(frameSize, 0x55);
    f[0] = 0xff;
    f[1] = 0xfb;
    f[2] = 0x90;
    f[3] = 0x00;
    frames.push(f);
  }
  return Buffer.concat([id3, ...frames]);
}

function encodeMinimalValidOgg(bodyBytes = 128): Buffer {
  const segmentCount = 1;
  const clampedBody = Math.max(1, Math.min(254, bodyBytes));
  const header = Buffer.alloc(27 + segmentCount);
  header.write("OggS", 0, 4, "ascii");
  header[4] = 0; // version
  header[5] = 0x02; // BOS
  header[26] = segmentCount;
  header[27] = clampedBody;
  const body = Buffer.alloc(clampedBody, 0x42);
  return Buffer.concat([header, body]);
}

function createIsolatedHarness(options?: {
  executionMode?: "production" | "isolated_protocol_harness";
  accountAlias?: string;
  modelId?: string;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r24-unit-"));
  const store = new AiStudioStore(tmpDir);
  const hubDb = new HubDatabase(path.join(tmpDir, "hub-r24.sqlite"));
  const submissionGuard = new SubmissionGuardLedger(hubDb);
  const outputDir = path.join(tmpDir, "speech-member-out");
  const projectId = "proj_000000000072";
  const accountAlias = options?.accountAlias ?? "MemberNarrator";
  const modelId = options?.modelId ?? "gemini-2.5-pro-preview-tts";

  const memberConnector = new AiStudioMemberConnector({
    store,
    executionMode: options?.executionMode ?? "isolated_protocol_harness",
  });

  return {
    tmpDir,
    store,
    hubDb,
    submissionGuard,
    outputDir,
    projectId,
    accountAlias,
    modelId,
    memberConnector,
    cleanup: () => {
      hubDb.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function setupVerifiedIpcMemberSession(
  fx: ReturnType<typeof createIsolatedHarness>,
  transportBehavior: (manifest: Record<string, unknown>) => Record<string, unknown>,
) {
  const endpoint = derivePerUserPipePath({
    testNamespace: `r24-${crypto.randomBytes(4).toString("hex")}`,
  });

  const manifestChunks = new Map<string, Map<number, Buffer>>();

  const server = new PerUserIpcServer({
    endpoint,
    handler: async (msg: NativeMessageEnvelope): Promise<NativeMessageEnvelope> => {
      if (msg.type === "session_observe" || msg.type === "session_recover") {
        const obs: SessionObservationResponse = {
          tabId: "tab-r24-001",
          pageUrl: "https://aistudio.google.com/generate-speech",
          remoteSessionRef: "sess-r24-verified",
          sessionActive: true,
          accountAlias: fx.accountAlias,
          membershipConfirmed: true,
          billingState: "member_web_free_verified",
          billingEvidence: "Pro member daily web quota badge observed",
          activeModel: fx.modelId,
        };
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: msg.id,
          type: msg.type === "session_observe" ? "session_observe_result" : "session_recover_result",
          timestamp: new Date().toISOString(),
          payload: obs as unknown as Record<string, unknown>,
        };
      }

      if (msg.type === "attachment_chunk") {
        const p = msg.payload as Record<string, unknown>;
        const transferId = String(p.transferId);
        const idx = Number(p.chunkIndex);
        const total = Number(p.totalChunks);
        const part = Buffer.from(String(p.dataBase64), "base64");
        if (!manifestChunks.has(transferId)) manifestChunks.set(transferId, new Map());
        manifestChunks.get(transferId)!.set(idx, part);
        if (manifestChunks.get(transferId)!.size < total) {
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "attachment_chunk_ack",
            timestamp: new Date().toISOString(),
            payload: { complete: false },
          };
        }
        const ordered: Buffer[] = [];
        for (let i = 0; i < total; i += 1) ordered.push(manifestChunks.get(transferId)!.get(i)!);
        manifestChunks.delete(transferId);
        const manifest = JSON.parse(Buffer.concat(ordered).toString("utf-8")) as Record<string, unknown>;
        const ackPayload = transportBehavior(manifest);
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: msg.id,
          type: "attachment_chunk_ack",
          timestamp: new Date().toISOString(),
          payload: ackPayload,
        };
      }

      return {
        protocolVersion: CHROME_NM_PROTOCOL_VERSION,
        id: msg.id,
        type: "error",
        timestamp: new Date().toISOString(),
        payload: { code: "UNSUPPORTED", message: "Unsupported IPC message" },
      };
    },
  });

  await server.start();
  const ipcClient = new PerUserIpcClient({ endpoint, timeoutMs: 5_000 });
  const connector = new AiStudioMemberConnector({
    store: fx.store,
    executionMode: "isolated_protocol_harness",
    ipcClient,
  });
  connector.prepareConnection(fx.projectId, { expectedAccountAlias: fx.accountAlias });
  const verifyRes = await connector.verifyAndBindSession(fx.projectId, {
    expectedAccountAlias: fx.accountAlias,
  });
  assert.equal(verifyRes.ok, true, `Expected IPC session verification success: ${verifyRes.reason}`);
  assert.equal(verifyRes.productionUnlocked, false, "R04 must keep productionUnlocked=false");

  const transport = createNamedPipeSpeechTransport(ipcClient);
  return {
    server,
    ipcClient,
    connector,
    transport,
    close: async () => server.close(),
  };
}

describe("R24 (#72) AI Studio single narrator & multi-speaker member channel", () => {
  it("blocks production execution under R04/R20 gate with zero fallback to loopback or paid API", async () => {
    const fx = createIsolatedHarness({ executionMode: "production" });
    try {
      const status = getSpeechMemberChannelStatus({
        projectId: fx.projectId,
        store: fx.store,
        memberConnector: fx.memberConnector,
      });
      assert.equal(status.memberGateState, "r04_blocked");
      assert.equal(status.productionUnlocked, false);
      assert.equal(status.r04Verdict, "blocked");
      assert.equal(status.paidApiFallbackCount, 0);
      assert.equal(status.loopbackBridgeFallbackCount, 0);
      assert.equal(status.humanListeningEvaluation.naturalness, "NOT_RUN");
      assert.equal(status.humanListeningEvaluation.speakerDistinction, "NOT_RUN");
      assert.equal(status.humanListeningEvaluation.humanAudited, false);

      const outcome = await runControlledMemberSpeechSynthesis(
        {
          projectId: fx.projectId,
          mode: "single_narrator",
          modelId: fx.modelId,
          scriptText: "欢迎收听本期节目。",
          roles: [{ roleName: "旁白", voiceId: "Kore", readingStyle: "沉稳自然" }],
        },
        {
          store: fx.store,
          memberConnector: fx.memberConnector,
          db: fx.hubDb,
          submissionGuard: fx.submissionGuard,
          outputDir: fx.outputDir,
        },
      );

      assert.equal(outcome.ok, false);
      assert.equal(outcome.run.status, "blocked_r04");
      assert.equal(outcome.run.platformOrigin, "aistudio_web");
      assert.equal(outcome.run.fileValidityStatus, "not_generated");
      assert.equal(outcome.run.humanListeningEvaluation.humanAudited, false);
      assert.equal(outcome.paidApiFallbackCount, 0);
      assert.equal(outcome.thirdPartyVendorCalls, 0);
      assert.equal(outcome.loopbackBridgeFallbackCount, 0);
      assert.equal(outcome.preservedInput.scriptText, "欢迎收听本期节目。");

      // Explicitly reject loopback_http_bridge and developer_api channels
      const bridgeAttempt = await runControlledMemberSpeechSynthesis(
        {
          projectId: fx.projectId,
          mode: "single_narrator",
          scriptText: "测试拒绝回环桥",
          executionChannel: "loopback_http_bridge",
        },
        {
          store: fx.store,
          memberConnector: fx.memberConnector,
          outputDir: fx.outputDir,
        },
      );
      assert.equal(bridgeAttempt.ok, false);
      assert.equal(bridgeAttempt.loopbackBridgeFallbackCount, 0);

      assert.equal(detectSensitivePatterns(JSON.stringify(outcome)).length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it("preserves exact line order & role-voice-style mapping for single_narrator and multi_speaker", () => {
    const singlePlan = buildOrderedSpeechScript({
      mode: "single",
      modelId: "gemini-2.5-flash-preview-tts",
      scriptText: "第一句旁白。\n第二句旁白。",
      roles: [{ roleName: "主讲", voiceId: "Charon", readingStyle: "纪录片低沉" }],
    });
    assert.equal(singlePlan.mode, "single_narrator");
    assert.equal(singlePlan.lineOrderPreserved, true);
    assert.equal(singlePlan.speakerMappingIntegrity, true);
    assert.equal(singlePlan.scriptLines.length, 2);
    assert.equal(singlePlan.scriptLines[0]!.lineIndex, 0);
    assert.equal(singlePlan.scriptLines[0]!.readingStyle, "纪录片低沉");
    assert.equal(singlePlan.scriptLines[1]!.lineIndex, 1);

    const multiPlan = buildOrderedSpeechScript({
      mode: "multi_speaker",
      modelId: "gemini-2.5-pro-preview-tts",
      scriptText:
        "旁白：故事开始。\n阿明：你准备好了吗？\n小红：当然，我们出发吧！\n旁白：两人推开门。",
      roles: [
        { roleName: "旁白", voiceId: "Kore", readingStyle: "温柔叙事" },
        { roleName: "阿明", voiceId: "Puck", readingStyle: "明快疑问" },
        { roleName: "小红", voiceId: "Aoede", readingStyle: "清亮坚定" },
      ],
    });
    assert.equal(multiPlan.mode, "multi_speaker");
    assert.equal(multiPlan.lineOrderPreserved, true);
    assert.equal(multiPlan.speakerMappingIntegrity, true);
    assert.equal(multiPlan.blockingReasons.length, 0);
    assert.deepEqual(
      multiPlan.scriptLines.map((l) => [l.lineIndex, l.roleName, l.voiceId, l.readingStyle]),
      [
        [0, "旁白", "Kore", "温柔叙事"],
        [1, "阿明", "Puck", "明快疑问"],
        [2, "小红", "Aoede", "清亮坚定"],
        [3, "旁白", "Kore", "温柔叙事"],
      ],
    );
  });

  it("synthesizes & verifies real WAV/MP3/OGG containers over isolated Named Pipe IPC with honest NOT_RUN human evaluation", async () => {
    const fx = createIsolatedHarness();
    const wavBytes = encodeValidWav({ durationMs: 360, sampleRate: 16_000, channels: 1 });
    const mp3Bytes = encodeMinimalValidMp3WithId3(10);
    const oggBytes = encodeMinimalValidOgg(160);

    // Confirm corrupt containers are rejected
    assert.equal(inspectMemberAudioContainer(Buffer.from("not-audio-at-all-123456")).valid, false);
    assert.equal(
      inspectMemberAudioContainer(Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0x20, 0, 0])).valid,
      false,
    );
    assert.equal(inspectMemberAudioContainer(Buffer.from("OggS\x00truncated")).valid, false);

    let callIndex = 0;
    const payloads = [wavBytes, mp3Bytes, oggBytes];
    const formats = ["wav", "mp3", "ogg"] as const;

    const ipc = await setupVerifiedIpcMemberSession(fx, (manifest) => {
      const idx = callIndex;
      callIndex += 1;
      const bytes = payloads[idx]!;
      const chunked = encodeAttachmentChunks({
        transferId: `sp_resp_${String(manifest.runId)}`,
        fileName: `${String(manifest.runId)}.${formats[idx]}`,
        mimeType: `audio/${formats[idx]}`,
        bytes,
        chunkSizeBytes: 4096,
      });
      return {
        status: "succeeded",
        accountAlias: fx.accountAlias,
        modelId: fx.modelId,
        remoteRef: `rem-r24-${idx}`,
        format: formats[idx],
        audioChunks: chunked.chunks,
      };
    });

    try {
      for (let i = 0; i < formats.length; i += 1) {
        const expectedSha = crypto.createHash("sha256").update(payloads[i]!).digest("hex");
        const outcome = await runControlledMemberSpeechSynthesis(
          {
            projectId: fx.projectId,
            jobId: `job_fmt_${formats[i]}`,
            stepId: `step_${formats[i]}`,
            mode: i === 0 ? "single_narrator" : "multi_speaker",
            modelId: fx.modelId,
            scriptText:
              i === 0
                ? "旁白测试片段。"
                : "旁白：大家好。\n小李：今天检验多种音频容器。",
            roles:
              i === 0
                ? [{ roleName: "旁白", voiceId: "Kore", readingStyle: "平稳" }]
                : [
                    { roleName: "旁白", voiceId: "Kore", readingStyle: "温和" },
                    { roleName: "小李", voiceId: "Puck", readingStyle: "活泼" },
                  ],
            preferredFormat: formats[i],
          },
          {
            store: fx.store,
            memberConnector: ipc.connector,
            db: fx.hubDb,
            submissionGuard: fx.submissionGuard,
            transport: ipc.transport,
            outputDir: fx.outputDir,
          },
        );

        assert.equal(outcome.ok, true, `Format ${formats[i]} should succeed`);
        assert.equal(outcome.run.platformOrigin, "aistudio_web");
        assert.equal(outcome.run.modelId, fx.modelId);
        assert.equal(outcome.run.format, formats[i]);
        assert.ok((outcome.run.durationMs ?? 0) > 0, `durationMs must be positive for ${formats[i]}`);
        assert.equal(outcome.run.sha256, expectedSha);
        assert.equal(outcome.run.fileValidityStatus, "valid");
        assert.equal(outcome.run.lineOrderPreserved, true);
        assert.equal(outcome.run.speakerMappingIntegrity, true);
        assert.equal(outcome.run.humanListeningEvaluation.naturalness, "NOT_RUN");
        assert.equal(outcome.run.humanListeningEvaluation.speakerDistinction, "NOT_RUN");
        assert.equal(outcome.run.humanListeningEvaluation.humanAudited, false);
        assert.equal(outcome.run.submissionPhase, "saved");
      }

      // Strictly reject fake human listening claims
      assert.throws(() =>
        assertHonestHumanListeningEvaluation({
          naturalness: "passed",
          speakerDistinction: "passed",
          humanAudited: true,
        }),
      );
      await assert.rejects(() =>
        runControlledMemberSpeechSynthesis(
          {
            projectId: fx.projectId,
            mode: "single_narrator",
            scriptText: "不允许伪造人工试听。",
            humanListeningEvaluation: { humanAudited: true, naturalness: "good" },
          },
          {
            store: fx.store,
            memberConnector: ipc.connector,
            outputDir: fx.outputDir,
          },
        ),
      );
    } finally {
      await ipc.close();
      fx.cleanup();
    }
  });

  it("never overwrites previous verified audio or script on failure, cancel, or account switch", async () => {
    const fx = createIsolatedHarness();
    const goodWav = encodeValidWav({ durationMs: 400 });
    const goodSha = crypto.createHash("sha256").update(goodWav).digest("hex");
    let nextMode: "ok" | "fail" | "cancel" | "account_switch" = "ok";

    const ipc = await setupVerifiedIpcMemberSession(fx, (manifest) => {
      if (nextMode === "fail") {
        return { status: "failed", errorCode: "GEN_FAIL", errorReason: "模拟合成失败" };
      }
      if (nextMode === "cancel") {
        return { status: "cancelled", errorCode: "CANCELLED", errorReason: "模拟用户取消" };
      }
      if (nextMode === "account_switch") {
        return {
          status: "account_switched",
          accountAlias: "OtherAccount",
          errorReason: "模拟远端切号",
        };
      }
      const chunked = encodeAttachmentChunks({
        transferId: `sp_resp_${String(manifest.runId)}`,
        fileName: `${String(manifest.runId)}.wav`,
        mimeType: "audio/wav",
        bytes: goodWav,
        chunkSizeBytes: 8192,
      });
      return {
        status: "succeeded",
        accountAlias: fx.accountAlias,
        modelId: fx.modelId,
        remoteRef: `rem-v-${String(manifest.version)}`,
        format: "wav",
        audioChunks: chunked.chunks,
      };
    });

    try {
      const originalScript = "旁白：第一版成功音频必须永久保留。\n小李：后续失败绝不能覆盖。";
      const jobId = "job_nondestructive";
      const v1 = await runControlledMemberSpeechSynthesis(
        {
          projectId: fx.projectId,
          jobId,
          stepId: "step_v1",
          mode: "multi_speaker",
          modelId: fx.modelId,
          scriptText: originalScript,
          roles: [
            { roleName: "旁白", voiceId: "Kore", readingStyle: "稳重" },
            { roleName: "小李", voiceId: "Puck", readingStyle: "清晰" },
          ],
        },
        {
          store: fx.store,
          memberConnector: ipc.connector,
          db: fx.hubDb,
          submissionGuard: fx.submissionGuard,
          transport: ipc.transport,
          outputDir: fx.outputDir,
        },
      );
      assert.equal(v1.ok, true);
      const v1Path = resolveMemberAudioFilePath(fx.outputDir, v1.run)!;
      assert.ok(fs.existsSync(v1Path));
      assert.equal(v1.run.sha256, goodSha);

      for (const scenario of [
        { mode: "fail" as const, stepId: "step_v2_fail", expectedStatus: "failed" },
        { mode: "cancel" as const, stepId: "step_v3_cancel", expectedStatus: "cancelled" },
        { mode: "account_switch" as const, stepId: "step_v4_switch", expectedStatus: "account_switched" },
      ]) {
        nextMode = scenario.mode;
        const res = await runControlledMemberSpeechSynthesis(
          {
            projectId: fx.projectId,
            jobId,
            stepId: scenario.stepId,
            previousRunId: v1.run.runId,
            mode: "multi_speaker",
            modelId: fx.modelId,
            scriptText: originalScript,
            roles: [
              { roleName: "旁白", voiceId: "Kore", readingStyle: "稳重" },
              { roleName: "小李", voiceId: "Puck", readingStyle: "清晰" },
            ],
          },
          {
            store: fx.store,
            memberConnector: ipc.connector,
            db: fx.hubDb,
            submissionGuard: fx.submissionGuard,
            transport: ipc.transport,
            outputDir: fx.outputDir,
          },
        );
        assert.equal(res.ok, false);
        assert.equal(res.run.status, scenario.expectedStatus);
        assert.equal(res.preservedPreviousAudio.preserved, true);
        assert.equal(res.preservedPreviousAudio.previousRunId, v1.run.runId);
        assert.equal(res.preservedPreviousAudio.previousAudioSha256, goodSha);
        assert.equal(res.preservedInput.scriptText, originalScript);
        assert.equal(res.preservedInput.roles.length, 2);

        // Verify disk file from v1 is untouched with identical SHA-256
        const actualDiskSha = crypto.createHash("sha256").update(fs.readFileSync(v1Path)).digest("hex");
        assert.equal(actualDiskSha, goodSha, `v1 audio must stay untouched after ${scenario.mode}`);
      }
    } finally {
      await ipc.close();
      fx.cleanup();
    }
  });

  it("enforces R06 outcome_unknown reconcile-only guard and never blindly resubmits", async () => {
    const fx = createIsolatedHarness();
    const ipc = await setupVerifiedIpcMemberSession(fx, () => ({ status: "outcome_unknown" }));
    const recoveredWav = encodeValidWav({ durationMs: 280 });
    const recoveredSha = crypto.createHash("sha256").update(recoveredWav).digest("hex");
    let synthCalls = 0;

    const customTransport = {
      transportKind: "native_messaging_ipc" as const,
      async synthesize() {
        synthCalls += 1;
        return {
          status: "outcome_unknown" as const,
          remoteRef: "rem-uncertain-001",
          errorReason: "模拟 IPC 响应超时，提交结果不明",
        };
      },
      async reconcile() {
        return {
          remoteStatus: "saved" as const,
          remoteRef: "rem-uncertain-001",
          audioBytes: recoveredWav,
          format: "wav" as const,
        };
      },
    };

    try {
      const first = await runControlledMemberSpeechSynthesis(
        {
          projectId: fx.projectId,
          jobId: "job_unknown_guard",
          stepId: "step_unknown_1",
          requestKey: "rk_unknown_001",
          mode: "single_narrator",
          modelId: fx.modelId,
          scriptText: "模拟失联后只查原任务不重投。",
        },
        {
          store: fx.store,
          memberConnector: ipc.connector,
          db: fx.hubDb,
          submissionGuard: fx.submissionGuard,
          transport: customTransport,
          outputDir: fx.outputDir,
        },
      );
      assert.equal(first.ok, false);
      assert.equal(first.reconcileRequired, true);
      assert.equal(first.run.submissionPhase, "outcome_unknown");
      assert.equal(synthCalls, 1);

      // Retry with a different requestKey on same (jobId, stepId) MUST be blocked by R06 SUBMISSION_UNKNOWN
      const retryBlocked = await runControlledMemberSpeechSynthesis(
        {
          projectId: fx.projectId,
          jobId: "job_unknown_guard",
          stepId: "step_unknown_1",
          requestKey: "rk_unknown_002_retry",
          mode: "single_narrator",
          modelId: fx.modelId,
          scriptText: "模拟失联后只查原任务不重投。",
        },
        {
          store: fx.store,
          memberConnector: ipc.connector,
          db: fx.hubDb,
          submissionGuard: fx.submissionGuard,
          transport: customTransport,
          outputDir: fx.outputDir,
        },
      );
      assert.equal(retryBlocked.ok, false);
      assert.equal(retryBlocked.reconcileRequired, true);
      assert.equal(retryBlocked.error?.code, HUB_ERROR_CODES.SUBMISSION_UNKNOWN);
      assert.equal(synthCalls, 1, "Must NEVER re-dispatch synthesize while outcome_unknown");

      // Reconcile recovers original artifact without re-synthesizing
      const rec = await reconcileMemberSpeechRun(
        { projectId: fx.projectId, runId: first.run.runId },
        {
          store: fx.store,
          memberConnector: ipc.connector,
          db: fx.hubDb,
          submissionGuard: fx.submissionGuard,
          transport: customTransport,
          outputDir: fx.outputDir,
        },
      );
      assert.equal(rec.ok, true);
      assert.equal(rec.reconcileOnlyZeroRegeneration, true);
      assert.equal(rec.submissionPhase, "saved");
      assert.equal(rec.run?.fileValidityStatus, "valid");
      assert.equal(rec.run?.sha256, recoveredSha);
      assert.equal(rec.run?.humanListeningEvaluation.humanAudited, false);
      assert.equal(synthCalls, 1, "Reconcile must NEVER trigger regeneration");
    } finally {
      await ipc.close();
      fx.cleanup();
    }
  });
});
