import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AdapterRegistry,
  createAiStudioAdapter,
  createColabAdapter,
  createFlowAdapter,
  type ColabCliRunner,
  type PlatformAdapter,
} from "../../src/adapters/index.js";
import { HubService, formatSnapshotAsText } from "../../src/server/snapshot.js";
import { detectSensitivePatterns, type HostDiagnostics } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const NOT_INSTALLED_COLAB_RUNNER: ColabCliRunner = {
  async locate() {
    return {
      found: false,
      locationLabel: "未检测到本机 colab 可执行文件",
      checkedHints: ["PATH", "~/.local/bin/"],
    };
  },
  async exec() {
    throw new Error("Should not execute when CLI is not installed");
  },
};

const HEADLESS_HOST: HostDiagnostics = {
  clientName: "cli-headless",
  clientVersion: "1.0.0",
  protocolVersion: "2025-11-25",
  supportsMcpUi: false,
  supportsAntigravityAuxPane: false,
  uiRenderMode: "text_only",
  uiRenderNote: "当前客户端未声明右侧栏渲染能力，仅输出文字摘要。",
};

describe("HubService snapshot, unconfigured platforms, fault isolation, and text parity", () => {
  it("reports all three platforms as unconfigured with unknown balances and zero fabricated numbers", async () => {
    const db = new HubDatabase(":memory:");
    const adapters = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      createFlowAdapter({ env: {} }),
      createAiStudioAdapter(),
    ]);
    const service = new HubService({ db, adapters });

    const { snapshot, isError } = await service.openHub(
      { workspacePath: "C:\\Users\\PrivateUser\\Projects\\DemoWorkspace", projectAlias: "演示工作区" },
      HEADLESS_HOST,
    );

    assert.equal(isError, false);
    assert.equal(snapshot.projectResolution, "resolved");
    assert.equal(snapshot.activeProject?.alias, "演示工作区");
    assert.equal(snapshot.platforms.length, 3);
    assert.deepEqual(
      snapshot.platforms.map((p) => p.id),
      ["colab", "flow", "aistudio"],
    );

    for (const platform of snapshot.platforms) {
      assert.equal(platform.connectionStatus, "unconfigured");
      assert.equal(platform.capabilityLevel, "unconfigured");
      assert.ok(platform.missingPreconditions.length >= 2);
      assert.ok(platform.nextStep.length > 0);
      assert.ok(platform.metrics.length >= 1);
      for (const metric of platform.metrics) {
        assert.equal(metric.value, null, `Metric ${platform.id}.${metric.key} must not have fabricated numeric value`);
        assert.equal(metric.displayValue, "未知");
        assert.equal(metric.source, "unknown");
      }
    }

    assert.equal(snapshot.policy.budgetConfigured, false);
    assert.equal(snapshot.policy.extraBillingDisabled, true);
    assert.equal(snapshot.policy.paidApiFallbackBlocked, true);
    assert.equal(snapshot.tasks.externalSubmissionCount, 0);

    const text = formatSnapshotAsText(snapshot);
    assert.ok(text.includes("演示工作区"));
    assert.ok(text.includes("Google Colab"));
    assert.ok(text.includes("Google Flow"));
    assert.ok(text.includes("Google AI Studio"));
    assert.ok(text.includes("未知"));
    assert.ok(text.includes("额外付费已关闭"));
    assert.ok(text.includes("text_only"));

    // Verify no personal path leaks in either structuredContent or text summary
    assert.equal(detectSensitivePatterns(JSON.stringify(snapshot)).length, 0);
    assert.equal(detectSensitivePatterns(text).length, 0);
    assert.ok(!JSON.stringify(snapshot).includes("PrivateUser"));
    assert.ok(!text.includes("PrivateUser"));

    db.close();
  });

  it("isolates a failing platform adapter without breaking the remaining two platforms", async () => {
    const brokenFlowAdapter: PlatformAdapter = {
      id: "flow",
      displayName: "Google Flow",
      officialUrl: "https://labs.google/fx/tools/flow",
      async getStatus() {
        throw new Error("Simulated adapter failure with secret C:\\Users\\Someone\\tok.txt");
      },
    };

    const db = new HubDatabase(":memory:");
    const registry = new AdapterRegistry([
      createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
      brokenFlowAdapter,
      createAiStudioAdapter(),
    ]);
    const service = new HubService({ db, adapters: registry });

    const { snapshot } = await service.getStatus({}, HEADLESS_HOST);
    assert.equal(snapshot.platforms.length, 3);

    const colab = snapshot.platforms.find((p) => p.id === "colab");
    const flow = snapshot.platforms.find((p) => p.id === "flow");
    const aistudio = snapshot.platforms.find((p) => p.id === "aistudio");

    assert.equal(colab?.connectionStatus, "unconfigured");
    assert.equal(aistudio?.connectionStatus, "unconfigured");
    assert.equal(flow?.connectionStatus, "disconnected");
    assert.equal(flow?.error?.code, "ADAPTER_UNAVAILABLE");
    assert.equal(flow?.error?.possibleCharge, false);
    assert.equal(detectSensitivePatterns(JSON.stringify(flow)).length, 0);

    db.close();
  });
});
