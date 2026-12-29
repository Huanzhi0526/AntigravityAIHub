import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import type { HubSnapshot, PlanPreviewResult } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const panelHtmlPath = path.join(repoRoot, "build", "plugin", "bin", "panel.html");

const tempDirs: string[] = [];

function findLocalChromiumExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("未在本机找到 Chrome 或 Edge 可执行文件。");
}

function buildMixedPlan(): PlanPreviewResult {
  return {
    planId: "plan_v02_mixed",
    projectId: "proj_v02_ui",
    projectAlias: "V02 UI 核验项目",
    policyVersion: 2,
    goal: "混合三渠道执行核验",
    outputDir: "AIHub/outputs",
    createdAt: "2026-12-29T07:00:00.000Z",
    canDispatch: true,
    topologicalOrder: ["s_handoff", "s_sim", "s_real"],
    edges: [],
    steps: [
      {
        stepId: "s_handoff",
        title: "AI Studio 人工接手",
        platform: "aistudio",
        action: "aistudio:analyze",
        actionLabel: "AI Studio 普通网页分析",
        dependsOn: [],
        estimatedCosts: [],
        inputChecks: [],
        executionChannelInfo: {
          stepId: "s_handoff",
          platform: "aistudio",
          action: "aistudio:analyze",
          channelKind: "web_handoff",
          channelLabel: "网页人工接手",
          driverId: "aistudio_handoff",
          possibleCharge: false,
          chargeSummary: "人工在普通网页端完成并导入结果；本机零自动外发或扣费。",
          channelVerified: true,
          identityVerified: true,
          billingVerified: true,
          checkedAt: "2026-12-29T07:00:00.000Z",
        },
        blockers: [],
      },
      {
        stepId: "s_sim",
        title: "Flow 演示生图",
        platform: "flow",
        action: "flow:generate_image",
        actionLabel: "Flow 生成图片",
        dependsOn: [],
        estimatedCosts: [],
        inputChecks: [],
        executionChannelInfo: {
          stepId: "s_sim",
          platform: "flow",
          action: "flow:generate_image",
          channelKind: "simulated",
          channelLabel: "模拟演示",
          driverId: "simulated_driver",
          possibleCharge: false,
          chargeSummary: "模拟演示，零真实外部调用、零真实扣费。",
          channelVerified: true,
          identityVerified: true,
          billingVerified: true,
          checkedAt: "2026-12-29T07:00:00.000Z",
        },
        blockers: [],
      },
      {
        stepId: "s_real",
        title: "Colab 真实 CLI 脚本",
        platform: "colab",
        action: "colab:run_script",
        actionLabel: "Colab 运行已核准脚本",
        dependsOn: [],
        estimatedCosts: [],
        inputChecks: [],
        executionChannelInfo: {
          stepId: "s_real",
          platform: "colab",
          action: "colab:run_script",
          channelKind: "real_exec",
          channelLabel: "真实执行",
          driverId: "colab_cli",
          possibleCharge: true,
          chargeSummary: "将通过本机 Colab CLI 真实申请并执行算力，可能消耗账号 CU。",
          channelVerified: true,
          identityVerified: true,
          billingVerified: true,
          checkedAt: "2026-12-29T07:00:00.000Z",
        },
        blockers: [],
      },
    ],
    costSummaryByUnit: [],
    unknownItems: [],
    stopConditions: [],
    blockers: [],
    zeroSpendAudit: {
      jobCreated: false,
      reservedDelta: 0,
      externalGenerateCalls: 0,
      externalUploadCalls: 0,
      externalRuntimeCreateCalls: 0,
      uploads: 0,
      reservations: 0,
      realSubmissions: 0,
      jobsCreated: 0,
      externalCalls: 0,
    },
    executionTruth: {
      overallMode: "mixed",
      overallLabel: "混合渠道",
      mayIncurRealCharge: true,
      realExecStepCount: 1,
      handoffStepCount: 1,
      simulatedStepCount: 1,
      readonlyStepCount: 0,
      draftOnlyStepCount: 0,
      blockedStepCount: 0,
      stepChannels: {},
      warnings: ["混合渠道含真实执行步骤，可能产生真实扣用。"],
    },
  };
}

