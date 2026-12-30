import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { detectSensitivePatterns, type AuthorizationGrantView, type HubSnapshot } from "../../src/shared/index.js";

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

describe("R05 (#53) stdio MCP 端到端：预估锁定、授权提案脱敏、双入口确认复用与撤销", () => {
  it("Agent 通过 hub_plan(quoteOnly) 与 hub_policy(propose_grant/list_grants/revoke_grant) 受控协作", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r05-stdio-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r05-cwd-"));

    const client = new Client({ name: "r05-stdio-agent", version: "0.3.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd,
      env: buildIsolatedOfflineEnv(cwd),
      stderr: "pipe",
    });

    try {
      await client.connect(transport);

      // 1. quoteOnly 计划零消费预检
      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          goal: "仅预估 Flow 四张海报",
          quoteOnly: true,
          awaitingSetup: true,
          steps: [
            {
              stepId: "s1",
              title: "Flow 生图预估",
              platform: "flow",
              action: "flow:generate_image",
              count: 4,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
              executionChannel: "simulated",
            },
          ],
        },
      });
      assert.ok(!planRes.isError);
      const planData = planRes.structuredContent as {
        plan: { planId: string; quoteOnly?: boolean; canDispatch: boolean; zeroSpendAudit: { uploads: number; reservations: number; realSubmissions: number } };
        snapshot: HubSnapshot;
      };
      assert.equal(planData.plan.quoteOnly, true);
      assert.equal(planData.plan.canDispatch, false);
      assert.equal(planData.plan.zeroSpendAudit.uploads, 0);
      assert.equal(planData.plan.zeroSpendAudit.reservations, 0);
      assert.equal(planData.plan.zeroSpendAudit.realSubmissions, 0);

      // 2. Agent 尝试提交 quoteOnly 计划必须失败并报 QUOTE_ONLY_PLAN_LOCKED
      const blockedSubmit = await client.callTool({
        name: "hub_submit",
        arguments: {
          planId: planData.plan.planId,
          requestKey: "stdio-quote-only-attempt",
        },
      });
      assert.equal(blockedSubmit.isError, true);
      const blockedErr = (blockedSubmit.structuredContent as { error?: { code: string; message: string } }).error;
      assert.equal(blockedErr?.code, "CONFIRMATION_REQUIRED");
      assert.ok(blockedErr?.message.includes("QUOTE_ONLY_PLAN_LOCKED"));

      // 3. Agent 提出付费渠道授权必须被 BILLING_RISK_BLOCKED 拦截
      const paidRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose_grant",
          grantSpec: {
            grantMode: "once",
            accountAlias: "acct-demo",
            platform: "flow",
            allowedActions: ["flow:generate_image"],
            allowedChannels: ["developer_api"],
            maxUses: 1,
            maxSingleCostMinor: 2,
            maxCumulativeCostMinor: 2,
            costUnitKey: "flow_credits",
            costUnitLabel: "积分",
            expiresAt: "2027-01-10T00:00:00.000Z",
          },
        },
      });
      assert.equal(paidRes.isError, true);
      assert.equal(
        (paidRes.structuredContent as { error?: { code: string } }).error?.code,
        "BILLING_RISK_BLOCKED",
      );

      // 4. Agent 提出合法一次性授权提案 -> challengeToken 必须脱敏为空字符串
      const propRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose_grant",
          grantSpec: {
            grantMode: "once",
            accountAlias: "acct-demo",
            platform: "flow",
            allowedActions: ["flow:generate_image"],
            allowedChannels: ["simulated"],
            maxUses: 1,
            maxSingleCostMinor: 4,
            maxCumulativeCostMinor: 4,
            costUnitKey: "flow_credits",
            costUnitLabel: "积分",
            expiresAt: "2027-01-10T00:00:00.000Z",
            reason: "Agent 提议一次性授权",
          },
        },
      });
      assert.ok(!propRes.isError);
      const propPayload = propRes.structuredContent as {
        grant: AuthorizationGrantView;
        snapshot: HubSnapshot;
      };
      assert.equal(propPayload.grant.status, "pending_confirmation");
      assert.equal(propPayload.grant.challengeToken, "");
      const modelGrantInSnap = propPayload.snapshot.policy.grantSummary?.grants.find(
        (g) => g.grantId === propPayload.grant.grantId,
      );
      assert.equal(modelGrantInSnap?.challengeToken, "");

      // 5. 模型侧通过 list_grants 查看列表（grantsNewSpendAuth = 0 且脱敏）
      const listRes = await client.callTool({
        name: "hub_policy",
        arguments: { action: "list_grants" },
      });
      assert.ok(!listRes.isError);
      const listPayload = listRes.structuredContent as {
        grantSummary: NonNullable<HubSnapshot["policy"]["grantSummary"]>;
      };
      assert.equal(listPayload.grantSummary.pendingCount, 1);
      assert.equal(listPayload.grantSummary.grantsNewSpendAuth, 0);
      assert.equal(listPayload.grantSummary.paidChannelAutoFallbackBlocked, true);
      assert.equal(listPayload.grantSummary.grants[0]?.challengeToken, "");

      // 6. 撤销授权立即生效
      const revRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "revoke_grant",
          grantId: propPayload.grant.grantId,
          reason: "取消测试提案",
        },
      });
      assert.ok(!revRes.isError);
      const revPayload = revRes.structuredContent as { grant: AuthorizationGrantView };
      assert.equal(revPayload.grant.status, "revoked");

      // 7. 全链路敏感信息扫描 = 0
      assert.deepEqual(
        detectSensitivePatterns(JSON.stringify(listPayload.grantSummary)),
        [],
      );
    } finally {
      await client.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
