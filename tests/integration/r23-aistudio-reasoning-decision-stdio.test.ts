import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { detectSensitivePatterns } from "../../src/shared/index.js";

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

describe("R23 (#71) stdio MCP reasoning & dedicated decision gating parity", () => {
  it("enforces R04/R20 gate, blocks ordinary-chat substitution, and enforces strict schema via bundled stdio MCP", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r23-stdio-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
      cwd: isolatedHome,
    });
    const client = new Client(
      { name: "r23-stdio-test", version: "0.2.0" },
      { capabilities: {} },
    );

    try {
      await client.connect(transport);

      // 1. Agent entry: dedicated decision model eligibility is blocked in production by R04/R20
      const eligRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_decision_eligibility",
          targetModel: "gemini-decision",
        },
      });
      assert.equal(eligRes.isError, true);
      const eligBody = eligRes.structuredContent as {
        ok: boolean;
        decisionEligibility: {
          requestedModelId: string;
          status: string;
          allowed: boolean;
          productionUnlocked: boolean;
          fallbackToOrdinaryChatAllowed: boolean;
          paidApiFallbackCount: number;
          liveOnlineStatus: string;
        };
      };
      assert.equal(eligBody.ok, false);
      assert.equal(eligBody.decisionEligibility.status, "blocked");
      assert.equal(eligBody.decisionEligibility.allowed, false);
      assert.equal(eligBody.decisionEligibility.productionUnlocked, false);
      assert.equal(eligBody.decisionEligibility.fallbackToOrdinaryChatAllowed, false);
      assert.equal(eligBody.decisionEligibility.paidApiFallbackCount, 0);
      assert.equal(eligBody.decisionEligibility.liveOnlineStatus, "NOT_RUN");

      // 2. Substitution attempt with ordinary Gemini chat model is hard-blocked
      const subRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_decision_eligibility",
          targetModel: "gemini-decision",
          reasoningSubstituteModelId: "gemini-2.5-pro",
        },
      });
      assert.equal(subRes.isError, true);
      const subBody = subRes.structuredContent as {
        decisionEligibility: { errorCode: string; status: string };
      };
      assert.equal(subBody.decisionEligibility.status, "blocked");
      assert.equal(
        subBody.decisionEligibility.errorCode,
        "DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED",
      );

      // 3. Multi-option compare via Agent entry stays blocked in production with zero fake scores
      const cmpRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_compare_member",
          reasoningMemberMode: "dedicated_decision",
          targetModel: "gemini-decision",
          reasoningOptions: [
            { optionId: "a", label: "方案 A", summary: "低风险" },
            { optionId: "b", label: "方案 B", summary: "高改造" },
          ],
          reasoningCriteria: [{ key: "risk", label: "风险", weight: 100 }],
        },
      });
      assert.equal(cmpRes.isError, true);
      const cmpBody = cmpRes.structuredContent as {
        reasoningMemberRun: {
          status: string;
          actualModelId: string | null;
          evaluations: unknown[];
          paidApiFallbackCount: number;
          fallbackToOrdinaryChatUsed: boolean;
        };
      };
      assert.equal(cmpBody.reasoningMemberRun.status, "blocked");
      assert.equal(cmpBody.reasoningMemberRun.actualModelId, null);
      assert.equal(cmpBody.reasoningMemberRun.evaluations.length, 0);
      assert.equal(cmpBody.reasoningMemberRun.paidApiFallbackCount, 0);
      assert.equal(cmpBody.reasoningMemberRun.fallbackToOrdinaryChatUsed, false);

      // 4. List runs reflects persisted blocked record
      const listRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_member_list_runs",
        },
      });
      assert.equal(listRes.isError, false);
      const listBody = listRes.structuredContent as {
        reasoningMemberRuns: Array<{ status: string }>;
      };
      assert.ok(listBody.reasoningMemberRuns.length >= 1);

      // 5. Strict schema rejects unauthorized bypass fields
      const badRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_decision_eligibility",
          forceUnlockDedicatedDecision: true,
        },
      });
      assert.equal(badRes.isError, true);

      assert.equal(detectSensitivePatterns(JSON.stringify({ eligBody, subBody, cmpBody })).length, 0);
    } finally {
      await client.close();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
