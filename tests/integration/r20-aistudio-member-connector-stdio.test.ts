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

describe("R20 (#68) stdio MCP AI Studio zero-server member connection parity & gate", () => {
  it("exposes R04-blocked memberConnection via hub_status and hub_handoff with zero TCP server and strict schema", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r20-int-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "r20-stdio-client", version: "0.3.0" });

    try {
      await client.connect(transport);

      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      assert.notEqual(openRes.isError, true);

      // 1. hub_status exposes memberConnection in structuredContent AND text
      const statusRes = await client.callTool({ name: "hub_status", arguments: {} });
      assert.notEqual(statusRes.isError, true);
      const statusSnap = statusRes.structuredContent as {
        aistudio?: {
          memberConnection?: {
            ticketId: string;
            connectorKind: string;
            state: string;
            productionUnlocked: boolean;
            r04Verdict: string;
            requiresUserDeployServer: boolean;
            openTcpPort: boolean;
            isolatedFromLoopbackBridge: boolean;
            disclosure: {
              allowedHostPattern: string;
              requestedPermissions: string[];
              transportType: string;
            };
          };
        };
      };
      const statusText = (statusRes.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? "")
        .join("\n");

      const mc = statusSnap.aistudio?.memberConnection;
      assert.ok(mc);
      assert.equal(mc.ticketId, "R20-issue-68");
      assert.equal(mc.connectorKind, "native_messaging_ipc");
      assert.equal(mc.state, "r04_blocked");
      assert.equal(mc.productionUnlocked, false);
      assert.equal(mc.r04Verdict, "blocked");
      assert.equal(mc.requiresUserDeployServer, false);
      assert.equal(mc.openTcpPort, false);
      assert.equal(mc.isolatedFromLoopbackBridge, true);
      assert.equal(mc.disclosure.allowedHostPattern, "https://aistudio.google.com/*");
      assert.deepEqual(mc.disclosure.requestedPermissions, ["nativeMessaging"]);
      assert.equal(mc.disclosure.transportType, "stdio");
      assert.match(statusText, /R20 会员连接/);
      assert.match(statusText, /productionUnlocked=false/);
      assert.match(statusText, /openTcpPort=false/);

      // 2. hub_handoff({ platform: "aistudio", action: "member_connection_status" })
      const queryRes = await client.callTool({
        name: "hub_handoff",
        arguments: { platform: "aistudio", action: "member_connection_status" },
      });
      assert.notEqual(queryRes.isError, true);
      const queryData = queryRes.structuredContent as {
        ok: boolean;
        action: string;
        memberConnection?: { state: string; productionUnlocked: boolean; openTcpPort: boolean };
        memberConnectionDisclosure?: {
          summary: { nativeHostName: string; allowedHostPattern: string };
          uninstallSpec: { scope: string };
        };
        counters: {
          externalUploadCount: number;
          webRunCount: number;
          paidApiFallbackCount: number;
        };
      };
      const queryText = (queryRes.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? "")
        .join("\n");
      assert.equal(queryData.ok, true);
      assert.equal(queryData.action, "member_connection_status");
      assert.equal(queryData.memberConnection?.state, "r04_blocked");
      assert.equal(queryData.memberConnection?.productionUnlocked, false);
      assert.equal(queryData.memberConnection?.openTcpPort, false);
      assert.equal(
        queryData.memberConnectionDisclosure?.summary.allowedHostPattern,
        "https://aistudio.google.com/*",
      );
      assert.equal(queryData.memberConnectionDisclosure?.uninstallSpec.scope, "managed_only");
      assert.equal(queryData.counters.externalUploadCount, 0);
      assert.equal(queryData.counters.webRunCount, 0);
      assert.equal(queryData.counters.paidApiFallbackCount, 0);
      assert.match(queryText, /R20 会员连接/);
      assert.match(queryText, /https:\/\/aistudio\.google\.com\/\*/);

      // 3. hub_handoff({ platform: "aistudio", action: "prepare_member_connection" }) MUST stay fail-closed!
      const prepRes = await client.callTool({
        name: "hub_handoff",
        arguments: { platform: "aistudio", action: "prepare_member_connection" },
      });
      assert.equal(prepRes.isError, true);
      const prepData = prepRes.structuredContent as {
        ok: boolean;
        memberConnection?: { state: string; productionUnlocked: boolean };
      };
      assert.equal(prepData.ok, false);
      assert.equal(prepData.memberConnection?.state, "r04_blocked");
      assert.equal(prepData.memberConnection?.productionUnlocked, false);

      // 4. Strict schema rejects unexpected override field
      const strictReject = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "prepare_member_connection",
          bypassR04Gate: true,
        },
      });
      assert.equal(strictReject.isError, true);

      // 5. Zero sensitive patterns
      assert.deepEqual(detectSensitivePatterns(statusText), []);
      assert.deepEqual(detectSensitivePatterns(queryText), []);
    } finally {
      await client.close().catch(() => {});
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
