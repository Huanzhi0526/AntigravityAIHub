import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { hasDiagnosticsRedirectCopy } from "../../src/capabilities/index.js";
import type { HubSnapshot } from "../../src/shared/index.js";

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
      upper.startsWith("AI_HUB_GFLOW_") ||
      upper.startsWith("AI_HUB_FLOW_")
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

function getText(result: { content?: unknown }): string {
  const list = Array.isArray(result.content) ? result.content : [];
  const first = list[0] as { text?: string } | undefined;
  return first?.text ?? "";
}

describe("R01 (#49) stdio MCP 端到端：空参打开、五态同报与草稿换号隔离", () => {
  it("hub_open({}) 与 hub_status 输出一致的 18 项五态与唯一下一步，且无诊断页跳板文案", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r01-stdio-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r01-cwd-"));

    const client = new Client({ name: "r01-test-agent", version: "0.3.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd,
      env: buildIsolatedOfflineEnv(cwd),
      stderr: "pipe",
    });

    try {
      await client.connect(transport);

      // 1. 空参打开 hub_open({})
      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      assert.ok(!openRes.isError);
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const openText = getText(openRes);
      assert.ok(openSnap.capabilityCatalog);
      assert.equal(openSnap.capabilityCatalog.summary.total, 18);
      assert.ok(openSnap.capabilityCatalog.summary.byReadiness);
      assert.ok(openText.includes("五态：未装"));
      assert.ok(openText.includes("唯一下一步："));

      // 2. hub_status 与 hub_open 对同一项能力的五态和唯一下一步完全一致
      const statusRes = await client.callTool({ name: "hub_status", arguments: {} });
      assert.ok(!statusRes.isError);
      const statusSnap = statusRes.structuredContent as unknown as HubSnapshot;
      assert.equal(statusSnap.capabilityCatalog?.summary.total, 18);

      const statusEntries = statusSnap.capabilityCatalog!.entries;
      for (const openEntry of openSnap.capabilityCatalog.entries) {
        const statusEntry = statusEntries.find((e) => e.id === openEntry.id)!;
        assert.ok(statusEntry);
        assert.equal(openEntry.readinessState, statusEntry.readinessState);
        assert.equal(openEntry.primaryNextStep?.kind, statusEntry.primaryNextStep?.kind);
        assert.equal(openEntry.primaryNextStep?.label, statusEntry.primaryNextStep?.label);
        assert.equal(hasDiagnosticsRedirectCopy(openEntry.primaryNextStep?.label), false);
        assert.equal(hasDiagnosticsRedirectCopy(openEntry.primaryNextStep?.reason), false);
      }

      // 3. 在隔离无 gflow-cli 环境下，flow:image 为 not_installed，aistudio:chat 为 blocked
      const flowImgRes = await client.callTool({
        name: "hub_status",
        arguments: { capabilityQuery: "Nano Banana", capabilityPlatform: "flow" },
      });
      const flowImgSnap = flowImgRes.structuredContent as unknown as HubSnapshot;
      const flowImg = flowImgSnap.capabilitySearchResults?.find((e) => e.id === "flow:image");
      assert.ok(flowImg);
      assert.equal(flowImg.readinessState, "not_installed");
      assert.equal(flowImg.primaryNextStep?.kind, "install_and_connect");
      assert.ok(getText(flowImgRes).includes("五态：未装（not_installed）"));
      assert.ok(getText(flowImgRes).includes("唯一下一步：安装并连接 Flow"));

      const aiChatRes = await client.callTool({
        name: "hub_status",
        arguments: { capabilityQuery: "对话" },
      });
      const aiChatSnap = aiChatRes.structuredContent as unknown as HubSnapshot;
      const aiChat = aiChatSnap.capabilitySearchResults?.find((e) => e.id === "aistudio:chat");
      assert.ok(aiChat);
      assert.equal(aiChat.readinessState, "blocked");
      assert.equal(aiChat.primaryNextStep?.kind, "blocked_explain");
      assert.ok(getText(aiChatRes).includes("五态：明确受阻（blocked）"));

      // 4. 草稿跨账号隔离 & 重开恢复（使用真实工具名 hub_app_global_draft / hub_handoff）
      const saveAlpha = await client.callTool({
        name: "hub_app_global_draft",
        arguments: {
          action: "save_global_draft",
          accountAlias: "acct_alpha",
          globalPlatform: "flow",
          toolId: "image",
          title: "Alpha Stdio 草稿",
          promptText: "验证 Stdio 草稿重开恢复与换号隔离",
          sharedWithAgent: true,
        },
      });
      assert.ok(!saveAlpha.isError);
      const savedDraftId = (saveAlpha.structuredContent as { globalDraft?: { draftId?: string } })
        .globalDraft?.draftId;
      assert.ok(savedDraftId);

      // Agent 端同一账号 acct_alpha 可读回共享草稿
      const listAlphaAgent = await client.callTool({
        name: "hub_handoff",
        arguments: { action: "list_global_drafts", accountAlias: "acct_alpha" },
      });
      assert.ok(!listAlphaAgent.isError);
      const alphaDrafts = (listAlphaAgent.structuredContent as { globalDrafts?: Array<{ draftId: string }> })
        .globalDrafts ?? [];
      assert.deepEqual(alphaDrafts.map((d) => d.draftId), [savedDraftId]);

      // 切换到 acct_beta 看不到 acct_alpha 草稿（面板和 Agent 均隔离）
      const listBeta = await client.callTool({
        name: "hub_app_global_draft",
        arguments: { action: "list_global_drafts", accountAlias: "acct_beta" },
      });
      assert.ok(!listBeta.isError);
      const betaDrafts = (listBeta.structuredContent as { globalDrafts?: Array<{ draftId: string }> })
        .globalDrafts ?? [];
      assert.equal(betaDrafts.length, 0);

      const getCrossAccount = await client.callTool({
        name: "hub_handoff",
        arguments: { action: "get_global_draft", accountAlias: "acct_beta", draftId: savedDraftId },
      });
      assert.equal(Boolean(getCrossAccount.isError), true);
    } finally {
      await client.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
