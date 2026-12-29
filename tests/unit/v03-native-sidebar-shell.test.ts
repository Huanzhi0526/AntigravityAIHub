import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AdapterRegistry,
  createAiStudioAdapter,
  createColabAdapter,
  createFlowAdapter,
  type ColabCliRunner,
} from "../../src/adapters/index.js";
import {
  createInitialViewState,
  getNextTabByKey,
  normalizePanelTab,
  renderHubMarkup,
  shouldShowTextOnlyWarning,
} from "../../src/panel/state.js";
import { selectTopPriorityItem } from "../../src/panel/utils.js";
import { HubService, formatSnapshotAsText } from "../../src/server/snapshot.js";
import type { HostDiagnostics, HubSnapshot } from "../../src/shared/index.js";
import { HubDatabase, normalizeHubTab } from "../../src/storage/index.js";

const OFFLINE_COLAB_RUNNER: ColabCliRunner = {
  async locate() {
    return {
      found: false,
      locationLabel: "未检测到本机 colab 可执行文件",
      checkedHints: ["PATH"],
    };
  },
  async exec() {
    throw new Error("Offline stub should not execute");
  },
};

const NO_UI_HANDSHAKE_HOST: HostDiagnostics = {
  clientName: "host-missing-ext",
  clientVersion: "0.2.0",
  protocolVersion: "2026-01-26",
  supportsMcpUi: false,
  supportsAntigravityAuxPane: false,
  uiRenderMode: "text_only",
  uiRenderNote: "当前客户端未声明 MCP Apps / Antigravity 右侧栏渲染能力，仅返回等效文字摘要。",
};

const AUX_PANE_HOST: HostDiagnostics = {
  clientName: "antigravity-desktop",
  clientVersion: "2.43.1",
  protocolVersion: "2026-01-26",
  supportsMcpUi: true,
  supportsAntigravityAuxPane: true,
  uiRenderMode: "aux_pane_capable",
  uiRenderNote: "客户端已声明 aux_pane。",
};

function createTestService() {
  const db = new HubDatabase(":memory:");
  const adapters = new AdapterRegistry([
    createColabAdapter({ runner: OFFLINE_COLAB_RUNNER }),
    createFlowAdapter({ env: {} }),
    createAiStudioAdapter(),
  ]);
  const service = new HubService({ db, adapters });
  return { db, service };
}

