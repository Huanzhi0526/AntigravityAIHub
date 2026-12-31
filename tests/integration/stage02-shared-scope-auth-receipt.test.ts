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
  GLOBAL_TOOLBOX_PROJECT_ID,
  detectSensitivePatterns,
  type AuthorizationGrantView,
  type HubSnapshot,
} from "../../src/shared/index.js";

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

async function connectPackagedServer(options: {
  dataDir: string;
  cwd: string;
  uiCapable: boolean;
}) {
  const capabilities = options.uiCapable
    ? {
        extensions: {
          "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
          "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
        },
      }
    : {};

  const client = new Client(
    {
      name: options.uiCapable ? "stage02-panel-sim" : "stage02-agent-sim",
      version: "0.4.0",
    },
    { capabilities: capabilities as Record<string, unknown> },
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntryPath, `--data-dir=${options.dataDir}`],
    cwd: options.cwd,
    env: buildIsolatedOfflineEnv(options.cwd),
    stderr: "pipe",
  });

  await client.connect(transport);
  return { client, transport };
}

function unwrapSnapshot(res: { structuredContent?: unknown }): HubSnapshot {
  const sc = res.structuredContent as Record<string, unknown> | undefined;
  if (sc && typeof sc === "object" && "snapshot" in sc && sc.snapshot) {
    return sc.snapshot as HubSnapshot;
  }
  return sc as unknown as HubSnapshot;
}

async function approveProjectPolicy(
  client: Client,
  params: {
    projectId: string;
    accountAlias: string;
    flowProjectCreditsLimit: number;
    flowTaskCreditsLimit: number;
  },
): Promise<HubSnapshot> {
  const propRes = await client.callTool({
    name: "hub_policy",
    arguments: {
      projectId: params.projectId,
      action: "propose",
      reason: `批准 ${params.accountAlias} 测试策略`,
      changes: {
        accountAlias: params.accountAlias,
        allowedPlatforms: ["flow", "colab", "aistudio"],
        allowedActions: [
          "flow:generate_image",
          "flow:generate_video",
          "colab:inspect",
          "colab:run_script",
          "aistudio:analyze",
        ],
        flow: {
          allowedCreditPools: ["daily_flow_credits"],
          flowCredits: {
            accountCycleLimit: params.flowProjectCreditsLimit * 2,
            projectLimit: params.flowProjectCreditsLimit,
            taskLimit: params.flowTaskCreditsLimit,
          },
        },
      },
    },
  });
  assert.equal(propRes.isError, false, "policy propose must succeed");

  // Fetch panel-visible challengeToken via hub_app_poll
  const pollRes = await client.callTool({
    name: "hub_app_poll",
    arguments: { refresh: true },
  });
  const pollSnap = unwrapSnapshot(pollRes);
  const pending = pollSnap.policy.pendingProposals[0];
  assert.ok(pending?.proposalId && pending?.challengeToken, "panel poll must expose challengeToken");

  const confirmRes = await client.callTool({
    name: "hub_app_confirm_policy",
    arguments: {
      projectId: params.projectId,
      proposalId: pending.proposalId,
      basePolicyVersion: pending.basePolicyVersion,
      decision: "approve",
      challengeToken: pending.challengeToken,
    },
  });
  assert.equal(confirmRes.isError, false, "policy confirm must succeed");
  return unwrapSnapshot(confirmRes);
}

