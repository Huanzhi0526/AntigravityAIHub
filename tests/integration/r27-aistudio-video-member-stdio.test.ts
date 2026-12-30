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

describe("R27 (#75) stdio MCP AI Studio dual video separation & Flow isolation parity", () => {
  it("reports separate R04-blocked understanding vs creation statuses with zero Flow borrowing and strict schema", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r27-int-"));
    const dataDir = path.join(isolatedHome, "hub-data");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, "--data-dir", dataDir],
      env: buildIsolatedOfflineEnv(isolatedHome),
    });
    const client = new Client({ name: "r27-stdio-client", version: "0.3.0" });

    try {
      await client.connect(transport);

      const openRes = await client.callTool({ name: "hub_open", arguments: {} });
      assert.notEqual(openRes.isError, true);

      // 1. hub_status carries structured aistudioVideoMemberStatus
      const statusRes = await client.callTool({ name: "hub_status", arguments: {} });
      assert.notEqual(statusRes.isError, true);
      const snap = statusRes.structuredContent as {
        aistudioVideoMemberStatus?: {
          ticketId: string;
          channelLocked: string;
          r04Verdict: string;
          productionUnlocked: boolean;
          understandingDoesNotSubstituteCreation: boolean;
          flowCrossChannelBlocked: boolean;
          flowCrossChargeCount: number;
          paidApiFallbackCount: number;
          summaryZh: string;
          understanding: {
            capabilityId: string;
            availabilityStatus: string;
            liveOnlineStatus: string;
            uploadCount: number;
          };
          creation: {
            capabilityId: string;
            availabilityStatus: string;
            liveOnlineStatus: string;
            billingEligible: boolean;
            nonPaidConfirmed: boolean;
            flowCrossChargeCount: number;
          };
        };
      };
      const vms = snap.aistudioVideoMemberStatus;
      assert.ok(vms);
      assert.equal(vms.ticketId, "R27-issue-75");
      assert.equal(vms.channelLocked, "aistudio_web");
      assert.equal(vms.r04Verdict, "blocked");
      assert.equal(vms.productionUnlocked, false);
      assert.equal(vms.understandingDoesNotSubstituteCreation, true);
      assert.equal(vms.flowCrossChannelBlocked, true);
      assert.equal(vms.flowCrossChargeCount, 0);
      assert.equal(vms.paidApiFallbackCount, 0);
      assert.equal(vms.understanding.capabilityId, "understand_video");
      assert.equal(vms.understanding.availabilityStatus, "r04_blocked");
      assert.equal(vms.understanding.liveOnlineStatus, "NOT_RUN");
      assert.equal(vms.understanding.uploadCount, 0);
      assert.equal(vms.creation.capabilityId, "create_video");
      assert.equal(vms.creation.availabilityStatus, "r04_blocked");
      assert.equal(vms.creation.liveOnlineStatus, "NOT_RUN");
      assert.equal(vms.creation.billingEligible, false);
      assert.equal(vms.creation.nonPaidConfirmed, false);
      assert.equal(vms.creation.flowCrossChargeCount, 0);
      assert.equal(vms.summaryZh.includes("NOT_RUN"), false);

      // 2. hub_handoff({ platform: "aistudio", action: "video_member_status" })
      const handoffStatus = await client.callTool({
        name: "hub_handoff",
        arguments: { platform: "aistudio", action: "video_member_status" },
      });
      assert.notEqual(handoffStatus.isError, true);
      const handoffText = (handoffStatus.content as Array<{ type: string; text?: string }>)
        .map((c) => c.text ?? "")
        .join("\n");
      assert.match(handoffText, /理解不替代创作=true/);
      assert.match(handoffText, /禁止借道 Flow=true/);
      assert.match(handoffText, /Flow 跨渠道扣量=0/);
      assert.equal(handoffText.includes("NOT_RUN"), false);

      // 3. hub_handoff({ platform: "aistudio", action: "video_member_reconcile" }) stays reconcile-only
      const recRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "video_member_reconcile",
          requestKey: "rk-missing-01",
        },
      });
      const recData = recRes.structuredContent as {
        videoMemberReconcile?: {
          reconcileOnlyZeroRegeneration: boolean;
          resubmitBlocked: boolean;
          flowCrossChargeCount: number;
        };
      };
      assert.equal(recData.videoMemberReconcile?.reconcileOnlyZeroRegeneration, true);
      assert.equal(recData.videoMemberReconcile?.resubmitBlocked, true);
      assert.equal(recData.videoMemberReconcile?.flowCrossChargeCount, 0);

      // 4. .strict() rejects unauthorized Flow fallback field
      const rejected = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "aistudio",
          action: "video_member_status",
          useFlowVeoFallback: true,
        },
      });
      assert.equal(rejected.isError, true);

      // 5. Sensitive scan = 0
      assert.equal(detectSensitivePatterns(JSON.stringify(snap.aistudioVideoMemberStatus)).length, 0);
      assert.equal(detectSensitivePatterns(handoffText).length, 0);
    } finally {
      await client.close();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });
});
