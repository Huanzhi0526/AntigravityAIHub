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
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type CleanupExecuteResult,
  type CleanupPreviewResult,
  type DiagnosticsExportResult,
  type HubSnapshot,
  type JobArtifactView,
  type JobDetailView,
  type PlanPreviewResult,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { registerRemoteResourceOwnership } from "../../src/diagnostics/index.js";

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

describe("T16 Standalone Bundled MCP Server stdio integration: desensitized diagnostics export, preview-before-cleanup, and post-cleanup child-process restart recovery", () => {
  it("exports strictly redacted project-isolated diagnostics, cleans completed history while preserving local disk artifacts & protected records, and recovers reconciling job + tombstone anti-replay after real child-process restart", async () => {
    const dataDir = createTempDir("ai-hub-t16-stdio-data-");
    const isolatedCwd = createTempDir("ai-hub-t16-stdio-cwd-");
    const wsA = path.join(isolatedCwd, "ws-alpha");
    const wsB = path.join(isolatedCwd, "ws-beta");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    const clockIso = "2026-12-28T15:20:00.000Z";
    const proc1 = await connectServer(dataDir, isolatedCwd, "mcp-t16-proc1", {
      AI_HUB_TEST_CLOCK_ISO: clockIso,
    });

    let projAId = "";
    let projBId = "";
    let completedJobId = "";
    let completedPlanId = "";
    let completedArtifactDiskPath = "";
    let completedArtifactSha = "";
    let reconcilingJobId = "";
    let reconcilingOriginalRemoteRef = "";
    let policyVersionA = 0;
    const completedReqKey = "rk-stdio-cleanable-done-01";
    const rawPromptA = "STDIO_SECRET_PROMPT_ALPHA_DO_NOT_EXPORT_112233";
    const rawPromptB = "STDIO_SECRET_PROMPT_BETA_FOREIGN_445566";

    try {
      // 1. Verify hub_diagnostics is registered and shared by model + app
      const toolsRes = await proc1.client.listTools();
      const diagTool = toolsRes.tools.find((t) => t.name === "hub_diagnostics");
      assert.ok(diagTool, "hub_diagnostics MUST be registered on bundled MCP Server");
      assert.deepEqual(
        (diagTool._meta as { ui?: { visibility?: string[] } })?.ui?.visibility,
        ["model", "app"],
      );

      // Reject unknown fields (strict Zod validation)
      const unknownArgRes = await proc1.client.callTool({
        name: "hub_diagnostics",
        arguments: { action: "export_diagnostics", injectedEvilField: "boom" },
      });
      assert.equal(unknownArgRes.isError, true);

      // Open Project A & Project B
      const openA = await proc1.client.callTool({
        name: "hub_open",
        arguments: { workspacePath: wsA, projectAlias: "集成项目Alpha", sessionId: "sess-a" },
      });
      projAId = (openA.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

      const openB = await proc1.client.callTool({
        name: "hub_open",
        arguments: { workspacePath: wsB, projectAlias: "机密跨项目Beta", sessionId: "sess-b" },
      });
      projBId = (openB.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

      // Authorize budgets for Project A & Project B
      const authA = await proposeAndConfirmPolicy(proc1.client, {
        projectId: projAId,
        sessionId: "sess-a",
        reason: "Alpha 集成预算",
        changes: {
          accountAlias: "集成账号Alpha",
          timeZone: "Asia/Shanghai",
          cycleType: "daily",
          allowedPlatforms: ["flow", "colab", "aistudio"],
          allowedActions: ["flow:generate_image", "colab:inspect", "aistudio:analyze"],
          flow: {
            flowCredits: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      });
      policyVersionA = authA.policyVersion;

      const authB = await proposeAndConfirmPolicy(proc1.client, {
        projectId: projBId,
        sessionId: "sess-b",
        reason: "Beta 集成预算",
        changes: {
          accountAlias: "集成账号Beta",
          timeZone: "Asia/Shanghai",
          cycleType: "daily",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      });

      // Create pending proposal in Project A to obtain a real challengeToken (must NEVER leak in diagnostics!)
      await proc1.client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId: projAId,
          sessionId: "sess-a",
          reason: "待核准提额",
          changes: { flow: { flowCredits: { accountCycleLimit: 18 } } },
        },
      });
      const pollPending = await proc1.client.callTool({
        name: "hub_app_poll",
        arguments: { sessionId: "sess-a", refresh: true },
      });
      const challengeTokenA = (
        pollPending.structuredContent as { snapshot: HubSnapshot }
      ).snapshot.policy.pendingProposals[0]!.challengeToken;
      assert.ok(challengeTokenA.length >= 16);

      // Save AI Studio drafts (1 closed + 1 open in Project A; 1 open in Project B) with secret raw prompts
      const closedDraftRes = await proc1.client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "save_draft",
          projectId: projAId,
          sessionId: "sess-a",
          title: "Alpha 旧草稿",
          targetModel: "gemini-2.5-pro",
          promptText: "CLOSED_OLD_DRAFT_PROMPT_ALPHA_9999",
        },
      });
      const closedDraftId = (
        closedDraftRes.structuredContent as { draft: { draftId: string } }
      ).draft.draftId;
      await proc1.client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "close_draft",
          projectId: projAId,
          sessionId: "sess-a",
          draftId: closedDraftId,
        },
      });
      await proc1.client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "save_draft",
          projectId: projAId,
          sessionId: "sess-a",
          title: "Alpha 打开中草稿",
          targetModel: "gemini-2.5-pro",
          promptText: rawPromptA,
        },
      });
      await proc1.client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "save_draft",
          projectId: projBId,
          sessionId: "sess-b",
          title: "Beta 机密草稿",
          targetModel: "gemini-2.5-pro",
          promptText: rawPromptB,
        },
      });

      // Submit a completed job in Project B (must NEVER appear in Project A diagnostics!)
      const planBRes = await proc1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId: projBId,
          sessionId: "sess-b",
          goal: "Beta 独立生成任务",
          steps: [
            {
              stepId: "s_beta_1",
              title: "Beta 图片",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const planBId = (planBRes.structuredContent as { plan: PlanPreviewResult }).plan.planId;
      const subBRes = await proc1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: projBId,
          sessionId: "sess-b",
          planId: planBId,
          policyVersion: authB.policyVersion,
          requestKey: "rk-stdio-beta-only",
        },
      });
      const jobBId = (subBRes.structuredContent as { job: JobDetailView }).job.jobId;

      // Project A Job 1: COMPLETED settled job (2 credits) with real disk artifact
      const planDoneRes = await proc1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId: projAId,
          sessionId: "sess-a",
          goal: "PLAN_GOAL_SECRET_TEXT_ALPHA_778899",
          steps: [
            {
              stepId: "s_a_done",
              title: "Alpha 已完成图片",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      completedPlanId = (planDoneRes.structuredContent as { plan: PlanPreviewResult }).plan.planId;

      const subDoneRes = await proc1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: projAId,
          sessionId: "sess-a",
          planId: completedPlanId,
          policyVersion: policyVersionA,
          requestKey: completedReqKey,
          simulation: {
            stepOverrides: {
              s_a_done: { outcome: "succeed", settlementSource: "platform_verified" },
            },
          },
        },
      });
      assert.equal(subDoneRes.isError, false);
      const doneJob = (subDoneRes.structuredContent as { job: JobDetailView }).job;
      completedJobId = doneJob.jobId;
      assert.equal(doneJob.status, "completed");
      assert.equal(doneJob.artifacts.length, 1);

      completedArtifactDiskPath = path.resolve(wsA, ...doneJob.artifacts[0]!.relativePath.split("/"));
      assert.ok(fs.existsSync(completedArtifactDiskPath), "Completed job disk artifact must exist");
      completedArtifactSha = crypto
        .createHash("sha256")
        .update(fs.readFileSync(completedArtifactDiskPath))
        .digest("hex");

      // Project A Job 2: RECONCILING job (step 1 lost receipt -> remote succeeded_verified on restart, step 2 downstream waiting!)
      const planRecRes = await proc1.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId: projAId,
          sessionId: "sess-a",
          goal: "清理后重启对账恢复测试任务",
          steps: [
            {
              stepId: "s_rec_1",
              title: "失联待对账图片",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
            {
              stepId: "s_rec_2",
              title: "对账恢复后下游图片",
              platform: "flow",
              action: "flow:generate_image",
              dependsOn: ["s_rec_1"],
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const planRecId = (planRecRes.structuredContent as { plan: PlanPreviewResult }).plan.planId;
      const subRecRes = await proc1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: projAId,
          sessionId: "sess-a",
          planId: planRecId,
          policyVersion: policyVersionA,
          requestKey: "rk-stdio-reconciling-protected",
          simulation: {
            stepOverrides: {
              s_rec_1: {
                outcome: "unknown_submission",
                remoteStateAfterDisconnect: "succeeded_verified",
              },
            },
          },
        },
      });
      assert.equal(subRecRes.isError, false);
      const recJob = (subRecRes.structuredContent as { job: JobDetailView }).job;
      reconcilingJobId = recJob.jobId;
      assert.equal(recJob.status, "reconciling");
      reconcilingOriginalRemoteRef = recJob.steps[0]!.attempts[0]!.expectedRemoteRef ?? "";
      assert.ok(reconcilingOriginalRemoteRef.startsWith("sim_flow_"));

      // Register an unreleased Colab runtime record in SQLite for Project A
      const helperDb = new HubDatabase(dataDir);
      try {
        assert.equal(helperDb.schemaVersion, 3, "Database migration schemaVersion MUST stay 3");
        registerRemoteResourceOwnership(helperDb, {
          projectId: projAId,
          platform: "colab",
          remoteRef: "colab-unreleased-stdio-01",
          sessionName: "aihub-stdio-gpu",
          hardware: "T4",
          ownership: "hub_owned",
          releaseState: "release_pending",
          note: "待核实释放的远端算力记录",
        });
      } finally {
        helperDb.close();
      }

      // === TEST AC1 & AC3: Export desensitized diagnostics for Project A ===
      const exportRes = await proc1.client.callTool({
        name: "hub_diagnostics",
        arguments: {
          action: "export_diagnostics",
          projectId: projAId,
          sessionId: "sess-a",
          writeFile: true,
        },
      });
      assert.equal(exportRes.isError, false, `Export failed: ${getTextContent(exportRes)}`);
      const exportPayload = exportRes.structuredContent as {
        result: DiagnosticsExportResult;
      };
      const diag = exportPayload.result.diagnostics;
      const exportedFile = exportPayload.result.exportedFile!;
      assert.ok(exportedFile, "Diagnostics file must be written");
      assert.equal(diag.databaseSchemaVersion, 3);
      assert.equal(diag.platforms.length, 3);
      assert.ok(diag.recentFailuresAndBlocks.some((f) => f.errorCode === HUB_ERROR_CODES.SUBMISSION_UNKNOWN));

      const exportedDiskPath = path.resolve(wsA, ...exportedFile.relativePath.split("/"));
      assert.ok(fs.existsSync(exportedDiskPath), "Exported diagnostics JSON must exist on disk");
      const exportedDiskText = fs.readFileSync(exportedDiskPath, "utf-8");

      for (const payloadStr of [
        JSON.stringify(exportPayload.result),
        exportedDiskText,
        getTextContent(exportRes),
      ]) {
        assert.deepEqual(detectSensitivePatterns(payloadStr), []);
        assert.equal(payloadStr.includes(challengeTokenA), false, "Must NOT leak challengeToken");
        assert.equal(payloadStr.includes(rawPromptA), false, "Must NOT leak Project A raw prompt");
        assert.equal(payloadStr.includes(rawPromptB), false, "Must NOT leak Project B raw prompt");
        assert.equal(
          payloadStr.includes("PLAN_GOAL_SECRET_TEXT_ALPHA_778899"),
          false,
          "Must NOT leak raw plan goal prompt",
        );
        assert.equal(payloadStr.includes(wsA), false, "Must NOT leak wsA absolute path");
        assert.equal(payloadStr.includes(wsB), false, "Must NOT leak wsB absolute path");
        assert.equal(payloadStr.includes(projBId), false, "Must NOT leak Project B ID");
        assert.equal(payloadStr.includes("机密跨项目Beta"), false, "Must NOT leak Project B alias");
        assert.equal(payloadStr.includes(jobBId), false, "Must NOT leak Project B jobId");
      }

      // === TEST AC2: Preview cleanup -> Execute cleanup ===
      const previewRes = await proc1.client.callTool({
        name: "hub_diagnostics",
        arguments: {
          action: "preview_cleanup",
          projectId: projAId,
          sessionId: "sess-a",
        },
      });
      assert.equal(previewRes.isError, false);
      const preview = (previewRes.structuredContent as { preview: CleanupPreviewResult }).preview;
      assert.equal(preview.cleanable.cleanableJobCount, 1);
      assert.equal(preview.cleanable.completedJobs[0]!.jobId, completedJobId);
      assert.equal(preview.cleanable.cleanableClosedDraftCount, 1);
      assert.equal(preview.protectedItems.reconcilingJobs.length, 1);
      assert.equal(preview.protectedItems.reconcilingJobs[0]!.jobId, reconcilingJobId);
      assert.equal(preview.protectedItems.unsettledReservationJobs.length, 1);
      assert.equal(preview.protectedItems.unreleasedResources.length, 1);
      assert.equal(preview.protectedItems.openDrafts.length, 1);
      assert.ok(preview.preservedUserArtifacts.some((a) => a.jobId === completedJobId && a.diskFileExists));

      const execRes = await proc1.client.callTool({
        name: "hub_diagnostics",
        arguments: {
          action: "execute_cleanup",
          projectId: projAId,
          sessionId: "sess-a",
          previewToken: preview.previewToken,
          confirmCleanup: true,
          reason: "stdio 集成测试安全清理",
        },
      });
      assert.equal(execRes.isError, false, `Execute cleanup failed: ${getTextContent(execRes)}`);
      const cleanup = (execRes.structuredContent as { cleanup: CleanupExecuteResult }).cleanup;
      assert.equal(cleanup.deleted.jobs, 1);
      assert.equal(cleanup.deleted.closedDrafts, 1);
      assert.equal(cleanup.preserved.diskFilesDeleted, 0);
      assert.equal(cleanup.preserved.reconcilingJobsCount, 1);
      assert.equal(cleanup.preserved.unreleasedResourcesCount, 1);
      assert.equal(cleanup.preserved.idempotencyTombstonesCount, 1);
      assert.ok(fs.existsSync(completedArtifactDiskPath), "Disk material file MUST survive cleanup");
    } finally {
      await proc1.client.close();
      await proc1.transport.close();
    }

    // === TEST AC3: Real child-process restart of bundled ai-hub-server.mjs on SAME --data-dir ===
    const proc2 = await connectServer(dataDir, isolatedCwd, "mcp-t16-proc2-after-cleanup", {
      AI_HUB_TEST_CLOCK_ISO: "2026-12-28T15:25:00.000Z",
    });

    try {
      // 1. Reconciling job MUST have been auto-recovered on startup with original remoteId & 0 resubmits!
      const recJobRes = await proc2.client.callTool({
        name: "hub_jobs",
        arguments: { projectId: projAId, jobId: reconcilingJobId },
      });
      assert.equal(recJobRes.isError, false);
      const recJobAfter = (recJobRes.structuredContent as { job: JobDetailView }).job;
      assert.equal(recJobAfter.status, "completed");
      assert.equal(recJobAfter.completedSteps, 2);
      assert.equal(recJobAfter.steps[0]!.remoteRef, reconcilingOriginalRemoteRef);
      assert.equal(recJobAfter.steps[0]!.attemptCount, 1, "Must NOT resubmit lost step after cleanup+restart");
      assert.equal(recJobAfter.reconcileSummary?.resubmitCount, 0);

      // Budget integrity: cleaned completedJob (2) + recovered s_rec_1 (2) + s_rec_2 (2) = 6 used, 0 reserved!
      const budgetSummary = (
        recJobRes.structuredContent as {
          budgetSummary: Array<{
            platform: string;
            unitKey: string;
            accountUsedMinor: number;
            accountReservedMinor: number;
            allocatableMinor: number;
          }>;
        }
      ).budgetSummary;
      const flowUnit = budgetSummary.find(
        (b) => b.platform === "flow" && b.unitKey === "flow_credits",
      )!;
      assert.equal(flowUnit.accountUsedMinor, 6);
      assert.equal(flowUnit.accountReservedMinor, 0);
      assert.equal(flowUnit.allocatableMinor, 4);

      // 2. Replay old cleaned job's requestKey -> blocked by persisted tombstone (idempotentReplay=true, 0 charge!)
      const replayRes = await proc2.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId: projAId,
          sessionId: "sess-a",
          planId: completedPlanId,
          policyVersion: policyVersionA,
          requestKey: completedReqKey,
          simulation: {
            stepOverrides: {
              s_a_done: { outcome: "succeed", settlementSource: "platform_verified" },
            },
          },
        },
      });
      assert.equal(replayRes.isError, false, `Tombstone replay failed: ${getTextContent(replayRes)}`);
      const replayStructured = replayRes.structuredContent as {
        result: { idempotentReplay: boolean; job: JobDetailView };
      };
      assert.equal(replayStructured.result.idempotentReplay, true);
      assert.equal(replayStructured.result.job.jobId, completedJobId);
      assert.equal(replayStructured.result.job.safetyAudit.externalRealCalls, 0);

      // Verify budget did NOT increase after tombstone replay
      const jobsCheckAfterReplay = await proc2.client.callTool({
        name: "hub_jobs",
        arguments: { projectId: projAId },
      });
      const flowAfterReplay = (
        jobsCheckAfterReplay.structuredContent as {
          budgetSummary: Array<{ platform: string; unitKey: string; accountUsedMinor: number }>;
        }
      ).budgetSummary.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      assert.equal(flowAfterReplay.accountUsedMinor, 6, "Tombstone replay MUST NOT consume extra budget");

      // 3. Cleaned job's local disk artifact is STILL intact & queryable via hub_artifacts!
      assert.ok(fs.existsSync(completedArtifactDiskPath));
      assert.equal(
        crypto.createHash("sha256").update(fs.readFileSync(completedArtifactDiskPath)).digest("hex"),
        completedArtifactSha,
      );
      const artsRes = await proc2.client.callTool({
        name: "hub_artifacts",
        arguments: { projectId: projAId, jobId: completedJobId },
      });
      assert.equal(artsRes.isError, false);
      const arts = (artsRes.structuredContent as { artifacts: JobArtifactView[] }).artifacts;
      assert.equal(arts.length, 1);
      assert.equal(arts[0]!.sha256, completedArtifactSha);
    } finally {
      await proc2.client.close();
      await proc2.transport.close();
    }
  });
});