describe("0.4 Stage 02 (#82) 共用交互、作用域隔离、共享预算、防伪回执与断线恢复（打包 stdio）", () => {
  it("严格隔离快速切换项目/账号草稿与文件、拦截错号/过期/重复/迟到回执、共享并发预算与撤销授权", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s02-data-"));
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s02-home-"));
    const wsA = path.join(homeDir, "ws-alpha");
    const wsB = path.join(homeDir, "ws-beta");
    const unapprovedDir = path.join(homeDir, "ws-unapproved");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.mkdirSync(unapprovedDir, { recursive: true });

    const outsideSecretFile = path.join(unapprovedDir, "outside.png");
    fs.writeFileSync(outsideSecretFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    let { client, transport } = await connectPackagedServer({
      dataDir,
      cwd: homeDir,
      uiCapable: true,
    });

    try {
      // 1. Register Project A & Project B + Global Toolbox draft isolation
      await client.callTool({
        name: "hub_open",
        arguments: {},
      });

      const globalDraftRes = await client.callTool({
        name: "hub_app_global_draft",
        arguments: {
          action: "save_global_draft",
          title: "全局灵感草稿",
          promptText: "Global-only prompt",
          sharedWithAgent: false,
        },
      });
      assert.equal(globalDraftRes.isError, false);

      const regARes = await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "项目Alpha", workspacePath: wsA, sessionId: "reg-alpha" },
      });
      assert.equal(regARes.isError, false);
      const projA = unwrapSnapshot(regARes).activeProject!.projectId;

      const selARes = await client.callTool({
        name: "hub_app_select_project",
        arguments: { projectId: projA },
      });
      assert.equal(selARes.isError, false);
      const snapA0 = unwrapSnapshot(selARes);
      assert.notEqual(projA, GLOBAL_TOOLBOX_PROJECT_ID);
      assert.equal(
        snapA0.globalDrafts?.length ?? 0,
        0,
        "Global Toolbox draft must NOT leak into Project Alpha",
      );

      // Save draft in Project Alpha and verify activeProject stays Project Alpha (never resets to Global!)
      const projADraftRes = await client.callTool({
        name: "hub_app_global_draft",
        arguments: {
          action: "save_global_draft",
          title: "Alpha专属草稿",
          promptText: "Alpha-only prompt",
          sharedWithAgent: false,
        },
      });
      assert.equal(projADraftRes.isError, false);
      const snapAfterAlphaDraft = unwrapSnapshot(projADraftRes);
      assert.equal(snapAfterAlphaDraft.activeProject?.projectId, projA);
      assert.equal(snapAfterAlphaDraft.globalDrafts?.length, 1);

      const regBRes = await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "项目Beta", workspacePath: wsB, sessionId: "reg-beta" },
      });
      assert.equal(regBRes.isError, false);
      const projB = unwrapSnapshot(regBRes).activeProject!.projectId;

      const selBRes = await client.callTool({
        name: "hub_app_select_project",
        arguments: { projectId: projB },
      });
      assert.equal(selBRes.isError, false);
      const snapB0 = unwrapSnapshot(selBRes);
      assert.notEqual(projB, projA);
      assert.equal(
        snapB0.globalDrafts?.length ?? 0,
        0,
        "Project Alpha draft must NOT leak into Project Beta",
      );

      // Switch back to Project Alpha
      await client.callTool({
        name: "hub_app_select_project",
        arguments: { projectId: projA },
      });

      // 2. Zero-spend barrier BEFORE policy approval: dispatch must be rejected with externalSubmitCalls = 0
      const unauthDispatch = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "未授权尝试",
          requestKey: "req-unauth-1",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 2,
        },
      });
      assert.equal(unauthDispatch.isError, true);
      const unauthOut = (unauthDispatch.structuredContent as { result: { errorCode: string; externalSubmitCalls: number } }).result;
      assert.equal(unauthOut.errorCode, "AUTH_REQUIRED");
      assert.equal(unauthOut.externalSubmitCalls, 0);

      // Approve policy for Project Alpha under account `acct-alpha` with project budget cap = 5 credits
      await approveProjectPolicy(client, {
        projectId: projA,
        accountAlias: "acct-alpha",
        flowProjectCreditsLimit: 5,
        flowTaskCreditsLimit: 4,
      });

      // 3. Paid channel & quoteOnly preview zero-spend barrier
      const paidAttempt = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          platform: "aistudio",
          toolId: "chat",
          channel: "developer_api",
          modelId: "gemini-2.5-pro",
          promptText: "禁止付费回退",
          requestKey: "req-paid-1",
        },
      });
      assert.equal(paidAttempt.isError, true);
      assert.equal(
        (paidAttempt.structuredContent as { result: { errorCode: string; externalSubmitCalls: number } }).result.errorCode,
        "BILLING_RISK_BLOCKED",
      );

      const previewOnly = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "preview",
          projectId: projA,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "仅预估不消费",
          requestKey: "req-preview-1",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 3,
        },
      });
      assert.equal(previewOnly.isError, false);
      const previewOut = (
        previewOnly.structuredContent as {
          result: {
            externalSubmitCalls: number;
            dispatchOutcome: { quoteOnly: boolean; externalSubmitAllowed: boolean; task: unknown };
          };
        }
      ).result;
      assert.equal(previewOut.externalSubmitCalls, 0);
      assert.equal(previewOut.dispatchOutcome.quoteOnly, true);
      assert.equal(previewOut.dispatchOutcome.externalSubmitAllowed, false);
      assert.equal(previewOut.dispatchOutcome.task, null);

      // 4. Source Picker security: Agent staging blocked, sensitive file blocked, -v2 non-overwrite, unapproved path & symlink blocked
      const agentStageBlocked = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "stage_dropped_input",
          projectId: projA,
          fileName: "safe.png",
          contentBase64: Buffer.from("pngdata").toString("base64"),
        },
      });
      assert.equal(agentStageBlocked.isError, true);
      assert.equal(
        (agentStageBlocked.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "CONFIRMATION_REQUIRED",
      );

      const sensitiveBlocked = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "stage_dropped_input",
          projectId: projA,
          fileName: ".env.production",
          contentBase64: Buffer.from("SECRET=1").toString("base64"),
        },
      });
      assert.equal(sensitiveBlocked.isError, true);
      assert.equal(
        (sensitiveBlocked.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "SENSITIVE_ATTACHMENT_BLOCKED",
      );

      const pngBytes1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
      const pngBytes2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);
      const stage1 = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "stage_dropped_input",
          projectId: projA,
          fileName: "poster.png",
          contentBase64: pngBytes1.toString("base64"),
        },
      });
      assert.equal(stage1.isError, false);
      const staged1 = (
        stage1.structuredContent as {
          result: { stagedInput: { fileName: string; authorizedPath: string } };
        }
      ).result.stagedInput;
      assert.equal(staged1.fileName, "poster.png");

      const stage2 = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "stage_dropped_input",
          projectId: projA,
          fileName: "poster.png",
          contentBase64: pngBytes2.toString("base64"),
        },
      });
      assert.equal(stage2.isError, false);
      const staged2 = (
        stage2.structuredContent as {
          result: { stagedInput: { fileName: string; authorizedPath: string } };
        }
      ).result.stagedInput;
      assert.equal(staged2.fileName, "poster-v2.png", "second upload must auto-version to -v2 without overwrite");
      assert.deepEqual(fs.readFileSync(staged1.authorizedPath), pngBytes1);
      assert.deepEqual(fs.readFileSync(staged2.authorizedPath), pngBytes2);

      // Attempt symlink/junction escape inside staged dir if OS permits creating symlink/junction
      const stagedDir = path.dirname(staged1.authorizedPath);
      const escapeLinkPath = path.join(stagedDir, "escape-link.png");
      let createdSymlink = false;
      try {
        fs.symlinkSync(outsideSecretFile, escapeLinkPath, "file");
        createdSymlink = true;
      } catch {
        // Windows without Developer Mode may disallow file symlinks; directory junction test below still runs
      }
      const junctionDir = path.join(stagedDir, "escape-junction");
      let createdJunction = false;
      try {
        fs.symlinkSync(unapprovedDir, junctionDir, "junction");
        createdJunction = true;
      } catch {
        // Ignore if environment forbids junctions
      }

      const pickerList = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "list_authorized_inputs",
          projectId: projA,
        },
      });
      assert.equal(pickerList.isError, false);
      const candidates = (
        pickerList.structuredContent as {
          result: { authorizedInputs: Array<{ fileName: string; authorizedPath: string }> };
        }
      ).result.authorizedInputs;
      assert.ok(candidates.some((c) => c.fileName === "poster.png"));
      assert.ok(candidates.some((c) => c.fileName === "poster-v2.png"));
      assert.ok(
        !candidates.some((c) => c.fileName === "outside.png" || c.fileName === "escape-link.png"),
        "Symlinks and junctions pointing outside trusted root must never appear in Source Picker",
      );

      if (createdSymlink) {
        const symBlocked = await client.callTool({
          name: "hub_app_scoped_task",
          arguments: {
            action: "save_draft",
            projectId: projA,
            selectedFilePaths: [escapeLinkPath],
          },
        });
        assert.equal(symBlocked.isError, true);
      }
      if (createdJunction) {
        const juncBlocked = await client.callTool({
          name: "hub_app_scoped_task",
          arguments: {
            action: "save_draft",
            projectId: projA,
            selectedFilePaths: [path.join(junctionDir, "outside.png")],
          },
        });
        assert.equal(juncBlocked.isError, true);
      }

      // Out-of-scope unapproved workspace path must be rejected on both Panel and Agent
      const outOfScopeDraft = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "save_draft",
          projectId: projA,
          selectedFilePaths: [outsideSecretFile],
        },
      });
      assert.equal(outOfScopeDraft.isError, true);
      assert.equal(
        (outOfScopeDraft.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "PATH_FORBIDDEN",
      );

      // 5. Dispatch Task 1 from Panel (reserving 3 of 5 credits) + Double-click dedup + Agent shared budget block
      const disp1 = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "主任务海报 v1",
          selectedFilePaths: [staged1.authorizedPath],
          requestKey: "req-task-1",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 3,
        },
      });
      assert.equal(disp1.isError, false);
      const out1 = (
        disp1.structuredContent as {
          result: {
            dispatchOutcome: {
              deduplicated: boolean;
              externalSubmitAllowed: boolean;
              receiptNonce: string;
              task: { taskId: string; draftVersion: number; attemptSeq: number; reservedMinor: number };
            };
          };
        }
      ).result.dispatchOutcome;
      assert.equal(out1.deduplicated, false);
      assert.equal(out1.externalSubmitAllowed, true);
      assert.ok(out1.receiptNonce);
      const task1Id = out1.task.taskId;
      const task1Nonce = out1.receiptNonce;
      assert.equal(out1.task.reservedMinor, 3);

      // Double-click with same requestKey -> deduplicated, externalSubmitAllowed = false
      const dupClick = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "主任务海报 v1",
          selectedFilePaths: [staged1.authorizedPath],
          requestKey: "req-task-1",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 3,
        },
      });
      assert.equal(dupClick.isError, false);
      const dupOut = (
        dupClick.structuredContent as {
          result: { dispatchOutcome: { deduplicated: boolean; externalSubmitAllowed: boolean } };
        }
      ).result.dispatchOutcome;
      assert.equal(dupOut.deduplicated, true);
      assert.equal(dupOut.externalSubmitAllowed, false);

      // Concurrent Agent call asking for 3 credits when 3 of 5 are already reserved in-flight -> BUDGET_EXCEEDED!
      const agentOverBudget = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "Agent 并发任务超额测试",
          requestKey: "req-agent-over-1",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 3,
        },
      });
      assert.equal(agentOverBudget.isError, true);
      assert.equal(
        (agentOverBudget.structuredContent as { result: { errorCode: string; externalSubmitCalls: number } }).result.errorCode,
        "BUDGET_BLOCKED",
      );

      // 6. Anti-spoofing receipt checks: wrong taskId, wrong project, wrong nonce, superseded version, valid commit, duplicate replay
      const wrongIdReceipt = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "commit_receipt",
          projectId: projA,
          taskId: "stask_nonexistent_wrong_id",
          receiptNonce: task1Nonce,
          resultText: "spoof",
        },
      });
      assert.equal(wrongIdReceipt.isError, true);
      assert.equal(
        (wrongIdReceipt.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "JOB_NOT_FOUND",
      );

      const crossProjReceipt = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "commit_receipt",
          projectId: projB,
          taskId: task1Id,
          receiptNonce: task1Nonce,
          resultText: "cross-project spoof",
        },
      });
      assert.equal(crossProjReceipt.isError, true);
      assert.equal(
        (crossProjReceipt.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "PROJECT_NOT_FOUND",
      );

      const wrongNonceReceipt = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "commit_receipt",
          projectId: projA,
          taskId: task1Id,
          receiptNonce: "rcpt_forged_0000000000000000",
          resultText: "wrong nonce spoof",
        },
      });
      assert.equal(wrongNonceReceipt.isError, true);
      assert.equal(
        (wrongNonceReceipt.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "PERMIT_INVALID",
      );

      const staleVersionReceipt = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "commit_receipt",
          projectId: projA,
          taskId: task1Id,
          receiptNonce: task1Nonce,
          expectedDraftVersion: 99,
          resultText: "stale version",
        },
      });
      assert.equal(staleVersionReceipt.isError, true);
      assert.equal(
        (staleVersionReceipt.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "STALE_COMMAND",
      );

      // Valid receipt commits and settles 2 credits (freeing 1 reserved credit so remaining budget = 5 - 2 = 3!)
      const resultHash = crypto.createHash("sha256").update("verified-output-1").digest("hex");
      const validReceipt = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "commit_receipt",
          projectId: projA,
          taskId: task1Id,
          receiptNonce: task1Nonce,
          expectedDraftVersion: 1,
          expectedAttemptSeq: 1,
          externalRequestRef: "ext_flow_001",
          resultText: "verified-output-1",
          resultSha256: resultHash,
          settledMinor: 2,
          hostModelCallsDelta: 1,
        },
      });
      assert.equal(validReceipt.isError, false);
      const settledTask = (
        validReceipt.structuredContent as {
          result: { task: { status: string; settledMinor: number; hostModelCallsUsed: number } };
        }
      ).result.task;
      assert.equal(settledTask.status, "succeeded");
      assert.equal(settledTask.settledMinor, 2);
      assert.equal(settledTask.hostModelCallsUsed, 1);

      // Duplicate receipt replay MUST be rejected with IDEMPOTENCY_CONFLICT!
      const duplicateReceipt = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "commit_receipt",
          projectId: projA,
          taskId: task1Id,
          receiptNonce: task1Nonce,
          resultText: "duplicate overwrite attempt",
        },
      });
      assert.equal(duplicateReceipt.isError, true);
      assert.equal(
        (duplicateReceipt.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "IDEMPOTENCY_CONFLICT",
      );

      // 7. Standing grant revocation blocks queued task promotion immediately and refunds reservation
      const grantProp = await client.callTool({
        name: "hub_policy",
        arguments: {
          projectId: projA,
          action: "propose_grant",
          grantSpec: {
            grantMode: "standing",
            accountAlias: "acct-alpha",
            platform: "flow",
            allowedActions: ["flow:generate_image"],
            allowedChannels: ["flow_cli"],
            maxUses: 3,
            maxSingleCostMinor: 2,
            maxCumulativeCostMinor: 4,
            costUnitKey: "flow_credits",
            costUnitLabel: "积分",
            expiresAt: "2028-01-01T00:00:00.000Z",
            reason: "持续生图授权",
          },
        },
      });
      assert.equal(grantProp.isError, false);
      const proposedGrant = (grantProp.structuredContent as { grant: AuthorizationGrantView }).grant;
      const pollForGrant = await client.callTool({
        name: "hub_app_poll",
        arguments: { refresh: true },
      });
      const grantWithToken = unwrapSnapshot(
        pollForGrant,
      ).policy.grantSummary?.grants.find((g) => g.grantId === proposedGrant.grantId);
      assert.ok(grantWithToken?.challengeToken);

      const grantConfirm = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId: projA,
          grantId: proposedGrant.grantId,
          decision: "approve",
          challengeToken: grantWithToken.challengeToken,
        },
      });
      assert.equal(grantConfirm.isError, false);

      const queuedDisp = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "排队等待执行",
          requestKey: "req-queued-revoke-1",
          initialDispatchStatus: "queued",
          grantId: proposedGrant.grantId,
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 2,
        },
      });
      assert.equal(queuedDisp.isError, false);
      const queuedTaskId = (
        queuedDisp.structuredContent as {
          result: { dispatchOutcome: { task: { taskId: string; status: string } } };
        }
      ).result.dispatchOutcome.task.taskId;

      // Revoke the standing grant while the task is still queued
      const revokeGrantRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          projectId: projA,
          action: "revoke_grant",
          grantId: proposedGrant.grantId,
          reason: "本人主动撤销授权",
        },
      });
      assert.equal(revokeGrantRes.isError, false);

      // Promoting the queued task MUST now fail with AUTH_REQUIRED and release its 2 reserved credits!
      const promoteBlocked = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "promote_queued",
          projectId: projA,
          taskId: queuedTaskId,
        },
      });
      assert.equal(promoteBlocked.isError, true);
      assert.equal(
        (promoteBlocked.structuredContent as { result: { errorCode: string; externalSubmitCalls: number } }).result.errorCode,
        "AUTH_REQUIRED",
      );

      // 8. Disconnect interruption (`reconciling`) + Server Restart Persistence + Reconcile without blind retry
      const interruptDisp = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "断线恢复核对测试",
          requestKey: "req-interrupt-1",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 3,
        },
      });
      assert.equal(interruptDisp.isError, false);
      const interruptedTask = (
        interruptDisp.structuredContent as {
          result: { dispatchOutcome: { task: { taskId: string }; receiptNonce: string } };
        }
      ).result.dispatchOutcome;

      const markInt = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "mark_interrupted",
          projectId: projA,
          taskId: interruptedTask.task.taskId,
          externalRequestRef: "ext_pending_777",
          reason: "模拟网络抖动中断",
        },
      });
      assert.equal(markInt.isError, false);

      // Blind retry while reconciling MUST be blocked with SUBMISSION_UNKNOWN!
      const blindRetry = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          taskId: interruptedTask.task.taskId,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "断线恢复核对测试",
          requestKey: "req-interrupt-blind-retry-2",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 3,
        },
      });
      assert.equal(blindRetry.isError, true);
      assert.equal(
        (blindRetry.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "SUBMISSION_UNKNOWN",
      );

      // Late callback using pre-interruption nonce MUST be rejected!
      const lateAfterInterrupt = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "commit_receipt",
          projectId: projA,
          taskId: interruptedTask.task.taskId,
          receiptNonce: interruptedTask.receiptNonce,
          resultText: "late callback after disconnect",
        },
      });
      assert.equal(lateAfterInterrupt.isError, true);
      assert.equal(
        (lateAfterInterrupt.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "PERMIT_INVALID",
      );

      // Restart packaged MCP server process over the SAME SQLite dataDir!
      await client.close();
      ({ client, transport } = await connectPackagedServer({
        dataDir,
        cwd: homeDir,
        uiCapable: true,
      }));

      const afterRestartGet = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "get",
          projectId: projA,
          taskId: interruptedTask.task.taskId,
        },
      });
      assert.equal(afterRestartGet.isError, false);
      const recoveredTask = (
        afterRestartGet.structuredContent as {
          result: { task: { status: string; externalRequestRef: string | null } };
        }
      ).result.task;
      assert.equal(recoveredTask.status, "reconciling");
      assert.equal(recoveredTask.externalRequestRef, "ext_pending_777");

      // Reconcile as `confirmed_unsubmitted` -> releases the 3 held credits so a fresh dispatch succeeds!
      const recUnsub = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "reconcile",
          projectId: projA,
          taskId: interruptedTask.task.taskId,
          resolution: "confirmed_unsubmitted",
        },
      });
      assert.equal(recUnsub.isError, false);

      const retryAfterVerifiedUnsubmitted = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          taskId: interruptedTask.task.taskId,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "核实未提交后安全重试",
          requestKey: "req-interrupt-safe-retry",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 3,
        },
      });
      assert.equal(retryAfterVerifiedUnsubmitted.isError, false);

      // Stop task before switching account -> locks out late callbacks
      const stoppedOutcome = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "stop",
          projectId: projA,
          taskId: interruptedTask.task.taskId,
          confirmedUnsubmitted: true,
        },
      });
      assert.equal(stoppedOutcome.isError, false);

      // 9. Switch Project Alpha bound account from `acct-alpha` to `acct-beta`:
      //    Previous account's tasks, staged files, and explicit cross-account calls MUST be isolated/blocked!
      await approveProjectPolicy(client, {
        projectId: projA,
        accountAlias: "acct-beta",
        flowProjectCreditsLimit: 6,
        flowTaskCreditsLimit: 4,
      });

      const betaTasksList = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "list",
          projectId: projA,
        },
      });
      assert.equal(betaTasksList.isError, false);
      assert.equal(
        (betaTasksList.structuredContent as { result: { tasks: unknown[] } }).result.tasks.length,
        0,
        "acct-alpha tasks must not appear under acct-beta",
      );

      const betaPickerList = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "list_authorized_inputs",
          projectId: projA,
        },
      });
      const betaCandidates = (
        betaPickerList.structuredContent as {
          result: { authorizedInputs: Array<{ fileName: string }> };
        }
      ).result.authorizedInputs;
      assert.equal(
        betaCandidates.length,
        0,
        "acct-alpha staged Source Picker files must not leak into acct-beta",
      );

      const crossAccountSpoof = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "get",
          projectId: projA,
          accountAlias: "acct-alpha",
          taskId: task1Id,
        },
      });
      assert.equal(crossAccountSpoof.isError, true);
      assert.equal(
        (crossAccountSpoof.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "POLICY_CONFLICT",
      );

      // H7: Cross-account global draft read/save/close spoofing must also be rejected with POLICY_CONFLICT!
      const crossAcctGlobalDraft = await client.callTool({
        name: "hub_app_global_draft",
        arguments: {
          action: "list_global_drafts",
          projectId: projA,
          accountAlias: "acct-alpha",
        },
      });
      assert.equal(crossAcctGlobalDraft.isError, true);

      // H6: Global unpartitioned outputs/toolbox-outputs must NEVER appear in Source Picker under acct-beta!
      fs.mkdirSync(path.join(dataDir, "toolbox-outputs"), { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, "toolbox-outputs", "leaked-global-output.png"),
        pngBytes1,
      );
      const betaPickerAfterGlobalOutput = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: { action: "list_authorized_inputs", projectId: projA },
      });
      const betaCands2 = (
        betaPickerAfterGlobalOutput.structuredContent as {
          result: { authorizedInputs: Array<{ fileName: string }> };
        }
      ).result.authorizedInputs;
      assert.ok(
        !betaCands2.some((c) => c.fileName === "leaked-global-output.png"),
        "Unpartitioned toolbox-outputs directory must never leak into Source Picker",
      );

      // H2: quoteOnly preview MUST fail with BUDGET_BLOCKED when requesting more than project budget cap (5 credits)!
      const overBudgetPreview = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "preview",
          projectId: projA,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "超额预估应拒绝",
          requestKey: "req-overbudget-preview-1",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 99,
        },
      });
      assert.equal(overBudgetPreview.isError, true);
      assert.equal(
        (overBudgetPreview.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "BUDGET_BLOCKED",
      );

      // H1: Draft -> mark_interrupted zero-auth forgery attempt MUST be rejected with STALE_COMMAND!
      const betaDraftOnly = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "save_draft",
          projectId: projA,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "第一行提示词\n第二行多行换行保持不变",
          sharedWithAgent: true,
        },
      });
      assert.equal(betaDraftOnly.isError, false);
      const betaDraftTask = (
        betaDraftOnly.structuredContent as {
          result: { task: { taskId: string; promptText: string; draftVersion: number } };
        }
      ).result.task;
      assert.equal(
        betaDraftTask.promptText,
        "第一行提示词\n第二行多行换行保持不变",
        "M1: Multiline promptText newlines must be preserved verbatim",
      );

      const forgeInterruptOnDraft = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "mark_interrupted",
          projectId: projA,
          taskId: betaDraftTask.taskId,
        },
      });
      assert.equal(forgeInterruptOnDraft.isError, true);
      assert.equal(
        (forgeInterruptOnDraft.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "STALE_COMMAND",
      );

      // M2 & M6.4: Stage a file under acct-beta; verify Agent list_authorized_inputs redacts host paths AND Agent can dispatch using `cand_*` fileId!
      const betaStage = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "stage_dropped_input",
          projectId: projA,
          fileName: "beta-asset.gif",
          contentBase64: Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary").toString(
            "base64",
          ),
        },
      });
      assert.equal(betaStage.isError, false);
      const betaStagedItem = (
        betaStage.structuredContent as {
          result: { stagedInput: { fileId: string; previewDataUri: string | null; authorizedPath: string } };
        }
      ).result.stagedInput;
      assert.ok(
        betaStagedItem.previewDataUri?.startsWith("data:image/gif;base64,"),
        "L1: GIF staged input must generate image/gif previewDataUri immediately",
      );

      const agentPickerView = await client.callTool({
        name: "hub_scoped_task",
        arguments: { action: "list_authorized_inputs", projectId: projA },
      });
      assert.equal(agentPickerView.isError, false);
      const agentCands = (
        agentPickerView.structuredContent as {
          result: {
            authorizedInputs: Array<{
              fileId: string;
              authorizedPath: string;
              previewDataUri: string | null;
            }>;
          };
        }
      ).result.authorizedInputs;
      assert.equal(agentCands.length, 1);
      assert.equal(agentCands[0]!.authorizedPath, "<authorized>/beta-asset.gif");
      assert.equal(agentCands[0]!.previewDataUri, null);

      // H1 + M6.2: Dispatch as `queued`, then `save_draft` upgrades draftVersion v1 -> v2, releases queued reservation, and invalidates old receiptNonce!
      const queuedForEdit = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          taskId: betaDraftTask.taskId,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          selectedFileIds: [agentCands[0]!.fileId],
          requestKey: "req-beta-queued-edit-1",
          initialDispatchStatus: "queued",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 4,
        },
      });
      assert.equal(queuedForEdit.isError, false);
      const oldQueuedNonce = (
        queuedForEdit.structuredContent as {
          result: { dispatchOutcome: { receiptNonce: string } };
        }
      ).result.dispatchOutcome.receiptNonce;

      // Upgrade draft v1 -> v2 while queued -> must release the 4 reserved credits and invalidate oldQueuedNonce!
      const upgradedDraft = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "save_draft",
          projectId: projA,
          taskId: betaDraftTask.taskId,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "升级到草稿 v2",
          sharedWithAgent: true,
        },
      });
      assert.equal(upgradedDraft.isError, false);
      assert.equal(
        (upgradedDraft.structuredContent as { result: { task: { draftVersion: number } } }).result
          .task.draftVersion,
        2,
      );

      const oldNonceAfterEdit = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "commit_receipt",
          projectId: projA,
          taskId: betaDraftTask.taskId,
          receiptNonce: oldQueuedNonce,
          resultText: "late v1 callback",
        },
      });
      assert.equal(oldNonceAfterEdit.isError, true);
      assert.equal(
        (oldNonceAfterEdit.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "PERMIT_INVALID",
      );

      // M3 + M6.1 + M6.3: Dispatch with short `ttlMs: 80` (4 of 5 credits proving the 4 credits above WERE released!), let TTL expire, verify commit_receipt rejects & transitions to reconciling, then reconcile(verified_completed) settles once idempotently and redacts artifact path for Agent!
      const shortTtlDisp = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          taskId: betaDraftTask.taskId,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          requestKey: "req-short-ttl-1",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 4,
          ttlMs: 80,
        },
      });
      assert.equal(shortTtlDisp.isError, false);
      const shortTtlNonce = (
        shortTtlDisp.structuredContent as {
          result: { dispatchOutcome: { receiptNonce: string } };
        }
      ).result.dispatchOutcome.receiptNonce;

      await new Promise((r) => setTimeout(r, 140));

      const expiredReceipt = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "commit_receipt",
          projectId: projA,
          taskId: betaDraftTask.taskId,
          receiptNonce: shortTtlNonce,
          resultText: "too late",
        },
      });
      assert.equal(expiredReceipt.isError, true);
      assert.equal(
        (expiredReceipt.structuredContent as { result: { errorCode: string } }).result.errorCode,
        "STALE_COMMAND",
      );

      // Now task must have automatically transitioned to `reconciling`, allowing `reconcile(verified_completed)`!
      const recVerified1 = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "reconcile",
          projectId: projA,
          taskId: betaDraftTask.taskId,
          resolution: "verified_completed",
          externalRequestRef: "ext_reconciled_999",
          resultText: "对账找回第一行\n对账找回第二行",
          resultArtifactPath: path.join(wsA, "secret-host-folder", "final-poster.png"),
          settledMinor: 2,
        },
      });
      assert.equal(recVerified1.isError, false);
      const recTaskAgentView = (
        recVerified1.structuredContent as {
          result: {
            task: { status: string; settledMinor: number; resultText: string; resultArtifactPath: string };
          };
        }
      ).result.task;
      assert.equal(recTaskAgentView.status, "succeeded");
      assert.equal(recTaskAgentView.settledMinor, 2);
      assert.equal(recTaskAgentView.resultText, "对账找回第一行\n对账找回第二行");
      assert.equal(
        recTaskAgentView.resultArtifactPath,
        "<artifact>/final-poster.png",
        "M1/M6.4: Agent resultArtifactPath must redact host directory path",
      );

      // Repeat reconcile(verified_completed) must be idempotent (zero double-settlement: 2 used of 5 leaves 3 available!)
      const recVerified2 = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "reconcile",
          projectId: projA,
          taskId: betaDraftTask.taskId,
          resolution: "verified_completed",
          settledMinor: 2,
        },
      });
      assert.equal(recVerified2.isError, false);

      // R2-1: Queue a task reserving 2 credits, then perform policy-level revocation (`action: "revoke"` -> `revokedAt !== null`):
      //       1) bound account context (`acct-beta`) MUST NOT collapse to `unbound`!
      //       2) `promote_queued` WITHOUT explicit `accountAlias` MUST return `AUTH_REQUIRED` (not `ACCOUNT_MISMATCH`) and refund reservation!
      //       3) `list` WITHOUT explicit `accountAlias` MUST still see `acct-beta`'s task history!
      const queuedBeforePolicyRevoke = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "策略撤权前排队任务",
          requestKey: "req-queued-before-policy-revoke",
          initialDispatchStatus: "queued",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 2,
        },
      });
      assert.equal(queuedBeforePolicyRevoke.isError, false);
      const queuedBeforePolicyRevokeId = (
        queuedBeforePolicyRevoke.structuredContent as {
          result: { dispatchOutcome: { task: { taskId: string } } };
        }
      ).result.dispatchOutcome.task.taskId;

      const revokePolicyRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          projectId: projA,
          action: "revoke",
          reason: "撤销平台执行策略",
        },
      });
      assert.equal(revokePolicyRes.isError, false);

      const promoteAfterPolicyRevoke = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "promote_queued",
          projectId: projA,
          taskId: queuedBeforePolicyRevokeId,
        },
      });
      assert.equal(promoteAfterPolicyRevoke.isError, true);
      assert.equal(
        (promoteAfterPolicyRevoke.structuredContent as { result: { errorCode: string } }).result
          .errorCode,
        "AUTH_REQUIRED",
        "R2-1: promote_queued without accountAlias after policy revoke must hit AUTH_REQUIRED and refund reservation, never ACCOUNT_MISMATCH",
      );

      const listAfterPolicyRevoke = await client.callTool({
        name: "hub_app_scoped_task",
        arguments: {
          action: "list",
          projectId: projA,
        },
      });
      assert.equal(listAfterPolicyRevoke.isError, false);
      assert.ok(
        (
          listAfterPolicyRevoke.structuredContent as {
            result: { tasks: Array<{ taskId: string }> };
          }
        ).result.tasks.some((t) => t.taskId === queuedBeforePolicyRevokeId),
        "R2-1: Revoking spend policy must preserve bound account task visibility instead of collapsing to unbound",
      );

      const afterPolicyRevokeDisp = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projA,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          requestKey: "req-after-policy-revoke",
        },
      });
      assert.equal(afterPolicyRevokeDisp.isError, true);
      assert.equal(
        (afterPolicyRevokeDisp.structuredContent as { result: { errorCode: string } }).result
          .errorCode,
        "AUTH_REQUIRED",
      );

      // 10. Sensitive pattern scan on Agent output
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(validReceipt.structuredContent)), []);
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(recVerified1.structuredContent)), []);
    } finally {
      await client.close();
      await transport.close().catch(() => undefined);
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
