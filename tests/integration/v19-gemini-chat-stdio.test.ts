import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type {
  AgentShareBundleView,
  AiStudioChatPreSendDisclosure,
  AiStudioChatSaveReplyResult,
  AiStudioChatSessionDetail,
  AiStudioChatSessionSummary,
  AiStudioChatShareReplyResult,
  AiStudioChatTurnView,
  HubSnapshot,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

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

describe("V19 (#39) Gemini multi-turn chat over packaged stdio MCP server", () => {
  it("supports create/preview/2-turn web handoff/local draft/fork/save/V08 single-reply share with strict trust boundary and zero paid fallback", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v19-stdio-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const workspaceDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    const notePath = path.join(workspaceDir, "analysis-brief.md");
    const unselectedPath = path.join(workspaceDir, "unselected.md");
    fs.writeFileSync(notePath, "# Analysis Brief\nProject codename: Starling\n", "utf8");
    fs.writeFileSync(unselectedPath, "DO_NOT_INCLUDE_FILE", "utf8");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(homeDir),
    });
    const client = new Client({ name: "v19-stdio-test", version: "1.0.0" });
    await client.connect(transport);

    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: workspaceDir, projectAlias: "v19-stdio-demo" },
      });
      const openSnap = openRes.structuredContent as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;

      // Sync free-tier Playground observation
      await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "sync_observation",
          projectId,
          expectedAccountAlias: "acct-stdio",
          accountAlias: "acct-stdio",
          selectedModel: "gemini-2.5-pro",
          pageMode: "playground_normal",
          observedPageUrl: "https://aistudio.google.com/prompts/new_chat",
          billingIndicator: "free_tier",
          pageStructureVerified: true,
        },
      });

      // Panel approves workspaceDir in project policy before Agent attaches files
      const propWs = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "Approve V19 chat attachment directory",
          changes: {
            accountAlias: "acct-stdio",
            allowedPlatforms: ["aistudio"],
            allowedActions: ["aistudio:analyze"],
            addAllowedInputDirs: [{ path: workspaceDir, label: "对话素材目录" }],
          },
        },
      });
      assert.equal(Boolean(propWs.isError), false);
      const propWsData = (
        propWs.structuredContent as {
          result: { proposal: { proposalId: string; basePolicyVersion: number } };
        }
      ).result;
      const panelRead = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: { projectId, decision: "approve" },
      });
      const panelSnap = (panelRead.structuredContent as { snapshot: HubSnapshot }).snapshot;
      const pendingWs = panelSnap.policy.pendingProposals.find(
        (p) => p.proposalId === propWsData.proposal.proposalId,
      )!;
      const confWs = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          proposalId: propWsData.proposal.proposalId,
          basePolicyVersion: propWsData.proposal.basePolicyVersion,
          decision: "approve",
          challengeToken: pendingWs.challengeToken,
        },
      });
      assert.equal(Boolean(confWs.isError), false);

      // Verify preview discloses account, model, explicit attachments only, zero paid API fallback
      const prevRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "chat_preview_turn",
          projectId,
          targetModel: "gemini-2.5-pro",
          systemInstruction: "只基于显式附件作答",
          promptText: "识别代号",
          attachmentPaths: [notePath],
          chatMode: "web_handoff",
        },
      });
      assert.equal(prevRes.isError, false, JSON.stringify(prevRes.content));
      const disclosure = (
        prevRes.structuredContent as { chatDisclosure: AiStudioChatPreSendDisclosure }
      ).chatDisclosure;
      assert.equal(disclosure.accountAlias, "acct-stdio");
      assert.equal(disclosure.attachedFiles.length, 1);
      assert.equal(disclosure.paidApiFallbackCount, 0);
      assert.equal(disclosure.otherSessionsExcluded, true);
      assert.ok(!JSON.stringify(disclosure).includes("unselected.md"));

      // Create session via hub_handoff
      const createRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "chat_create_session",
          projectId,
          title: "Starling 多轮会话",
          targetModel: "gemini-2.5-pro",
          chatMode: "web_handoff",
          systemInstruction: "保持简洁。",
        },
      });
      assert.equal(createRes.isError, false);
      const created = (
        createRes.structuredContent as { chatSession: AiStudioChatSessionDetail }
      ).chatSession;
      assert.ok(created.chatSessionId.startsWith("chat_"));

      // Turn 1 (web_handoff -> waiting_handoff)
      const t1Res = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "chat_send_turn",
          projectId,
          chatSessionId: created.chatSessionId,
          promptText: "首轮：分析 analysis-brief.md 中的代号",
          attachmentPaths: [notePath],
          chatMode: "web_handoff",
          requestKey: "stdio_t1",
        },
      });
      assert.equal(t1Res.isError, false);
      const t1Turn = (t1Res.structuredContent as { chatTurn: AiStudioChatTurnView }).chatTurn;
      assert.equal(t1Turn.status, "waiting_handoff");
      assert.equal(t1Turn.executionOrigin, "web_handoff_import");

      // Duplicate requestKey MUST be idempotent
      const t1Dup = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "chat_send_turn",
          projectId,
          chatSessionId: created.chatSessionId,
          promptText: "首轮：分析 analysis-brief.md 中的代号",
          chatMode: "web_handoff",
          requestKey: "stdio_t1",
        },
      });
      assert.equal((t1Dup.structuredContent as { idempotent: boolean }).idempotent, true);

      // Import Turn 1 reply
      const imp1Res = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "chat_import_reply",
          projectId,
          chatSessionId: created.chatSessionId,
          turnId: t1Turn.turnId,
          replyText: "TURN1_SECRET_CONTEXT: 代号为 Starling。",
        },
      });
      assert.equal(imp1Res.isError, false);

      // Turn 2 follow-up referencing Turn 1
      const t2Res = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "chat_send_turn",
          projectId,
          chatSessionId: created.chatSessionId,
          promptText: "追问：基于上一轮 Starling 结论给出验收建议",
          chatMode: "web_handoff",
          requestKey: "stdio_t2",
        },
      });
      assert.equal(t2Res.isError, false);
      const t2Turn = (t2Res.structuredContent as { chatTurn: AiStudioChatTurnView }).chatTurn;
      assert.equal(t2Turn.contextTurnCount, 2);
      assert.ok(t2Turn.referencedTurnIds.includes(t1Turn.turnId));

      const imp2Res = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "chat_import_reply",
          projectId,
          chatSessionId: created.chatSessionId,
          turnId: t2Turn.turnId,
          replyText: "TURN2_SELECTED_SUMMARY: 建议先执行零消费预检。",
        },
      });
      assert.equal(imp2Res.isError, false);
      const t2Reply = (
        imp2Res.structuredContent as { chatAssistantTurn: AiStudioChatTurnView }
      ).chatAssistantTurn;

      // Silent model change blocked with CONTEXT_PROTECTION_REQUIRED
      const blockedModelRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "chat_send_turn",
          projectId,
          chatSessionId: created.chatSessionId,
          targetModel: "gemini-2.5-flash",
          promptText: "尝试静默换模型",
          chatMode: "local_draft",
          requestKey: "stdio_model_block",
        },
      });
      assert.equal(blockedModelRes.isError, true);
      assert.equal(
        (blockedModelRes.structuredContent as { error: { code: string } }).error.code,
        "CONTEXT_PROTECTION_REQUIRED",
      );

      // Explicit fork preserves original session
      const forkRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "chat_fork_session",
          projectId,
          chatSessionId: created.chatSessionId,
          targetModel: "gemini-2.5-flash",
          chatMode: "local_draft",
        },
      });
      assert.equal(forkRes.isError, false);
      const forkedSession = (
        forkRes.structuredContent as { chatSession: AiStudioChatSessionDetail }
      ).chatSession;
      assert.equal(forkedSession.parentSessionId, created.chatSessionId);
      assert.equal(forkedSession.modelId, "gemini-2.5-flash");

      // List sessions & verify snapshot includes compact aistudioChatSessions
      const listRes = await client.callTool({
        name: "hub_handoff",
        arguments: { action: "chat_list_sessions", projectId },
      });
      const listed = (
        listRes.structuredContent as {
          chatSessions: AiStudioChatSessionSummary[];
          snapshot: HubSnapshot;
        }
      );
      assert.equal(listed.chatSessions.length, 2);
      assert.equal(listed.snapshot.aistudioChatSessions?.length, 2);

      // Save Turn 2 reply atomically and verify SHA-256
      const saveRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "chat_save_reply",
          projectId,
          chatSessionId: created.chatSessionId,
          turnId: t2Reply.turnId,
          saveFormat: "md",
        },
      });
      assert.equal(saveRes.isError, false, JSON.stringify(saveRes.content));
      const saved = (saveRes.structuredContent as { chatSaveResult: AiStudioChatSaveReplyResult })
        .chatSaveResult;
      const savedDiskPath = path.join(dataDir, "toolbox-outputs", "gemini-chats", saved.fileName);
      assert.ok(fs.existsSync(savedDiskPath));
      const diskSha = crypto
        .createHash("sha256")
        .update(fs.readFileSync(savedDiskPath))
        .digest("hex");
      assert.equal(diskSha, saved.sha256);

      // V08 trust boundary: Agent calling hub_handoff(chat_share_reply) MUST be rejected
      const agentShareAttempt = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "chat_share_reply",
          projectId,
          chatSessionId: created.chatSessionId,
          turnId: t2Reply.turnId,
        },
      });
      assert.equal(agentShareAttempt.isError, true);
      assert.equal(
        (agentShareAttempt.structuredContent as { error: { code: string } }).error.code,
        "AUTH_REQUIRED",
      );

      // Panel calling hub_app_aistudio_chat(chat_share_reply) succeeds & shares ONLY Turn 2!
      const panelShareRes = await client.callTool({
        name: "hub_app_aistudio_chat",
        arguments: {
          action: "chat_share_reply",
          projectId,
          chatSessionId: created.chatSessionId,
          turnId: t2Reply.turnId,
        },
      });
      assert.equal(panelShareRes.isError, false, JSON.stringify(panelShareRes.content));
      const shared = (
        panelShareRes.structuredContent as { chatShareResult: AiStudioChatShareReplyResult }
      ).chatShareResult;
      assert.equal(shared.share.items.length, 1);

      const receiveRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "receive_agent_share",
          projectId,
          shareRef: shared.share.shareRef,
        },
      });
      assert.equal(receiveRes.isError, false);
      const bundle = (
        receiveRes.structuredContent as { agentShareReceive: { bundle: AgentShareBundleView } }
      ).agentShareReceive.bundle;
      assert.ok(JSON.stringify(bundle).includes("TURN2_SELECTED_SUMMARY"));
      assert.ok(!JSON.stringify(bundle).includes("TURN1_SECRET_CONTEXT"));
    } finally {
      await client.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
