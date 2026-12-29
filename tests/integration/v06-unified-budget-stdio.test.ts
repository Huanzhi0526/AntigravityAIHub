import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  type HubSnapshot,
  type PlanPreviewResult,
  type PolicyOverviewSummary,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function spawnServerClient(dataDir: string, cwd: string, clientName: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntryPath],
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      SYSTEMROOT: process.env.SYSTEMROOT ?? "",
      WINDIR: process.env.WINDIR ?? "",
      USERPROFILE: cwd,
      HOME: cwd,
      AI_HUB_DATA_DIR: dataDir,
      AI_HUB_DISABLE_REAL_CLI: "1",
      AI_HUB_TEST_CLOCK_ISO: "2026-12-29T10:00:00+08:00",
    },
    stderr: "pipe",
  });

  const client = new Client({ name: clientName, version: "0.2.0" });
  await client.connect(transport);
  return { client, transport };
}

describe("V06 (#26) Standalone MCP Server stdio integration: global budget, cross-process race, redaction, and manualSingleRun boundary", () => {
  it("runs zero-spend preview without project creation, redacts challengeToken from model, resolves dual-process race on last unit strictly once, and enforces hub_app_submit_manual boundary", async () => {
    const dataDir = createTempDir("ai-hub-v06-stdio-data-");
    const isolatedCwd = createTempDir("ai-hub-v06-stdio-cwd-");
    const c1 = await spawnServerClient(dataDir, isolatedCwd, "V06AgentProc1");
    const c2 = await spawnServerClient(dataDir, isolatedCwd, "V06PanelProc2");

    try {
      // 1. Unconfigured zero-spend hub_plan WITHOUT creating any project or calling hub_open!
      const uncfgPlanRes = await c1.client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "全局未设预算零消费预检",
          steps: [
            {
              stepId: "s_uncfg",
              title: "预估2张图",
              platform: "flow",
              action: "flow:generate_image",
              count: 2,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      assert.equal(uncfgPlanRes.isError, false);
      const uncfgStruct = uncfgPlanRes.structuredContent as {
        plan: PlanPreviewResult;
        snapshot: HubSnapshot;
      };
      assert.equal(uncfgStruct.plan.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
      assert.equal(uncfgStruct.plan.canDispatch, false);
      assert.equal(uncfgStruct.plan.zeroSpendAudit.uploads, 0);
      assert.equal(uncfgStruct.plan.zeroSpendAudit.reservations, 0);
      assert.equal(uncfgStruct.plan.zeroSpendAudit.realSubmissions, 0);
      assert.equal(uncfgStruct.plan.costSummaryByUnit[0]?.effectiveBottleneck, "unconfigured");

      // 2. Agent proposes global budget -> challengeToken MUST be redacted from model-visible response!
      const propRes = await c1.client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          reason: "V06 双进程共享预算初始化",
          changes: {
            accountAlias: "stdio_shared_acct",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            flow: {
              allowedCreditPools: ["daily_flow_credits"],
              flowCredits: { accountCycleLimit: 2, safetyMargin: 0 },
              imageCount: { accountCycleLimit: 5 },
            },
          },
        },
      });
      assert.equal(propRes.isError, false);
      const propStruct = propRes.structuredContent as {
        result: { proposal: { proposalId: string; basePolicyVersion: number; challengeToken: string; scopeLabel?: string } };
      };
      assert.equal(propStruct.result.proposal.challengeToken, "", "challengeToken MUST be redacted from model response");
      assert.equal(propStruct.result.proposal.scopeLabel, "全局工具箱");

      // Panel process polls to hydrate real challengeToken and confirms!
      const pollRes = await c2.client.callTool({
        name: "hub_app_poll",
        arguments: { refresh: true },
      });
      const pollSnap = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
      const hydrated = pollSnap.policy.pendingProposals.find(
        (p) => p.proposalId === propStruct.result.proposal.proposalId,
      );
      assert.ok(hydrated && hydrated.challengeToken.startsWith("chk_"));

      const confirmRes = await c2.client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          proposalId: hydrated.proposalId,
          basePolicyVersion: hydrated.basePolicyVersion,
          decision: "approve",
          challengeToken: hydrated.challengeToken,
        },
      });
      assert.equal(confirmRes.isError, false);
      const v1 = (confirmRes.structuredContent as { result: { policyVersion: number } }).result.policyVersion;

      // 3. Plan two identical 2-credit tasks competing for the exact 2 remaining account credits
      const p1 = await c1.client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "进程1争用最后2积分",
          steps: [
            {
              stepId: "s_p1",
              title: "进程1生图",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const p2 = await c2.client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "进程2争用最后2积分",
          steps: [
            {
              stepId: "s_p2",
              title: "进程2生图",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const planId1 = (p1.structuredContent as { plan: PlanPreviewResult }).plan.planId;
      const planId2 = (p2.structuredContent as { plan: PlanPreviewResult }).plan.planId;

      // Race across TWO independent MCP Server Node processes sharing SQLite!
      const [sub1, sub2] = await Promise.all([
        c1.client.callTool({
          name: "hub_submit",
          arguments: {
            planId: planId1,
            policyVersion: v1,
            requestKey: "stdio-race-agent-1",
            simulation: { stepOverrides: { s_p1: { delayMs: 40 } } },
          },
        }),
        c2.client.callTool({
          name: "hub_app_submit_manual",
          arguments: {
            planId: planId2,
            policyVersion: v1,
            requestKey: "stdio-race-panel-2",
            manualSingleRun: true,
            simulation: { stepOverrides: { s_p2: { delayMs: 40 } } },
          },
        }),
      ]);

      const job1 = (sub1.structuredContent as { job: { status: string; blockedCode: string | null } }).job;
      const job2 = (sub2.structuredContent as { job: { status: string; blockedCode: string | null } }).job;
      const statuses = [job1.status, job2.status].sort();
      assert.deepEqual(statuses, ["blocked", "completed"], "Cross-process race MUST let strictly ONE succeed and ONE block");
      const loser = job1.status === "blocked" ? job1 : job2;
      assert.equal(loser.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);

      // 4. Verify Agent CANNOT pass manualSingleRun on public hub_submit!
      const spoofRes = await c1.client.callTool({
        name: "hub_submit",
        arguments: {
          planId: planId1,
          policyVersion: v1,
          requestKey: "agent-spoof-attempt",
          manualSingleRun: true,
        },
      });
      assert.equal(spoofRes.isError, true, "Agent hub_submit MUST reject manualSingleRun");

      // 5. Tighten/raise limit and verify panel-only manualSingleRun on unauthorized AI Studio platform
      // does NOT modify policyVersion or allow subsequent Agent submission!
      const prop2 = await c1.client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          reason: "配置AI Studio预算但不授予Agent执行权",
          changes: {
            aistudio: {
              modelLimits: { "gemini-2.5-pro": { accountCycleLimit: 4, taskLimit: 2 } },
            },
          },
        },
      });
      const prop2Id = (prop2.structuredContent as { result: { proposal: { proposalId: string } } }).result.proposal.proposalId;
      const poll2 = await c2.client.callTool({ name: "hub_app_poll", arguments: { refresh: true } });
      const poll2Snap = (poll2.structuredContent as { snapshot: HubSnapshot }).snapshot;
      const hydrated2 = poll2Snap.policy.pendingProposals.find(
        (p) => p.proposalId === prop2Id,
      )!;
      const confirm2 = await c2.client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          proposalId: hydrated2.proposalId,
          basePolicyVersion: hydrated2.basePolicyVersion,
          decision: "approve",
          challengeToken: hydrated2.challengeToken,
        },
      });
      const v2 = (confirm2.structuredContent as { result: { policyVersion: number } }).result.policyVersion;

      const aiPlanRes = await c2.client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "未授权给Agent的AI Studio手动单次分析",
          steps: [
            {
              stepId: "s_ai_manual",
              title: "AI Studio分析",
              platform: "aistudio",
              action: "aistudio:analyze",
              modelId: "gemini-2.5-pro",
              submissionCount: 1,
              billingStatus: "free_playground_verified",
            },
          ],
        },
      });
      const aiPlanId = (aiPlanRes.structuredContent as { plan: PlanPreviewResult }).plan.planId;
      assert.equal((aiPlanRes.structuredContent as { plan: PlanPreviewResult }).plan.canDispatch, false);

      const manualAiRes = await c2.client.callTool({
        name: "hub_app_submit_manual",
        arguments: {
          planId: aiPlanId,
          policyVersion: v2,
          requestKey: "panel-manual-ai-once",
          manualSingleRun: true,
        },
      });
      const manualAiJob = (manualAiRes.structuredContent as { job: { status: string; manualSingleRun?: boolean } }).job;
      assert.equal(manualAiJob.status, "completed");
      assert.equal(manualAiJob.manualSingleRun, true);

      // Verify policy untouched & Agent still blocked
      const statusAfter = await c1.client.callTool({ name: "hub_status", arguments: {} });
      const policyAfter = (statusAfter.structuredContent as unknown as HubSnapshot).policy as PolicyOverviewSummary;
      assert.equal(policyAfter.policyVersion, v2);
      assert.deepEqual(policyAfter.allowedPlatforms, ["flow"]);

      const agentAiRes = await c1.client.callTool({
        name: "hub_submit",
        arguments: {
          planId: aiPlanId,
          policyVersion: v2,
          requestKey: "agent-ai-after-manual",
        },
      });
      const agentAiJob = (agentAiRes.structuredContent as { job: { status: string; blockedCode: string | null } }).job;
      assert.equal(agentAiJob.status, "blocked");
      assert.equal(agentAiJob.blockedCode, HUB_ERROR_CODES.AUTH_REQUIRED);
    } finally {
      await c1.client.close();
      await c1.transport.close();
      await c2.client.close();
      await c2.transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
