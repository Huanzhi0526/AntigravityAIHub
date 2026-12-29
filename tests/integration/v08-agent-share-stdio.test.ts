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
  type AgentShareBundleView,
  type AgentShareReceiveResult,
  type HubSnapshot,
  type JobDetailView,
  type PlanPreviewResult,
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

describe("V08 (#28) Selective Agent share over stdio MCP (integration)", () => {
  it("enforces panel/Agent boundaries, subset sharing, idempotent receive, tamper block, and reclaim", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v08-stdio-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "v08-stdio-test", version: "0.2.0" });

    try {
      await client.connect(transport);

      const toolsList = await client.listTools();
      const appShareTool = toolsList.tools.find((t) => t.name === "hub_app_agent_share");
      assert.ok(appShareTool, "hub_app_agent_share tool must be registered");
      assert.deepEqual(
        (appShareTool._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility,
        ["app"],
        "hub_app_agent_share must be app-only visibility",
      );

      // Open Global Toolbox & approve small Flow budget for creating 4 real simulated artifacts
      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      assert.equal(openSnap.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);

      const propRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          reason: "V08 stdio test budget",
          changes: {
            accountAlias: "offline_v08_acc",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            flow: {
              flowCredits: {
                accountCycleLimit: 20,
                projectLimit: 20,
                taskLimit: 20,
                safetyMargin: 0,
              },
              imageCount: { taskLimit: 10 },
              allowedCreditPools: ["daily_flow_credits"],
            },
          },
        },
      });
      const propStruct = propRes.structuredContent as unknown as {
        result: { proposal: { proposalId: string; basePolicyVersion: number } };
        snapshot: HubSnapshot;
      };
      // Retrieve challenge token via app-only poll snapshot (never leaked to model)
      const pollRes = await client.callTool({
        name: "hub_app_poll",
        arguments: { refresh: true },
      });
      const pollStruct = pollRes.structuredContent as unknown as { snapshot: HubSnapshot };
      const pendingProp = pollStruct.snapshot.policy.pendingProposals.find(
        (p) => p.proposalId === propStruct.result.proposal.proposalId,
      );
      assert.ok(pendingProp?.challengeToken, "Panel poll must expose challengeToken");

      const confirmRes = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          proposalId: pendingProp.proposalId,
          basePolicyVersion: pendingProp.basePolicyVersion,
          challengeToken: pendingProp.challengeToken,
          decision: "approve",
        },
      });
      assert.equal(confirmRes.isError, false);

      // Plan & submit 4 simulated images
      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "生成 4 张参考图用于选择性共享验证",
          steps: [
            {
              stepId: "s_imgs",
              title: "生成 4 张图",
              platform: "flow",
              action: "flow:generate_image",
              count: 4,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 1,
              expandPerImage: true,
            },
          ],
        },
      });
      const plan = (planRes.structuredContent as unknown as { plan: PlanPreviewResult }).plan;
      assert.equal(plan.canDispatch, true);

      const submitRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          planId: plan.planId,
          requestKey: "v08-stdio-4-images",
        },
      });
      assert.equal(submitRes.isError, false);
      const job = (submitRes.structuredContent as unknown as { job: JobDetailView }).job;
      assert.equal(job.artifacts.length, 4, "Should produce 4 real simulated artifacts");

      const [a1, a2, a3, a4] = job.artifacts;
      assert.ok(a1 && a2 && a3 && a4);

      // Agent MUST be blocked from creating shares via public hub_handoff
      const agentCreateRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "create_agent_share",
          jobId: job.jobId,
          artifactIds: [a1.artifactId],
        },
      });
      assert.equal(agentCreateRes.isError, true);
      assert.equal(
        (agentCreateRes.structuredContent as { error?: { code?: string } }).error?.code,
        "AUTH_REQUIRED",
      );

      // Panel selects strictly 2 of 4 artifacts
      const createRes = await client.callTool({
        name: "hub_app_agent_share",
        arguments: {
          action: "create_agent_share",
          jobId: job.jobId,
          artifactIds: [a1.artifactId, a3.artifactId],
          purpose: "仅分析第 1 张和第 3 张",
        },
      });
      assert.equal(createRes.isError, false);
      const createStruct = createRes.structuredContent as unknown as {
        agentShare: AgentShareBundleView;
      };
      const share = createStruct.agentShare;
      assert.equal(share.grantsNewSpendAuth, false);
      assert.equal(share.items.length, 2);
      assert.deepEqual(
        share.items.map((i) => i.artifactId),
        [a1.artifactId, a3.artifactId],
      );

      // Agent lists shares -> sees strictly the active bundle with 2 items
      const listRes = await client.callTool({
        name: "hub_handoff",
        arguments: { action: "list_agent_shares" },
      });
      assert.equal(listRes.isError, false);
      const listed = (
        listRes.structuredContent as unknown as { agentShares: AgentShareBundleView[] }
      ).agentShares;
      assert.equal(listed.length, 1);
      assert.equal(listed[0]!.items.length, 2);
      assert.ok(!JSON.stringify(listed).includes(a2.artifactId));
      assert.ok(!JSON.stringify(listed).includes(a4.artifactId));

      // Agent receives first time -> idempotentReplay: false
      const rec1Res = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "receive_agent_share",
          shareRef: share.shareRef,
          expectedSourceJobId: job.jobId,
        },
      });
      assert.equal(rec1Res.isError, false);
      const rec1 = (
        rec1Res.structuredContent as unknown as { agentShareReceive: AgentShareReceiveResult }
      ).agentShareReceive;
      assert.equal(rec1.idempotentReplay, false);
      assert.equal(rec1.verifiedFilesCount, 2);
      assert.equal(rec1.bundle.grantsNewSpendAuth, false);

      // Agent receives second time -> idempotentReplay: true
      const rec2Res = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "receive_agent_share",
          shareRef: share.shareRef,
          expectedSourceJobId: job.jobId,
        },
      });
      assert.equal(rec2Res.isError, false);
      const rec2 = (
        rec2Res.structuredContent as unknown as { agentShareReceive: AgentShareReceiveResult }
      ).agentShareReceive;
      assert.equal(rec2.idempotentReplay, true);

      // Single message share
      const msgShareRes = await client.callTool({
        name: "hub_app_agent_share",
        arguments: {
          action: "create_agent_share",
          messages: [
            {
              messageId: "msg_only_one",
              title: "单条关键结论",
              contentText: "请重点检查画面右上方文字遮挡问题。",
            },
          ],
          purpose: "单条消息交接",
        },
      });
      assert.equal(msgShareRes.isError, false);
      const msgShare = (
        msgShareRes.structuredContent as unknown as { agentShare: AgentShareBundleView }
      ).agentShare;
      assert.equal(msgShare.items.length, 1);
      assert.equal(msgShare.items[0]!.itemKind, "message");

      const msgRecRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "receive_agent_share",
          shareRef: msgShare.shareRef,
        },
      });
      assert.equal(msgRecRes.isError, false);

      // Agent CANNOT reclaim user share
      const agentReclaimRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "reclaim_agent_share",
          shareRef: share.shareRef,
        },
      });
      assert.equal(agentReclaimRes.isError, true);
      assert.equal(
        (agentReclaimRes.structuredContent as { error?: { code?: string } }).error?.code,
        "AUTH_REQUIRED",
      );

      // Tamper with a1 on disk -> Agent receive MUST fail with SCRIPT_CHANGED
      const a1FullPath = path.join(
        dataDir,
        "artifacts",
        GLOBAL_TOOLBOX_PROJECT_ID,
        ...a1.relativePath.split("/"),
      );
      assert.ok(fs.existsSync(a1FullPath), "Artifact file should exist on disk");
      const origA1Bytes = fs.readFileSync(a1FullPath);
      fs.writeFileSync(a1FullPath, Buffer.from("modified-bytes", "utf8"));
      const tamperRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "receive_agent_share",
          shareRef: share.shareRef,
        },
      });
      assert.equal(tamperRes.isError, true);
      assert.equal(
        (tamperRes.structuredContent as { error?: { code?: string } }).error?.code,
        "SCRIPT_CHANGED",
      );
      // Restore file
      fs.writeFileSync(a1FullPath, origA1Bytes);

      // Panel reclaims share -> Agent blocked with AUTH_REQUIRED, file remains untouched
      const reclaimRes = await client.callTool({
        name: "hub_app_agent_share",
        arguments: {
          action: "reclaim_agent_share",
          shareRef: share.shareRef,
        },
      });
      assert.equal(reclaimRes.isError, false);
      const afterReclaimRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          action: "receive_agent_share",
          shareRef: share.shareRef,
        },
      });
      assert.equal(afterReclaimRes.isError, true);
      assert.equal(
        (afterReclaimRes.structuredContent as { error?: { code?: string } }).error?.code,
        "AUTH_REQUIRED",
      );
      assert.ok(fs.existsSync(a1FullPath), "Original file must survive reclaim");
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
