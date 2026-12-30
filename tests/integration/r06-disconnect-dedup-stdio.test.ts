import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { PolicyEngine, type PlanQuoteProvider } from "../../src/policy/index.js";
import { detectSensitivePatterns, type HubSnapshot, type JobDetailView } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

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

function seedApprovedGlobalPolicy(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new HubDatabase(dataDir);
  try {
    const project = db.ensureGlobalToolboxProject();
    const quoteProvider: PlanQuoteProvider = {
      async getStepQuote() {
        return {
          known: true,
          flowCreditsPerItem: 2,
          creditPool: "daily_flow_credits",
          platformVerifiedAvailableMinor: 100,
          note: "seeded quote",
        };
      },
    };
    const policy = new PolicyEngine({ db, quoteProvider });
    const prop = policy.handlePolicyRequest(
      {
        action: "propose",
        projectId: project.projectId,
        reason: "R06 stdio 基线授权",
        changes: {
          accountAlias: "acct-r06-stdio",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: {
              accountCycleLimit: 40,
              projectLimit: 40,
              taskLimit: 20,
              safetyMargin: 0,
            },
            imageCount: {
              accountCycleLimit: 20,
              projectLimit: 20,
              taskLimit: 10,
              safetyMargin: 0,
            },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      },
      "agent",
    );
    const ok = policy.confirmPolicyProposal({
      projectId: project.projectId,
      proposalId: prop.proposal!.proposalId,
      basePolicyVersion: prop.proposal!.basePolicyVersion,
      decision: "approve",
      challengeToken: prop.proposal!.challengeToken,
    });
    assert.equal(ok.applied, true);
    return project.projectId;
  } finally {
    db.close();
  }
}

async function connectStdioClient(dataDir: string, cwd: string, clientName: string) {
  const client = new Client({ name: clientName, version: "0.3.0" }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntryPath, `--data-dir=${dataDir}`],
    cwd,
    env: buildIsolatedOfflineEnv(cwd),
    stderr: "pipe",
  });
  await client.connect(transport);
  return { client, transport };
}

