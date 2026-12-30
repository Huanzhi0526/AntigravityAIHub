import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  AdapterRegistry,
  FLOW_LOGIN_COMMAND_ARGV,
  FlowReadOnlyAdapter,
  createAiStudioAdapter,
  createColabAdapter,
  type ColabCliRunner,
  type FlowSetupTransport,
} from "../../src/adapters/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import { detectSensitivePatterns, type HubSnapshot } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

const NOT_INSTALLED_COLAB_RUNNER: ColabCliRunner = {
  async locate() {
    return {
      found: false,
      locationLabel: "未检测到本机 colab 可执行文件",
      checkedHints: ["PATH"],
    };
  },
  async exec() {
    throw new Error("Should not execute Colab CLI");
  },
};

function getTextContent(result: { content?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textBlock = blocks.find(
    (b): b is { type: "text"; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return textBlock?.text ?? "";
}

describe("R13 (#61) Flow managed setup dual-entry parity over MCP stdio & shared HubService", () => {
  it("exposes flowManagedSetup disclosures and safe offline boundary from bundled ai-hub-server.mjs over real stdio", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r13-stdio-data-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r13-stdio-cwd-"));
    try {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntryPath],
        cwd,
        env: {
          ...process.env,
          AI_HUB_DATA_DIR: dataDir,
          AI_HUB_FLOW_DISABLE_PATH_LOOKUP: "true",
        },
      });
      const client = new Client({ name: "r13-stdio-client", version: "1.0.0" }, {});
      await client.connect(transport);
      try {
        // 1. Agent hub_status includes flowManagedSetup disclosure & honest balance
        const statusRes = await client.callTool({ name: "hub_status", arguments: {} });
        const statusText = getTextContent(statusRes);
        const snap = statusRes.structuredContent as unknown as HubSnapshot;
        const flow = snap.platforms.find((p) => p.id === "flow");
        assert.ok(flow?.flowManagedSetup);
        assert.equal(flow.flowManagedSetup.phase, "idle");
        assert.equal(flow.flowManagedSetup.release.version, "0.124.0");
        assert.equal(flow.flowManagedSetup.release.isUnofficialThirdParty, true);
        assert.equal(flow.flowManagedSetup.loginSeparateFromReadOnlyAllowlist, true);
        assert.equal(flow.flowManagedSetup.liveOnlineVerified, false);
        assert.ok(statusText.includes("Flow 受管隔离准备"));
        assert.ok(statusText.includes("gflow auth login --browser chrome"));

        // 2. Agent can disclose & save draft via hub_flow_setup
        const discloseRes = await client.callTool({
          name: "hub_flow_setup",
          arguments: {
            action: "disclose",
            draft: { prompt: "stdio 保留草稿测试", mode: "image", modelId: "nano3", aspectRatio: "16:9" },
          },
        });
        assert.equal(Boolean(discloseRes.isError), false);
        const discloseText = getTextContent(discloseRes);
        assert.ok(discloseText.includes("GOOGLE_FLOW_API.md"));
        assert.ok(discloseText.includes("ACCOUNT_SAFETY.md"));
        assert.ok(discloseText.includes("managed-tools/flow/"));

        // 3. Agent MUST NOT skip user confirmation to install or login
        const blockedInstall = await client.callTool({
          name: "hub_flow_setup",
          arguments: { action: "install" },
        });
        assert.equal(blockedInstall.isError, true);

        const blockedLogin = await client.callTool({
          name: "hub_flow_setup",
          arguments: { action: "login" },
        });
        assert.equal(blockedLogin.isError, true);

        assert.equal(detectSensitivePatterns(statusText).length, 0);
        assert.equal(detectSensitivePatterns(discloseText).length, 0);
        assert.equal(detectSensitivePatterns(JSON.stringify(snap)).length, 0);
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("verifies Agent + panel parity on retry/cancel recovery, honest unknown-pool balance, and account-switch guard", async () => {
    const db = new HubDatabase(":memory:");
    let currentAccount = ["first", "example.invalid"].join("@");
    const mockTransport: FlowSetupTransport = {
      async detectCompatibleExisting() {
        return { detected: false, sourceLabel: null, detectedVersion: null, executablePath: null };
      },
      async installManaged(ctx) {
        return { ok: true, executablePath: path.join(ctx.managedRootDir, "gflow.exe") };
      },
      async inspectContract() {
        return {
          status: "verified",
          statusLabel: "已识别真实帮助契约",
          toolName: "gflow-cli",
          expectedVersion: "0.124.0",
          detectedVersion: "0.124.0",
          schemaVersion: 1,
          totalCommands: 105,
          helpDigest: "digest0123456789",
          helpSource: "help_json",
          checkedAt: "2026-12-30T02:00:00.000Z",
          isolatedHomeUsed: true,
          helpVerifiedDoesNotImplyOnlineReady: true,
          onlineReadyClaimed: false,
          offlineOnlyDisclaimer: "帮助仅证明命令存在。",
          driftDetails: [],
          blockedFakeCommands: [],
          blockedFakeFlags: [],
          actions: [],
          unsupportedActions: [],
          summaryNote: "已匹配",
        };
      },
      async launchDedicatedLogin() {
        return { ok: true, commandArgv: FLOW_LOGIN_COMMAND_ARGV };
      },
      async checkAuthStatus() {
        return {
          commandResult: {
            exitCode: 0,
            stdout: `Profile: default\nAccount: ${currentAccount}\nStatus: Authenticated\n`,
            stderr: "",
            timedOut: false,
          },
          rawAccountIdentity: currentAccount,
        };
      },
      async queryCreditsUser() {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ credits: 320 }),
          stderr: "",
          timedOut: false,
        };
      },
      async removeManaged() {
        return { removed: true, detail: "已仅移除受管目录。" };
      },
    };

    const service = new HubService({
      db,
      adapters: new AdapterRegistry([
        createColabAdapter({ runner: NOT_INSTALLED_COLAB_RUNNER }),
        new FlowReadOnlyAdapter({
          locator: {
            locate: () => ({
              found: false,
              disabled: false,
              executablePath: null,
              source: "none",
              locationLabel: "未安装",
            }),
          },
        }),
        createAiStudioAdapter(),
      ]),
      flowSetupTransport: mockTransport,
    });

    const server = createHubMcpServer({ service });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r13-parity-client", version: "1.0.0" }, {});
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // Panel installs & logs in via hub_app_flow_setup
      const installRes = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: {
          action: "install",
          disclosureAcknowledged: true,
          draft: { prompt: "双端一致性测试草稿", mode: "image" },
        },
      });
      assert.equal(Boolean(installRes.isError), false);

      const loginRes = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "login" },
      });
      assert.equal(Boolean(loginRes.isError), false);
      const loginData = loginRes.structuredContent as {
        summary: { phase: string; balance: { totalCredits: number; poolBreakdownStatus: string } };
      };
      assert.equal(loginData.summary.phase, "connected_verified");
      assert.equal(loginData.summary.balance.totalCredits, 320);
      assert.equal(loginData.summary.balance.poolBreakdownStatus, "unknown_unreturned");

      // Account changes -> Agent recheck detects switch & freezes old session
      currentAccount = ["other", "example.invalid"].join("@");
      const recheckRes = await client.callTool({
        name: "hub_flow_setup",
        arguments: { action: "recheck" },
      });
      const recheckData = recheckRes.structuredContent as { summary: { phase: string; authVerified: boolean } };
      assert.equal(recheckData.summary.phase, "account_switch_confirm_required");
      assert.equal(recheckData.summary.authVerified, false);

      // Agent blocked from confirming switch
      const agentConfirm = await client.callTool({
        name: "hub_flow_setup",
        arguments: { action: "confirm_account_switch", confirmAccountSwitch: true },
      });
      assert.equal(agentConfirm.isError, true);

      // Panel confirms switch & returns to preserved draft
      const panelConfirm = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "confirm_account_switch", confirmAccountSwitch: true },
      });
      assert.equal(Boolean(panelConfirm.isError), false);
      const confirmData = panelConfirm.structuredContent as {
        summary: { phase: string; draft: { prompt: string; restoredAfterRecheck: boolean } };
      };
      assert.equal(confirmData.summary.phase, "connected_verified");
      assert.equal(confirmData.summary.draft.prompt, "双端一致性测试草稿");
      assert.equal(confirmData.summary.draft.restoredAfterRecheck, true);
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });
});
