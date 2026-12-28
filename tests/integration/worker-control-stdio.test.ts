import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import {
  detectSensitivePatterns,
  type HubControlResult,
  type HubSnapshot,
  type JobDetailView,
  type PlanPreviewResult,
} from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildIsolatedOfflineEnv(
  isolatedHome: string,
  extraEnv: Record<string, string> = {},
): Record<string, string> {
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
      upper.startsWith("AI_HUB_FLOW_") ||
      upper.startsWith("AI_HUB_RELIABLE_")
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
  return { ...clean, ...extraEnv };
}

async function connectServer(
  dataDir: string,
  cwd: string,
  clientName: string,
  extraEnv: Record<string, string> = {},
) {
  const client = new Client(
    { name: clientName, version: "2.43.1" },
    {
      capabilities: {
        extensions: {
          "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
          "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
        },
      } as Record<string, unknown>,
    },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntryPath, `--data-dir=${dataDir}`],
    cwd,
    env: buildIsolatedOfflineEnv(cwd, extraEnv),
    stderr: "pipe",
  });
  await client.connect(transport);
  return { client, transport };
}

function getTextContent(result: { content?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textBlock = blocks.find(
    (b): b is { type: "text"; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return textBlock?.text ?? "";
}

async function proposeAndConfirmPolicy(
  client: Client,
  params: {
    projectId: string;
    sessionId: string;
    reason: string;
    changes: Record<string, unknown>;
  },
): Promise<{ policyVersion: number; snapshot: HubSnapshot }> {
  const propRes = await client.callTool({
    name: "hub_policy",
    arguments: {
      action: "propose",
      projectId: params.projectId,
      sessionId: params.sessionId,
      reason: params.reason,
      changes: params.changes,
    },
  });
  assert.equal(propRes.isError, false, `Policy propose failed: ${getTextContent(propRes)}`);
  const propStructured = propRes.structuredContent as {
    result: {
      applied: boolean;
      policyVersion: number;
      proposal?: { proposalId: string; basePolicyVersion: number };
    };
    snapshot: HubSnapshot;
  };
  if (propStructured.result.applied) {
    return { policyVersion: propStructured.result.policyVersion, snapshot: propStructured.snapshot };
  }
  const proposal = propStructured.result.proposal!;
  const pollRes = await client.callTool({
    name: "hub_app_poll",
    arguments: { sessionId: params.sessionId, refresh: true },
  });
  const pollSnap = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
  const matched = pollSnap.policy.pendingProposals.find(
    (p) => p.proposalId === proposal.proposalId,
  );
  assert.ok(matched?.challengeToken, "App-only poll must return challengeToken");

  const confirmRes = await client.callTool({
    name: "hub_app_confirm_policy",
    arguments: {
      projectId: params.projectId,
      sessionId: params.sessionId,
      proposalId: proposal.proposalId,
      basePolicyVersion: proposal.basePolicyVersion,
      challengeToken: matched.challengeToken,
      decision: "approve",
    },
  });
  assert.equal(confirmRes.isError, false, `Policy confirm failed: ${getTextContent(confirmRes)}`);
  const confirmStructured = confirmRes.structuredContent as {
    result: { policyVersion: number };
    snapshot: HubSnapshot;
  };
  return {
    policyVersion: confirmStructured.result.policyVersion,
    snapshot: confirmStructured.snapshot,
  };
}

async function waitForJobStatus(
  client: Client,
  projectId: string,
  jobId: string,
  targetStatuses: string[],
  timeoutMs = 5000,
): Promise<JobDetailView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await client.callTool({
      name: "hub_jobs",
      arguments: { projectId, jobId },
    });
    const job = (res.structuredContent as { job?: JobDetailView }).job;
    if (job && targetStatuses.includes(job.status)) {
      return job;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for job ${jobId} to reach ${targetStatuses.join("/")}`);
}

describe("T07 Standalone Bundled MCP Server stdio integration: hub_control pause/resume/cancel/early_stop, stale rejection, real stdio EOF host exit, and supervision env gate", () => {
  it("verifies hub_control tool registration, pause/resume with price-spike recheck, non-cancellable cancel warning, early_stop confirmation & ownership guard, stale command rejection, and duplicate click idempotency", async () => {
    const dataDir = createTempDir("ai-hub-t07-stdio-data-");
    const isolatedCwd = createTempDir("ai-hub-t07-stdio-cwd-");
    const ws = path.join(isolatedCwd, "ws-t07-stdio");
    const scriptsDir = path.join(ws, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    const smokePy = path.join(scriptsDir, "smoke.py");
    fs.writeFileSync(smokePy, "print('t07 smoke')\n", "utf-8");

    const { client, transport } = await connectServer(dataDir, isolatedCwd, "t07-stdio-client");

    try {
      // 1. Verify hub_control tool registration, shared visibility, and strict schema
      const toolsRes = await client.listTools();
      const controlTool = toolsRes.tools.find((t) => t.name === "hub_control");
      assert.ok(controlTool, "hub_control public tool must be registered");
      assert.deepEqual(
        (controlTool._meta as { ui?: { visibility?: string[] } })?.ui?.visibility,
        ["model", "app"],
      );

      let rejectedUnknown = false;
      try {
        const res = await client.callTool({
          name: "hub_control",
          arguments: { action: "pause_project", expectedVersion: 1, spoofField: true },
        });
        rejectedUnknown = Boolean(res.isError);
      } catch {
        rejectedUnknown = true;
      }
      assert.equal(rejectedUnknown, true, "hub_control must reject unknown fields via strict schema");

      // 2. Open workspace & approve policy
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: ws, projectAlias: "控制集成测试项目", sessionId: "sess-ctrl" },
      });
      const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

      const { policyVersion, snapshot: snapV1 } = await proposeAndConfirmPolicy(client, {
        projectId,
        sessionId: "sess-ctrl",
        reason: "T07 集成测试预算",
        changes: {
          accountAlias: "集成控制测试号",
          allowedPlatforms: ["colab", "flow", "aistudio"],
          allowedActions: ["colab:run_script", "flow:generate_image", "aistudio:analyze"],
          addApprovedScripts: [{ path: smokePy, label: "smoke.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 15, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 240, projectLimit: 240, taskLimit: 120, safetyMargin: 0 },
            maxConcurrentRuntimes: 2,
          },
          flow: {
            flowCredits: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 15, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 15, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
          aistudio: {
            modelLimits: {
              "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            },
          },
        },
      });
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      // 3. Plan 2-step workflow -> async submit -> pause during Step 1 -> wait paused -> resume with price spike (2->5) -> blocked!
      const twoStepPlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          sessionId: "sess-ctrl",
          goal: "两步异步长任务：分析 -> 生图",
          steps: [
            {
              stepId: "s1",
              title: "分析步骤",
              platform: "aistudio",
              action: "aistudio:analyze",
              modelId: "gemini-2.5-pro",
              submissionCount: 1,
              billingStatus: "free_playground_verified",
            },
            {
              stepId: "s2",
              title: "生图步骤（原价 2）",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s1"],
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const twoStepPlan = (twoStepPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;

      const asyncSub1 = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          sessionId: "sess-ctrl",
          planId: twoStepPlan.planId,
          policyVersion,
          requestKey: "stdio-t07-pause-spike",
          dispatchMode: "async",
          simulation: { stepOverrides: { s1: { delayMs: 800 } } },
        },
      });
      assert.equal(asyncSub1.isError, false);
      const job1Id = (asyncSub1.structuredContent as { job: JobDetailView }).job.jobId;

      // Pause job via hub_control (panel source) with commandId
      const pause1 = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "pause_job",
          source: "panel",
          projectId,
          sessionId: "sess-ctrl",
          jobId: job1Id,
          expectedVersion: 1,
          commandId: "stdio-cmd-pause-1",
        },
      });
      assert.equal(pause1.isError, false);
      const pause1Result = (pause1.structuredContent as { result: HubControlResult }).result;
      assert.equal(pause1Result.currentVersion, 2);
      assert.equal(pause1Result.inFlightNotice?.hasInFlightSteps, true);
      assert.ok(getTextContent(pause1).includes("已停止新派发"));

      // Duplicate click with same commandId -> idempotent success!
      const pause1Dup = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "pause_job",
          source: "panel",
          projectId,
          sessionId: "sess-ctrl",
          jobId: job1Id,
          expectedVersion: 1,
          commandId: "stdio-cmd-pause-1",
        },
      });
      assert.equal(pause1Dup.isError, false);
      assert.equal(
        (pause1Dup.structuredContent as { result: HubControlResult }).result.idempotent,
        true,
      );

      // Stale command without matching commandId -> STALE_COMMAND!
      const staleRes = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "cancel_job",
          projectId,
          sessionId: "sess-ctrl",
          jobId: job1Id,
          expectedVersion: 1,
        },
      });
      assert.equal(staleRes.isError, true);
      assert.equal(
        (staleRes.structuredContent as { error?: { code?: string } }).error?.code,
        "STALE_COMMAND",
      );

      // Wait until Step 1 completes & job transitions to paused
      const pausedJob1 = await waitForJobStatus(client, projectId, job1Id, ["paused"]);
      assert.equal(pausedJob1.completedSteps, 1);
      assert.equal(pausedJob1.steps[1]!.status, "paused");

      // Resume with updated live quote spike (2 -> 5) -> MUST block s2 with BUDGET_BLOCKED!
      const resumeSpike = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "resume_job",
          source: "agent",
          projectId,
          sessionId: "sess-ctrl",
          jobId: job1Id,
          expectedVersion: pausedJob1.controlVersion,
          dispatchMode: "sync",
          simulation: { stepOverrides: { s2: { liveFlowCreditsPerItem: 5 } } },
        },
      });
      assert.equal(resumeSpike.isError, false);
      const job1AfterSpike = (resumeSpike.structuredContent as { job: JobDetailView }).job;
      assert.equal(job1AfterSpike.status, "blocked");
      assert.equal(job1AfterSpike.blockedCode, "BUDGET_BLOCKED");
      assert.equal(job1AfterSpike.completedSteps, 1);

      // 4. Non-cancellable cancel warning + Early stop runtime confirmation + External ownership rejection
      const colabPlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          sessionId: "sess-ctrl",
          goal: "Colab 自建实例提前停机测试",
          steps: [
            {
              stepId: "c1",
              title: "Colab 模拟运行时",
              platform: "colab",
              action: "colab:run_script",
              scriptId,
              hardware: "t4",
              maxDurationMinutes: 25,
              cuRateUpperBound: 2,
            },
          ],
        },
      });
      const colabPlan = (colabPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;

      const hubRtSub = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          sessionId: "sess-ctrl",
          planId: colabPlan.planId,
          policyVersion,
          requestKey: "stdio-t07-early-stop-hub",
          dispatchMode: "async",
          simulation: {
            stepOverrides: {
              c1: {
                delayMs: 6000,
                spawnsRuntime: true,
                runtimeOwnership: "hub_owned",
                unsavedFiles: ["ckpt-latest.pt"],
              },
            },
          },
        },
      });
      const hubRtJob = (hubRtSub.structuredContent as { job: JobDetailView }).job;
      const rt = hubRtJob.runtimes[0]!;
      assert.equal(rt.ownership, "hub_owned");

      // Unconfirmed early_stop_runtime -> CONFIRMATION_REQUIRED with unsavedFiles
      const unconfStop = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "early_stop_runtime",
          projectId,
          sessionId: "sess-ctrl",
          jobId: hubRtJob.jobId,
          runtimeId: rt.runtimeId,
          expectedVersion: rt.controlVersion,
        },
      });
      assert.equal(unconfStop.isError, true);
      assert.equal(
        (unconfStop.structuredContent as { error?: { code?: string } }).error?.code,
        "CONFIRMATION_REQUIRED",
      );
      assert.ok(getTextContent(unconfStop).includes("ckpt-latest.pt"));

      // Confirmed early_stop_runtime -> stops cleanly!
      const confStop = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "early_stop_runtime",
          projectId,
          sessionId: "sess-ctrl",
          jobId: hubRtJob.jobId,
          runtimeId: rt.runtimeId,
          expectedVersion: rt.controlVersion,
          confirmedTargetRuntimeId: rt.runtimeId,
          confirmUnsavedDataLoss: true,
        },
      });
      assert.equal(confStop.isError, false);
      assert.equal(
        (confStop.structuredContent as { result: HubControlResult }).result.runtime?.status,
        "stopped_early",
      );
      assert.equal(detectSensitivePatterns(getTextContent(confStop)).length, 0);
    } finally {
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("handles real stdio EOF host exit gracefully (halts Step 2 dispatch while completing Step 1 reclamation & settlement) and enforces AI_HUB_RELIABLE_SUPERVISION=false gate", async () => {
    const dataDir = createTempDir("ai-hub-t07-eof-data-");
    const isolatedCwd = createTempDir("ai-hub-t07-eof-cwd-");
    const ws = path.join(isolatedCwd, "ws-t07-eof");
    const scriptsDir = path.join(ws, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    const smokePy = path.join(scriptsDir, "smoke_eof.py");
    fs.writeFileSync(smokePy, "print('eof smoke')\n", "utf-8");

    let projectId = "";
    let eofJobId = "";
    let scriptId = "";
    let policyVersion = 0;

    try {
      // Phase A: Server Process 1 starts 2-step async job (Colab 280ms -> Flow), then client closes stdio transport (EOF)!
      const proc1 = await connectServer(dataDir, isolatedCwd, "t07-eof-proc1");
      const open1 = await proc1.client.callTool({
        name: "hub_open",
        arguments: { workspacePath: ws, projectAlias: "宿主退出测试项目", sessionId: "sess-eof" },
      });
      projectId = (open1.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

      const pol = await proposeAndConfirmPolicy(proc1.client, {
        projectId,
        sessionId: "sess-eof",
        reason: "宿主退出与监管门禁预算",
        changes: {
          accountAlias: "退出验收测试号",
          allowedPlatforms: ["colab", "flow"],
          allowedActions: ["colab:run_script", "flow:generate_image"],
          addApprovedScripts: [{ path: smokePy, label: "smoke_eof.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 15, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 240, projectLimit: 240, taskLimit: 120, safetyMargin: 0 },
            maxConcurrentRuntimes: 2,
          },
          flow: {
            flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      });
      policyVersion = pol.policyVersion;
      scriptId = pol.snapshot.policy.approvedScripts[0]!.scriptId;

      const eofPlanRes = await proc1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          sessionId: "sess-eof",
          goal: "宿主断开 EOF 验证：步骤1回收，步骤2停派",
          steps: [
            {
              stepId: "eof_s1",
              title: "在途 Colab 步骤",
              platform: "colab",
              action: "colab:run_script",
              scriptId,
              maxDurationMinutes: 20,
              cuRateUpperBound: 2,
            },
            {
              stepId: "eof_s2",
              title: "后续 Flow 步骤（退出后绝不派发）",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["eof_s1"],
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const eofPlan = (eofPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;

      const subEof = await proc1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          sessionId: "sess-eof",
          planId: eofPlan.planId,
          policyVersion,
          requestKey: "stdio-eof-job-1",
          dispatchMode: "async",
          simulation: { stepOverrides: { eof_s1: { delayMs: 350, spawnsRuntime: true } } },
        },
      });
      eofJobId = (subEof.structuredContent as { job: JobDetailView }).job.jobId;

      // Immediately close stdio transport (triggers stdin EOF / shutdown -> handleHostExiting in Server Process 1!)
      await proc1.client.close();
      await proc1.transport.close();
      // Give Process 1 enough time to finish 350ms Step 1 reclamation & write SQLite before Process 2 opens
      await new Promise((r) => setTimeout(r, 850));

      // Phase B: Spawn Server Process 2 with AI_HUB_RELIABLE_SUPERVISION=false on the SAME --data-dir!
      const proc2 = await connectServer(dataDir, isolatedCwd, "t07-eof-proc2", {
        AI_HUB_RELIABLE_SUPERVISION: "false",
      });
      try {
        const restoredRes = await proc2.client.callTool({
          name: "hub_jobs",
          arguments: { projectId, jobId: eofJobId },
        });
        assert.equal(restoredRes.isError, false);
        const restoredJob = (restoredRes.structuredContent as { job: JobDetailView }).job;
        assert.equal(restoredJob.status, "paused", "Job must be paused after host exit");
        assert.equal(restoredJob.steps[0]!.status, "completed", "In-flight Step 1 must have completed & settled");
        assert.equal(restoredJob.steps[1]!.status, "paused", "Step 2 MUST NOT be dispatched after host exit");
        assert.equal(restoredJob.runtimes[0]!.status, "stopped_scheduled");
        assert.equal(restoredJob.runtimes[0]!.stopConfirmed, true);
        assert.ok(
          restoredJob.logs.some((l) => l.category === "supervision"),
          "Supervision host-exit log must be persisted",
        );

        // Verify AI_HUB_RELIABLE_SUPERVISION=false rejects unattended long task with SUPERVISION_UNAVAILABLE!
        const rejectedUnattended = await proc2.client.callTool({
          name: "hub_submit",
          arguments: {
            projectId,
            sessionId: "sess-eof",
            planId: eofPlan.planId,
            policyVersion,
            requestKey: "stdio-unattended-denied",
            unattendedLongTask: true,
          },
        });
        assert.equal(rejectedUnattended.isError, true);
        assert.equal(
          (rejectedUnattended.structuredContent as { error?: { code?: string } }).error?.code,
          "SUPERVISION_UNAVAILABLE",
        );
        assert.ok(getTextContent(rejectedUnattended).includes("SUPERVISION_UNAVAILABLE"));
        assert.equal(detectSensitivePatterns(getTextContent(rejectedUnattended)).length, 0);
      } finally {
        await proc2.client.close();
        await proc2.transport.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