function buildSimulatedPlan(): PlanPreviewResult {
  return {
    ...buildMixedPlan(),
    planId: "plan_v02_sim",
    goal: "纯模拟演示计划",
    topologicalOrder: ["s_sim_only"],
    steps: [
      {
        stepId: "s_sim_only",
        title: "Flow 模拟演示",
        platform: "flow",
        action: "flow:generate_image",
        actionLabel: "Flow 生成图片",
        dependsOn: [],
        estimatedCosts: [],
        inputChecks: [],
        executionChannelInfo: {
          stepId: "s_sim_only",
          platform: "flow",
          action: "flow:generate_image",
          channelKind: "simulated",
          channelLabel: "模拟演示",
          driverId: "simulated_driver",
          possibleCharge: false,
          chargeSummary: "模拟演示，零真实外部调用、零真实扣费。",
          channelVerified: true,
          identityVerified: true,
          billingVerified: true,
          checkedAt: "2026-12-29T07:00:00.000Z",
        },
        blockers: [],
      },
    ],
    executionTruth: {
      overallMode: "simulated_only",
      overallLabel: "纯模拟演示",
      mayIncurRealCharge: false,
      realExecStepCount: 0,
      handoffStepCount: 0,
      simulatedStepCount: 1,
      readonlyStepCount: 0,
      draftOnlyStepCount: 0,
      blockedStepCount: 0,
      stepChannels: {},
      warnings: [],
    },
  };
}

