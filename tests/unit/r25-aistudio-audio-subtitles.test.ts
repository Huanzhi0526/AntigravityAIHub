import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AISTUDIO_AUDIO_DESTINATION_URL,
  AiStudioMemberConnector,
  AiStudioStore,
  AudioTranscriberEngine,
  buildAudioUploadDisclosure,
  buildMinutesMarkdownContent,
  buildSrtSubtitleContent,
  buildVttSubtitleContent,
  ensureAudioMemberChannelSchema,
  evaluateAiStudioFeasibility,
  executeAiStudioAudioAction,
  exportAudioArtifactAtomically,
  formatSrtTimestamp,
  formatVttTimestamp,
  resolveAudioSeekPosition,
  runMemberAudioTranscription,
  validateMinutesAndActionItems,
  AiStudioAdapter,
} from "../../src/adapters/aistudio/index.js";
import {
  CHROME_NM_PROTOCOL_VERSION,
  PerUserIpcClient,
  PerUserIpcServer,
  derivePerUserPipePath,
} from "../../src/adapters/aistudio/native-messaging-protocol.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";

function buildValidWavBuffer(durationSeconds = 12, sampleRate = 8000): Buffer {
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
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function makeFakeAdoptableFeasibility() {
  const base = evaluateAiStudioFeasibility();
  return {
    ...base,
    overallVerdict: "adoptable" as const,
    liveMemberExecutionUnlocked: true,
    r20ProductionGateStatus: "unlocked" as const,
    qualifyingEvidenceSource: "live_member_session_verified" as const,
    complianceAssessment: {
      ...base.complianceAssessment,
      tosAllowsMemberAutomation: true,
      storeDistributionReady: true,
      fixedExtensionIdVerified: true,
      userExplicitInstallConfirmed: true,
    },
    minimalChecks: base.minimalChecks.map((c) => ({
      ...c,
      liveStatus: "passed" as const,
    })),
  };
}

async function setupVerifiedIsolatedMemberConnector(store: AiStudioStore, projectId: string) {
  const endpoint = derivePerUserPipePath({
    testNamespace: `r25-${crypto.randomBytes(4).toString("hex")}`,
    userSeed: crypto.randomBytes(8).toString("hex"),
  });
  const server = new PerUserIpcServer({
    endpoint,
    handler: async (msg) => {
      if (msg.type === "session_observe") {
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: msg.id,
          type: "session_observe_result",
          timestamp: new Date().toISOString(),
          payload: {
            tabId: "tab-r25-01",
            pageUrl: "https://aistudio.google.com/audio",
            remoteSessionRef: "sess-r25-verified-001",
            sessionActive: true,
            accountAlias: "member-audio-demo",
            membershipConfirmed: true,
            billingState: "member_web_free_verified",
            billingEvidence: "网页会员日额度已正面核验",
            activeModel: "gemini-2.5-pro",
          },
        };
      }
      return {
        protocolVersion: CHROME_NM_PROTOCOL_VERSION,
        id: msg.id,
        type: "pong",
        timestamp: new Date().toISOString(),
        payload: { ok: true },
      };
    },
  });
  await server.start();
  const client = new PerUserIpcClient({ endpoint });
  const connector = new AiStudioMemberConnector({
    store,
    executionMode: "isolated_protocol_harness",
    ipcClient: client,
    feasibilityProvider: () => evaluateAiStudioFeasibility(), // R04 仍保持 blocked，仅隔离协议通道验证！
  });
  connector.prepareConnection(projectId, { expectedAccountAlias: "member-audio-demo" });
  const bound = await connector.verifyAndBindSession(projectId, {
    expectedAccountAlias: "member-audio-demo",
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.state, "verified_bound");
  assert.equal(bound.productionUnlocked, false);
  return { connector, server, client };
}

describe("R25 (#73) AI Studio 录音转写、纪要、字幕与原音定位单元测试", () => {
  const tempDirs: string[] = [];
  const servers: PerUserIpcServer[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("生产默认严格受 R04/R20 门禁阻塞，且拒绝回环桥/开发者 API（uploadCalls = 0）", async () => {
    const authDir = makeTempDir("r25-prod-auth-");
    const wavPath = path.join(authDir, "meeting.wav");
    fs.writeFileSync(wavPath, buildValidWavBuffer(10));

    const store = new AiStudioStore(":memory:");
    ensureAudioMemberChannelSchema(store.getDatabase());
    const prodConnector = new AiStudioMemberConnector({
      store,
      executionMode: "production",
    });

    let ipcCalls = 0;
    const res = await runMemberAudioTranscription({
      store,
      memberConnector: prodConnector,
      projectId: "proj_111111111111",
      requestKey: "req_r25_prod_block",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "member-audio-demo",
      userConsentGranted: true,
      ipcHandler: () => {
        ipcCalls += 1;
        return { kind: "completed", transcriptText: "不应执行" };
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.status, "r04_blocked");
    assert.equal(res.productionUnlocked, false);
    assert.equal(res.uploadCalls, 0);
    assert.equal(res.paidApiFallbackCount, 0);
    assert.equal(res.executionChannel, "none");
    assert.equal(ipcCalls, 0);
    assert.equal(res.disclosure.uploadAllowed, false);
    assert.equal(res.disclosure.memberGateState, "r04_blocked");
    assert.equal(detectSensitivePatterns(JSON.stringify(res)).length, 0);

    // 显式尝试传入禁止渠道（developer_api / loopback_http_bridge）亦硬拦截
    const apiBlocked = buildAudioUploadDisclosure({
      projectId: "proj_111111111111",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      userConsentGranted: true,
      memberConnector: prodConnector,
      executionChannel: "developer_api",
    });
    assert.equal(apiBlocked.uploadAllowed, false);
    assert.equal(apiBlocked.uploadCalls, 0);
    assert.equal(apiBlocked.paidApiFallbackCount, 0);
  });

  it("上传前披露单文件范围/SHA-256/账号/计费；拒绝授权、路径越界、伪造音频或计费异常时 uploadCalls = 0", async () => {
    const authDir = makeTempDir("r25-disc-auth-");
    const outsideDir = makeTempDir("r25-disc-outside-");
    const wavPath = path.join(authDir, "weekly.wav");
    const outsideWav = path.join(outsideDir, "outside.wav");
    const forgedWav = path.join(authDir, "forged.wav");
    const wavBytes = buildValidWavBuffer(12);
    fs.writeFileSync(wavPath, wavBytes);
    fs.writeFileSync(outsideWav, buildValidWavBuffer(4));
    fs.writeFileSync(forgedWav, Buffer.from("plain text not audio"));

    const expectedSha = crypto.createHash("sha256").update(wavBytes).digest("hex");
    const store = new AiStudioStore(":memory:");
    const projectId = "proj_222222222222";
    const { connector, server } = await setupVerifiedIsolatedMemberConnector(store, projectId);
    servers.push(server);

    // 1. 正常授予单文件授权 -> 允许且准确披露唯一文件范围与 SHA-256
    const okDisc = buildAudioUploadDisclosure({
      projectId,
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "member-audio-demo",
      userConsentGranted: true,
      memberConnector: connector,
    });
    assert.equal(okDisc.uploadAllowed, true);
    assert.equal(okDisc.uploadCalls, 0);
    assert.equal(okDisc.durationMs, 12000);
    assert.equal(okDisc.audioSha256, expectedSha);
    assert.ok(okDisc.uploadScopeSummary.includes("weekly.wav"));
    assert.ok(okDisc.uploadScopeSummary.includes("绝不上传同目录其他文件"));
    assert.equal(okDisc.billingState, "member_web_free_verified");
    assert.equal(okDisc.destinationOrigin, AISTUDIO_AUDIO_DESTINATION_URL);

    // 2. 用户拒绝授权 -> uploadAllowed = false, uploadCalls = 0，绝不调用 IPC
    let ipcCalls = 0;
    const refusedRun = await runMemberAudioTranscription({
      store,
      memberConnector: connector,
      projectId,
      requestKey: "req_r25_refused",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "member-audio-demo",
      userConsentGranted: false,
      ipcHandler: () => {
        ipcCalls += 1;
        return { kind: "completed", transcriptText: "不应上传" };
      },
    });
    assert.equal(refusedRun.ok, false);
    assert.equal(refusedRun.status, "upload_blocked");
    assert.equal(refusedRun.uploadCalls, 0);
    assert.equal(refusedRun.disclosure.consentState, "refused");
    assert.equal(ipcCalls, 0);

    // 3. 路径越界 & 伪造音频 -> 均阻止且 uploadCalls = 0
    const outDisc = buildAudioUploadDisclosure({
      projectId,
      audioPath: outsideWav,
      authorizedDirs: [authDir],
      userConsentGranted: true,
      memberConnector: connector,
    });
    assert.equal(outDisc.uploadAllowed, false);
    assert.equal(outDisc.uploadCalls, 0);

    const forgedDisc = buildAudioUploadDisclosure({
      projectId,
      audioPath: forgedWav,
      authorizedDirs: [authDir],
      userConsentGranted: true,
      memberConnector: connector,
    });
    assert.equal(forgedDisc.uploadAllowed, false);
    assert.equal(forgedDisc.uploadCalls, 0);

    // 4. 计费异常（检测到付费项目 / API Key）-> 严格拦截且 uploadCalls = 0
    store.upsertMemberConnectionRecord({
      projectId: "proj_333333333333",
      connectorKind: "native_messaging_ipc",
      executionMode: "isolated_protocol_harness",
      state: "paused_paid_project",
      boundTabId: "tab-paid",
      remoteSessionRef: "sess-paid",
      accountAlias: "member-audio-demo",
      expectedAccountAlias: "member-audio-demo",
      membershipConfirmed: false,
      billingConfirmed: "paid_project_detected",
      activeModel: "gemini-2.5-pro",
      verifiedPageUrl: null,
      lastVerifiedAt: null,
      pauseReason: "检测到付费项目",
      pauseCode: "PAID_PROJECT_OR_KEY_DETECTED",
      updatedAt: new Date().toISOString(),
    });
    const paidDisc = buildAudioUploadDisclosure({
      projectId: "proj_333333333333",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      userConsentGranted: true,
      memberConnector: connector,
    });
    assert.equal(paidDisc.uploadAllowed, false);
    assert.equal(paidDisc.billingState, "paid_project_detected");
    assert.equal(paidDisc.uploadCalls, 0);
  });

  it("隔离 Native Messaging IPC 完整流程：转写正文、结构化纪要、严格 [0, durationMs] 时间校验、不可辨识标注、原音定位与 SRT/VTT/纪要原子导出", async () => {
    const authDir = makeTempDir("r25-ipc-auth-");
    const outDir = makeTempDir("r25-ipc-out-");
    const wavPath = path.join(authDir, "sprint-sync.wav");
    fs.writeFileSync(wavPath, buildValidWavBuffer(12));

    const store = new AiStudioStore(":memory:");
    const projectId = "proj_444444444444";
    const { connector, server } = await setupVerifiedIsolatedMemberConnector(store, projectId);
    servers.push(server);

    const runRes = await runMemberAudioTranscription({
      store,
      memberConnector: connector,
      projectId,
      requestKey: "req_r25_ipc_ok_1",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "member-audio-demo",
      userConsentGranted: true,
      clock: () => new Date("2026-12-30T03:00:00.000Z"),
      ipcHandler: () => ({
        kind: "completed",
        transcriptText: "本周完成接口联调。[不可辨识] 下周启动验收测试。",
        summaryText: "联调完成，下周进入验收。",
        minutes: {
          summary: "联调已完成，明确两项待办。",
          keyPoints: ["完成核心模块接口联调", "需复核录音模糊片段"],
          actionItems: [
            { text: "整理验收用例", owner: "成员甲", startMs: 1500, endMs: 4200 },
            { text: "补核越界待办", owner: "成员乙", startMs: 11000, endMs: 25000 },
            { text: "[不可辨识] 模糊确认项", owner: "成员丙" },
          ],
        },
        segments: [
          { label: "主持", startMs: 500, endMs: 3250, text: "本周完成接口联调。" },
          { label: "参会者", startMs: 4000, endMs: 7500, text: "这一段声音有杂音。", unintelligible: true },
          { label: "越界", startMs: 9000, endMs: 18000, text: "超出12秒总时长应标为未知。" },
          { label: "缺失", text: "无时间点的备注信息。" },
          { label: "标记", startMs: 8000, endMs: 10000, text: "[不可辨识] 确认部署窗口。" },
        ],
      }),
    });

    assert.equal(runRes.ok, true);
    assert.equal(runRes.status, "completed");
    assert.equal(runRes.executionChannel, "member_native_messaging_ipc");
    assert.equal(runRes.productionUnlocked, false);
    assert.equal(runRes.uploadCalls, 1);
    assert.equal(runRes.paidApiFallbackCount, 0);
    assert.ok(runRes.transcript);
    assert.ok(runRes.minutes);

    // 严格时间点验证：3 个合法（0,1,4），2 个未知（2 越界、3 缺失）
    assert.equal(runRes.transcript.verifiedTimestampCount, 3);
    assert.equal(runRes.transcript.unknownTimestampCount, 2);
    assert.equal(runRes.transcript.segments[2]!.timestampStatus, "unknown");
    assert.equal(runRes.transcript.segments[2]!.startMs, null);
    assert.equal(runRes.transcript.segments[3]!.timestampStatus, "unknown");

    // 不可辨识标注：段 1（显式 flag）和 段 4（文本标记 [不可辨识]）
    assert.equal(runRes.unintelligibleSegments.length, 2);
    assert.equal(runRes.transcript.unintelligibleCount, 2);
    assert.equal(runRes.transcript.segments[1]!.unintelligible, true);
    assert.equal(runRes.transcript.segments[4]!.unintelligible, true);

    // 结构化纪要待办时间点校验：1 合法、2 未知（1 越界、1 缺失）
    assert.equal(runRes.minutes.verifiedActionItemCount, 1);
    assert.equal(runRes.minutes.unknownActionItemCount, 2);
    assert.equal(runRes.minutes.actionItems[1]!.timestampStatus, "unknown");
    assert.equal(runRes.minutes.actionItems[2]!.unintelligible, true);

    // 原音点击定位校验
    const seekHit = resolveAudioSeekPosition(runRes.transcript, 2000);
    assert.equal(seekHit.allowed, true);
    assert.equal(seekHit.targetMs, 2000);
    assert.equal(seekHit.matchedSegmentIndex, 0);
    const seekOut = resolveAudioSeekPosition(runRes.transcript, 99000);
    assert.equal(seekOut.allowed, false);
    assert.equal(seekOut.targetMs, null);

    // SRT / WebVTT / 纪要 Markdown / JSON 原子导出与格式严格核验
    assert.equal(formatSrtTimestamp(3723456), "01:02:03,456");
    assert.equal(formatVttTimestamp(3723456), "01:02:03.456");

    const srtBuilt = buildSrtSubtitleContent(runRes.transcript);
    assert.equal(srtBuilt.cueCount, 3);
    assert.equal(srtBuilt.skippedUnknownCount, 2);
    assert.equal(srtBuilt.unintelligibleCount, 2);
    assert.ok(srtBuilt.content.includes("00:00:00,500 --> 00:00:03,250"));
    assert.ok(srtBuilt.content.includes("[不可辨识] 这一段声音有杂音。"));
    assert.ok(!srtBuilt.content.includes("00:00:18,000")); // 严禁伪造越界时间！

    const vttBuilt = buildVttSubtitleContent(runRes.transcript);
    assert.ok(vttBuilt.content.startsWith("WEBVTT"));
    assert.ok(vttBuilt.content.includes("00:00:00.500 --> 00:00:03.250"));
    assert.ok(vttBuilt.content.includes("NOTE 时间未知（未伪造时间点）："));

    const srtExp = exportAudioArtifactAtomically({
      transcript: runRes.transcript,
      minutes: runRes.minutes,
      outputDir: outDir,
      format: "srt",
    });
    const vttExp = exportAudioArtifactAtomically({
      transcript: runRes.transcript,
      minutes: runRes.minutes,
      outputDir: outDir,
      format: "vtt",
    });
    const minExp = exportAudioArtifactAtomically({
      transcript: runRes.transcript,
      minutes: runRes.minutes,
      outputDir: outDir,
      format: "minutes_md",
    });

    for (const exp of [srtExp, vttExp, minExp]) {
      const target = path.join(outDir, exp.fileName);
      assert.ok(fs.existsSync(target));
      const actualHash = crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex");
      assert.equal(actualHash, exp.sha256);
      assert.equal(detectSensitivePatterns(fs.readFileSync(target, "utf8")).length, 0);
    }
    // 无残留 .part 临时文件
    const leftParts = fs.readdirSync(outDir).filter((f) => f.endsWith(".part"));
    assert.equal(leftParts.length, 0);

    const minMd = buildMinutesMarkdownContent(runRes.transcript, runRes.minutes);
    assert.ok(minMd.includes("## 待办事项（Action Items）"));
    assert.ok(minMd.includes("## 不可辨识片段"));

    // 校验无敏感泄露
    const durUnknownMinutes = validateMinutesAndActionItems(
      { actionItems: [{ text: "时长未知时不能伪造时间", startMs: 1000, endMs: 2000 }] },
      null,
    );
    assert.equal(durUnknownMinutes.unknownActionItemCount, 1);
    assert.equal(durUnknownMinutes.verifiedActionItemCount, 0);
  });

  it("取消、超限、换号或会话变化时 100% 保留已有转写/字幕结果；outcome_unknown 受 R06 守卫仅查原会话不重投", async () => {
    const authDir = makeTempDir("r25-preserve-auth-");
    const wavPath = path.join(authDir, "preserve.wav");
    fs.writeFileSync(wavPath, buildValidWavBuffer(10));

    const store = new AiStudioStore(":memory:");
    const projectId = "proj_555555555555";
    const { connector, server } = await setupVerifiedIsolatedMemberConnector(store, projectId);
    servers.push(server);
    const engine = new AudioTranscriberEngine(store);

    // 1. 先产出一条已有已核验转写结果
    const first = await runMemberAudioTranscription({
      store,
      memberConnector: connector,
      audioTranscriber: engine,
      projectId,
      requestKey: "req_r25_first",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "member-audio-demo",
      userConsentGranted: true,
      ipcHandler: () => ({
        kind: "completed",
        transcriptText: "原始已保留转写正文。",
        summaryText: "原始摘要。",
        segments: [{ startMs: 0, endMs: 3000, text: "原始字幕片段" }],
      }),
    });
    assert.equal(first.ok, true);
    const priorId = first.transcript!.transcriptId;

    // 2. 依次模拟取消、超限、换号、会话变化 -> 全部 100% 保留原有转写结果
    for (const [key, kind, expectedPreservation] of [
      ["req_r25_cancel", "cancelled", "preserved_cancelled"],
      ["req_r25_limit", "limit_exceeded", "preserved_limit_exceeded"],
      ["req_r25_acct", "account_switched", "preserved_account_switched"],
      ["req_r25_sess", "session_changed", "preserved_session_changed"],
    ] as const) {
      const r = await runMemberAudioTranscription({
        store,
        memberConnector: connector,
        audioTranscriber: engine,
        projectId,
        requestKey: key,
        priorTranscriptId: priorId,
        audioPath: wavPath,
        authorizedDirs: [authDir],
        accountAlias: "member-audio-demo",
        userConsentGranted: true,
        ipcHandler: () => ({ kind }),
      });
      assert.equal(r.ok, false);
      assert.equal(r.status, kind);
      assert.equal(r.preservationState, expectedPreservation);
      assert.equal(r.preservedPriorTranscript, true);
      assert.equal(r.transcript?.transcriptId, priorId);
      assert.equal(r.transcript?.transcriptText, "原始已保留转写正文。");
    }

    // 3. R06 outcome_unknown 防重投：首次 IPC 中断，二次同键调用必须 queryOnly=true、resubmitted=false、ipcCalls 零增加！
    let unknownCalls = 0;
    const unk1 = await runMemberAudioTranscription({
      store,
      memberConnector: connector,
      audioTranscriber: engine,
      projectId,
      requestKey: "req_r25_unknown",
      priorTranscriptId: priorId,
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "member-audio-demo",
      userConsentGranted: true,
      ipcHandler: () => {
        unknownCalls += 1;
        throw new Error("模拟 IPC 断连");
      },
    });
    assert.equal(unk1.ok, false);
    assert.equal(unk1.status, "outcome_unknown");
    assert.equal(unk1.submissionPhase, "outcome_unknown");
    assert.equal(unk1.queryOnly, true);
    assert.equal(unk1.preservedPriorTranscript, true);
    assert.equal(unk1.transcript?.transcriptId, priorId);
    assert.equal(unknownCalls, 1);

    const unkRetry = await runMemberAudioTranscription({
      store,
      memberConnector: connector,
      audioTranscriber: engine,
      projectId,
      requestKey: "req_r25_unknown",
      priorTranscriptId: priorId,
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "member-audio-demo",
      userConsentGranted: true,
      ipcHandler: () => {
        unknownCalls += 1;
        return { kind: "completed", transcriptText: "严禁重投" };
      },
    });
    assert.equal(unkRetry.ok, false);
    assert.equal(unkRetry.status, "outcome_unknown");
    assert.equal(unkRetry.queryOnly, true);
    assert.equal(unkRetry.resubmitted, false);
    assert.equal(unkRetry.uploadCalls, 0);
    assert.equal(unkRetry.remoteSessionRef, "sess-r25-verified-001");
    assert.equal(unknownCalls, 1);

    // 额外核对：即使假定 adoptable feasibility，未绑定会话时仍严格拒绝
    const unboundConnector = new AiStudioMemberConnector({
      store: new AiStudioStore(":memory:"),
      executionMode: "production",
      feasibilityProvider: makeFakeAdoptableFeasibility,
    });
    const unboundDisc = buildAudioUploadDisclosure({
      projectId: "proj_666666666666",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      userConsentGranted: true,
      memberConnector: unboundConnector,
    });
    assert.equal(unboundDisc.uploadAllowed, false);
    assert.equal(unboundDisc.uploadCalls, 0);
  });

  it("Issue #81 Stage 06: enforces Agent consent narrowing, non-overwriting -v2/fail exports, and hydrated minutes_md saving", async () => {
    const authDir = makeTempDir("r25-stage06-auth-");
    const outDir = makeTempDir("r25-stage06-out-");
    const wavPath = path.join(authDir, "pilot.wav");
    fs.writeFileSync(wavPath, buildValidWavBuffer(10));

    const store = new AiStudioStore(":memory:");
    const projectId = "proj_777777777777";
    const { connector, server } = await setupVerifiedIsolatedMemberConnector(store, projectId);
    servers.push(server);
    const engine = new AudioTranscriberEngine(store);
    const aiStudio = new AiStudioAdapter(store, connector);

    // 1. Agent self-asserted consent MUST be rejected with CONFIRMATION_REQUIRED on BOTH actions
    const agentDisc = await executeAiStudioAudioAction({
      aiStudio,
      audioTranscriber: engine,
      projectId,
      callerRole: "agent",
      input: {
        action: "audio_upload_disclosure",
        audioPath: wavPath,
        accountAlias: "member-audio-demo",
        audioUserConsentGranted: true,
      },
      resolveAuthorizedAudioDirs: () => [authDir],
      resolveBaseOutputRoot: () => outDir,
      clock: () => new Date("2026-12-30T10:00:00.000Z"),
    });
    assert.equal(agentDisc.ok, false);
    assert.equal(agentDisc.isError, true);
    assert.equal(agentDisc.error?.code, "CONFIRMATION_REQUIRED");
    assert.equal(agentDisc.audioUploadDisclosure?.uploadCalls, 0);
    assert.equal(agentDisc.audioUploadDisclosure?.consentState, "pending");

    const agentMember = await executeAiStudioAudioAction({
      aiStudio,
      audioTranscriber: engine,
      projectId,
      callerRole: "agent",
      input: {
        action: "audio_member_transcribe",
        audioPath: wavPath,
        accountAlias: "member-audio-demo",
        audioUserConsentGranted: true,
        requestKey: "stage06_agent_consent_block",
      },
      resolveAuthorizedAudioDirs: () => [authDir],
      resolveBaseOutputRoot: () => outDir,
      clock: () => new Date("2026-12-30T10:00:00.000Z"),
    });
    assert.equal(agentMember.ok, false);
    assert.equal(agentMember.error?.code, "CONFIRMATION_REQUIRED");
    assert.equal(agentMember.audioMemberRun?.uploadCalls, 0);
    assert.equal(agentMember.audioMemberRun?.paidApiFallbackCount, 0);
    assert.equal(agentMember.audioUploadDisclosure?.consentState, "pending");

    // 2. Hydrated minutes on audio_save_transcript (minutes_md) + non-overwriting -v2 & fail strategies
    const completed = await runMemberAudioTranscription({
      store,
      memberConnector: connector,
      audioTranscriber: engine,
      projectId,
      requestKey: "stage06_minutes_run",
      audioPath: wavPath,
      authorizedDirs: [authDir],
      accountAlias: "member-audio-demo",
      userConsentGranted: true,
      ipcHandler: () => ({
        kind: "completed",
        transcriptText: "讨论了重构门禁。",
        summaryText: "完成阶段六试点。",
        minutes: {
          summary: "Stage 06 纪要摘要",
          keyPoints: ["统一 audio-service.ts"],
          actionItems: [{ text: "补充 Codex 验收报告", owner: "维护者", startMs: 1000, endMs: 4000 }],
        },
        segments: [{ startMs: 1000, endMs: 4000, text: "统一音频服务入口。" }],
      }),
    });
    assert.equal(completed.ok, true);
    const tid = completed.transcript!.transcriptId;

    const save1 = await executeAiStudioAudioAction({
      aiStudio,
      audioTranscriber: engine,
      projectId,
      callerRole: "panel",
      input: {
        action: "audio_save_transcript",
        transcriptId: tid,
        audioSaveFormat: "minutes_md",
      },
      resolveAuthorizedAudioDirs: () => [authDir],
      resolveBaseOutputRoot: () => outDir,
      clock: () => new Date("2026-12-30T10:01:00.000Z"),
    });
    assert.equal(save1.ok, true);
    const file1Path = path.join(outDir, "audio-transcripts", save1.audioSaveResult!.fileName);
    const content1 = fs.readFileSync(file1Path, "utf8");
    assert.ok(content1.includes("Stage 06 纪要摘要"));
    assert.ok(content1.includes("补充 Codex 验收报告"));

    // Second save with default rename writes -v2 keeping original intact
    const save2 = await executeAiStudioAudioAction({
      aiStudio,
      audioTranscriber: engine,
      projectId,
      callerRole: "panel",
      input: {
        action: "audio_save_transcript",
        transcriptId: tid,
        audioSaveFormat: "minutes_md",
      },
      resolveAuthorizedAudioDirs: () => [authDir],
      resolveBaseOutputRoot: () => outDir,
      clock: () => new Date("2026-12-30T10:02:00.000Z"),
    });
    assert.equal(save2.ok, true);
    assert.ok(save2.audioSaveResult!.fileName.includes("-v2.minutes.md"));
    assert.equal(fs.readFileSync(file1Path, "utf8"), content1);

    // Save with fail strategy rejects overwrite with POLICY_CONFLICT leaving original intact
    assert.throws(
      () =>
        engine.saveTranscript({
          projectId,
          transcriptId: tid,
          outputDir: path.join(outDir, "audio-transcripts"),
          format: "minutes_md",
          conflictStrategy: "fail",
        }),
      (err: unknown) => err instanceof Error && err.message.includes("防覆盖策略"),
    );
    assert.equal(fs.readFileSync(file1Path, "utf8"), content1);

    // Member helper exportAudioArtifactAtomically shares non-overwriting -v2 & fail behavior
    const mem1 = exportAudioArtifactAtomically({
      transcript: completed.transcript!,
      outputDir: path.join(outDir, "member"),
      format: "srt",
    });
    const mem2 = exportAudioArtifactAtomically({
      transcript: completed.transcript!,
      outputDir: path.join(outDir, "member"),
      format: "srt",
    });
    assert.ok(mem2.fileName.includes("-v2.srt"));
    assert.notEqual(mem1.fileName, mem2.fileName);
    assert.throws(
      () =>
        exportAudioArtifactAtomically({
          transcript: completed.transcript!,
          outputDir: path.join(outDir, "member"),
          format: "srt",
          conflictStrategy: "fail",
        }),
      (err: unknown) => err instanceof Error && err.message.includes("防覆盖策略"),
    );

    // Zero leftover .part files anywhere
    for (const sub of ["audio-transcripts", "member"]) {
      const leftovers = fs.readdirSync(path.join(outDir, sub)).filter((f) => f.endsWith(".part"));
      assert.equal(leftovers.length, 0);
    }
  });
});
