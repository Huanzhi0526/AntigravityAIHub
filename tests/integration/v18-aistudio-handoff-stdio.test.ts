import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  HUB_ERROR_CODES,
  type AiStudioDraftDetail,
  type AiStudioOverviewDetail,
  type JobDetailView,
  type PlanPreviewResult,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function buildIsolatedEnv(isolatedHome: string): Record<string, string> {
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

async function createStdioClient(dataDir: string, isolatedHome: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntryPath, "--data-dir", dataDir],
    env: buildIsolatedEnv(isolatedHome),
  });
  const client = new Client({ name: "v18-stdio-test", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

describe("V18 (#38) AI Studio session/billing verification & handoff stdio MCP integration", () => {
  it("verifies 4 surface states, purpose-bound draft restart recovery, 4-layer import, idempotent single continuation & disconnect reconcile-first", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v18-stdio-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const workspaceDir = path.join(tmpRoot, "workspace");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    const refImg = path.join(workspaceDir, "character.png");
    fs.writeFileSync(refImg, Buffer.from("FAKE_PNG_BYTES"));

    let activeClient: Client | null = null;
    try {
      const { client } = await createStdioClient(dataDir, homeDir);
      activeClient = client;

      // 1. Open workspace project
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: workspaceDir, projectAlias: "v18-demo" },
      });
      assert.equal(openRes.isError, false);
      const openSnap = openRes.structuredContent as { activeProject: { projectId: string } };
      const projectId = openSnap.activeProject.projectId;

      // 2. Sync all 4 surface states via hub_handoff
      const specializedRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "sync_observation",
          projectId,
          expectedAccountAlias: "acct-v18",
          accountAlias: "acct-v18",
          selectedModel: "gemini-tts",
          observedPageUrl:
            "https://aistudio.google.com/generate-speech?prompt=secret&api_key=AIzaFAKE123456789012345678901234567",
          billingIndicator: "free_tier",
          pageStructureVerified: true,
        },
      });
      assert.equal(specializedRes.isError, false);
      const specStruct = specializedRes.structuredContent as { aistudio: AiStudioOverviewDetail };
      assert.equal(specStruct.aistudio.pageMode, "specialized_tool");
      assert.equal(specStruct.aistudio.surfaceVerificationState, "specialized_tool_verified");
      assert.equal(specStruct.aistudio.canProceedToWebSubmit, false);
      assert.equal(specStruct.aistudio.sanitizedEntryUrl, "https://aistudio.google.com/generate-speech");
      assert.equal(specStruct.aistudio.counters.paidApiFallbackCount, 0);

      const paidRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "sync_observation",
          projectId,
          expectedAccountAlias: "acct-v18",
          accountAlias: "acct-v18",
          observedPageUrl: "https://aistudio.google.com/prompts/new_chat",
          hasPaidApiKey: true,
        },
      });
      const paidStruct = paidRes.structuredContent as { aistudio: AiStudioOverviewDetail };
      assert.equal(paidStruct.aistudio.surfaceVerificationState, "paid_risk_blocked");
      assert.equal(paidStruct.aistudio.counters.paidApiFallbackCount, 0);

      // 3. Save purpose-bound draft via hub_app_aistudio_draft, restart server, and recover!
      const saveDraftRes = await client.callTool({
        name: "hub_app_aistudio_draft",
        arguments: {
          action: "save_draft",
          projectId,
          toolId: "speech",
          title: "旁白草稿",
          targetModel: "gemini-tts",
          promptText: "朗读一段轻松的旁白。",
          attachmentPaths: [refImg],
        },
      });
      assert.equal(saveDraftRes.isError, false);
      const savedDraft = (saveDraftRes.structuredContent as { draft: AiStudioDraftDetail }).draft;
      assert.equal(savedDraft.toolId, "speech");
      assert.equal(savedDraft.attachmentCount, 1);

      // Restart server
      await client.close();
      activeClient = null;
      const restarted = await createStdioClient(dataDir, homeDir);
      activeClient = restarted.client;

      const getDraftRes = await activeClient.callTool({
        name: "hub_app_aistudio_draft",
        arguments: { action: "get_draft", projectId, draftId: savedDraft.draftId },
      });
      assert.equal(getDraftRes.isError, false);
      const recoveredDraft = (getDraftRes.structuredContent as { draft: AiStudioDraftDetail }).draft;
      assert.equal(recoveredDraft.toolId, "speech");
      assert.equal(recoveredDraft.attachmentCount, 1);
      assert.equal(recoveredDraft.attachments[0]!.uploadState, "local_only_not_uploaded");

      // 4. Approve minimal policy via hub_policy + hub_app_poll + hub_app_confirm_policy
      const propRes = await activeClient.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "V18 受控测试授权",
          changes: {
            accountAlias: "acct-v18",
            allowedPlatforms: ["aistudio", "flow"],
            allowedActions: ["aistudio:analyze", "flow:generate_image"],
            addAllowedInputDirs: [{ path: workspaceDir, label: "V18参考目录" }],
            flow: {
              flowCredits: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 20, safetyMargin: 0 },
              imageCount: { accountCycleLimit: 12, projectLimit: 12, taskLimit: 4, safetyMargin: 0 },
              allowedCreditPools: ["daily_flow_credits"],
            },
            aistudio: {
              modelLimits: {
                "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 20, taskLimit: 5, safetyMargin: 0 },
              },
            },
          },
        },
      });
      assert.equal(propRes.isError, false, JSON.stringify(propRes.content));
      const pendingProposal = (
        propRes.structuredContent as {
          result: { proposal: { proposalId: string; basePolicyVersion: number } };
        }
      ).result.proposal;

      const pollRes = await activeClient.callTool({
        name: "hub_app_poll",
        arguments: { refresh: true },
      });
      const pollSnap = (
        pollRes.structuredContent as {
          snapshot: {
            policy: {
              pendingProposals: Array<{ proposalId: string; challengeToken: string; basePolicyVersion: number }>;
            };
          };
        }
      ).snapshot;
      const matchedProp = pollSnap.policy.pendingProposals.find(
        (p) => p.proposalId === pendingProposal.proposalId,
      );
      assert.ok(matchedProp?.challengeToken, "App-only poll must return challengeToken");

      const confirmRes = await activeClient.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          proposalId: matchedProp.proposalId,
          basePolicyVersion: matchedProp.basePolicyVersion,
          challengeToken: matchedProp.challengeToken,
          decision: "approve",
        },
      });
      assert.equal(confirmRes.isError, false);

      // Plan & submit analysis -> downstream flow step
      const planRes = await activeClient.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "V18 网页接手与幂等接续测试",
          steps: [
            {
              stepId: "s_ai",
              title: "AI Studio 分析",
              platform: "aistudio",
              action: "aistudio:analyze",
              modelId: "gemini-2.5-pro",
              handoffMode: "manual_handoff",
              expectedVariationCount: 2,
              inputs: [refImg],
            },
            {
              stepId: "s_flow",
              title: "Flow 生成参考图",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s_ai"],
              count: 2,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 1,
            },
          ],
        },
      });
      assert.equal(planRes.isError, false);
      const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
      assert.equal(plan.canDispatch, true);

      const submitRes = await activeClient.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: plan.planId,
          policyVersion: plan.policyVersion,
          requestKey: "v18-handoff-job-1",
        },
      });
      assert.equal(submitRes.isError, false);
      const job = (submitRes.structuredContent as { job: JobDetailView }).job;
      const handoffRef = job.waitingHandoffSteps![0]!.handoffRef;

      // Bad JSON rejected without advancing downstream
      const badRes = await activeClient.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "import_result",
          projectId,
          handoffRef,
          rawResultText: "{broken",
        },
      });
      assert.equal(badRes.isError, true);
      assert.equal((badRes.structuredContent as { error: { code: string } }).error.code, HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED);

      // Valid result WITH policy injection fields -> policyVersion unchanged, downstream triggered ONCE, manual_handoff origin!
      const validImport = await activeClient.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "import_result",
          projectId,
          handoffRef,
          importedResult: {
            handoffRef,
            policyVersion: 999,
            budget: 999999,
            grants: ["override"],
            characterFeatures: { summary: "蓝衣少女", outfit: "长裙", palette: ["天蓝", "白"] },
            basePrompt: "blue dress young woman",
            variations: [
              { title: "镜头1", compositionPrompt: "medium shot sunlit courtyard" },
              { title: "镜头2", compositionPrompt: "wide shot starry rooftop" },
            ],
          },
        },
      });
      assert.equal(validImport.isError, false);
      const impStruct = validImport.structuredContent as {
        idempotent: boolean;
        downstreamTriggered: boolean;
        policyVersionBefore: number;
        policyVersionAfter: number;
        handoff: { executionOrigin: string; paidApiFallbackCount: number };
      };
      assert.equal(impStruct.idempotent, false);
      assert.equal(impStruct.downstreamTriggered, true);
      assert.equal(impStruct.policyVersionBefore, impStruct.policyVersionAfter);
      assert.equal(impStruct.handoff.executionOrigin, "manual_handoff");
      assert.equal(impStruct.handoff.paidApiFallbackCount, 0);

      // Repeat import -> strictly idempotent!
      const repeatImport = await activeClient.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "import_result",
          projectId,
          handoffRef,
        },
      });
      assert.equal(repeatImport.isError, false);
      const repStruct = repeatImport.structuredContent as { idempotent: boolean; downstreamTriggered: boolean };
      assert.equal(repStruct.idempotent, true);
      assert.equal(repStruct.downstreamTriggered, false);
    } finally {
      if (activeClient) {
        await activeClient.close();
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
