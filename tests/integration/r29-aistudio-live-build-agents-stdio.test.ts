import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { detectSensitivePatterns } from "../../src/shared/index.js";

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
      upper.startsWith("AI_HUB_")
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

describe("R29 (#77) AI Studio Live, Build & Agents stdio MCP integration", () => {
  it("verifies Agent & panel tool parity, anti-chat-inference, R04 production gate & hard blocks", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r29-stdio-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "r29-stdio-test", version: "0.3.0" });

    try {
      await client.connect(transport);

      const toolsList = await client.listTools();
      const toolNames = toolsList.tools.map((t) => t.name);
      assert.ok(toolNames.includes("hub_app_aistudio_experiments_r29"));
      assert.ok(toolNames.includes("hub_aistudio_experiments_r29"));

      // 1. Agent entry: status with chatVerifiedReady=true MUST NOT unlock live/build/agents
      const agentStatusRes = await client.callTool({
        name: "hub_aistudio_experiments_r29",
        arguments: {
          action: "status",
          chatVerifiedReady: true,
        },
      });
      assert.notEqual(agentStatusRes.isError, true);
      const agentSc = agentStatusRes.structuredContent as {
        ok: boolean;
        overview: {
          r04Verdict: string;
          productionUnlocked: boolean;
          inferredFromChatForbidden: boolean;
          autoPublishBlocked: boolean;
          autoDeployBlocked: boolean;
          extraServiceProvisioned: boolean;
          liveOnlineStatus: string;
          subitems: Array<{
            subitemId: string;
            status: string;
            chatReadyIgnored: boolean;
            panelStatusText: string;
          }>;
        };
      };
      assert.equal(agentSc.ok, true);
      assert.equal(agentSc.overview.r04Verdict, "blocked");
      assert.equal(agentSc.overview.productionUnlocked, false);
      assert.equal(agentSc.overview.inferredFromChatForbidden, true);
      assert.equal(agentSc.overview.autoPublishBlocked, true);
      assert.equal(agentSc.overview.autoDeployBlocked, true);
      assert.equal(agentSc.overview.extraServiceProvisioned, false);
      assert.equal(agentSc.overview.liveOnlineStatus, "NOT_RUN");
      assert.equal(agentSc.overview.subitems.length, 3);
      for (const s of agentSc.overview.subitems) {
        assert.equal(s.status, "blocked");
        assert.equal(s.chatReadyIgnored, true);
        assert.equal(s.panelStatusText.includes("NOT_RUN"), false);
      }

      // 2. Panel entry parity check
      const panelStatusRes = await client.callTool({
        name: "hub_app_aistudio_experiments_r29",
        arguments: {
          action: "status",
          chatVerifiedReady: true,
        },
      });
      assert.notEqual(panelStatusRes.isError, true);
      const panelSc = panelStatusRes.structuredContent as typeof agentSc;
      assert.deepEqual(
        panelSc.overview.subitems.map((s) => s.status),
        agentSc.overview.subitems.map((s) => s.status),
      );

      // 3. Live device refusal via stdio returns captureCalls === 0
      const liveRefuseRes = await client.callTool({
        name: "hub_app_aistudio_experiments_r29",
        arguments: {
          action: "live_start",
          liveSessionId: "stdio-live-refuse",
          microphoneGranted: false,
          cameraGranted: false,
          chatVerifiedReady: true,
        },
      });
      assert.equal(liveRefuseRes.isError, true);
      const liveSc = liveRefuseRes.structuredContent as {
        liveSession: { state: string; captureStarted: boolean; captureActive: boolean; captureCalls: number };
      };
      assert.equal(liveSc.liveSession.state, "consent_denied");
      assert.equal(liveSc.liveSession.captureStarted, false);
      assert.equal(liveSc.liveSession.captureActive, false);
      assert.equal(liveSc.liveSession.captureCalls, 0);

      // 4. Build local prototype via stdio hard-blocks publish/deploy/extra-service
      const buildRes = await client.callTool({
        name: "hub_aistudio_experiments_r29",
        arguments: {
          action: "build_bundle",
          title: "本地原型测试",
          entryFile: "index.html",
          files: [{ relativePath: "index.html", content: "<!doctype html><html><body>ok</body></html>" }],
          publishRequested: true,
          deployRequested: true,
          provisionExtraServiceRequested: true,
        },
      });
      assert.equal(buildRes.isError, true);
      const buildSc = buildRes.structuredContent as {
        buildBundle: {
          runnableLocally: boolean;
          autoPublishBlocked: boolean;
          autoDeployBlocked: boolean;
          extraServiceProvisioned: boolean;
          autoPublishCalls: number;
          autoDeployCalls: number;
          blockedActions: string[];
        };
      };
      assert.equal(buildSc.buildBundle.runnableLocally, true);
      assert.equal(buildSc.buildBundle.autoPublishBlocked, true);
      assert.equal(buildSc.buildBundle.autoDeployBlocked, true);
      assert.equal(buildSc.buildBundle.extraServiceProvisioned, false);
      assert.equal(buildSc.buildBundle.autoPublishCalls, 0);
      assert.equal(buildSc.buildBundle.autoDeployCalls, 0);
      assert.equal(buildSc.buildBundle.blockedActions.length, 3);

      // 5. Agents task hard-blocks publish/deploy/escalation
      const agentRunRes = await client.callTool({
        name: "hub_aistudio_experiments_r29",
        arguments: {
          action: "agents_run",
          requestKey: "stdio-agt-1",
          taskTitle: "越权拦截测试",
          publishRequested: true,
          deployRequested: true,
          privilegeEscalationRequested: true,
        },
      });
      assert.equal(agentRunRes.isError, true);
      const runSc = agentRunRes.structuredContent as {
        agentRun: {
          status: string;
          unauthorizedExternalActions: number;
          finalReceipt: { receiptRef: string } | null;
          trace: Array<{ stepId: string }>;
        };
      };
      assert.equal(runSc.agentRun.status, "blocked");
      assert.equal(runSc.agentRun.unauthorizedExternalActions, 0);
      assert.ok(runSc.agentRun.trace.length >= 3);
      assert.ok(runSc.agentRun.finalReceipt?.receiptRef);

      // 6. Strict Zod schema rejects unknown bypass flags
      const badRes = await client.callTool({
        name: "hub_aistudio_experiments_r29",
        arguments: {
          action: "status",
          bypassR04Gate: true,
        },
      });
      assert.equal(badRes.isError, true);

      assert.equal(detectSensitivePatterns(JSON.stringify(agentSc)).length, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(buildSc)).length, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(runSc)).length, 0);
    } finally {
      await client.close();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