function buildSnapshot(): HubSnapshot {
  const mixedPlan = buildMixedPlan();
  const simPlan = buildSimulatedPlan();
  return {
    schemaVersion: 1,
    hubVersion: "0.1.0",
    generatedAt: "2026-12-29T07:00:00.000Z",
    stateVersion: 5,
    session: { sessionId: "sess_v02", openCount: 1, reusedExistingSession: false, activeTab: "settings" },
    projectResolution: "resolved",
    projectResolutionReason: "ok",
    activeProject: {
      projectId: "proj_v02_ui",
      alias: "V02 UI 核验项目",
      outputDirLabel: "AIHub/outputs",
      createdAt: "2026-12-29T07:00:00.000Z",
      updatedAt: "2026-12-29T07:00:00.000Z",
    },
    availableProjects: [],
    platforms: [],
    tasks: {
      activeCount: 0,
      pausedCount: 0,
      cancelledCount: 0,
      completedCount: 1,
      blockedCount: 0,
      waitingHandoffCount: 0,
      reconcilingCount: 0,
      inFlightStepCount: 0,
      externalSubmissionCount: 1,
      simulatedStepExecutionCount: 1,
      projectControl: {
        projectId: "proj_v02_ui",
        controlVersion: 1,
        dispatchPaused: false,
        pauseReason: null,
        pausedBy: null,
        pausedAt: null,
        resumedAt: null,
        updatedAt: null,
      },
      supervision: {
        reliableSupervisionAvailable: true,
        supervisionReason: "ok",
        hostExiting: false,
        longTaskDurationThresholdMinutes: 60,
      },
      notice: "ok",
      recentJobs: [
        {
          jobId: "job_v02_mixed",
          projectId: "proj_v02_ui",
          projectAlias: "V02 UI 核验项目",
          planId: "plan_v02_mixed",
          requestKey: "rk-v02-mixed",
          accountAlias: "acct-v02",
          submittedPolicyVersion: 2,
          effectivePolicyVersion: 2,
          controlVersion: 1,
          goal: "混合三渠道执行核验",
          outputDir: "AIHub/outputs",
          status: "completed",
          statusLabel: "已完成",
          pauseRequested: false,
          pauseSource: null,
          pauseReason: null,
          cancelRequested: false,
          cancelReason: null,
          unattendedLongTask: false,
          inFlightStepCount: 0,
          inFlightWarning: null,
          blockedCode: null,
          blockedReason: null,
          blockedStepId: null,
          nextAction: null,
          totalSteps: 3,
          completedSteps: 3,
          blockedSteps: 0,
          failedSteps: 0,
          safetyAudit: {
            executionMode: "mixed",
            externalRealCalls: 1,
            paidApiFallbacks: 0,
            autoTopups: 0,
            unauthorizedPoolCharges: 0,
          },
          executionTruth: mixedPlan.executionTruth,
          createdAt: "2026-12-29T07:00:00.000Z",
          startedAt: "2026-12-29T07:00:00.000Z",
          finishedAt: "2026-12-29T07:00:01.000Z",
          updatedAt: "2026-12-29T07:00:01.000Z",
          steps: mixedPlan.steps.map((s, idx) => ({
            stepId: s.stepId,
            stepOrder: idx,
            title: s.title,
            platform: s.platform,
            action: s.action,
            actionLabel: s.actionLabel,
            dependsOn: [],
            status: "completed",
            statusLabel: "已完成",
            attemptCount: 1,
            plannedCosts: [],
            latestQuotedCosts: [],
            actualCosts: [],
            remoteRef: null,
            blockedCode: null,
            blockedReason: null,
            nextAction: null,
            startedAt: "2026-12-29T07:00:00.000Z",
            finishedAt: "2026-12-29T07:00:01.000Z",
            attempts: [],
            executionChannelInfo: s.executionChannelInfo,
          })),
          logs: [],
          runtimes: [],
          ledgerEntries: [],
          artifacts: [],
        },
      ],
      recentEvents: [],
    },
    policy: {
      policyVersion: 2,
      budgetConfigured: true,
      autonomousModeLabel: "策略 v2（可预检核验）",
      extraBillingDisabled: true,
      paidApiFallbackBlocked: true,
      unauthorizedAiCreditsBlocked: true,
      notice: "ok",
      slots: [],
      accountAlias: "acct-v02",
      timeZone: "Asia/Shanghai",
      cycleType: "daily",
      cycleKey: "2026-12-29",
      outputDirScope: "AIHub/outputs",
      allowedPlatforms: ["colab", "flow", "aistudio"],
      allowedActions: ["colab:inspect", "colab:run_script", "flow:generate_image", "aistudio:analyze"],
      colabMaxConcurrentRuntimes: 1,
      colabAllowMixedBalancePool: true,
      flowAllowedCreditPools: ["daily_flow_credits"],
      revoked: false,
      budgets: [],
      allowedInputDirs: [],
      approvedScripts: [],
      pendingProposals: [],
      changeHistory: [],
      recentPlans: [mixedPlan, simPlan],
    },
    host: {
      clientName: "AntigravityHostSim",
      clientVersion: "2.43.1",
      protocolVersion: "2026-01-26",
      supportsMcpUi: true,
      supportsAntigravityAuxPane: true,
      uiRenderMode: "aux_pane_capable",
      uiRenderNote: "ok",
    },
    warnings: [],
  };
}

