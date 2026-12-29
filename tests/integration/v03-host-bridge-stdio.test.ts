import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { HubSnapshot } from "../../src/shared/index.js";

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

function getTextContent(result: { content?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textBlock = blocks.find(
    (b): b is { type: "text"; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return textBlock?.text ?? "";
}

async function spawnClient(dataDir: string, cwd: string) {
  const client = new Client(
    { name: "v03-no-ui-ext-client", version: "0.2.0" },
    { capabilities: {} },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntryPath, `--data-dir=${dataDir}`],
    cwd,
    env: buildIsolatedOfflineEnv(cwd),
    stderr: "pipe",
  });
  await client.connect(transport);
  return { client, transport };
}

describe("V03 (#23) host bridge truthfulness & 4-tab persistence over stdio", () => {
  it("reports text_only for plain-text clients, upgrades to interactive_panel on hub_app_poll, normalizes budget->settings, and restores target views across restart", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v03-stdio-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v03-cwd-"));

    try {
      const first = await spawnClient(dataDir, cwd);
      try {
        // 1. Plain-text client calling hub_open({}) without hub_app_* calls
        const plainRes = await first.client.callTool({
          name: "hub_open",
          arguments: { sessionId: "plain-cli" },
        });
        assert.equal(plainRes.isError, false);
        const plainSnap = plainRes.structuredContent as unknown as HubSnapshot;
        const plainText = getTextContent(plainRes);
        assert.equal(plainSnap.panelBridge?.liveConnected, false);
        assert.equal(plainSnap.panelBridge?.effectiveMode, "text_only");
        assert.ok(plainText.includes("text_only"));
        assert.ok(plainText.includes("Google Colab"));
        assert.ok(plainText.includes("Google Flow"));
        assert.ok(plainText.includes("Google AI Studio"));

        // 2. Repeated hub_open with target tab reuses session
        const flowOpen = await first.client.callTool({
          name: "hub_open",
          arguments: { sessionId: "panel-session", tab: "flow" },
        });
        const flowSnap = flowOpen.structuredContent as unknown as HubSnapshot;
        assert.equal(flowSnap.session.activeTab, "flow");
        assert.equal(flowSnap.session.openCount, 1);

        const repeatOpen = await first.client.callTool({
          name: "hub_open",
          arguments: { sessionId: "panel-session", targetToolId: "aistudio:speech" },
        });
        const repeatSnap = repeatOpen.structuredContent as unknown as HubSnapshot;
        assert.equal(repeatSnap.session.reusedExistingSession, true);
        assert.equal(repeatSnap.session.openCount, 2);
        assert.equal(repeatSnap.session.activeTab, "aistudio");
        assert.equal(repeatSnap.session.targetToolId, "aistudio:speech");

        // 3. Even with missing handshake UI extensions, calling hub_app_poll flips panelBridge to interactive_panel
        const pollRes = await first.client.callTool({
          name: "hub_app_poll",
          arguments: { sessionId: "panel-session", refresh: true },
        });
        const pollSnap = (pollRes.structuredContent as { snapshot?: HubSnapshot }).snapshot!;
        assert.equal(pollSnap.panelBridge?.handshakeUiCapable, false);
        assert.equal(pollSnap.panelBridge?.liveConnected, true);
        assert.equal(pollSnap.panelBridge?.effectiveMode, "interactive_panel");
        assert.ok(!pollSnap.warnings.some((w) => w.includes("未声明")));

        // 4. Legacy tab "budget" normalizes cleanly to "settings"
        const legacyTabRes = await first.client.callTool({
          name: "hub_app_set_tab",
          arguments: { sessionId: "panel-session", tab: "budget" },
        });
        const legacyTabSnap = legacyTabRes.structuredContent as unknown as HubSnapshot;
        assert.equal(legacyTabSnap.session.activeTab, "settings");
      } finally {
        await first.client.close();
        await first.transport.close();
      }

      // 5. Restart server against same data-dir -> persisted tab & target survive!
      const second = await spawnClient(dataDir, cwd);
      try {
        const statusRes = await second.client.callTool({
          name: "hub_status",
          arguments: { sessionId: "panel-session" },
        });
        const restored = statusRes.structuredContent as unknown as HubSnapshot;
        assert.equal(restored.session.activeTab, "settings");
        assert.equal(restored.session.targetToolId, "aistudio:speech");
      } finally {
        await second.client.close();
        await second.transport.close();
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