describe("R06 (#54) stdio MCP 集成：并发幂等防重、断线重开恢复、硬拦未知重试与风险提醒同源", () => {
  it("并发重复提交零双扣，服务重开后 hub_status 与 hub_jobs 同源展示风险提醒且硬拦 outcome_unknown 重试", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r06-stdio-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r06-cwd-"));
    const projectId = seedApprovedGlobalPolicy(dataDir);

    // Phase 1: 连接第一个 MCP stdio 进程，提交并发去重测试 + 断线未明任务
    const s1 = await connectStdioClient(dataDir, cwd, "r06-stdio-session-1");
    let unknownJobId = "";
    try {
      const planDedup = await s1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "并发幂等去重测试",
          steps: [
            {
              stepId: "d1",
              title: "单张测试图",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
              executionChannel: "simulated",
            },
          ],
        },
      });
      assert.ok(!planDedup.isError);
      const dedupPlanId = (planDedup.structuredContent as { plan: { planId: string } }).plan.planId;

      const [subA, subB] = await Promise.all([
        s1.client.callTool({
          name: "hub_submit",
          arguments: { projectId, planId: dedupPlanId, requestKey: "rk-stdio-dedup" },
        }),
        s1.client.callTool({
          name: "hub_submit",
          arguments: { projectId, planId: dedupPlanId, requestKey: "rk-stdio-dedup" },
        }),
      ]);
      assert.ok(!subA.isError);
      assert.ok(!subB.isError);
      const jobA = (subA.structuredContent as { job: JobDetailView; result: { idempotentReplay: boolean } });
      const jobB = (subB.structuredContent as { job: JobDetailView; result: { idempotentReplay: boolean } });
      assert.equal(jobA.job.jobId, jobB.job.jobId, "并发重复 requestKey 必须返回同一 jobId");
      assert.equal(
        [jobA.result.idempotentReplay, jobB.result.idempotentReplay].filter(Boolean).length,
        1,
        "并发重发必须恰有一次命中幂等回放",
      );
      const completedDedup = jobA.result.idempotentReplay ? jobB.job : jobA.job;
      assert.equal(completedDedup.submissionPhase, "saved");
      assert.equal(completedDedup.cancelDoesNotImplyRefund, true);
      assert.equal(completedDedup.fetchOnlyZeroRegeneration, true);

      // 创建断线未明任务
      const planUnknown = await s1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "断线未明恢复测试",
          steps: [
            {
              stepId: "u1",
              title: "断线步骤",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
              executionChannel: "simulated",
            },
          ],
        },
      });
      assert.ok(!planUnknown.isError);
      const unknownPlanId = (planUnknown.structuredContent as { plan: { planId: string } }).plan.planId;

      const subUnknown = await s1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: unknownPlanId,
          requestKey: "rk-stdio-unknown",
          simulation: {
            stepOverrides: {
              u1: { outcome: "unknown_submission", remoteStateAfterDisconnect: "unknown" },
            },
          },
        },
      });
      assert.ok(!subUnknown.isError);
      const unknownJob = (subUnknown.structuredContent as { job: JobDetailView }).job;
      assert.equal(unknownJob.status, "reconciling");
      assert.equal(unknownJob.submissionPhase, "outcome_unknown");
      unknownJobId = unknownJob.jobId;
    } finally {
      await s1.transport.close();
    }

    // Phase 2: 彻底重启新的 MCP stdio 进程连接同一数据库目录
    const s2 = await connectStdioClient(dataDir, cwd, "r06-stdio-session-2");
    try {
      // hub_status 必须同源输出高优风险提醒与安全边界文案
      const statusRes = await s2.client.callTool({
        name: "hub_status",
        arguments: { projectId },
      });
      assert.ok(!statusRes.isError);
      const statusText = ((statusRes.content as Array<{ text?: string }>)[0]?.text) ?? "";
      const snap = statusRes.structuredContent as HubSnapshot;
      assert.ok(snap.overviewPriorityAlerts);
      assert.ok(snap.overviewPriorityAlerts.possibleChargeCount >= 1);
      assert.equal(snap.overviewPriorityAlerts.cancelDoesNotImplyRefund, true);
      assert.equal(snap.overviewPriorityAlerts.fetchOnlyZeroRegeneration, true);
      assert.ok(statusText.includes("取消不代表退款"));
      assert.ok(statusText.includes("取回已有文件绝不重新生成"));

      // hub_open 同源返回
      const openRes = await s2.client.callTool({
        name: "hub_open",
        arguments: { projectId },
      });
      assert.ok(!openRes.isError);
      const openSnap = openRes.structuredContent as HubSnapshot;
      assert.equal(
        openSnap.overviewPriorityAlerts?.possibleChargeCount,
        snap.overviewPriorityAlerts?.possibleChargeCount,
      );

      // hub_jobs 展示 submissionPhase=outcome_unknown 与不变量说明
      const jobsRes = await s2.client.callTool({
        name: "hub_jobs",
        arguments: { projectId, jobId: unknownJobId },
      });
      assert.ok(!jobsRes.isError);
      const jobsText = ((jobsRes.content as Array<{ text?: string }>)[0]?.text) ?? "";
      const jobsPayload = jobsRes.structuredContent as { job?: JobDetailView };
      assert.equal(jobsPayload.job?.submissionPhase, "outcome_unknown");
      assert.ok(jobsText.includes("结果未明"));
      assert.ok(jobsText.includes("取消不代表退款"));

      // 硬性拦截对 outcome_unknown 的 retry_unsubmitted
      const blockedRetry = await s2.client.callTool({
        name: "hub_control",
        arguments: {
          action: "retry_unsubmitted",
          projectId,
          jobId: unknownJobId,
          stepId: "u1",
          source: "agent",
        },
      });
      assert.equal(blockedRetry.isError, true);
      const blockedErr = (blockedRetry.structuredContent as { error?: { code: string } }).error;
      assert.equal(blockedErr?.code, "SUBMISSION_UNKNOWN");

      // 先核对证实为 not_submitted -> 转换为 unsubmitted -> 安全重试成功
      const recRes = await s2.client.callTool({
        name: "hub_control",
        arguments: {
          action: "reconcile",
          projectId,
          jobId: unknownJobId,
          stepId: "u1",
          source: "panel",
          simulation: { remoteState: "not_submitted" },
        },
      });
      assert.ok(!recRes.isError);
      const recJob = (recRes.structuredContent as { job?: JobDetailView }).job;
      assert.equal(recJob?.submissionPhase, "unsubmitted");

      const retryOk = await s2.client.callTool({
        name: "hub_control",
        arguments: {
          action: "retry_unsubmitted",
          projectId,
          jobId: unknownJobId,
          stepId: "u1",
          source: "panel",
          simulation: {
            stepOverrides: {
              u1: { outcome: "succeed", settlementSource: "platform_verified" },
            },
          },
        },
      });
      assert.ok(!retryOk.isError);
      const doneJob = (retryOk.structuredContent as { job?: JobDetailView }).job;
      assert.equal(doneJob?.status, "completed");
      assert.equal(doneJob?.submissionPhase, "saved");

      // 敏感信息零泄漏
      assert.equal(detectSensitivePatterns(statusText).length, 0);
      assert.equal(detectSensitivePatterns(jobsText).length, 0);
    } finally {
      await s2.transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