function buildHostHtml(snapshot: HubSnapshot): string {
  const snapshotJson = JSON.stringify(snapshot).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>V02 Host Sim</title></head>
<body style="margin:0;height:100vh;overflow:hidden">
<iframe id="mcp-app-frame" src="/panel.html" style="width:100%;height:100%;border:0"></iframe>
<script>
const snap = ${snapshotJson};
window.__calls = [];
window.addEventListener("message", (event) => {
  const frame = document.getElementById("mcp-app-frame");
  if (!frame || event.source !== frame.contentWindow) return;
  const msg = event.data;
  if (!msg || msg.jsonrpc !== "2.0") return;
  if (msg.method === "ui/initialize") {
    frame.contentWindow.postMessage({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2026-01-26",
        hostInfo: { name: "AntigravityHostSim", version: "2.43.1" },
        hostCapabilities: { serverTools: {}, openLinks: {} },
        hostContext: { theme: "light", platform: "web", displayMode: "inline", locale: "zh-CN" }
      }
    }, "*");
    return;
  }
  if (msg.method === "ui/notifications/initialized") {
    frame.contentWindow.postMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: snap }
    }, "*");
    return;
  }
  if (msg.method === "tools/call") {
    window.__calls.push(msg.params);
    if (msg.params?.name === "hub_submit") {
      frame.contentWindow.postMessage({
        jsonrpc: "2.0",
        id: msg.id,
        result: { structuredContent: { snapshot: snap, result: { message: "混合渠道任务已提交（含真实执行步骤）。" } } }
      }, "*");
      return;
    }
    frame.contentWindow.postMessage({
      jsonrpc: "2.0",
      id: msg.id,
      result: { structuredContent: { changed: false, stateVersion: snap.stateVersion } }
    }, "*");
  }
});
</script>
</body>
</html>`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("V02 execution channel truthfulness (headless Chromium panel)", () => {
  it("renders truthful per-step channel badges and never labels mixed/real submit as simulated", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v02-ui-"));
    tempDirs.push(tmp);
    const panelHtml = fs.readFileSync(panelHtmlPath, "utf-8");
    const hostHtml = buildHostHtml(buildSnapshot());

    const server = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(hostHtml);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
    });

    try {
      const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
      await page.goto(`http://127.0.0.1:${addr.port}/`);
      const frame = page.frameLocator("#mcp-app-frame");

      // Wait for Budget tab plan cards
      await frame.locator('[data-testid="plan-item-plan_v02_mixed"]').waitFor({ timeout: 10_000 });

      const mixedTruthBadge = await frame.locator('[data-testid="plan-truth-plan_v02_mixed"]').innerText();
      assert.match(mixedTruthBadge, /混合渠道/);
      assert.match(mixedTruthBadge, /可能真实扣用/);

      const mixedSubmitBtn = frame.locator('[data-testid="plan-item-plan_v02_mixed"] [data-action="submit-plan"]');
      const mixedBtnLabel = await mixedSubmitBtn.innerText();
      assert.match(mixedBtnLabel, /混合渠道/);
      assert.doesNotMatch(mixedBtnLabel, /模拟执行/);

      const simBtnLabel = await frame.locator('[data-testid="plan-item-plan_v02_sim"] [data-action="submit-plan"]').innerText();
      assert.match(simBtnLabel, /模拟执行/);

      // Per-step channel badges on mixed plan
      const handoffStepText = await frame.locator('[data-testid="plan-step-channel-plan_v02_mixed-s_handoff"]').innerText();
      assert.match(handoffStepText, /网页人工接手/);
      assert.match(handoffStepText, /零真实扣用/);

      const realStepText = await frame.locator('[data-testid="plan-step-channel-plan_v02_mixed-s_real"]').innerText();
      assert.match(realStepText, /真实执行/);
      assert.match(realStepText, /可能真实扣用/);

      const simStepText = await frame.locator('[data-testid="plan-step-channel-plan_v02_mixed-s_sim"]').innerText();
      assert.match(simStepText, /模拟演示/);
      assert.match(simStepText, /零真实扣用/);

      // Click submit on mixed plan -> live message and Tasks tab must NOT label it as simulated!
      await mixedSubmitBtn.click();
      await frame.locator('[data-testid="job-card-job_v02_mixed"]').waitFor({ timeout: 10_000 });

      const jobModeBadge = await frame.locator('[data-testid="job-mode-job_v02_mixed"]').innerText();
      assert.equal(jobModeBadge.trim(), "混合渠道");

      await frame.locator('[data-testid="job-card-job_v02_mixed"] details summary').click();
      const jobRealStepBadge = await frame.locator('[data-testid="step-channel-s_real"]').innerText();
      assert.match(jobRealStepBadge, /真实执行/);
      assert.match(jobRealStepBadge, /可能扣用/);

      const liveRegion = await frame.locator("#live-region").innerText();
      assert.doesNotMatch(liveRegion, /已提交模拟任务/);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
