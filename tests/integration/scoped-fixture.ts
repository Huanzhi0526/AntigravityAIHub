import path from "node:path";
import assert from "node:assert/strict";
import type { HubSnapshot } from "../../src/shared/index.js";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

export function buildIsolatedOfflineEnv(isolatedHome: string): Record<string, string> {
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

export async function connectPackagedServer(options: {
  dataDir: string;
  cwd: string;
  uiCapable: boolean;
}) {
  const capabilities = options.uiCapable
    ? {
        extensions: {
          "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
          "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
        },
      }
    : {};

  const client = new Client(
    {
      name: options.uiCapable ? "stage02-panel-sim" : "stage02-agent-sim",
      version: "0.4.0",
    },
    { capabilities: capabilities as Record<string, unknown> },
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntryPath, `--data-dir=${options.dataDir}`],
    cwd: options.cwd,
    env: buildIsolatedOfflineEnv(options.cwd),
    stderr: "pipe",
  });

  await client.connect(transport);
  return { client, transport };
}

export function unwrapSnapshot(res: { structuredContent?: unknown }): HubSnapshot {
  const sc = res.structuredContent as Record<string, unknown> | undefined;
  if (sc && typeof sc === "object" && "snapshot" in sc && sc.snapshot) {
    return sc.snapshot as HubSnapshot;
  }
  return sc as unknown as HubSnapshot;
}

export async function approveProjectPolicy(
  client: Client,
  params: {
    projectId: string;
    accountAlias: string;
    flowProjectCreditsLimit: number;
    flowTaskCreditsLimit: number;
  },
): Promise<HubSnapshot> {
  const propRes = await client.callTool({
    name: "hub_policy",
    arguments: {
      projectId: params.projectId,
      action: "propose",
      reason: `批准 ${params.accountAlias} 测试策略`,
      changes: {
        accountAlias: params.accountAlias,
        allowedPlatforms: ["flow", "colab", "aistudio"],
        allowedActions: [
          "flow:generate_image",
          "flow:generate_video",
          "colab:inspect",
          "colab:run_script",
          "aistudio:analyze",
        ],
        flow: {
          allowedCreditPools: ["daily_flow_credits"],
          flowCredits: {
            accountCycleLimit: params.flowProjectCreditsLimit * 2,
            projectLimit: params.flowProjectCreditsLimit,
            taskLimit: params.flowTaskCreditsLimit,
          },
        },
      },
    },
  });
  assert.equal(propRes.isError, false, "policy propose must succeed");

  // Fetch panel-visible challengeToken via hub_app_poll
  const pollRes = await client.callTool({
    name: "hub_app_poll",
    arguments: { refresh: true },
  });
  const pollSnap = unwrapSnapshot(pollRes);
  const pending = pollSnap.policy.pendingProposals[0];
  assert.ok(pending?.proposalId && pending?.challengeToken, "panel poll must expose challengeToken");

  const confirmRes = await client.callTool({
    name: "hub_app_confirm_policy",
    arguments: {
      projectId: params.projectId,
      proposalId: pending.proposalId,
      basePolicyVersion: pending.basePolicyVersion,
      decision: "approve",
      challengeToken: pending.challengeToken,
    },
  });
  assert.equal(confirmRes.isError, false, "policy confirm must succeed");
  return unwrapSnapshot(confirmRes);
}

