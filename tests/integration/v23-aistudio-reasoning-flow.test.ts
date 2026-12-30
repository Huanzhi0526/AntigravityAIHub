import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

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

describe("V23 (#43) stdio MCP reasoning, scoring & developer tools flow", () => {
  it("supports models, reconcile, run, security rejections, unknown billing handoff, export & strict schema", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-v23-stdio-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const exportDir = path.join(dataDir, "outputs", "reasoning-out");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
      cwd: isolatedHome,
    });
    const client = new Client(
      { name: "v23-stdio-test", version: "0.2.0" },
      { capabilities: {} },
    );

    try {
      await client.connect(transport);

      // 1. List models
      const modelsRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_models",
        },
      });
      assert.equal(modelsRes.isError, false);
      const modelsBody = modelsRes.structuredContent as {
        reasoningModels: Array<{
          modelId: string;
          category: string;
          isOptionalExample: boolean;
          isReleaseGate: boolean;
        }>;
      };
      const decision = modelsBody.reasoningModels.find((m) => m.modelId === "gemini-decision");
      assert.ok(decision);
      assert.equal(decision.category, "dedicated_decision");
      assert.equal(decision.isOptionalExample, true);
      assert.equal(decision.isReleaseGate, false);

      // 2. Reconcile incompatible config on model switch
      const reconcileRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_reconcile_config",
          fromModelId: "gemini-2.5-pro",
          targetModel: "gemini-decision",
          reasoningConfig: {
            thinkingBudget: 1024,
            temperature: 0.4,
            decisionMatrixMode: "weighted",
            enabledTools: ["structured_output", "google_search", "code_execution"],
          },
        },
      });
      assert.equal(reconcileRes.isError, false);
      const recBody = reconcileRes.structuredContent as {
        reasoningReconciled: {
          effectiveTools: string[];
          strippedParams: Array<{ name: string }>;
          strippedTools: Array<{ name: string }>;
        };
      };
      assert.deepEqual(recBody.reasoningReconciled.effectiveTools, ["structured_output"]);
      assert.equal(recBody.reasoningReconciled.strippedParams.length, 2);
      assert.equal(recBody.reasoningReconciled.strippedTools.length, 2);

      // 3. Unknown billing state redirects to web_handoff with zero paid API fallback
      const unknownRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_run",
          targetModel: "gemini-2.5-pro",
          title: "计费未知转接测试",
          reasoningConditions: ["预算未知"],
        },
      });
      const unknownBody = unknownRes.structuredContent as {
        reasoningRun: {
          executionRoute: string;
          paidApiFallbackCount: number;
          downstreamBlocked: boolean;
        };
      };
      assert.equal(unknownBody.reasoningRun.executionRoute, "web_handoff");
      assert.equal(unknownBody.reasoningRun.paidApiFallbackCount, 0);
      assert.equal(unknownBody.reasoningRun.downstreamBlocked, true);

      // 4. Controlled verified run with schema + citation + atomic export
      const runRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_run",
          targetModel: "gemini-2.5-pro",
          title: "受控方案评审",
          reasoningBillingStateOverride: "free_tier_verified",
          reasoningConfig: {
            structuredOutputSchema: {
              type: "object",
              required: ["modelId", "summary"],
              properties: {
                modelId: { type: "string" },
                summary: { type: "string" },
              },
            },
            enabledTools: ["structured_output", "google_search"],
          },
          reasoningConditions: ["零真实消费"],
          reasoningEvidenceCriteria: ["具备来源引用"],
          reasoningScoringRubric: [{ key: "safety", label: "安全性", weight: 100 }],
          reasoningCitations: [
            { sourceRef: "spec:#43", excerpt: "区分普通推理与专门决策", claimLink: "验收标准" },
          ],
          reasoningToolProposals: [{ toolName: "local_criteria_score" }],
        },
      });
      assert.equal(runRes.isError, false);
      const runBody = runRes.structuredContent as {
        reasoningRun: {
          runId: string;
          schemaValid: boolean;
          downstreamBlocked: boolean;
          citationsCount: number;
          grantsNewSpendAuth: boolean;
        };
      };
      assert.equal(runBody.reasoningRun.schemaValid, true);
      assert.equal(runBody.reasoningRun.downstreamBlocked, false);
      assert.equal(runBody.reasoningRun.citationsCount, 1);
      assert.equal(runBody.reasoningRun.grantsNewSpendAuth, false);

      const exportRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_export",
          reasoningRunId: runBody.reasoningRun.runId,
          reasoningExportDir: exportDir,
        },
      });
      assert.equal(exportRes.isError, false);
      const exportBody = exportRes.structuredContent as {
        reasoningExport: { filePath: string; sha256: string };
      };
      assert.equal(fs.existsSync(exportBody.reasoningExport.filePath), true);
      assert.equal(exportBody.reasoningExport.sha256.length, 64);

      // 5. Unauthorized tool proposal hard-rejected
      const unauthRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_run",
          targetModel: "gemini-2.5-pro",
          reasoningBillingStateOverride: "free_tier_verified",
          reasoningToolProposals: [{ toolName: "shell_exec", args: { cmd: "id" } }],
        },
      });
      assert.equal(unauthRes.isError, true);
      const unauthBody = unauthRes.structuredContent as {
        reasoningRun: { downstreamBlocked: boolean; errorCode: string; grantsNewSpendAuth: boolean };
      };
      assert.equal(unauthBody.reasoningRun.downstreamBlocked, true);
      assert.equal(unauthBody.reasoningRun.errorCode, "UNAUTHORIZED_TOOL_CALL");
      assert.equal(unauthBody.reasoningRun.grantsNewSpendAuth, false);

      // 6. Malformed structured output hard-blocks downstream
      const badSchemaRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_run",
          targetModel: "gemini-2.5-pro",
          reasoningBillingStateOverride: "free_tier_verified",
          reasoningConfig: {
            structuredOutputSchema: {
              type: "object",
              required: ["decision"],
            },
          },
          reasoningRawOutput: "{broken-json",
        },
      });
      assert.equal(badSchemaRes.isError, true);
      const badBody = badSchemaRes.structuredContent as {
        reasoningRun: { schemaValid: boolean; downstreamBlocked: boolean; errorCode: string };
      };
      assert.equal(badBody.reasoningRun.schemaValid, false);
      assert.equal(badBody.reasoningRun.downstreamBlocked, true);
      assert.equal(badBody.reasoningRun.errorCode, "STRUCTURED_OUTPUT_INVALID");

      // 7. Snapshot exposes compact aistudioReasoningRuns list
      const listRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_list_runs",
        },
      });
      assert.equal(listRes.isError, false);
      const listBody = listRes.structuredContent as {
        reasoningRuns: Array<{ runId: string }>;
        snapshot: { aistudioReasoningRuns?: Array<{ runId: string }> };
      };
      assert.ok(listBody.reasoningRuns.length >= 4);
      assert.ok((listBody.snapshot.aistudioReasoningRuns?.length ?? 0) >= 4);

      // 8. hub_handoff remains .strict()
      const strictRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "reasoning_models",
          unexpectedUnknownField: "nope",
        },
      });
      assert.equal(strictRes.isError, true);
    } finally {
      await client.close();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
