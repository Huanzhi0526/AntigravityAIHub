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
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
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

async function connectServer(dataDir: string, cwd: string, clientName: string) {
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
    env: buildIsolatedOfflineEnv(cwd),
    stderr: "pipe",
  });
  await client.connect(transport);
  return { client, transport };
}

async function approvePolicy(
  client: Client,
  projectId: string,
  sessionId: string,
  changes: Record<string, unknown>,
  reason: string,
): Promise<number> {
  const prop = await client.callTool({
    name: "hub_policy",
    arguments: { action: "propose", projectId, sessionId, reason, changes },
  });
  assert.equal(prop.isError, false);
  const propData = prop.structuredContent as {
    result: { applied: boolean; policyVersion: number; proposal?: { proposalId: string; basePolicyVersion: number } };
  };
  if (propData.result.applied) return propData.result.policyVersion;
  const poll = await client.callTool({ name: "hub_app_poll", arguments: { sessionId, refresh: true } });
  const snap = (poll.structuredContent as { snapshot: HubSnapshot }).snapshot;
  const pending = snap.policy.pendingProposals.find(
    (p) => p.proposalId === propData.result.proposal!.proposalId,
  );
  assert.ok(pending?.challengeToken);
  const confirm = await client.callTool({
    name: "hub_app_confirm_policy",
    arguments: {
      projectId,
      sessionId,
      proposalId: pending.proposalId,
      basePolicyVersion: pending.basePolicyVersion,
      decision: "approve",
      challengeToken: pending.challengeToken,
    },
  });
  assert.equal(confirm.isError, false);
  return (confirm.structuredContent as { result: { policyVersion: number } }).result.policyVersion;
}

