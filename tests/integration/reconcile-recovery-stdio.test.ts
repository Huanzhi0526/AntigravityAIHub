import assert from "node:assert/strict";
import crypto from "node:crypto";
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
  type HubSnapshot,
  type JobArtifactView,
  type JobDetailView,
  type PlanPreviewResult,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import type { HubControlResult } from "../../src/worker/index.js";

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
      upper === "AI_HUB_TEST_CLOCK_ISO"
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
  assert.ok(matched?.challengeToken, "App-only poll must provide challengeToken");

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

async function waitForFileCondition(
  checkFn: () => boolean,
  timeoutMs = 8000,
  intervalMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (checkFn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("T08 Standalone MCP Server stdio integration: real process kill & startup auto-reconciliation, cross-day single settlement, unknown hold & safe retry, and zero-regeneration artifact recovery", () => {
  it("AC1 & AC3: kills live MCP Server process mid-flight at 23:55, restarts at 00:10 next day, auto-reconciles before scheduling without resubmitting, settles cross-day reservation once, isolates external spend, and stays idempotent", async () => {
    const dataDir = createTempDir("ai-hub-t08-kill-data-");
    const isolatedCwd = createTempDir("ai-hub-t08-kill-cwd-");
    const ws = path.join(isolatedCwd, "ws-kill-restart");
    const scriptsDir = path.join(ws, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    const smokePy = path.join(scriptsDir, "smoke.py");
    fs.writeFileSync(smokePy, "print('colab smoke ok')\n", "utf-8");

    const remoteLedgerPath = path.join(dataDir, "simulated-remote-ledger.json");

    // Process 1 starts on Day 1 23:55 Asia/Shanghai (2026-12-28T15:55:00.000Z)
    const proc1 = await connectServer(dataDir, isolatedCwd, "mcp-client-day1", {
      AI_HUB_TEST_CLOCK_ISO: "2026-12-28T15:55:00.000Z",
    });

    let projectId = "";
    let crashedJobId = "";
    let expectedStep3RemoteRef = "";

    try {
      // Confirm hub_control is registered & shared by model + app
      const toolsRes = await proc1.client.listTools();
      const ctrlTool = toolsRes.tools.find((t) => t.name === "hub_control");
      assert.ok(ctrlTool, "hub_control MUST be registered on bundled MCP Server");
      assert.deepEqual(
        (ctrlTool._meta as { ui?: { visibility?: string[] } })?.ui?.visibility,
        ["model", "app"],
      );

      const openRes = await proc1.client.callTool({
        name: "hub_open",
        arguments: { workspacePath: ws, projectAlias: "杀进程跨日对账项目", sessionId: "sess-kill" },
      });
      projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

      const { policyVersion: v1, snapshot: snapV1 } = await proposeAndConfirmPolicy(proc1.client, {
        projectId,
        sessionId: "sess-kill",
        reason: "设定跨日杀进程对账测试预算",
        changes: {
          accountAlias: "跨日杀进程主号",
          timeZone: "Asia/Shanghai",
          cycleType: "daily",
          allowedPlatforms: ["colab", "flow"],
          allowedActions: ["colab:run_script", "flow:generate_image"],
          addApprovedScripts: [{ path: smokePy, label: "smoke.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 90, projectLimit: 90, taskLimit: 30, safetyMargin: 0 },
            maxConcurrentRuntimes: 1,
          },
          flow: {
            flowCredits: { accountCycleLimit: 8, projectLimit: 20, taskLimit: 8, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      });
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      // Plan: Flow #1 (2 cr) -> Flow #2 (2 cr) -> Flow #3 (2 cr, killed mid-flight!) -> Flow #4 (2 cr) -> Colab
      const planRes = await proc1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          sessionId: "sess-kill",
          goal: "第 3 张图提交后真实强杀 MCP Server 并在次日自动对账恢复",
          steps: [
            {
              stepId: "s_img1",
              title: "Flow 第 1 张图",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
            {
              stepId: "s_img2",
              title: "Flow 第 2 张图",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s_img1"],
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
            {
              stepId: "s_img3",
              title: "Flow 第 3 张图（发包后进程崩溃）",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s_img2"],
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
            {
              stepId: "s_img4",
              title: "Flow 第 4 张图",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s_img3"],
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
            {
              stepId: "s_colab",
              title: "Colab 试跑",
              platform: "colab",
              action: "colab:run_script",
              dependsOn: ["s_img4"],
              scriptId,
              maxDurationMinutes: 15,
              cuRateUpperBound: 2,
            },
          ],
        },
      });
      const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
      assert.equal(plan.canDispatch, true);

      // Fire hub_submit with a 7s delay on s_img3 after writing the simulated remote record!
      const inFlightSubmitPromise = proc1.client
        .callTool({
          name: "hub_submit",
          arguments: {
            projectId,
            sessionId: "sess-kill",
            planId: plan.planId,
            policyVersion: v1,
            requestKey: "real-kill-midflight-01",
            simulation: {
              stepOverrides: {
                s_img3: {
                  outcome: "unknown_submission",
                  remoteStateAfterDisconnect: "succeeded_verified",
                  delayMs: 7000,
                  externalDeviceSpend: {
                    unitKey: "flow_credits",
                    deltaMinor: 3,
                    observedBalanceMinor: 1,
                    note: "其他设备网页消费 3 积分",
                  },
                },
              },
            },
          },
        })
        .catch(() => null); // Expected to abort when server process is hard-killed!

      // Wait until s_img3 has persisted both its pre-send record and simulated remote ledger record
      await waitForFileCondition(() => {
        if (!fs.existsSync(remoteLedgerPath)) return false;
        try {
          const parsed = JSON.parse(fs.readFileSync(remoteLedgerPath, "utf-8")) as {
            records?: Record<string, { stepId: string; jobId: string; remoteTaskId: string }>;
          };
          const rec = Object.values(parsed.records ?? {}).find((r) => r.stepId === "s_img3");
          if (rec) {
            crashedJobId = rec.jobId;
            expectedStep3RemoteRef = rec.remoteTaskId;
            return true;
          }
          return false;
        } catch {
          return false;
        }
      }, 8000);

      // REAL HARD KILL of MCP Server child process while s_img3 is mid-flight!
      const serverPid = proc1.transport.pid;
      assert.ok(serverPid && serverPid > 0, "Child MCP Server PID must be available");
      process.kill(serverPid, "SIGKILL");
      await inFlightSubmitPromise;
      await proc1.client.close().catch(() => undefined);
      await proc1.transport.close().catch(() => undefined);

      // Wait briefly for OS to release SQLite file handles cleanly
      await new Promise((r) => setTimeout(r, 200));

      // Verify SQLite state right after crash BEFORE Process 2 starts:
      // s_img3 is persisted as submitting/unknown, 2 credits reserved, s_img4 & s_colab still queued (0 attempts)!
      const inspectDb = new HubDatabase(dataDir);
      try {
        const s3Attempt = inspectDb
          .getConnection()
          .prepare("SELECT status, submission_state FROM step_attempts WHERE job_id = ? AND step_id = 's_img3'")
          .get(crashedJobId) as { status: string; submission_state: string } | undefined;
        assert.equal(s3Attempt?.status, "submitting");
        assert.equal(s3Attempt?.submission_state, "unknown");

        const s4Count = inspectDb
          .getConnection()
          .prepare("SELECT COUNT(*) AS cnt FROM step_attempts WHERE job_id = ? AND step_id IN ('s_img4', 's_colab')")
          .get(crashedJobId) as { cnt: number };
        assert.equal(Number(s4Count.cnt), 0, "Downstream steps must have 0 attempts at crash time");

        const acctBeforeRestart = inspectDb
          .getConnection()
          .prepare(
            "SELECT cycle_key, used_minor, reserved_minor FROM account_cycle_budgets WHERE account_alias = '跨日杀进程主号' AND unit_key = 'flow_credits'",
          )
          .get() as { cycle_key: string; used_minor: number; reserved_minor: number };
        assert.equal(acctBeforeRestart.cycle_key, "2026-12-28");
        assert.equal(acctBeforeRestart.used_minor, 4);
        assert.equal(acctBeforeRestart.reserved_minor, 2);
      } finally {
        inspectDb.close();
      }

      // Process 2 starts on Day 2 00:10 Asia/Shanghai (2026-12-28T16:10:00.000Z)!
      // Startup reconciliation hook runs BEFORE serving any tool calls!
      const proc2 = await connectServer(dataDir, isolatedCwd, "mcp-client-day2", {
        AI_HUB_TEST_CLOCK_ISO: "2026-12-28T16:10:00.000Z",
      });

      try {
        const jobRes = await proc2.client.callTool({
          name: "hub_jobs",
          arguments: { projectId, sessionId: "sess-kill", jobId: crashedJobId },
        });
        assert.equal(jobRes.isError, false);
        const recoveredJob = (jobRes.structuredContent as { job: JobDetailView }).job;

        // 1. s_img3 was automatically recovered on startup without resubmitting, then s_img4 & s_colab completed!
        assert.equal(recoveredJob.status, "completed");
        assert.equal(recoveredJob.completedSteps, 5);
        const s3 = recoveredJob.steps.find((s) => s.stepId === "s_img3")!;
        assert.equal(s3.attemptCount, 1, "s_img3 MUST NOT be resubmitted (attemptCount === 1)");
        assert.equal(s3.remoteRef, expectedStep3RemoteRef, "s_img3 MUST bind original remoteTaskId");
        assert.equal(s3.settlementSource, "platform_verified");
        assert.equal(recoveredJob.reconcileSummary?.resubmitCount, 0);
        assert.equal(recoveredJob.reconcileSummary?.regenerateCount, 0);
        assert.ok(
          (recoveredJob.reconcileSummary?.externalBalanceNotes.length ?? 0) >= 1,
          "External device balance delta must be reported separately",
        );

        // Verify simulated-remote-ledger submitCount for s_img3 stayed strictly 1 (0 resubmissions!)
        const remoteAfter = JSON.parse(fs.readFileSync(remoteLedgerPath, "utf-8")) as {
          records: Record<string, { stepId: string; submitCount: number; lookupCount: number }>;
        };
        const s3Remote = Object.values(remoteAfter.records).find((r) => r.stepId === "s_img3")!;
        assert.equal(s3Remote.submitCount, 1, "Remote submitCount for s_img3 MUST remain strictly 1");
        assert.ok(s3Remote.lookupCount >= 1, "Startup recovery MUST have looked up remote attempt");

        // 2. Cross-day single settlement check:
        // Day 2 cycle (2026-12-29) used = s_img3 (2, cross-day settled once!) + s_img4 (2) = 4; reserved = 0!
        // Project total used = img1(2) + img2(2) + img3(2) + img4(2) = 8 (NEVER 10, NEVER +3 external spend!)
        const statusDay2 = await proc2.client.callTool({
          name: "hub_status",
          arguments: { projectId, sessionId: "sess-kill" },
        });
        const snapDay2 = statusDay2.structuredContent as unknown as HubSnapshot;
        assert.equal(snapDay2.policy.cycleKey, "2026-12-29");
        const flowDay2 = snapDay2.policy.budgets.find((b) => b.unitKey === "flow_credits")!;
        assert.equal(flowDay2.accountUsedMinor, 4);
        assert.equal(flowDay2.accountReservedMinor, 0);
        assert.equal(flowDay2.projectUsedMinor, 8);
        assert.equal(flowDay2.projectReservedMinor, 0);
        assert.equal(flowDay2.allocatableMinor, 4);

        const s3SettleEntries = recoveredJob.ledgerEntries.filter(
          (e) => e.stepId === "s_img3" && e.entryType === "settle" && e.unitKey === "flow_credits",
        );
        assert.equal(s3SettleEntries.length, 1, "Cross-day step MUST settle strictly once");
        assert.ok(s3SettleEntries[0]!.note.includes("跨周期核清"));

        // 3. Repeat hub_control(reconcile) MUST be strictly idempotent!
        const repeatRec = await proc2.client.callTool({
          name: "hub_control",
          arguments: {
            action: "reconcile",
            projectId,
            sessionId: "sess-kill",
            jobId: crashedJobId,
          },
        });
        assert.equal(repeatRec.isError, false);
        const repeatRes = (repeatRec.structuredContent as { result: HubControlResult }).result;
        assert.equal(repeatRes.resubmitCount, 0);
        assert.equal(repeatRes.regenerateCount, 0);
        assert.equal(
          repeatRes.budgetSummary.find((b) => b.unitKey === "flow_credits")?.accountUsedMinor,
          4,
        );

        // 4. Verify artifacts query exposes original remoteArtifactRef and zero sensitive leaks
        const artRes = await proc2.client.callTool({
          name: "hub_artifacts",
          arguments: { projectId, sessionId: "sess-kill", jobId: crashedJobId },
        });
        assert.equal(artRes.isError, false);
        const artList = (artRes.structuredContent as { artifacts: JobArtifactView[] }).artifacts;
        assert.equal(artList.length, 6, "4 Flow images + 2 Colab outputs");
        assert.ok(artList.every((a) => Boolean(a.remoteArtifactRef)));
        assert.equal(detectSensitivePatterns(getTextContent(jobRes)).length, 0);
        assert.equal(detectSensitivePatterns(getTextContent(artRes)).length, 0);
        assert.equal(detectSensitivePatterns(JSON.stringify(recoveredJob)).length, 0);
      } finally {
        await proc2.client.close();
        await proc2.transport.close();
      }
    } finally {
      await proc1.client.close().catch(() => undefined);
      await proc1.transport.close().catch(() => undefined);
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("AC2, AC3 (estimated), and AC4 (disk_full -> redownload_artifact with 0 regenerations) over bundled stdio MCP interface", async () => {
    const dataDir = createTempDir("ai-hub-t08-ctrl-data-");
    const isolatedCwd = createTempDir("ai-hub-t08-ctrl-cwd-");
    const ws = path.join(isolatedCwd, "ws-ctrl");
    fs.mkdirSync(ws, { recursive: true });

    const { client, transport } = await connectServer(dataDir, isolatedCwd, "mcp-client-ctrl");
    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: { workspacePath: ws, projectAlias: "控制对账验收项目", sessionId: "sess-c" },
      });
      const projectId = (openRes.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

      const { policyVersion: v1 } = await proposeAndConfirmPolicy(client, {
        projectId,
        sessionId: "sess-c",
        reason: "授权 Flow 恢复与补下载测试预算",
        changes: {
          accountAlias: "控制验收主号",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      });

      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          sessionId: "sess-c",
          goal: "单步 Flow 用于验证未知拒绝、证实未提交重试、估计结算与补下载",
          steps: [
            {
              stepId: "s_flow_target",
              title: "Flow 目标生图",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;

      // 1. Unknown submission -> refuse retry_unsubmitted -> confirm not_submitted -> retry_unsubmitted succeeds!
      const unkSub = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          sessionId: "sess-c",
          planId: plan.planId,
          policyVersion: v1,
          requestKey: "stdio-ac2-unknown",
          simulation: {
            stepOverrides: {
              s_flow_target: { outcome: "unknown_submission", remoteStateAfterDisconnect: "unknown" },
            },
          },
        },
      });
      const unkJob = (unkSub.structuredContent as { job: JobDetailView }).job;
      assert.equal(unkJob.status, "reconciling");

      // Hard-reject retry_unsubmitted while still unknown!
      const badRetry = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "retry_unsubmitted",
          projectId,
          sessionId: "sess-c",
          jobId: unkJob.jobId,
          stepId: "s_flow_target",
        },
      });
      assert.equal(badRetry.isError, true);
      assert.equal(
        (badRetry.structuredContent as { error?: { code?: string } }).error?.code,
        "SUBMISSION_UNKNOWN",
      );

      // Reconcile with remote confirming not_submitted -> releases 2-credit reservation
      const recNotSub = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "reconcile",
          projectId,
          sessionId: "sess-c",
          jobId: unkJob.jobId,
          simulation: { remoteState: "not_submitted" },
        },
      });
      assert.equal(recNotSub.isError, false);
      assert.equal(
        (recNotSub.structuredContent as { result: HubControlResult }).result.budgetSummary.find(
          (b) => b.unitKey === "flow_credits",
        )?.accountReservedMinor,
        0,
      );

      // Now safe retry_unsubmitted succeeds cleanly!
      const safeRetry = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "retry_unsubmitted",
          projectId,
          sessionId: "sess-c",
          jobId: unkJob.jobId,
          stepId: "s_flow_target",
        },
      });
      assert.equal(safeRetry.isError, false);
      assert.equal((safeRetry.structuredContent as { job: JobDetailView }).job.status, "completed");

      // 2. Estimated settlement source + disk_full artifact write failure -> redownload_artifact (0 regenerations!)
      const estDiskSub = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          sessionId: "sess-c",
          planId: plan.planId,
          policyVersion: v1,
          requestKey: "stdio-ac3-ac4-est-diskfull",
          simulation: {
            stepOverrides: {
              s_flow_target: {
                outcome: "unknown_submission",
                remoteStateAfterDisconnect: "succeeded_estimated",
                artifactWriteFailure: "disk_full",
              },
            },
          },
        },
      });
      const estJob = (estDiskSub.structuredContent as { job: JobDetailView }).job;

      // Reconcile recovers original task with estimated settlement, but local disk_full holds step for redownload
      const estRec = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "reconcile",
          projectId,
          sessionId: "sess-c",
          jobId: estJob.jobId,
        },
      });
      assert.equal(estRec.isError, false);
      const estCtrl = (estRec.structuredContent as { result: HubControlResult }).result;
      assert.deepEqual(estCtrl.settlementSources, ["estimated"]);
      assert.equal(estCtrl.job?.status, "reconciling");
      assert.equal(estCtrl.job?.steps[0]?.settlementSource, "estimated");
      assert.equal(estCtrl.job?.steps[0]?.needsArtifactRedownload, true);
      assert.equal(estCtrl.job?.artifacts[0]?.verificationStatus, "failed");
      const remoteRef = estCtrl.job!.artifacts[0]!.remoteArtifactRef;
      assert.ok(remoteRef, "Original remoteArtifactRef MUST be retained on disk_full");

      // Redownload ONLY original artifact -> atomic .part -> length/SHA-256 -> rename!
      const redl = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "redownload_artifact",
          projectId,
          sessionId: "sess-c",
          jobId: estJob.jobId,
          stepId: "s_flow_target",
        },
      });
      assert.equal(redl.isError, false);
      const redlRes = (redl.structuredContent as { result: HubControlResult }).result;
      assert.equal(redlRes.regenerateCount, 0);
      assert.equal(redlRes.resubmitCount, 0);
      assert.equal(redlRes.job?.status, "completed");
      const fixedArt = redlRes.job!.artifacts[0]!;
      assert.equal(fixedArt.downloadStatus, "verified");
      assert.equal(fixedArt.remoteArtifactRef, remoteRef);

      // Verify real file materialized on workspace disk with exact size & SHA-256
      const diskPath = path.resolve(ws, ...fixedArt.relativePath.split("/"));
      assert.ok(fs.existsSync(diskPath), "Redownloaded file must exist on disk");
      const bytes = fs.readFileSync(diskPath);
      assert.equal(bytes.byteLength, fixedArt.sizeBytes);
      assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), fixedArt.sha256);

      // Confirm zero extra credits charged (2 from safeRetry + 2 from estimated = 4 total)
      assert.equal(
        redlRes.budgetSummary.find((b) => b.unitKey === "flow_credits")?.accountUsedMinor,
        4,
      );
      assert.equal(detectSensitivePatterns(getTextContent(redl)).length, 0);
    } finally {
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      fs.rmSync(isolatedCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
