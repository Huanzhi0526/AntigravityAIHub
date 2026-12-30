import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  AuthorizationGrantManager,
  PolicyEngine,
  isPaidChannelForbidden,
  isQuoteOnlyPlan,
  markPlanSetupCompleted,
  verifyHandoffNonEscalation,
  type PlanQuoteProvider,
} from "../../src/policy/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type AgentShareBundleView,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { WorkerEngine } from "../../src/worker/index.js";

function createTestEnv(initialClockIso = "2026-12-30T02:00:00.000Z") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r05-unit-"));
  const dbPath = path.join(dir, "hub.sqlite");
  const db = new HubDatabase(dbPath);
  const project = db.ensureGlobalToolboxProject();
  let currentNow = new Date(initialClockIso);
  const clock = () => new Date(currentNow.getTime());
  const setClock = (nextIso: string) => {
    currentNow = new Date(nextIso);
  };

  let quotedFlowCredits = 2;
  const quoteProvider: PlanQuoteProvider = {
    async getStepQuote(req) {
      if (req.platform === "flow" && req.action === "flow:generate_image") {
        return {
          known: true,
          flowCreditsPerItem: quotedFlowCredits,
          creditPool: "daily_flow_credits",
          platformVerifiedAvailableMinor: 100,
          note: "controlled quote",
        };
      }
      if (req.platform === "aistudio") {
        return { known: true, billingStatus: "free_playground_verified", note: "controlled" };
      }
      return { known: true, colabCuPerHourMinor: 100, note: "controlled" };
    },
  };

  const policyEngine = new PolicyEngine({ db, quoteProvider, clock });
  const workerEngine = new WorkerEngine({ db, policyEngine, clock });
  const grantManager = new AuthorizationGrantManager({ db, clock });

  const approveBasePolicy = (accountAlias = "acct-alpha", flowCreditsAccount = 50) => {
    const prop = policyEngine.handlePolicyRequest(
      {
        action: "propose",
        projectId: project.projectId,
        reason: "R05 测试基线授权",
        changes: {
          accountAlias,
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: {
              accountCycleLimit: flowCreditsAccount,
              projectLimit: flowCreditsAccount,
              taskLimit: 20,
              safetyMargin: 0,
            },
            imageCount: {
              accountCycleLimit: 50,
              projectLimit: 50,
              taskLimit: 10,
              safetyMargin: 0,
            },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
      },
      "agent",
    );
    assert.equal(prop.status, "pending_confirmation");
    const confirmed = policyEngine.confirmPolicyProposal({
      projectId: project.projectId,
      proposalId: prop.proposal!.proposalId,
      basePolicyVersion: prop.proposal!.basePolicyVersion,
      decision: "approve",
      challengeToken: prop.proposal!.challengeToken,
    });
    assert.equal(confirmed.applied, true);
    return confirmed.policyVersion;
  };

  return {
    dir,
    db,
    project,
    policyEngine,
    workerEngine,
    grantManager,
    clock,
    setClock,
    setQuotedFlowCredits: (v: number) => {
      quotedFlowCredits = v;
    },
    approveBasePolicy,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("R05 (#53) 预算与授权接续：单元测试", () => {
  let env: ReturnType<typeof createTestEnv>;

  beforeEach(() => {
    env = createTestEnv();
  });

  afterEach(() => {
    env.cleanup();
  });

  it("AC1: quoteOnly 计划在安装/连接准备完成后仍锁定预估，绝不自动提交", async () => {
    const policyVersion = env.approveBasePolicy("acct-alpha", 50);

    const quotePlan = await env.policyEngine.previewPlan({
      projectId: env.project.projectId,
      goal: "只做四张海报预估",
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
    });

    assert.equal(quotePlan.quoteOnly, true);
    assert.equal(quotePlan.canDispatch, false);
    assert.equal(quotePlan.zeroSpendAudit.uploads, 0);
    assert.equal(quotePlan.zeroSpendAudit.reservations, 0);
    assert.equal(quotePlan.zeroSpendAudit.realSubmissions, 0);
    assert.equal(quotePlan.zeroSpendAudit.jobCreated, false);
    assert.equal(isQuoteOnlyPlan(env.db, env.project.projectId, quotePlan.planId), true);

    // 模拟安装/登录准备完成：quote_only 标志必须继续保留，autoSubmitted 恒为 false
    const setupRes = markPlanSetupCompleted(
      env.db,
      env.project.projectId,
      quotePlan.planId,
      env.clock(),
    );
    assert.equal(setupRes.quoteOnlyPreserved, true);
    assert.equal(setupRes.autoSubmitted, false);
    assert.equal(isQuoteOnlyPlan(env.db, env.project.projectId, quotePlan.planId), true);

    // 尝试直接提交该 quoteOnly 计划必须被硬拦截（零任务创建、零预留）
    await assert.rejects(
      () =>
        env.workerEngine.submitPlan({
          projectId: env.project.projectId,
          planId: quotePlan.planId,
          policyVersion,
          requestKey: "req-quote-only-blocked",
          dispatchMode: "sync",
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        const code = (err as { code?: string })?.code;
        return code === HUB_ERROR_CODES.CONFIRMATION_REQUIRED && msg.includes("QUOTE_ONLY_PLAN_LOCKED");
      },
    );

    const jobs = env.workerEngine.queryJobs({ projectId: env.project.projectId });
    assert.equal(jobs.jobs.length, 0);
  });

  it("AC2: 一次性授权 (once) 仅本人可确认生效、首用原子耗尽、二次提交被拦截", async () => {
    const policyVersion = env.approveBasePolicy("acct-alpha", 50);

    const proposed = env.grantManager.proposeGrant(
      {
        projectId: env.project.projectId,
        grantMode: "once",
        accountAlias: "acct-alpha",
        platform: "flow",
        allowedActions: ["flow:generate_image"],
        allowedChannels: ["simulated"],
        maxUses: 1,
        maxSingleCostMinor: 4,
        maxCumulativeCostMinor: 4,
        costUnitKey: "flow_credits",
        costUnitLabel: "积分",
        quotedBaselineMinor: 4,
        expiresAt: "2026-12-31T02:00:00.000Z",
        reason: "一次性生图测试授权",
      },
      "agent",
    );
    assert.equal(proposed.status, "pending_confirmation");
    assert.equal(proposed.grantMode, "once");

    // Agent 不得自行确认授权
    assert.throws(
      () =>
        env.grantManager.confirmGrant(
          {
            projectId: env.project.projectId,
            grantId: proposed.grantId,
            decision: "approve",
            challengeToken: proposed.challengeToken,
          },
          "agent",
        ),
      (err: unknown) => (err as { code?: string })?.code === HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
    );

    // 本人在右栏确认生效
    const active = env.grantManager.confirmGrant(
      {
        projectId: env.project.projectId,
        grantId: proposed.grantId,
        decision: "approve",
        challengeToken: proposed.challengeToken,
      },
      "panel",
    );
    assert.equal(active.status, "active");
    assert.equal(active.confirmedBy, "human_panel");

    const plan = await env.policyEngine.previewPlan({
      projectId: env.project.projectId,
      goal: "执行一次受授权生图",
      steps: [
        {
          stepId: "s1",
          title: "生图 2 张",
          platform: "flow",
          action: "flow:generate_image",
          count: 2,
          creditPool: "daily_flow_credits",
          creditsPerItemUpperBound: 2,
          executionChannel: "simulated",
        },
      ],
    });
    assert.equal(plan.canDispatch, true);

    const first = await env.workerEngine.submitPlan({
      projectId: env.project.projectId,
      planId: plan.planId,
      policyVersion,
      grantId: active.grantId,
      requestKey: "req-once-1",
      dispatchMode: "sync",
    });
    assert.equal(first.blocked, false);

    const afterFirst = env.grantManager.getGrant(env.project.projectId, active.grantId)!;
    assert.equal(afterFirst.status, "exhausted");
    assert.equal(afterFirst.usedCount, 1);
    assert.equal(afterFirst.remainingUses, 0);

    // 第二次提交被 GRANT_EXHAUSTED 阻断
    const second = await env.workerEngine.submitPlan({
      projectId: env.project.projectId,
      planId: plan.planId,
      policyVersion,
      grantId: active.grantId,
      requestKey: "req-once-2",
      dispatchMode: "sync",
    });
    assert.equal(second.blocked, true);
    assert.ok(second.job.blockedReason?.includes("GRANT_EXHAUSTED"));
  });

  it("AC2: 持续授权 (standing) 在跨入口并发抢最后 1 次额度时最多放行 1 个，撤销立即生效", async () => {
    const policyVersion = env.approveBasePolicy("acct-alpha", 50);

    const proposed = env.grantManager.proposeGrant(
      {
        projectId: env.project.projectId,
        grantMode: "standing",
        accountAlias: "acct-alpha",
        platform: "flow",
        allowedActions: ["flow:generate_image"],
        allowedChannels: ["simulated"],
        maxUses: 2,
        maxSingleCostMinor: 2,
        maxCumulativeCostMinor: 4,
        costUnitKey: "flow_credits",
        costUnitLabel: "积分",
        quotedBaselineMinor: 2,
        expiresAt: "2026-12-31T02:00:00.000Z",
      },
      "agent",
    );
    const active = env.grantManager.confirmGrant(
      {
        projectId: env.project.projectId,
        grantId: proposed.grantId,
        decision: "approve",
        challengeToken: proposed.challengeToken,
      },
      "panel",
    );

    const plan = await env.policyEngine.previewPlan({
      projectId: env.project.projectId,
      goal: "持续授权复用",
      steps: [
        {
          stepId: "s1",
          title: "单张生图",
          platform: "flow",
          action: "flow:generate_image",
          count: 1,
          creditPool: "daily_flow_credits",
          creditsPerItemUpperBound: 2,
          executionChannel: "simulated",
        },
      ],
    });
    assert.equal(plan.canDispatch, true);

    // 先由 Agent 消耗 1/2
    const r1 = await env.workerEngine.submitPlan({
      projectId: env.project.projectId,
      planId: plan.planId,
      policyVersion,
      grantId: active.grantId,
      requestKey: "req-standing-1",
      dispatchMode: "sync",
    });
    assert.equal(r1.blocked, false);

    // 并发：右栏手动 + Agent 同时争抢最后 1 次（2/2）
    const [raceManual, raceAgent] = await Promise.all([
      env.workerEngine.submitPlan(
        {
          projectId: env.project.projectId,
          planId: plan.planId,
          policyVersion,
          grantId: active.grantId,
          requestKey: "req-race-manual",
          triggerSource: "manual",
          dispatchMode: "sync",
        },
        { trustedCallerRole: "panel" },
      ),
      env.workerEngine.submitPlan(
        {
          projectId: env.project.projectId,
          planId: plan.planId,
          policyVersion,
          grantId: active.grantId,
          requestKey: "req-race-agent",
          triggerSource: "agent",
          dispatchMode: "sync",
        },
        { trustedCallerRole: "agent" },
      ),
    ]);

    const winners = [raceManual, raceAgent].filter((r) => !r.blocked);
    const losers = [raceManual, raceAgent].filter((r) => r.blocked);
    assert.equal(winners.length, 1, "并发抢最后 1 次授权只能有 1 个成功");
    assert.equal(losers.length, 1, "并发抢最后 1 次授权必须拦截 1 个");
    assert.ok(losers[0]!.job.blockedReason?.includes("GRANT_EXHAUSTED"));

    const afterRace = env.grantManager.getGrant(env.project.projectId, active.grantId)!;
    assert.equal(afterRace.usedCount, 2);
    assert.equal(afterRace.usedCostMinor, 4);
    assert.equal(afterRace.status, "exhausted");

    // 另建持续授权测试立即撤销（GRANT_REVOKED）
    const p2 = env.grantManager.proposeGrant(
      {
        projectId: env.project.projectId,
        grantMode: "standing",
        accountAlias: "acct-alpha",
        platform: "flow",
        allowedActions: ["flow:generate_image"],
        allowedChannels: ["simulated"],
        maxUses: 5,
        maxSingleCostMinor: 2,
        maxCumulativeCostMinor: 10,
        costUnitKey: "flow_credits",
        costUnitLabel: "积分",
        expiresAt: "2026-12-31T02:00:00.000Z",
      },
      "panel",
    );
    const a2 = env.grantManager.confirmGrant(
      {
        projectId: env.project.projectId,
        grantId: p2.grantId,
        decision: "approve",
        challengeToken: p2.challengeToken,
      },
      "panel",
    );
    const revoked = env.grantManager.revokeGrant(
      env.project.projectId,
      a2.grantId,
      "用户立即撤回",
      "panel",
    );
    assert.equal(revoked.status, "revoked");

    const blockedAfterRevoke = await env.workerEngine.submitPlan({
      projectId: env.project.projectId,
      planId: plan.planId,
      policyVersion,
      grantId: a2.grantId,
      requestKey: "req-after-revoke",
      dispatchMode: "sync",
    });
    assert.equal(blockedAfterRevoke.blocked, true);
    assert.ok(blockedAfterRevoke.job.blockedReason?.includes("GRANT_REVOKED"));
  });

  it("AC3: 移交不扩权、切号/切工作区/过期/报价上浮/改渠道/越权文件/付费 API 全数强制拦截", () => {
    // 1. 移交不扩权
    const okShare = { shareId: "shr_ok", grantsNewSpendAuth: false } as AgentShareBundleView;
    const verified = verifyHandoffNonEscalation(okShare);
    assert.equal(verified.grantsNewSpendAuth, 0);
    assert.equal(verified.escalated, false);

    const tamperedShare = {
      shareId: "shr_bad",
      grantsNewSpendAuth: true as unknown as false,
    } as AgentShareBundleView;
    assert.throws(
      () => verifyHandoffNonEscalation(tamperedShare),
      (err: unknown) => (err as { code?: string })?.code === HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
    );

    // 2. 禁止提案包含付费 API 渠道
    assert.equal(isPaidChannelForbidden("developer_api"), true);
    assert.equal(isPaidChannelForbidden("gemini_api"), true);
    assert.throws(
      () =>
        env.grantManager.proposeGrant(
          {
            projectId: env.project.projectId,
            grantMode: "once",
            accountAlias: "acct-alpha",
            platform: "flow",
            allowedActions: ["flow:generate_image"],
            allowedChannels: ["developer_api"],
            maxUses: 1,
            maxSingleCostMinor: 2,
            maxCumulativeCostMinor: 2,
            costUnitKey: "flow_credits",
            costUnitLabel: "积分",
            expiresAt: "2026-12-31T02:00:00.000Z",
          },
          "agent",
        ),
      (err: unknown) => (err as { code?: string })?.code === HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
    );

    // 3. 建立受限授权：绑定账号、工作区指纹、指定文件、基准报价、有效期
    const allowedFile = path.join(env.dir, "approved-poster.png");
    const unapprovedFile = path.join(env.dir, "other-secret.png");
    const wsA = "ws_alpha_001";
    const wsB = "ws_beta_002";

    const prop = env.grantManager.proposeGrant(
      {
        projectId: env.project.projectId,
        grantMode: "standing",
        accountAlias: "acct-alpha",
        workspaceFingerprint: wsA,
        platform: "flow",
        allowedActions: ["flow:generate_image"],
        allowedChannels: ["simulated"],
        allowedFilePaths: [allowedFile],
        maxUses: 3,
        maxSingleCostMinor: 10,
        maxCumulativeCostMinor: 30,
        costUnitKey: "flow_credits",
        costUnitLabel: "积分",
        quotedBaselineMinor: 4,
        expiresAt: "2026-12-30T06:00:00.000Z",
      },
      "agent",
    );
    const active = env.grantManager.confirmGrant(
      {
        projectId: env.project.projectId,
        grantId: prop.grantId,
        decision: "approve",
        challengeToken: prop.challengeToken,
      },
      "panel",
    );

    const baseReq = {
      projectId: env.project.projectId,
      grantId: active.grantId,
      accountAlias: "acct-alpha",
      workspaceFingerprint: wsA,
      platform: "flow" as const,
      action: "flow:generate_image" as const,
      channel: "simulated",
      filePaths: [allowedFile],
      estimatedCostMinor: 4,
    };

    assert.equal(env.grantManager.verifyGrantForSubmission(baseReq).ok, true);

    const acctMismatch = env.grantManager.verifyGrantForSubmission({
      ...baseReq,
      accountAlias: "acct-beta",
    });
    assert.equal(acctMismatch.ok, false);
    if (!acctMismatch.ok) assert.equal(acctMismatch.code, "ACCOUNT_MISMATCH");

    const wsMismatch = env.grantManager.verifyGrantForSubmission({
      ...baseReq,
      workspaceFingerprint: wsB,
    });
    assert.equal(wsMismatch.ok, false);
    if (!wsMismatch.ok) assert.equal(wsMismatch.code, "WORKSPACE_MISMATCH");

    const quoteUp = env.grantManager.verifyGrantForSubmission({
      ...baseReq,
      estimatedCostMinor: 6,
    });
    assert.equal(quoteUp.ok, false);
    if (!quoteUp.ok) assert.equal(quoteUp.code, "QUOTE_INCREASED");

    const chChanged = env.grantManager.verifyGrantForSubmission({
      ...baseReq,
      channel: "flow_cli",
    });
    assert.equal(chChanged.ok, false);
    if (!chChanged.ok) assert.equal(chChanged.code, "CHANNEL_CHANGED");

    const paidBlocked = env.grantManager.verifyGrantForSubmission({
      ...baseReq,
      channel: "gemini_api",
    });
    assert.equal(paidBlocked.ok, false);
    if (!paidBlocked.ok) assert.equal(paidBlocked.code, "PAID_CHANNEL_FORBIDDEN");

    const fileDenied = env.grantManager.verifyGrantForSubmission({
      ...baseReq,
      filePaths: [unapprovedFile],
    });
    assert.equal(fileDenied.ok, false);
    if (!fileDenied.ok) assert.equal(fileDenied.code, "FILE_SCOPE_VIOLATION");

    // 推进时钟至过期后
    env.setClock("2026-12-30T07:00:00.000Z");
    const expired = env.grantManager.verifyGrantForSubmission(baseReq);
    assert.equal(expired.ok, false);
    if (!expired.ok) assert.equal(expired.code, "GRANT_EXPIRED");

    // 脱敏校验：持久化视图中绝不包含个人路径、邮箱或凭据
    const summary = env.grantManager.buildGrantSummary(env.project.projectId);
    assert.deepEqual(detectSensitivePatterns(JSON.stringify(summary)), []);
  });
});