describe("V07 (#27) Global Task Center & dual-entry control parity over packed stdio MCP", () => {
  it("supports empty/no_matches/loaded, multi-axis filters, Agent<->Panel parity, idempotency, stale rejection & process restart", async () => {
    const dir = createTempDir("ai-hub-v07-stdio-");
    const dataDir = path.join(dir, "data");
    const ws = path.join(dir, "ws-alpha");
    fs.mkdirSync(ws, { recursive: true });

    let conn = await connectServer(dataDir, dir, "v07-stdio-client");
    try {
      // 1. Open Global Toolbox -> empty task list state
      const openGlobal = await conn.client.callTool({
        name: "hub_open",
        arguments: { sessionId: "v07-s1" },
      });
      assert.equal(openGlobal.isError, false);
      const snap0 = openGlobal.structuredContent as unknown as HubSnapshot;
      assert.equal(snap0.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
      assert.equal(snap0.tasks.listState, "empty");

      const emptyJobs = await conn.client.callTool({
        name: "hub_jobs",
        arguments: { projectId: GLOBAL_TOOLBOX_PROJECT_ID, includeAllScopes: true },
      });
      assert.equal(emptyJobs.isError, false);
      assert.equal((emptyJobs.structuredContent as { listState: string }).listState, "empty");

      // 2. Configure budget for global toolbox & submit manual task (source: "panel")
      const globalPv = await approvePolicy(
        conn.client,
        GLOBAL_TOOLBOX_PROJECT_ID,
        "v07-s1",
        {
          accountAlias: "V07STDIO测试号",
          outputDirScope: "AIHub/outputs",
          allowedPlatforms: ["flow", "aistudio"],
          allowedActions: ["flow:generate_image", "aistudio:analyze"],
          flow: {
            flowCredits: { accountCycleLimit: 40, projectLimit: 40, taskLimit: 20, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 40, projectLimit: 40, taskLimit: 20, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
          aistudio: {
            modelLimits: {
              "gemini-2.5-pro": { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            },
          },
        },
        "V07 STDIO 全局预算",
      );

      const flowPlanRes = await conn.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          goal: "手动提交的 Flow 任务",
          steps: [
            {
              stepId: "s-img",
              title: "生成图片",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 1,
            },
          ],
        },
      });
      const flowPlan = (flowPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;
      const manualSub = await conn.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          planId: flowPlan.planId,
          policyVersion: globalPv,
          requestKey: "v07-stdio-manual-1",
          source: "panel",
          dispatchMode: "sync",
        },
      });
      assert.equal(manualSub.isError, false);
      const manualJob = (manualSub.structuredContent as { job: JobDetailView }).job;
      assert.equal(manualJob.triggerSource, "manual");
      assert.equal(manualJob.triggerSourceLabel, "手动");
      assert.equal(manualJob.scopeMode, "global");

      // 3. Submit Agent async task in a workspace-bound project & exercise dual-entry control parity
      const wsOpen = await conn.client.callTool({
        name: "hub_app_select_project",
        arguments: { sessionId: "v07-s2", workspacePath: ws, projectAlias: "工作区STDIO" },
      });
      const wsProjId = (wsOpen.structuredContent as unknown as HubSnapshot).activeProject!.projectId;
      const wsPv = await approvePolicy(
        conn.client,
        wsProjId,
        "v07-s2",
        {
          accountAlias: "V07STDIO测试号",
          outputDirScope: "AIHub/outputs",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 40, projectLimit: 40, taskLimit: 20, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 40, projectLimit: 40, taskLimit: 20, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
        "V07 STDIO 工作区预算",
      );

      const wsPlanRes = await conn.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId: wsProjId,
          goal: "Agent 异步两步 Flow 任务",
          steps: [
            {
              stepId: "s-1",
              title: "第一步生图",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 1,
            },
            {
              stepId: "s-2",
              title: "第二步生图",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s-1"],
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 1,
            },
          ],
        },
      });
      const wsPlan = (wsPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;
      const agentSub = await conn.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: wsProjId,
          planId: wsPlan.planId,
          policyVersion: wsPv,
          requestKey: "v07-stdio-agent-2",
          dispatchMode: "async",
          simulation: {
            stepOverrides: {
              "s-1": { delayMs: 800 },
            },
          },
        },
      });
      assert.equal(agentSub.isError, false);
      const agentJob = (agentSub.structuredContent as { job: JobDetailView }).job;
      assert.equal(agentJob.triggerSource, "agent");
      assert.equal(agentJob.triggerSourceLabel, "Agent");
      assert.equal(agentJob.scopeMode, "workspace_bound");

      // 4. Filter tests over stdio (no_matches vs loaded vs cross-workspace redaction)
      const noMatchRes = await conn.client.callTool({
        name: "hub_jobs",
        arguments: {
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          includeAllScopes: true,
          platform: "colab",
        },
      });
      assert.equal(noMatchRes.isError, false);
      const noMatchData = noMatchRes.structuredContent as { listState: string; totalCount: number; unfilteredTotalCount: number };
      assert.equal(noMatchData.listState, "no_matches");
      assert.equal(noMatchData.totalCount, 0);
      assert.equal(noMatchData.unfilteredTotalCount, 2);

      const allJobsRes = await conn.client.callTool({
        name: "hub_jobs",
        arguments: {
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          includeAllScopes: true,
          triggerSource: "agent",
        },
      });
      const allJobsData = allJobsRes.structuredContent as { jobs: JobDetailView[]; totalCount: number };
      assert.equal(allJobsData.totalCount, 1);
      assert.equal(allJobsData.jobs[0]!.jobId, agentJob.jobId);
      assert.equal(allJobsData.jobs[0]!.outputDir, "（其他工作区目录，已隔离）");
      assert.equal(detectSensitivePatterns(JSON.stringify(allJobsData)).length, 0);

      // 5. Agent pauses job -> Panel sees paused/bumped controlVersion
      const pauseRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "pause_job",
          projectId: wsProjId,
          jobId: agentJob.jobId,
          expectedVersion: agentJob.controlVersion,
          commandId: "v07-stdio-pause-1",
          source: "agent",
        },
      });
      assert.equal(pauseRes.isError, false);
      const pauseCtrl = (pauseRes.structuredContent as { result: HubControlResult }).result;
      assert.equal(pauseCtrl.applied, true);

      // Duplicate commandId idempotent replay
      const dupPause = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "pause_job",
          projectId: wsProjId,
          jobId: agentJob.jobId,
          expectedVersion: agentJob.controlVersion,
          commandId: "v07-stdio-pause-1",
          source: "panel",
        },
      });
      assert.equal(dupPause.isError, false);
      assert.equal((dupPause.structuredContent as { result: HubControlResult }).result.idempotent, true);

      // Stale version rejection
      const staleRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "resume_job",
          projectId: wsProjId,
          jobId: agentJob.jobId,
          expectedVersion: agentJob.controlVersion, // stale
          commandId: "v07-stdio-stale-1",
          source: "panel",
        },
      });
      assert.equal(staleRes.isError, true);
      assert.equal(
        (staleRes.structuredContent as { error: { code: string } }).error.code,
        HUB_ERROR_CODES.STALE_COMMAND,
      );

      // Wait briefly for step s-1 to settle into paused state
      let pausedVersion = pauseCtrl.currentVersion;
      for (let i = 0; i < 20; i += 1) {
        const check = await conn.client.callTool({
          name: "hub_jobs",
          arguments: { projectId: wsProjId, jobId: agentJob.jobId },
        });
        const j = (check.structuredContent as { job: JobDetailView }).job;
        pausedVersion = j.controlVersion;
        if (j.status === "paused") break;
        await new Promise((r) => setTimeout(r, 100));
      }

      // Panel resumes job -> Agent sees completed
      const resumeRes = await conn.client.callTool({
        name: "hub_control",
        arguments: {
          action: "resume_job",
          projectId: wsProjId,
          jobId: agentJob.jobId,
          expectedVersion: pausedVersion,
          commandId: "v07-stdio-resume-1",
          source: "panel",
          dispatchMode: "sync",
        },
      });
      assert.equal(resumeRes.isError, false);
      const resumedJob = (resumeRes.structuredContent as { job: JobDetailView }).job;
      assert.equal(resumedJob.status, "completed");
      assert.ok(resumedJob.controlVersion > pausedVersion);

      // 6. Restart server process on same dataDir -> records survive intact with zero re-submission
      await conn.transport.close();
      conn = await connectServer(dataDir, dir, "v07-stdio-client-restarted");
      const afterRestart = await conn.client.callTool({
        name: "hub_jobs",
        arguments: { projectId: GLOBAL_TOOLBOX_PROJECT_ID, includeAllScopes: true },
      });
      const restartData = afterRestart.structuredContent as { totalCount: number; jobs: JobDetailView[] };
      assert.equal(restartData.totalCount, 2);
      const reloadedAgent = restartData.jobs.find((j) => j.jobId === agentJob.jobId)!;
      assert.equal(reloadedAgent.status, "completed");
      assert.equal(reloadedAgent.controlVersion, resumedJob.controlVersion);
      assert.equal(reloadedAgent.steps[0]!.attemptCount, 1);
      assert.equal(detectSensitivePatterns(JSON.stringify(restartData)).length, 0);
    } finally {
      await conn.transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
