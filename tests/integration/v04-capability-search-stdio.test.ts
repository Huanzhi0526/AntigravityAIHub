import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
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

describe("V04 (#24) stdio MCP hub_status capability search & Agent/panel parity", () => {
  it("exposes unified capabilityCatalog on hub_status, supports capabilityQuery/capabilityPlatform filters, and keeps same-name models separated", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v04-stdio-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v04-cwd-"));

    const client = new Client({ name: "v04-test-agent", version: "0.2.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd,
      env: buildIsolatedOfflineEnv(cwd),
      stderr: "pipe",
    });

    try {
      await client.connect(transport);

      // 1. Base hub_status exposes full 18-entry catalog summary
      const baseRes = await client.callTool({ name: "hub_status", arguments: {} });
      assert.ok(!baseRes.isError);
      const baseSnap = baseRes.structuredContent as unknown as HubSnapshot;
      assert.ok(baseSnap.capabilityCatalog);
      assert.equal(baseSnap.capabilityCatalog.summary.total, 18);
      assert.equal(baseSnap.capabilityCatalog.summary.byPlatform.colab, 4);
      assert.equal(baseSnap.capabilityCatalog.summary.byPlatform.flow, 5);
      assert.equal(baseSnap.capabilityCatalog.summary.byPlatform.aistudio, 9);
      assert.equal(baseSnap.capabilitySearchResults, undefined);
      assert.ok(getText(baseRes).includes("三平台能力目录：共 18 项"));

      // 2. Query "生图" returns BOTH aistudio:image and flow:image with same-name separation notice
      const imageRes = await client.callTool({
        name: "hub_status",
        arguments: { capabilityQuery: "生图" },
      });
      const imageSnap = imageRes.structuredContent as unknown as HubSnapshot;
      const imageIds = (imageSnap.capabilitySearchResults ?? []).map((e) => e.id);
      assert.ok(imageIds.includes("aistudio:image"));
      assert.ok(imageIds.includes("flow:image"));
      const imageText = getText(imageRes);
      assert.ok(imageText.includes("aistudio:image"));
      assert.ok(imageText.includes("flow:image"));
      assert.ok(imageText.includes("同名模型渠道提示（Nano Banana）"));
      assert.ok(imageText.includes("绝不自动切换"));

      // 3. Query "Nano Banana" filtered to flow returns only Flow entries
      const flowRes = await client.callTool({
        name: "hub_status",
        arguments: { capabilityQuery: "Nano Banana", capabilityPlatform: "flow" },
      });
      const flowSnap = flowRes.structuredContent as unknown as HubSnapshot;
      const flowMatches = flowSnap.capabilitySearchResults ?? [];
      assert.ok(flowMatches.length >= 1);
      assert.ok(flowMatches.every((e) => e.platform === "flow"));
      assert.ok(flowMatches.some((e) => e.id === "flow:image"));
      // Offline isolated env has no gflow-cli -> flow:image must honestly require repair
      const flowImg = flowMatches.find((e) => e.id === "flow:image")!;
      assert.equal(flowImg.manualExecutable, "repair_required");
      assert.equal(flowImg.canRunDirect, false);
      assert.ok(flowImg.blockedReason && flowImg.retestCondition);

      // 4. Query "配音" returns aistudio:speech
      const speechRes = await client.callTool({
        name: "hub_status",
        arguments: { capabilityQuery: "配音" },
      });
      const speechSnap = speechRes.structuredContent as unknown as HubSnapshot;
      const speech = (speechSnap.capabilitySearchResults ?? []).find((e) => e.id === "aistudio:speech");
      assert.ok(speech);
      assert.equal(speech.manualExecutable, "draft_only");
      assert.equal(speech.canRunDirect, false);
      assert.ok(getText(speechRes).includes("aistudio:speech"));

      // 5. Query "推理" returns aistudio:reasoning with Gemini Decision disclaimer
      const reasonRes = await client.callTool({
        name: "hub_status",
        arguments: { capabilityQuery: "推理" },
      });
      const reasonSnap = reasonRes.structuredContent as unknown as HubSnapshot;
      const reasoning = (reasonSnap.capabilitySearchResults ?? []).find(
        (e) => e.id === "aistudio:reasoning",
      );
      assert.ok(reasoning);
      assert.ok(reasoning.channelDisclaimer?.includes("Gemini Decision"));

      // 6. Query "算力" returns Colab entries
      const colabRes = await client.callTool({
        name: "hub_status",
        arguments: { capabilityQuery: "算力" },
      });
      const colabSnap = colabRes.structuredContent as unknown as HubSnapshot;
      assert.ok((colabSnap.capabilitySearchResults ?? []).some((e) => e.id === "colab:usage"));

      // 7. hub_open routes Agent targetToolId directly to the matching platform tab
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { targetToolId: "aistudio:speech" },
      });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      assert.equal(openSnap.session.activeTab, "aistudio");
      assert.equal(openSnap.session.targetToolId, "aistudio:speech");

      // 8. Strict schema rejects unknown arguments on hub_status
      const invalidRes = await client.callTool({
        name: "hub_status",
        arguments: { unknownParam: true },
      });
      assert.equal(invalidRes.isError, true);
    } finally {
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