describe("V03 (#23) native 4-tab sidebar shell & host bridge diagnostics", () => {
  it("normalizes legacy 'budget' tab to 'settings' and accepts all 6 HubTabId values", () => {
    assert.equal(normalizeHubTab("overview"), "overview");
    assert.equal(normalizeHubTab("colab"), "colab");
    assert.equal(normalizeHubTab("flow"), "flow");
    assert.equal(normalizeHubTab("aistudio"), "aistudio");
    assert.equal(normalizeHubTab("tasks"), "tasks");
    assert.equal(normalizeHubTab("settings"), "settings");
    assert.equal(normalizeHubTab("budget"), "settings");
    assert.equal(normalizeHubTab("unknown_tab"), "overview");
    assert.equal(normalizePanelTab("budget"), "settings");
    assert.equal(normalizePanelTab("flow"), "flow");

    const db = new HubDatabase(":memory:");
    const touched = db.touchSessionOpen({
      sessionId: "sess-legacy",
      tab: "budget" as unknown as "settings",
      incrementOpenCount: true,
    });
    assert.equal(touched.session.activeTab, "settings");
    assert.equal(db.getSession("sess-legacy")?.activeTab, "settings");
    db.close();
  });

  it("cycles keyboard navigation across the 4 main tabs", () => {
    assert.equal(getNextTabByKey("overview", "ArrowRight"), "colab");
    assert.equal(getNextTabByKey("colab", "ArrowRight"), "flow");
    assert.equal(getNextTabByKey("flow", "ArrowRight"), "aistudio");
    assert.equal(getNextTabByKey("aistudio", "ArrowRight"), "overview");
    assert.equal(getNextTabByKey("overview", "ArrowLeft"), "aistudio");
    assert.equal(getNextTabByKey("flow", "Home"), "overview");
    assert.equal(getNextTabByKey("colab", "End"), "aistudio");
    assert.equal(getNextTabByKey("tasks", "ArrowRight"), null);
    assert.equal(getNextTabByKey("settings", "ArrowLeft"), null);
  });

  it("separates handshake diagnostics from live panel connection and eliminates text_only false-positive", async () => {
    const { db, service } = createTestService();
    try {
      // Plain-text client without hub_app_* call -> text_only
      const plainOpen = await service.openHub({ sessionId: "cli-only" }, NO_UI_HANDSHAKE_HOST);
      assert.equal(plainOpen.snapshot.panelBridge?.handshakeUiCapable, false);
      assert.equal(plainOpen.snapshot.panelBridge?.handshakeAuxPaneCapable, false);
      assert.equal(plainOpen.snapshot.panelBridge?.liveConnected, false);
      assert.equal(plainOpen.snapshot.panelBridge?.effectiveMode, "text_only");
      assert.ok(plainOpen.snapshot.warnings.some((w) => w.includes("未声明")));
      const plainText = formatSnapshotAsText(plainOpen.snapshot);
      assert.ok(plainText.includes("text_only"));
      assert.ok(plainText.includes("Google Colab"));

      // Sidebar connects and calls hub_app_poll even though handshake omitted UI extensions
      const pollRes = await service.pollState(
        { sessionId: "panel-live", refresh: true },
        NO_UI_HANDSHAKE_HOST,
      );
      assert.ok(pollRes.snapshot);
      assert.equal(pollRes.snapshot.panelBridge?.handshakeUiCapable, false);
      assert.equal(pollRes.snapshot.panelBridge?.liveConnected, true);
      assert.equal(pollRes.snapshot.panelBridge?.effectiveMode, "interactive_panel");
      assert.ok(pollRes.snapshot.panelBridge?.lastAppToolCallAt);
      assert.ok(!pollRes.snapshot.warnings.some((w) => w.includes("未声明")));

      // UI state never warns text_only when panelConnected or panelBridge.liveConnected is true
      const viewState = createInitialViewState();
      viewState.snapshot = pollRes.snapshot;
      viewState.panelConnected = false;
      assert.equal(shouldShowTextOnlyWarning(viewState), false);
      viewState.snapshot = plainOpen.snapshot;
      viewState.panelConnected = true;
      assert.equal(shouldShowTextOnlyWarning(viewState), false);

      // Aux-pane capable handshake before live app call
      const auxOpen = await service.openHub({ sessionId: "aux-only" }, AUX_PANE_HOST);
      assert.equal(auxOpen.snapshot.panelBridge?.handshakeUiCapable, true);
      assert.equal(auxOpen.snapshot.panelBridge?.handshakeAuxPaneCapable, true);
      assert.equal(auxOpen.snapshot.panelBridge?.liveConnected, false);
      assert.equal(auxOpen.snapshot.panelBridge?.effectiveMode, "aux_pane_capable");
    } finally {
      service.close();
      db.close();
    }
  });

  it("routes hub_open by targetJobId / targetToolId and persists across session reopen", async () => {
    const { db, service } = createTestService();
    try {
      const openTool = await service.openHub(
        { sessionId: "agent-deep", targetToolId: "flow:video" },
        AUX_PANE_HOST,
      );
      assert.equal(openTool.snapshot.session.activeTab, "flow");
      assert.equal(openTool.snapshot.session.targetToolId, "flow:video");

      const reopen = await service.openHub({ sessionId: "agent-deep" }, AUX_PANE_HOST);
      assert.equal(reopen.snapshot.session.reusedExistingSession, true);
      assert.equal(reopen.snapshot.session.openCount, 2);
      assert.equal(reopen.snapshot.session.activeTab, "flow");
      assert.equal(reopen.snapshot.session.targetToolId, "flow:video");

      const openJob = await service.openHub(
        { sessionId: "agent-deep", targetJobId: "job_sample_42" },
        AUX_PANE_HOST,
      );
      assert.equal(openJob.snapshot.session.activeTab, "tasks");
      assert.equal(openJob.snapshot.session.targetJobId, "job_sample_42");
    } finally {
      service.close();
      db.close();
    }
  });

  it("keeps daily views free of NOT_RUN, protocol debug strings, and engineering matrices, while isolating platform failures", async () => {
    const { db, service } = createTestService();
    try {
      const { snapshot } = await service.openHub({ sessionId: "render-test" }, NO_UI_HANDSHAKE_HOST);
      // Inject a broken Flow platform state to test fault isolation
      const mutated: HubSnapshot = {
        ...snapshot,
        panelBridge: {
          handshakeUiCapable: false,
          handshakeAuxPaneCapable: false,
          liveConnected: true,
          lastAppToolCallAt: new Date().toISOString(),
          effectiveMode: "interactive_panel",
        },
        platforms: snapshot.platforms.map((p) =>
          p.id === "flow"
            ? {
                ...p,
                connectionStatus: "disconnected",
                connectionStatusLabel: "已断开",
                error: {
                  code: "ADAPTER_UNAVAILABLE",
                  message: "Flow 适配器离线",
                  retryable: true,
                  possibleCharge: false,
                  nextAction: "检查依赖后重试。",
                },
              }
            : p,
        ),
      };

      const viewState = createInitialViewState();
      viewState.snapshot = mutated;
      viewState.panelConnected = true;

      for (const tab of ["overview", "colab", "flow", "aistudio"] as const) {
        viewState.activeTab = tab;
        const html = renderHubMarkup(viewState);
        assert.ok(!html.includes("NOT_RUN"), `Daily view ${tab} must not contain NOT_RUN`);
        assert.ok(!html.includes("text_only"), `Daily view ${tab} must not contain text_only`);
        assert.ok(!html.includes("aux_pane_capable"), `Daily view ${tab} must not contain aux_pane_capable`);
        assert.ok(!html.includes("mcp_ui_only"), `Daily view ${tab} must not contain mcp_ui_only`);
      }

      // Overview still renders all 3 platform slots even when Flow is disconnected
      viewState.activeTab = "overview";
      const overviewHtml = renderHubMarkup(viewState);
      assert.ok(overviewHtml.includes('data-testid="overview-platform-colab"'));
      assert.ok(overviewHtml.includes('data-testid="overview-platform-flow"'));
      assert.ok(overviewHtml.includes('data-testid="overview-platform-aistudio"'));

      // Colab and AI Studio views render normally without Flow error leakage
      viewState.activeTab = "colab";
      assert.ok(renderHubMarkup(viewState).includes("算力用量"));
      viewState.activeTab = "aistudio";
      assert.ok(renderHubMarkup(viewState).includes("对话与分析"));
    } finally {
      service.close();
      db.close();
    }
  });

  it("prioritizes RELEASE_PENDING above reconciling, waiting_handoff, and running on Overview", async () => {
    const { db, service } = createTestService();
    try {
      const { snapshot } = await service.openHub({ sessionId: "prio-test" }, AUX_PANE_HOST);
      const baseSnap: HubSnapshot = {
        ...snapshot,
        platforms: snapshot.platforms.map((p) =>
          p.id === "colab"
            ? {
                ...p,
                colabReleasePendingAlerts: [
                  {
                    runtimeId: "rt_1",
                    jobId: "job_1",
                    stepId: "s_1",
                    sessionName: "gpu-demo",
                    endpoint: null,
                    hardware: "T4",
                    message: "停机未确认",
                    officialManageUrl: "https://colab.research.google.com/",
                    manualVerifySteps: [],
                    detectedAt: new Date().toISOString(),
                  },
                ],
              }
            : p,
        ),
        tasks: {
          ...snapshot.tasks,
          recentJobs: [
            {
              jobId: "job_rec",
              projectId: "p",
              projectAlias: "demo",
              planId: "pl",
              requestKey: "rk",
              accountAlias: "masked",
              submittedPolicyVersion: 1,
              effectivePolicyVersion: 1,
              controlVersion: 1,
              goal: "生图",
              outputDir: "AIHub/outputs",
              status: "reconciling",
              statusLabel: "待对账",
              pauseRequested: false,
              pauseSource: null,
              pauseReason: null,
              cancelRequested: false,
              cancelReason: null,
              unattendedLongTask: false,
              inFlightStepCount: 1,
              inFlightWarning: null,
              blockedCode: "SUBMISSION_UNKNOWN",
              blockedReason: "提交结果未知",
              blockedStepId: "s_img",
              nextAction: "核对原任务",
              totalSteps: 1,
              completedSteps: 0,
              blockedSteps: 0,
              failedSteps: 0,
              safetyAudit: {
                executionMode: "simulated",
                externalRealCalls: 0,
                paidApiFallbacks: 0,
                autoTopups: 0,
                unauthorizedPoolCharges: 0,
              },
              steps: [],
              artifacts: [],
              runtimes: [],
              logs: [],
              ledgerEntries: [],
              createdAt: new Date().toISOString(),
              startedAt: null,
              finishedAt: null,
              updatedAt: new Date().toISOString(),
            },
          ],
        },
      };

      const top = selectTopPriorityItem(baseSnap);
      assert.ok(top);
      assert.equal(top.kind, "release_pending");
      assert.equal(top.tone, "danger");
      assert.equal(top.remainingCount, 1);
    } finally {
      service.close();
      db.close();
    }
  });
});
