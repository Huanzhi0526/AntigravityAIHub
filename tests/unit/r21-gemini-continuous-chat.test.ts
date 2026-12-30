import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AiStudioAdapter,
  AiStudioMemberConnector,
  AiStudioStore,
  AttachmentChunkAssembler,
  CHROME_NM_PROTOCOL_VERSION,
  GeminiChatEngine,
  GeminiChatMemberChannel,
  PerUserIpcClient,
  PerUserIpcServer,
  derivePerUserPipePath,
  recoverUnsettledMemberChatTurns,
  type AttachmentChunkPayload,
  type NativeMessageEnvelope,
  type SessionObservationResponse,
} from "../../src/adapters/aistudio/index.js";
import { HUB_ERROR_CODES, detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { SubmissionGuardLedger } from "../../src/worker/submission-guard.js";

function makeObservation(
  overrides: Partial<SessionObservationResponse> = {},
): SessionObservationResponse {
  return {
    tabId: "tab-r21-001",
    pageUrl: "https://aistudio.google.com/prompts/new_chat",
    remoteSessionRef: "remote-sess-r21-01",
    sessionActive: true,
    loginRequired: false,
    accountAlias: "acct-member-r21",
    membershipConfirmed: true,
    billingState: "member_web_free_verified",
    billingEvidence: "Google AI 会员网页日额度徽章已正面核验（无付费项目）",
    paidProjectDetected: false,
    apiKeyDetected: false,
    activeModel: "gemini-2.5-pro",
    escalationRequested: false,
    ...overrides,
  };
}

function makeTempFiles(dir: string): { pngPath: string; docPath: string; exePath: string } {
  // Minimal valid 1x1 PNG bytes
  const pngBytes = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  const pngPath = path.join(dir, "sketch.png");
  const docPath = path.join(dir, "brief.md");
  const exePath = path.join(dir, "tool.exe");
  fs.writeFileSync(pngPath, pngBytes);
  fs.writeFileSync(docPath, "# 项目简报\n代号：Kestrel-21\n目标：验证双轮连续上下文\n", "utf8");
  fs.writeFileSync(exePath, Buffer.from("MZfake"));
  return { pngPath, docPath, exePath };
}

function makeVerifiedHarness(options: {
  storeDir?: string;
  hubDb: HubDatabase;
  pipePath: string;
}) {
  const store = new AiStudioStore(options.storeDir ?? ":memory:");
  const connector = new AiStudioMemberConnector({
    store,
    executionMode: "isolated_protocol_harness",
    ipcClient: new PerUserIpcClient({ endpoint: options.pipePath, timeoutMs: 4000 }),
  });
  const geminiChat = new GeminiChatEngine(store);
  const channel = new GeminiChatMemberChannel({
    store,
    geminiChat,
    memberConnector: connector,
    ipcClient: new PerUserIpcClient({ endpoint: options.pipePath, timeoutMs: 4000 }),
    hubDb: options.hubDb,
  });
  return { store, connector, geminiChat, channel };
}

describe("R21 (#69) Gemini continuous chat member channel", () => {
  it("fails closed in default production mode (R04/R20 blocked) with 0 submits and 0 fallbacks", async () => {
    const hubDb = new HubDatabase(":memory:");
    const project = hubDb.ensureGlobalToolboxProject();
    const adapter = new AiStudioAdapter();
    const geminiChat = new GeminiChatEngine(adapter.store);
    const channel = new GeminiChatMemberChannel({
      store: adapter.store,
      geminiChat,
      memberConnector: adapter.memberConnector,
      hubDb,
    });

    try {
      const status = channel.getMemberChatStatus(project.projectId);
      assert.equal(status.productionUnlocked, false);
      assert.equal(status.r04Verdict, "blocked");
      assert.equal(status.r20State, "r04_blocked");
      assert.equal(status.canExecuteLive, false);
      assert.equal(status.paidApiFallbackCount, 0);
      assert.equal(status.loopbackBridgeFallbackCount, 0);

      const res = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        promptText: "尝试生产直接发送",
        modelId: "gemini-2.5-pro",
      });
      assert.equal(res.ok, false);
      assert.equal(res.blockedByGate, true);
      assert.equal(res.sentToRemote, false);
      assert.equal(res.externalUploadCount, 0);
      assert.equal(res.paidApiFallbackCount, 0);
      assert.equal(res.loopbackBridgeFallbackCount, 0);
      assert.equal(res.state, "failed_before_submit");
      assert.equal(res.submissionPhase, "unsubmitted");

      for (const badChannel of ["loopback_http_bridge", "developer_api", "manual_copy_paste"]) {
        const blocked = await channel.executeMemberChatTurn({
          projectId: project.projectId,
          promptText: "禁止替代通道",
          executionChannel: badChannel,
        });
        assert.equal(blocked.ok, false);
        assert.equal(blocked.blockedByGate, true);
        assert.equal(blocked.sentToRemote, false);
        assert.equal(blocked.paidApiFallbackCount, 0);
        assert.equal(blocked.loopbackBridgeFallbackCount, 0);
      }
    } finally {
      adapter.close();
      hubDb.close();
    }
  });

  it("executes 2-turn dependent chat with image+document attachments over real Named Pipe IPC and rejects stale history readback", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r21-unit-"));
    const { pngPath, docPath, exePath } = makeTempFiles(tmpDir);
    const hubDb = new HubDatabase(":memory:");
    const project = hubDb.ensureGlobalToolboxProject();
    const pipePath = derivePerUserPipePath({ testNamespace: `r21t2-${process.pid}`, userSeed: "r21-user" });

    const assembler = new AttachmentChunkAssembler();
    const uploadedFiles: Array<{ fileName: string; sha256: string; bytes: number }> = [];
    const stageChecks: string[] = [];
    const sendPayloads: Array<Record<string, unknown>> = [];
    let forceStaleReadback = false;

    const server = new PerUserIpcServer({
      endpoint: pipePath,
      handler: async (msg: NativeMessageEnvelope): Promise<NativeMessageEnvelope> => {
        if (msg.type === "session_observe") {
          if (typeof msg.payload.stage === "string") {
            stageChecks.push(msg.payload.stage);
          }
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "session_observe_result",
            timestamp: new Date().toISOString(),
            payload: makeObservation() as unknown as Record<string, unknown>,
          };
        }
        if (msg.type === "attachment_chunk") {
          const chunk = msg.payload as unknown as AttachmentChunkPayload;
          const out = assembler.acceptChunk(chunk);
          if (out.complete && out.assembled) {
            uploadedFiles.push({
              fileName: out.assembled.fileName,
              sha256: out.assembled.sha256,
              bytes: out.assembled.bytes.byteLength,
            });
          }
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "attachment_chunk_ack",
            timestamp: new Date().toISOString(),
            payload: {
              accepted: true,
              chunkSha256: chunk.chunkSha256,
              complete: out.complete,
              sha256: out.assembled?.sha256 ?? null,
            },
          };
        }
        if (msg.type === "chat_turn_send") {
          sendPayloads.push(msg.payload);
          const priorSeq = Number(msg.payload.priorTurnSeq ?? 0);
          if (forceStaleReadback) {
            // Simulate buggy DOM reading back Turn 1's old reply!
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: msg.id,
              type: "chat_turn_result",
              timestamp: new Date().toISOString(),
              payload: {
                remoteSessionRef: "remote-sess-r21-01",
                turnSeq: 1,
                remoteMessageRef: "rmsg-turn-1",
                replyText: "STALE_OLD_HISTORY_REPLY",
                isNewTurnDelta: true,
              },
            };
          }
          const nextSeq = priorSeq + 1;
          const priorTurns = (msg.payload.priorTurns ?? []) as Array<{ role: string; content: string }>;
          const replyText =
            nextSeq === 1
              ? "第1轮回复：已识别简报代号 Kestrel-21 与草图附件。"
              : `第2轮回复：引用上一轮（含「${priorTurns.some((t) => t.content.includes("Kestrel-21")) ? "Kestrel-21" : "无"}」），已基于第1轮完成续写。`;
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "chat_turn_result",
            timestamp: new Date().toISOString(),
            payload: {
              remoteSessionRef: "remote-sess-r21-01",
              turnSeq: nextSeq,
              remoteMessageRef: `rmsg-turn-${nextSeq}`,
              replyText,
              isNewTurnDelta: true,
            },
          };
        }
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: msg.id,
          type: "error",
          timestamp: new Date().toISOString(),
          payload: { code: "UNSUPPORTED", message: msg.type },
        };
      },
    });

    await server.start();
    const { store, connector, channel } = makeVerifiedHarness({ hubDb, pipePath });

    try {
      const bindRes = await connector.verifyAndBindSession(project.projectId, {
        expectedAccountAlias: "acct-member-r21",
      });
      assert.equal(bindRes.ok, true);

      // Non-image/document executable must be rejected
      await assert.rejects(
        () =>
          channel.executeMemberChatTurn({
            projectId: project.projectId,
            promptText: "拒绝可执行文件",
            attachmentPaths: [exePath],
          }),
        /不支持附件类型|仅允许附加/,
      );

      // Turn 1 with explicit image + document attachments & systemInstruction
      const t1 = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        modelId: "gemini-2.5-pro",
        systemInstruction: "只依据显式附加的图像与文档作答，保持严谨。",
        promptText: "请识别简报代号并确认草图已附加。",
        attachmentPaths: [pngPath, docPath],
        requestKey: "rk-turn-1",
      });
      assert.equal(t1.ok, true);
      assert.equal(t1.externalUploadCount, 2);
      assert.equal(t1.turn?.remoteSessionRef, "remote-sess-r21-01");
      assert.equal(t1.turn?.turnSeq, 1);
      assert.equal(t1.turn?.preUploadCheck?.passed, true);
      assert.equal(t1.turn?.preSubmitCheck?.passed, true);
      assert.equal(uploadedFiles.length, 2);
      assert.deepEqual(stageChecks, ["pre_upload", "pre_submit"]);
      assert.equal(t1.paidApiFallbackCount, 0);
      assert.equal(t1.loopbackBridgeFallbackCount, 0);
      assert.equal(sendPayloads[0]?.systemInstruction, "只依据显式附加的图像与文档作答，保持严谨。");

      // Turn 2 explicitly referencing Turn 1 in same session
      const sessionId = t1.session!.chatSessionId;
      const t2 = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        chatSessionId: sessionId,
        modelId: "gemini-2.5-pro",
        promptText: "请基于第一轮识别的代号写出下一步计划。",
        requestKey: "rk-turn-2",
      });
      assert.equal(t2.ok, true);
      assert.equal(t2.turn?.priorTurnSeq, 1);
      assert.equal(t2.turn?.turnSeq, 2);
      assert.ok(t2.assistantTurn?.content.includes("Kestrel-21"));
      assert.equal(t2.session?.turnCount, 4); // 2 user + 2 assistant
      assert.deepEqual(stageChecks, ["pre_upload", "pre_submit", "pre_upload", "pre_submit"]);

      // Idempotent replay of Turn 2 returns cached result without resending
      const sendCountBefore = sendPayloads.length;
      const replay = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        chatSessionId: sessionId,
        modelId: "gemini-2.5-pro",
        promptText: "请基于第一轮识别的代号写出下一步计划。",
        requestKey: "rk-turn-2",
      });
      assert.equal(replay.ok, true);
      assert.equal(replay.idempotent, true);
      assert.equal(sendPayloads.length, sendCountBefore);

      // Stale history reply readback MUST be rejected (never recorded as Turn 3!)
      forceStaleReadback = true;
      const stale = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        chatSessionId: sessionId,
        modelId: "gemini-2.5-pro",
        promptText: "第三轮测试旧回复拦截",
        requestKey: "rk-turn-3-stale",
      });
      assert.equal(stale.ok, false);
      assert.equal(stale.code, "STALE_REPLY_REJECTED");
      assert.equal(stale.state, "outcome_unknown");
      assert.equal(stale.staleReplyRejectedCount, 1);
      assert.equal(stale.assistantTurn, null);
      assert.ok(!stale.session!.turns.some((t) => t.content.includes("STALE_OLD_HISTORY_REPLY")));

      // Verify zero sensitive leakage in full snapshot & single-reply share
      const copyRes = channel.copyReply({
        projectId: project.projectId,
        chatSessionId: sessionId,
        turnId: t2.assistantTurn!.turnId,
      });
      assert.equal(copyRes.content, t2.assistantTurn!.content);

      const savedRes = channel.saveReply({
        projectId: project.projectId,
        chatSessionId: sessionId,
        turnId: t2.assistantTurn!.turnId,
        outputDir: path.join(tmpDir, "exports"),
        format: "md",
      });
      assert.ok(fs.existsSync(path.join(tmpDir, "exports", savedRes.saved.fileName)));

      const sharedRes = channel.shareReplyWithAgent({
        hubDb,
        projectId: project.projectId,
        chatSessionId: sessionId,
        turnId: t2.assistantTurn!.turnId,
        callerRole: "panel",
      });
      assert.equal(sharedRes.grantsNewSpendAuth, 0);
      assert.equal(sharedRes.share.grantsNewSpendAuth, false);
      assert.equal(sharedRes.share.items.length, 1);
      assert.equal(sharedRes.excludedUnselectedTurns, true);
      assert.ok(sharedRes.share.items[0]!.contentExcerpt?.includes("第2轮回复"));
      assert.ok(!JSON.stringify(sharedRes.share).includes("第1轮回复"));
      assert.equal(detectSensitivePatterns(JSON.stringify(sharedRes.share)).length, 0);
    } finally {
      store.close();
      await server.close();
      hubDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks mid-flight paid-project, account-switch, and model-drift between pre_upload and pre_submit", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r21-gates-"));
    const { docPath } = makeTempFiles(tmpDir);
    const hubDb = new HubDatabase(":memory:");
    const project = hubDb.ensureGlobalToolboxProject();
    const pipePath = derivePerUserPipePath({ testNamespace: `r21g-${process.pid}`, userSeed: "r21-gates" });

    const assembler = new AttachmentChunkAssembler();
    let scenario: "pre_upload_fail" | "mid_paid_project" | "mid_account_switch" | "mid_model_drift" =
      "pre_upload_fail";
    let sendCount = 0;
    let chunkCount = 0;

    const server = new PerUserIpcServer({
      endpoint: pipePath,
      handler: async (msg: NativeMessageEnvelope): Promise<NativeMessageEnvelope> => {
        if (msg.type === "session_observe") {
          const stage = msg.payload.stage;
          let obs = makeObservation();
          if (stage === "pre_upload" && scenario === "pre_upload_fail") {
            obs = makeObservation({ paidProjectDetected: true, billingState: "paid_project_detected" });
          } else if (stage === "pre_submit" && scenario === "mid_paid_project") {
            obs = makeObservation({ apiKeyDetected: true, billingState: "paid_project_detected" });
          } else if (stage === "pre_submit" && scenario === "mid_account_switch") {
            obs = makeObservation({ accountAlias: "acct-other-user" });
          } else if (stage === "pre_submit" && scenario === "mid_model_drift") {
            obs = makeObservation({ activeModel: "gemini-2.5-flash" });
          }
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "session_observe_result",
            timestamp: new Date().toISOString(),
            payload: obs as unknown as Record<string, unknown>,
          };
        }
        if (msg.type === "attachment_chunk") {
          chunkCount += 1;
          const chunk = msg.payload as unknown as AttachmentChunkPayload;
          const out = assembler.acceptChunk(chunk);
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "attachment_chunk_ack",
            timestamp: new Date().toISOString(),
            payload: {
              accepted: true,
              chunkSha256: chunk.chunkSha256,
              complete: out.complete,
              sha256: out.assembled?.sha256 ?? null,
            },
          };
        }
        if (msg.type === "chat_turn_send") {
          sendCount += 1;
        }
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: msg.id,
          type: "error",
          timestamp: new Date().toISOString(),
          payload: { code: "SHOULD_NOT_SEND", message: "blocked by dual-stage gate" },
        };
      },
    });

    await server.start();
    const { store, connector, channel } = makeVerifiedHarness({ hubDb, pipePath });

    try {
      const bindRes = await connector.verifyAndBindSession(project.projectId, {
        expectedAccountAlias: "acct-member-r21",
      });
      assert.equal(bindRes.ok, true);

      // 1. pre_upload fail -> 0 chunks uploaded, 0 submits
      scenario = "pre_upload_fail";
      const r1 = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        promptText: "上传前付费拦截",
        attachmentPaths: [docPath],
        requestKey: "rk-gate-1",
      });
      assert.equal(r1.ok, false);
      assert.equal(r1.sentToRemote, false);
      assert.equal(r1.externalUploadCount, 0);
      assert.equal(chunkCount, 0);
      assert.equal(sendCount, 0);
      assert.equal(r1.turn?.preUploadCheck?.passed, false);

      // 2. mid-flight paid project / API key before pre_submit -> 0 submits
      scenario = "mid_paid_project";
      const r2 = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        promptText: "提交前付费项目拦截",
        attachmentPaths: [docPath],
        requestKey: "rk-gate-2",
      });
      assert.equal(r2.ok, false);
      assert.equal(r2.sentToRemote, false);
      assert.equal(r2.code, HUB_ERROR_CODES.BILLING_RISK_BLOCKED);
      assert.equal(r2.turn?.preUploadCheck?.passed, true);
      assert.equal(r2.turn?.preSubmitCheck?.passed, false);
      assert.equal(sendCount, 0);

      // 3. mid-flight account switch before pre_submit -> 0 submits
      scenario = "mid_account_switch";
      const r3 = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        promptText: "提交前切号拦截",
        attachmentPaths: [docPath],
        requestKey: "rk-gate-3",
      });
      assert.equal(r3.ok, false);
      assert.equal(r3.sentToRemote, false);
      assert.equal(r3.code, HUB_ERROR_CODES.ACCOUNT_MISMATCH);
      assert.equal(r3.turn?.preSubmitCheck?.passed, false);
      assert.equal(sendCount, 0);

      // 4. mid-flight model drift before pre_submit -> 0 submits
      scenario = "mid_model_drift";
      const r4 = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        promptText: "提交前模型漂移拦截",
        attachmentPaths: [docPath],
        requestKey: "rk-gate-4",
      });
      assert.equal(r4.ok, false);
      assert.equal(r4.sentToRemote, false);
      assert.equal(r4.code, HUB_ERROR_CODES.CONTEXT_PROTECTION_REQUIRED);
      assert.equal(r4.turn?.preSubmitCheck?.passed, false);
      assert.equal(sendCount, 0);
    } finally {
      store.close();
      await server.close();
      hubDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports stop (possible consumption), restart recovery, and reconcile by remoteSessionRef with zero duplicate resend", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r21-rec-"));
    const dbDir = path.join(tmpDir, "db");
    fs.mkdirSync(dbDir, { recursive: true });
    const hubDb = new HubDatabase(":memory:");
    const project = hubDb.ensureGlobalToolboxProject();
    const pipePath = derivePerUserPipePath({ testNamespace: `r21rec-${process.pid}`, userSeed: "r21-rec" });

    let sendCalls = 0;
    let reconcileMode: "completed" | "unsubmitted" | "unknown" = "unknown";
    let disconnectOnSend = true;

    const server = new PerUserIpcServer({
      endpoint: pipePath,
      handler: async (msg: NativeMessageEnvelope): Promise<NativeMessageEnvelope> => {
        if (msg.type === "session_observe") {
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "session_observe_result",
            timestamp: new Date().toISOString(),
            payload: makeObservation() as unknown as Record<string, unknown>,
          };
        }
        if (msg.type === "chat_turn_send") {
          sendCalls += 1;
          if (disconnectOnSend) {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: msg.id,
              type: "error",
              timestamp: new Date().toISOString(),
              payload: { code: "DISCONNECTED", message: "链路中断" },
            };
          }
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "chat_turn_result",
            timestamp: new Date().toISOString(),
            payload: {
              remoteSessionRef: "remote-sess-r21-01",
              turnSeq: 2,
              remoteMessageRef: "rmsg-turn-2-retry",
              replyText: "确认未提交后的安全重试回复。",
              isNewTurnDelta: true,
            },
          };
        }
        if (msg.type === "chat_turn_stop") {
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "chat_turn_stop_result",
            timestamp: new Date().toISOString(),
            payload: {
              stopped: true,
              partialReplyText: "已生成的半段内容…",
            },
          };
        }
        if (msg.type === "chat_turn_reconcile") {
          if (reconcileMode === "completed") {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: msg.id,
              type: "chat_turn_reconcile_result",
              timestamp: new Date().toISOString(),
              payload: {
                outcome: "completed",
                remoteSessionRef: "remote-sess-r21-01",
                turnSeq: 1,
                remoteMessageRef: "rmsg-turn-1-recovered",
                replyText: "断线回查取回的真实第1轮回复。",
                isNewTurnDelta: true,
              },
            };
          }
          if (reconcileMode === "unsubmitted") {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: msg.id,
              type: "chat_turn_reconcile_result",
              timestamp: new Date().toISOString(),
              payload: {
                outcome: "unsubmitted",
                confirmedUnsubmitted: true,
                remoteSessionRef: "remote-sess-r21-01",
              },
            };
          }
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: msg.id,
            type: "chat_turn_reconcile_result",
            timestamp: new Date().toISOString(),
            payload: { outcome: "unknown", remoteSessionRef: "remote-sess-r21-01" },
          };
        }
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: msg.id,
          type: "error",
          timestamp: new Date().toISOString(),
          payload: { code: "UNSUPPORTED", message: msg.type },
        };
      },
    });

    await server.start();
    const { store, connector, channel } = makeVerifiedHarness({ storeDir: dbDir, hubDb, pipePath });

    try {
      const bindRes = await connector.verifyAndBindSession(project.projectId, {
        expectedAccountAlias: "acct-member-r21",
      });
      assert.equal(bindRes.ok, true);

      // 1. Send disconnects -> outcome_unknown
      const first = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        promptText: "断线测试提问",
        requestKey: "rk-disconnect-1",
      });
      assert.equal(first.ok, false);
      assert.equal(first.state, "outcome_unknown");
      assert.equal(first.submissionPhase, "outcome_unknown");
      assert.equal(sendCalls, 1);
      const sessionId = first.session!.chatSessionId;
      const turnId = first.turn!.turnId;

      // 2. Duplicate resend MUST be blocked while outcome_unknown!
      const dup = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        chatSessionId: sessionId,
        promptText: "断线测试提问",
        requestKey: "rk-disconnect-1",
      });
      assert.equal(dup.ok, false);
      assert.equal(dup.blockedByGate, true);
      assert.equal(dup.code, HUB_ERROR_CODES.SUBMISSION_UNKNOWN);
      assert.equal(sendCalls, 1);

      // 3. Reconcile still unknown -> duplicateResendBlocked=true, canRetrySafely=false
      reconcileMode = "unknown";
      const recUnknown = await channel.reconcileMemberChatTurn({
        projectId: project.projectId,
        chatSessionId: sessionId,
        turnId,
        hubDb,
      });
      assert.equal(recUnknown.ok, false);
      assert.equal(recUnknown.canRetrySafely, false);
      assert.equal(recUnknown.duplicateResendBlocked, true);

      // 4. Stop turn -> stopped, possibleConsumption=true, consumptionCheckRequired=true, R06 pending_settlement
      const stopped = await channel.stopMemberChatTurn({
        projectId: project.projectId,
        chatSessionId: sessionId,
        turnId,
        reason: "用户手动停止",
        hubDb,
      });
      assert.equal(stopped.ok, true);
      assert.equal(stopped.state, "stopped");
      assert.equal(stopped.submissionPhase, "pending_settlement");
      assert.equal(stopped.possibleConsumption, true);
      assert.equal(stopped.consumptionCheckRequired, true);
      assert.equal(stopped.remoteStopConfirmed, true);
      assert.equal(stopped.turn.partialReplyText, "已生成的半段内容…");
      const ledger = new SubmissionGuardLedger(hubDb);
      assert.equal(ledger.getStepLifecycle(sessionId, turnId)?.submissionPhase, "pending_settlement");

      // 5. Simulate abrupt restart recovery on another stuck submitting row
      const stuckId = `turn_${crypto.randomBytes(6).toString("hex")}`;
      store.getDatabase()
        .prepare(
          `INSERT INTO aistudio_chat_member_turns (
            turn_id, chat_session_id, project_id, request_key, remote_session_ref, bound_tab_id,
            prior_turn_seq, model_id, account_alias, prompt_text, state, submission_phase,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'remote-sess-r21-01', 'tab-r21-001', 0, 'gemini-2.5-pro', 'acct-member-r21', '重开恢复', 'submitting', 'outcome_unknown', ?, ?)`,
        )
        .run(stuckId, sessionId, project.projectId, "rk-stuck-restart", new Date().toISOString(), new Date().toISOString());
      const recoveredCount = recoverUnsettledMemberChatTurns(store.getDatabase());
      assert.equal(recoveredCount, 1);

      // 6. Reconcile recovers completed reply without duplicate send
      reconcileMode = "completed";
      const recDone = await channel.reconcileMemberChatTurn({
        projectId: project.projectId,
        chatSessionId: sessionId,
        turnId: stuckId,
        hubDb,
      });
      assert.equal(recDone.ok, true);
      assert.equal(recDone.state, "reconciled_completed");
      assert.equal(recDone.submissionPhase, "saved");
      assert.equal(recDone.duplicateResendBlocked, true);
      assert.equal(recDone.canRetrySafely, false);
      assert.equal(recDone.assistantTurn?.content, "断线回查取回的真实第1轮回复。");
      assert.equal(sendCalls, 1);

      // 7. Reconcile confirming unsubmitted unlocks safe retry
      reconcileMode = "unsubmitted";
      const recUnsub = await channel.reconcileMemberChatTurn({
        projectId: project.projectId,
        chatSessionId: sessionId,
        turnId,
        hubDb,
      });
      assert.equal(recUnsub.ok, true);
      assert.equal(recUnsub.outcome, "unsubmitted");
      assert.equal(recUnsub.canRetrySafely, true);
      assert.equal(recUnsub.possibleConsumption, false);

      disconnectOnSend = false;
      const retried = await channel.executeMemberChatTurn({
        projectId: project.projectId,
        chatSessionId: sessionId,
        promptText: "断线测试提问",
        requestKey: "rk-disconnect-1",
      });
      assert.equal(retried.ok, true);
      assert.equal(retried.state, "completed");
      assert.equal(sendCalls, 2);
    } finally {
      store.close();
      await server.close();
      hubDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
