import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AiStudioAdapter,
  AiStudioStore,
  GEMINI_CHAT_MODEL_SPECS,
  GeminiChatEngine,
  type GeminiChatControlledRequest,
} from "../../src/adapters/index.js";
import { receiveAgentShare } from "../../src/handoff/index.js";
import { HUB_ERROR_CODES, isHubError } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeVerifiedFreeOverview(adapter: AiStudioAdapter, projectId: string, accountAlias = "acct-v19") {
  return adapter.syncObservation(projectId, {
    expectedAccountAlias: accountAlias,
    accountAlias,
    selectedModel: "gemini-2.5-pro",
    pageMode: "playground_normal",
    observedPageUrl: "https://aistudio.google.com/prompts/new_chat",
    billingIndicator: "free_tier",
    pageStructureVerified: true,
    webVisibleDailyLimit: 50,
    webVisibleRemaining: 48,
  }).overview;
}

describe("V19 (#39) Gemini Multi-Turn Chat Engine", () => {
  it("enforces per-model attachment allowlists, blocks secrets/executables/traversal, and rejects context overflow", () => {
    const tmp = makeTempDir("ai-hub-v19-constraints-");
    const store = new AiStudioStore(":memory:");
    const adapter = new AiStudioAdapter(store);
    const chat = new GeminiChatEngine(store);
    try {
      const projectId = "proj_000000000001";
      const overview = makeVerifiedFreeOverview(adapter, projectId);

      const allowedMd = path.join(tmp, "notes.md");
      const allowedPng = path.join(tmp, "diagram.png");
      const unselectedTxt = path.join(tmp, "unselected-secret-note.txt");
      const exeFile = path.join(tmp, "installer.exe");
      const envFile = path.join(tmp, ".env");

      fs.writeFileSync(allowedMd, "# Architecture Notes\nToken flow verified.\n", "utf8");
      fs.writeFileSync(allowedPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      fs.writeFileSync(unselectedTxt, "UNSELECTED_CONTENT_DO_NOT_READ", "utf8");
      fs.writeFileSync(exeFile, Buffer.from("MZ_FAKE_EXE"));
      fs.writeFileSync(envFile, "API_KEY=example-value\n", "utf8");

      // Valid disclosure lists ONLY explicit attachments, zero leakage of unselected file
      const disclosure = chat.previewTurn(
        {
          projectId,
          modelId: "gemini-2.5-pro",
          systemInstruction: "保持简洁。",
          promptText: "总结这两份授权素材。",
          attachmentPaths: [allowedMd, allowedPng],
          channelMode: "local_draft",
        },
        overview,
      );
      assert.equal(disclosure.accountAlias, "acct-v19");
      assert.equal(disclosure.modelId, "gemini-2.5-pro");
      assert.equal(disclosure.attachedFiles.length, 2);
      assert.equal(disclosure.otherSessionsExcluded, true);
      assert.equal(disclosure.paidApiFallbackCount, 0);
      assert.equal(disclosure.externalUploadCount, 0);
      assert.equal(disclosure.localCounterProjected, disclosure.localCounterCurrent);
      assert.ok(disclosure.attachedFiles.every((f) => f.sha256.length === 64));
      assert.ok(!JSON.stringify(disclosure).includes("unselected-secret-note.txt"));

      // Reject executable binary file
      assert.throws(
        () =>
          chat.previewTurn(
            {
              projectId,
              modelId: "gemini-2.5-pro",
              promptText: "分析可执行文件",
              attachmentPaths: [exeFile],
            },
            overview,
          ),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
      );

      // Reject .env sensitive file
      assert.throws(
        () =>
          chat.previewTurn(
            {
              projectId,
              modelId: "gemini-2.5-pro",
              promptText: "读取配置",
              attachmentPaths: [envFile],
            },
            overview,
          ),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      );

      // Reject path traversal
      assert.throws(
        () =>
          chat.previewTurn(
            {
              projectId,
              modelId: "gemini-2.5-pro",
              promptText: "遍历路径",
              attachmentPaths: [path.join(tmp, "..", "outside.txt")],
            },
            overview,
          ),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
      );

      // Reject flash attachment count exceeding model limit (6)
      const sevenFiles: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        const f = path.join(tmp, `doc-${i}.txt`);
        fs.writeFileSync(f, `doc ${i}`, "utf8");
        sevenFiles.push(f);
      }
      assert.equal(GEMINI_CHAT_MODEL_SPECS["gemini-2.5-flash"]!.maxAttachmentsPerTurn, 6);
      assert.throws(
        () =>
          chat.previewTurn(
            {
              projectId,
              modelId: "gemini-2.5-flash",
              promptText: "太多附件",
              attachmentPaths: sevenFiles,
            },
            overview,
          ),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
      );

      // Reject oversized context exceeding gemini-2.5-flash maxContextTokens (64,000)
      const hugeDoc = path.join(tmp, "huge.txt");
      fs.writeFileSync(hugeDoc, "A".repeat(160_000), "utf8");
      const hugeDisclosure = chat.previewTurn(
        {
          projectId,
          modelId: "gemini-2.5-flash",
          promptText: "A".repeat(119_000),
          attachmentPaths: [hugeDoc],
          channelMode: "local_draft",
        },
        overview,
      );
      assert.equal(hugeDisclosure.withinContextLimit, false);
      assert.ok(hugeDisclosure.blockingReasons.some((r) => r.includes("超出")));
    } finally {
      adapter.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("verifies 2-turn dependent continuity separately across direct_controlled, web_handoff, and local_draft with zero cross-session leakage", async () => {
    const tmp = makeTempDir("ai-hub-v19-modes-");
    const store = new AiStudioStore(":memory:");
    const adapter = new AiStudioAdapter(store);
    const chat = new GeminiChatEngine(store);
    try {
      const projectId = "proj_000000000002";
      const overview = makeVerifiedFreeOverview(adapter, projectId);
      const specMd = path.join(tmp, "brief.md");
      fs.writeFileSync(specMd, "项目代号：蓝鲸；目标：完成低成本验证。\n", "utf8");

      // Production default: direct_controlled fails closed when no controlled responder attached
      await assert.rejects(
        () =>
          chat.sendTurn(
            {
              projectId,
              modelId: "gemini-2.5-pro",
              promptText: "尝试未连接直连",
              channelMode: "direct_controlled",
            },
            overview,
          ),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
      );

      // (a) Controlled direct sidebar chat: 2 dependent turns + strict isolation from another session
      const seenRequests: GeminiChatControlledRequest[] = [];
      chat.setControlledResponder((req) => {
        seenRequests.push(req);
        if (req.priorTurns.length === 0) {
          return {
            replyText: `首轮分析：已读取附件 ${req.attachments.map((a) => a.fileName).join(", ")}，识别代号「蓝鲸」。`,
            remoteMessageRef: "ctrl_msg_1",
          };
        }
        const firstUser = req.priorTurns.find((t) => t.role === "user")?.content ?? "";
        const firstAssistant = req.priorTurns.find((t) => t.role === "assistant")?.content ?? "";
        return {
          replyText: `追问结论：基于首轮提问（${firstUser.slice(0, 12)}）与首轮结论（含蓝鲸=${firstAssistant.includes("蓝鲸")}），建议先做零消费预检。`,
          remoteMessageRef: "ctrl_msg_2",
        };
      });

      // Create an unrelated session whose content must NEVER leak into the main session
      const otherSession = await chat.sendTurn(
        {
          projectId,
          title: "其他会话",
          modelId: "gemini-2.5-pro",
          promptText: "OTHER_SESSION_ONLY_MARKER",
          channelMode: "local_draft",
        },
        overview,
      );
      assert.ok(otherSession.session.chatSessionId);

      const directT1 = await chat.sendTurn(
        {
          projectId,
          title: "受控直连主会话",
          modelId: "gemini-2.5-pro",
          systemInstruction: "只基于本会话附件回答。",
          promptText: "请分析附件中的项目代号与目标。",
          attachmentPaths: [specMd],
          channelMode: "direct_controlled",
          requestKey: "direct_k1",
        },
        overview,
      );
      assert.equal(directT1.userTurn.executionOrigin, "direct_sidebar_chat");
      assert.equal(directT1.assistantTurn?.executionOrigin, "direct_sidebar_chat");
      assert.equal(directT1.paidApiFallbackCount, 0);
      assert.ok(directT1.assistantTurn?.content.includes("brief.md"));

      const directT2 = await chat.sendTurn(
        {
          projectId,
          chatSessionId: directT1.session.chatSessionId,
          promptText: "结合刚才首轮的分析，下一步应该怎么做？",
          channelMode: "direct_controlled",
          requestKey: "direct_k2",
        },
        overview,
      );
      assert.equal(directT2.session.turnCount, 4);
      assert.equal(directT2.userTurn.contextTurnCount, 2);
      assert.ok(directT2.userTurn.referencedTurnIds.includes(directT1.userTurn.turnId));
      assert.ok(directT2.userTurn.referencedTurnIds.includes(directT1.assistantTurn!.turnId));
      assert.ok(directT2.assistantTurn?.content.includes("含蓝鲸=true"));
      // Assert zero leakage from other session!
      assert.ok(!JSON.stringify(seenRequests).includes("OTHER_SESSION_ONLY_MARKER"));

      // (b) Web handoff import: 2 dependent turns
      const hoffT1 = await chat.sendTurn(
        {
          projectId,
          title: "网页接手会话",
          modelId: "gemini-2.5-pro",
          promptText: "网页接手首轮：分析 brief.md",
          attachmentPaths: [specMd],
          channelMode: "web_handoff",
          requestKey: "hoff_k1",
        },
        overview,
      );
      assert.equal(hoffT1.userTurn.status, "waiting_handoff");
      assert.equal(hoffT1.userTurn.executionOrigin, "web_handoff_import");
      assert.equal(hoffT1.assistantTurn, null);
      assert.equal(hoffT1.externalUploadCount, 0);

      const hoffImport1 = chat.importWebHandoffReply({
        projectId,
        chatSessionId: hoffT1.session.chatSessionId,
        turnId: hoffT1.userTurn.turnId,
        replyText: "网页首轮结论：代号蓝鲸，预算上限保持零消费预检。",
      });
      assert.equal(hoffImport1.assistantTurn.executionOrigin, "web_handoff_import");
      assert.equal(hoffImport1.idempotent, false);

      // Idempotent re-import of identical reply does not duplicate
      const hoffImport1Dup = chat.importWebHandoffReply({
        projectId,
        chatSessionId: hoffT1.session.chatSessionId,
        turnId: hoffT1.userTurn.turnId,
        replyText: "网页首轮结论：代号蓝鲸，预算上限保持零消费预检。",
      });
      assert.equal(hoffImport1Dup.idempotent, true);

      const hoffT2 = await chat.sendTurn(
        {
          projectId,
          chatSessionId: hoffT1.session.chatSessionId,
          promptText: "追问：根据上轮网页结论列出三步检查表。",
          channelMode: "web_handoff",
          requestKey: "hoff_k2",
        },
        overview,
      );
      assert.equal(hoffT2.userTurn.contextTurnCount, 2);
      const hoffImport2 = chat.importWebHandoffReply({
        projectId,
        chatSessionId: hoffT1.session.chatSessionId,
        turnId: hoffT2.userTurn.turnId,
        replyText: "1. 核对蓝鲸文档；2. 确认非付费；3. 零消费预检。",
      });
      assert.equal(hoffImport2.session.turnCount, 4);
      assert.equal(hoffImport2.assistantTurn.executionOrigin, "web_handoff_import");

      // (c) Local draft: 2 dependent turns (0 external calls, responder call count unchanged!)
      const callsBeforeDraft = seenRequests.length;
      const draftT1 = await chat.sendTurn(
        {
          projectId,
          title: "本地草稿会话",
          modelId: "gemini-2.5-flash",
          promptText: "草稿首轮问题",
          attachmentPaths: [specMd],
          channelMode: "local_draft",
          requestKey: "draft_k1",
        },
        overview,
      );
      const draftT2 = await chat.sendTurn(
        {
          projectId,
          chatSessionId: draftT1.session.chatSessionId,
          promptText: "草稿追问：基于上一条问题展开。",
          channelMode: "local_draft",
          requestKey: "draft_k2",
        },
        overview,
      );
      assert.equal(draftT1.userTurn.executionOrigin, "local_draft");
      assert.equal(draftT1.userTurn.status, "draft");
      assert.equal(draftT2.userTurn.contextTurnCount, 1);
      assert.equal(seenRequests.length, callsBeforeDraft);
    } finally {
      adapter.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prevents duplicate submission on same requestKey & recovers stuck submitting turns to reconciling on restart", async () => {
    const tmp = makeTempDir("ai-hub-v19-idemp-");
    const store1 = new AiStudioStore(tmp);
    const adapter1 = new AiStudioAdapter(store1);
    const chat1 = new GeminiChatEngine(store1);
    let callCount = 0;
    try {
      const projectId = "proj_000000000003";
      const overview = makeVerifiedFreeOverview(adapter1, projectId);
      chat1.setControlledResponder(() => {
        callCount += 1;
        return { replyText: `唯一回复 #${callCount}` };
      });

      const first = await chat1.sendTurn(
        {
          projectId,
          modelId: "gemini-2.5-pro",
          promptText: "只发送一次的问题",
          channelMode: "direct_controlled",
          requestKey: "once_key_01",
        },
        overview,
      );
      const replay = await chat1.sendTurn(
        {
          projectId,
          chatSessionId: first.session.chatSessionId,
          modelId: "gemini-2.5-pro",
          promptText: "只发送一次的问题",
          channelMode: "direct_controlled",
          requestKey: "once_key_01",
        },
        overview,
      );
      assert.equal(callCount, 1);
      assert.equal(replay.idempotent, true);
      assert.equal(replay.assistantTurn?.turnId, first.assistantTurn?.turnId);

      // Simulate crash while turn is `submitting`
      store1
        .getDatabase()
        .prepare(
          `INSERT INTO aistudio_chat_turns (
            turn_id, chat_session_id, project_id, turn_index, request_key, role, content,
            attachments_json, execution_origin, status, model_id, account_alias, channel_mode,
            context_turn_count, context_attachment_count, estimated_input_tokens,
            referenced_turn_ids_json, created_at, updated_at
          ) VALUES (?, ?, ?, 99, 'stuck_req_99', 'user', '断线中断的问题', '[]',
            'direct_sidebar_chat', 'submitting', 'gemini-2.5-pro', 'acct-v19', 'direct_controlled',
            0, 0, 10, '[]', ?, ?)`,
        )
        .run("turn_deadbeef0001", first.session.chatSessionId, projectId, new Date().toISOString(), new Date().toISOString());
      adapter1.close();
      store1.close();

      // Reopen persisted DB -> stuck turn MUST become `reconciling` and NEVER auto-resubmit!
      const store2 = new AiStudioStore(tmp);
      const adapter2 = new AiStudioAdapter(store2);
      const chat2 = new GeminiChatEngine(store2);
      try {
        let reopenedCalls = 0;
        chat2.setControlledResponder(() => {
          reopenedCalls += 1;
          return { replyText: "不应该触发" };
        });
        const recoveredSession = chat2.getSession(projectId, first.session.chatSessionId);
        const stuck = recoveredSession.turns.find((t) => t.turnId === "turn_deadbeef0001");
        assert.equal(stuck?.status, "reconciling");

        const retry = await chat2.sendTurn(
          {
            projectId,
            chatSessionId: first.session.chatSessionId,
            promptText: "断线中断的问题",
            channelMode: "direct_controlled",
            requestKey: "stuck_req_99",
          },
          overview,
        );
        assert.equal(retry.idempotent, true);
        assert.equal(retry.userTurn.status, "reconciling");
        assert.equal(reopenedCalls, 0);
      } finally {
        adapter2.close();
        store2.close();
      }
    } finally {
      adapter1.close();
      store1.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("protects prior session context on model/account changes via explicit fork and supports atomic save + V08 single-reply share", async () => {
    const tmp = makeTempDir("ai-hub-v19-fork-share-");
    const store = new AiStudioStore(":memory:");
    const adapter = new AiStudioAdapter(store);
    const chat = new GeminiChatEngine(store);
    const hubDb = new HubDatabase(":memory:");
    try {
      const projectId = "proj_000000000004";
      const overview = makeVerifiedFreeOverview(adapter, projectId, "acct-alpha");
      chat.setControlledResponder((req) => ({
        replyText: req.priorTurns.length === 0 ? "REPLY_ONE_PRIVATE_CONTEXT" : "REPLY_TWO_SELECTED_FOR_SHARE",
      }));

      const t1 = await chat.sendTurn(
        {
          projectId,
          title: "原会话",
          modelId: "gemini-2.5-pro",
          promptText: "首轮私密问题",
          channelMode: "direct_controlled",
          requestKey: "fork_k1",
        },
        overview,
      );
      const t2 = await chat.sendTurn(
        {
          projectId,
          chatSessionId: t1.session.chatSessionId,
          promptText: "第二轮问题",
          channelMode: "direct_controlled",
          requestKey: "fork_k2",
        },
        overview,
      );

      // Silent model change MUST throw CONTEXT_PROTECTION_REQUIRED
      await assert.rejects(
        () =>
          chat.sendTurn(
            {
              projectId,
              chatSessionId: t1.session.chatSessionId,
              modelId: "gemini-2.5-flash",
              promptText: "换模型继续问",
              channelMode: "direct_controlled",
              requestKey: "fork_model_blocked",
            },
            overview,
          ),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.CONTEXT_PROTECTION_REQUIRED,
      );

      // Silent account change MUST throw ACCOUNT_MISMATCH
      await assert.rejects(
        () =>
          chat.sendTurn(
            {
              projectId,
              chatSessionId: t1.session.chatSessionId,
              accountAlias: "acct-beta",
              promptText: "换号继续问",
              channelMode: "direct_controlled",
              requestKey: "fork_acct_blocked",
            },
            overview,
          ),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.ACCOUNT_MISMATCH,
      );

      // Explicit forkSession: true creates clean forked session while preserving original session untouched!
      const forked = await chat.sendTurn(
        {
          projectId,
          chatSessionId: t1.session.chatSessionId,
          modelId: "gemini-2.5-flash",
          promptText: "在新分支中提问",
          channelMode: "local_draft",
          forkSession: true,
          requestKey: "fork_ok",
        },
        overview,
      );
      assert.equal(forked.forkedFromSessionId, t1.session.chatSessionId);
      assert.notEqual(forked.session.chatSessionId, t1.session.chatSessionId);
      assert.equal(forked.session.parentSessionId, t1.session.chatSessionId);
      assert.equal(forked.session.modelId, "gemini-2.5-flash");
      assert.equal(forked.session.turnCount, 1);

      const originalAfter = chat.getSession(projectId, t1.session.chatSessionId);
      assert.equal(originalAfter.modelId, "gemini-2.5-pro");
      assert.equal(originalAfter.turnCount, 4);

      // Save ONLY reply #2 atomically to .md with SHA-256 verification
      const outDir = path.join(tmp, "saved");
      const savedRes = chat.saveReply({
        projectId,
        chatSessionId: t1.session.chatSessionId,
        turnId: t2.assistantTurn!.turnId,
        outputDir: outDir,
        format: "md",
      });
      const filePath = path.join(outDir, savedRes.saved.fileName);
      assert.ok(fs.existsSync(filePath));
      const diskBytes = fs.readFileSync(filePath);
      const diskSha = crypto.createHash("sha256").update(diskBytes).digest("hex");
      assert.equal(diskSha, savedRes.saved.sha256);
      assert.ok(diskBytes.toString("utf8").includes("REPLY_TWO_SELECTED_FOR_SHARE"));
      assert.ok(!diskBytes.toString("utf8").includes("REPLY_ONE_PRIVATE_CONTEXT"));

      // V08 single-reply bounded share excludes Turn 1 & all other turns!
      const sharedRes = chat.shareSingleReply({
        hubDb,
        projectId,
        chatSessionId: t1.session.chatSessionId,
        turnId: t2.assistantTurn!.turnId,
        callerRole: "panel",
      });
      assert.equal(sharedRes.shared.share.items.length, 1);
      const received = receiveAgentShare({
        db: hubDb,
        shareRef: sharedRes.shared.share.shareRef,
        projectId,
      });
      const receivedText = JSON.stringify(received.bundle);
      assert.ok(receivedText.includes("REPLY_TWO_SELECTED_FOR_SHARE"));
      assert.ok(!receivedText.includes("REPLY_ONE_PRIVATE_CONTEXT"));
      assert.ok(!receivedText.includes("首轮私密问题"));

      // Agent role MUST NOT create share directly (V08 trust boundary)
      assert.throws(
        () =>
          chat.shareSingleReply({
            hubDb,
            projectId,
            chatSessionId: t1.session.chatSessionId,
            turnId: t2.assistantTurn!.turnId,
            callerRole: "agent",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.AUTH_REQUIRED,
      );
    } finally {
      hubDb.close();
      adapter.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
