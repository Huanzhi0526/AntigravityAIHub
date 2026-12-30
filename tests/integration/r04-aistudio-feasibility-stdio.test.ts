import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { detectSensitivePatterns } from "../../src/shared/redact.js";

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

describe("R04 (#52) stdio MCP AI Studio feasibility query & production gate", () => {
  it("exposes blocked verdict, 5 routes, and 7 NOT_RUN live checks via hub_status and hub_handoff", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r04-int-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "r04-test-client", version: "0.3.0" });

    try {
      await client.connect(transport);

      // 1. hub_open -> ensure global toolbox context
      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      assert.notEqual(openRes.isError, true);

      // 2. hub_status surfaces feasibility in structuredContent AND formatted text
      const statusRes = await client.callTool({ name: "hub_status", arguments: {} });
      assert.notEqual(statusRes.isError, true);
      const statusSnap = statusRes.structuredContent as {
        aistudio?: {
          automationCapability?: {
            autoRunEnabled: boolean;
            bridgeKind: string;
            liveOnlinePlaygroundVerified: boolean;
          };
          feasibility?: {
            ticketId: string;
            overallVerdict: string;
            liveMemberExecutionUnlocked: boolean;
            r20ProductionGateStatus: string;
            minimalChecks: Array<{ id: string; liveStatus: string; offlineContractStatus: string }>;
            routeEvaluations: Array<{ id: string; viableAsProductionMemberBackend: boolean }>;
          };
        };
      };
      const statusText = (statusRes.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? "")
        .join("\n");

      assert.ok(statusSnap.aistudio?.feasibility);
      const f = statusSnap.aistudio!.feasibility!;
      assert.equal(f.ticketId, "R04-issue-52");
      assert.equal(f.overallVerdict, "blocked");
      assert.equal(f.liveMemberExecutionUnlocked, false);
      assert.equal(f.r20ProductionGateStatus, "blocked");
      assert.equal(f.minimalChecks.length, 7);
      assert.ok(f.minimalChecks.every((c) => c.liveStatus === "NOT_RUN"));
      assert.ok(f.routeEvaluations.every((r) => r.viableAsProductionMemberBackend === false));
      assert.equal(statusSnap.aistudio?.automationCapability?.autoRunEnabled, false);
      assert.equal(statusSnap.aistudio?.automationCapability?.bridgeKind, "none");
      assert.equal(
        statusSnap.aistudio?.automationCapability?.liveOnlinePlaygroundVerified,
        false,
      );
      assert.match(statusText, /R04 可行性裁决/);
      assert.match(statusText, /liveMemberExecutionUnlocked=false/);
      assert.match(statusText, /identity=NOT_RUN/);
      assert.match(statusText, /account_switch=NOT_RUN/);

      // 3. hub_handoff({ platform: "aistudio", action: "feasibility_status" })
      const handoffRes = await client.callTool({
        name: "hub_handoff",
        arguments: { platform: "aistudio", action: "feasibility_status" },
      });
      assert.notEqual(handoffRes.isError, true);
      const handoffData = handoffRes.structuredContent as {
        ok: boolean;
        action: string;
        feasibility?: {
          overallVerdict: string;
          liveMemberExecutionUnlocked: boolean;
          r20ProductionGateStatus: string;
          minimalChecks: Array<{ id: string; liveStatus: string }>;
        };
        counters: {
          externalUploadCount: number;
          webRunCount: number;
          paidApiFallbackCount: number;
        };
      };
      const handoffText = (handoffRes.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? "")
        .join("\n");

      assert.equal(handoffData.ok, true);
      assert.equal(handoffData.action, "feasibility_status");
      assert.equal(handoffData.feasibility?.overallVerdict, "blocked");
      assert.equal(handoffData.feasibility?.liveMemberExecutionUnlocked, false);
      assert.equal(handoffData.feasibility?.r20ProductionGateStatus, "blocked");
      assert.equal(handoffData.feasibility?.minimalChecks.length, 7);
      assert.equal(handoffData.counters.externalUploadCount, 0);
      assert.equal(handoffData.counters.webRunCount, 0);
      assert.equal(handoffData.counters.paidApiFallbackCount, 0);
      assert.match(handoffText, /R04 可行性结论/);
      assert.match(handoffText, /7 项最小在线验证清单/);
      assert.match(handoffText, /NOT_RUN/);

      // 4. Strict schema check rejects unexpected substitute override field
      const strictRejectRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "feasibility_status",
          forceUnlockMemberExecution: true,
        },
      });
      assert.equal(strictRejectRes.isError, true);

      // 5. Sanitization check
      assert.deepEqual(detectSensitivePatterns(handoffText), []);
      assert.deepEqual(detectSensitivePatterns(statusText), []);
    } finally {
      await client.close().catch(() => {});
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
