import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  detectSensitivePatterns,
  type AiStudioChatMemberExecuteResult,
  type AiStudioChatMemberOverviewStatus,
  type AiStudioChatSessionDetail,
  type AiStudioChatShareReplyResult,
  type HubSnapshot,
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

describe("R21 (#69) Gemini continuous chat over packaged stdio MCP server", () => {
  it("keeps Agent & panel parity on R04/R20 production block, prohibited channel rejection, strict schema, and single-reply handoff", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r21-stdio-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const workspaceDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(homeDir),
    });
    const client = new Client({ name: "r21-stdio-test", version: "1.0.0" });
    await client.connect(transport);

    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: workspaceDir, projectAlias: "r21-stdio-demo" },
      });
      const openSnap = openRes.structuredContent as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;
      assert.equal(openSnap.aistudioMemberChatStatus?.productionUnlocked, false);
      assert.equal(openSnap.aistudioMemberChatStatus?.r04Verdict, "blocked");
      assert.equal(openSnap.aistudioMemberChatStatus?.paidApiFallbackCount, 0);
      assert.equal(openSnap.aistudioMemberChatStatus?.loopbackBridgeFallbackCount, 0);

      // Agent entry: chat_member_status
      const agentStatusRes = await client.callTool({
        name: "hub_handoff",
        arguments: { platform: "aistudio", action: "chat_member_status", projectId },
      });
      assert.equal(agentStatusRes.isError, false);
      const agentStatus = (
        agentStatusRes.structuredContent as { memberChatStatus: AiStudioChatMemberOverviewStatus }
      ).memberChatStatus;
      assert.equal(agentStatus.productionUnlocked, false);
      assert.equal(agentStatus.r20State, "r04_blocked");
      assert.equal(agentStatus.preUploadGateReady, false);
      assert.equal(agentStatus.preSubmitGateReady, false);

      // Panel entry parity: hub_app_aistudio_chat -> chat_member_status
      const panelStatusRes = await client.callTool({
        name: "hub_app_aistudio_chat",
        arguments: { action: "chat_member_status", projectId },
      });
      assert.equal(panelStatusRes.isError, false);
      const panelStatus = (
        panelStatusRes.structuredContent as { memberChatStatus: AiStudioChatMemberOverviewStatus }
      ).memberChatStatus;
      assert.equal(panelStatus.r20State, agentStatus.r20State);
      assert.equal(panelStatus.productionUnlocked, agentStatus.productionUnlocked);

      // Production chat_member_send_turn MUST fail closed on BOTH entries (zero fallback!)
      const sendAgentRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "chat_member_send_turn",
          projectId,
          promptText: "尝试生产直连",
          targetModel: "gemini-2.5-pro",
        },
      });
      assert.equal(sendAgentRes.isError, true);
      const execOut = (
        sendAgentRes.structuredContent as {
          memberChatExecuteResult: AiStudioChatMemberExecuteResult;
        }
      ).memberChatExecuteResult;
      assert.equal(execOut.blockedByGate, true);
      assert.equal(execOut.sentToRemote, false);
      assert.equal(execOut.externalUploadCount, 0);
      assert.equal(execOut.paidApiFallbackCount, 0);
      assert.equal(execOut.loopbackBridgeFallbackCount, 0);

      // Prohibited executionChannel MUST be rejected
      const badChanRes = await client.callTool({
        name: "hub_app_aistudio_chat",
        arguments: {
          action: "chat_member_send_turn",
          projectId,
          promptText: "尝试降级到付费 API",
          executionChannel: "developer_api",
        },
      });
      assert.equal(badChanRes.isError, true);
      const badExec = (
        badChanRes.structuredContent as {
          memberChatExecuteResult: AiStudioChatMemberExecuteResult;
        }
      ).memberChatExecuteResult;
      assert.equal(badExec.blockedByGate, true);
      assert.equal(badExec.sentToRemote, false);
      assert.equal(badExec.paidApiFallbackCount, 0);

      // Strict schema rejects unknown bypass flags
      const strictRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "chat_member_send_turn",
          projectId,
          promptText: "绕过测试",
          bypassR04Gate: true,
        },
      });
      assert.equal(strictRes.isError, true);

      // Two-turn continuity + single-reply Agent share parity (excludes Turn 1, grantsNewSpendAuth=false)
      await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "sync_observation",
          projectId,
          expectedAccountAlias: "acct-r21-stdio",
          accountAlias: "acct-r21-stdio",
          selectedModel: "gemini-2.5-pro",
          pageMode: "playground_normal",
          observedPageUrl: "https://aistudio.google.com/prompts/new_chat",
          billingIndicator: "free_tier",
          pageStructureVerified: true,
        },
      });
      const createRes = await client.callTool({
        name: "hub_app_aistudio_chat",
        arguments: {
          action: "chat_create_session",
          projectId,
          targetModel: "gemini-2.5-pro",
          systemInstruction: "双轮验证指令",
          chatMode: "web_handoff",
        },
      });
      const sess = (createRes.structuredContent as { chatSession: AiStudioChatSessionDetail })
        .chatSession;

      const u1 = await client.callTool({
        name: "hub_app_aistudio_chat",
        arguments: {
          action: "chat_send_turn",
          projectId,
          chatSessionId: sess.chatSessionId,
          promptText: "第1轮：代号 Osprey-21",
          chatMode: "web_handoff",
          requestKey: "r21-stdio-t1",
        },
      });
      const u1TurnId = (u1.structuredContent as { chatTurn: { turnId: string } }).chatTurn.turnId;
      await client.callTool({
        name: "hub_app_aistudio_chat",
        arguments: {
          action: "chat_import_reply",
          projectId,
          chatSessionId: sess.chatSessionId,
          turnId: u1TurnId,
          replyText: "第1轮历史回答：秘密词仅限第1轮",
        },
      });

      const u2 = await client.callTool({
        name: "hub_app_aistudio_chat",
        arguments: {
          action: "chat_send_turn",
          projectId,
          chatSessionId: sess.chatSessionId,
          promptText: "第2轮：引用第1轮代号",
          chatMode: "web_handoff",
          requestKey: "r21-stdio-t2",
        },
      });
      const u2TurnId = (u2.structuredContent as { chatTurn: { turnId: string } }).chatTurn.turnId;
      const a2 = await client.callTool({
        name: "hub_app_aistudio_chat",
        arguments: {
          action: "chat_import_reply",
          projectId,
          chatSessionId: sess.chatSessionId,
          turnId: u2TurnId,
          replyText: "第2轮新增回答：已引用 Osprey-21",
        },
      });
      const a2TurnId = (a2.structuredContent as { chatAssistantTurn: { turnId: string } })
        .chatAssistantTurn.turnId;

      const shareRes = await client.callTool({
        name: "hub_app_aistudio_chat",
        arguments: {
          action: "chat_share_reply",
          projectId,
          chatSessionId: sess.chatSessionId,
          turnId: a2TurnId,
        },
      });
      assert.equal(shareRes.isError, false);
      const shared = (shareRes.structuredContent as { chatShareResult: AiStudioChatShareReplyResult })
        .chatShareResult;
      assert.equal(shared.share.grantsNewSpendAuth, false);
      assert.equal(shared.share.items.length, 1);
      assert.ok(shared.share.items[0]!.contentExcerpt?.includes("第2轮新增回答"));
      assert.ok(!JSON.stringify(shared.share).includes("秘密词仅限第1轮"));

      assert.equal(detectSensitivePatterns(JSON.stringify(agentStatusRes.structuredContent)).length, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(sendAgentRes.structuredContent)).length, 0);
    } finally {
      await client.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
