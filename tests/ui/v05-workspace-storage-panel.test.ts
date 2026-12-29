import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { chromium } from "playwright-core";
import { GLOBAL_TOOLBOX_PROJECT_ID } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntry = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function findSystemBrowser(): string {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ].filter((c): c is string => Boolean(c));
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("No local Chromium/Edge executable found for V05 UI bridge test.");
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>V05 Storage & Workspace Host Bridge</title>
  <style>
    html, body { margin: 0; padding: 0; height: 100%; background: #ffffff; }
    iframe { border: 0; width: 100%; height: 100vh; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" sandbox="allow-scripts allow-same-origin" src="/panel.html"></iframe>
  <script>
    (function () {
      const iframe = document.getElementById("mcp-app-frame");
      const bridge = { initializedCount: 0, pendingInitialResult: null };
      window.__hostBridge = bridge;

      window.addEventListener("message", async (event) => {
        if (event.source !== iframe.contentWindow) return;
        const msg = event.data;
        if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

        if (msg.method === "ui/initialize") {
          iframe.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-11-26",
              hostInfo: { name: "v05-host", version: "0.2.0" },
              hostCapabilities: { openLinks: {}, serverTools: {} },
              hostContext: { theme: "light", platform: "desktop" },
            },
          }, "*");
          return;
        }
        if (msg.method === "ui/notifications/initialized") {
          bridge.initializedCount += 1;
          if (bridge.pendingInitialResult) {
            iframe.contentWindow.postMessage({
              jsonrpc: "2.0",
              method: "ui/notifications/tool-result",
              params: bridge.pendingInitialResult,
            }, "*");
            bridge.pendingInitialResult = null;
          }
          return;
        }
        if (msg.method === "tools/call") {
          try {
            const res = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
            iframe.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: res }, "*");
          } catch (err) {
            iframe.contentWindow.postMessage({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: String(err) },
            }, "*");
          }
          return;
        }
        if (msg.id !== undefined) {
          iframe.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
        }
      });
    })();
  </script>
</body>
</html>`;
}

function seedJobWithArtifactAndBinding(dataDir: string): {
  jobId: string;
  artifactId: string;
  originalPath: string;
  bytes: Buffer;
} {
  const db = new HubDatabase(dataDir);
  const jobId = "job_v05_ui_01";
  const artifactId = "art_v05_ui_01";
  const planId = "plan_v05_ui_01";
  const now = "2026-12-29T08:45:00.000Z";
  const relPath = "AIHub/outputs/job_v05_ui_01/shot.png";
  const bytes = Buffer.from("V05-UI-ARTIFACT-BYTES", "utf8");
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  const originalPath = path.join(dataDir, "artifacts", GLOBAL_TOOLBOX_PROJECT_ID, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(originalPath), { recursive: true });
  fs.writeFileSync(originalPath, bytes);

  db.ensureGlobalToolboxProject();
  db.runInTransaction((conn) => {
    conn
      .prepare(
        `INSERT INTO task_plans (plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, plan_input_json, created_at)
         VALUES (?, ?, 0, 'V05 UI 产物复制测试', 'AIHub/outputs', 1, '{}', '{}', ?)`,
      )
      .run(planId, GLOBAL_TOOLBOX_PROJECT_ID, now);
    conn
      .prepare(
        `INSERT INTO jobs (
          job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
          submitted_policy_version, effective_policy_version, goal, output_dir, status,
          total_steps, completed_steps, blocked_steps, failed_steps, execution_mode,
          external_real_calls, paid_api_fallbacks, auto_topups, unauthorized_pool_charges,
          created_at, updated_at
        ) VALUES (?, ?, ?, 'req_v05_ui_1', 'fp_ui_1', '测试账号', 0, 0, 'V05 UI 产物复制测试', 'AIHub/outputs', 'completed', 1, 1, 0, 0, 'simulated', 0, 0, 0, 0, ?, ?)`,
      )
      .run(jobId, GLOBAL_TOOLBOX_PROJECT_ID, planId, now, now);
    conn
      .prepare(
        `INSERT INTO job_steps (
          job_id, step_id, step_order, title, platform, action,
          depends_on_json, step_spec_json, planned_costs_json, latest_quoted_costs_json,
          actual_costs_json, status, attempt_count, finished_at, updated_at
        ) VALUES (?, 'step_1', 0, '模拟生图步骤', 'flow', 'flow:generate_image', '[]', '{}', '[]', '[]', '[]', 'completed', 1, ?, ?)`,
      )
      .run(jobId, now, now);
    conn
      .prepare(
        `INSERT INTO job_artifacts (
          artifact_id, job_id, step_id, project_id, platform, kind, title, relative_path,
          mime_type, size_bytes, sha256, verification_status, verification_note,
          is_simulated, created_at
        ) VALUES (?, ?, 'step_1', ?, 'flow', 'image', '角色定妆照', ?, 'image/png', ?, ?, 'simulated_verified', '模拟验证通过', 1, ?)`,
      )
      .run(artifactId, jobId, GLOBAL_TOOLBOX_PROJECT_ID, relPath, bytes.byteLength, sha, now);
  });
  db.close();
  return { jobId, artifactId, originalPath, bytes };
}

describe("V05 (#25) Headless Chromium storage config & artifact copy UI", () => {
  it("configures global default dir in Settings->项目, copies artifact with collision auto-rename from Task Center without altering default dir", async () => {
    const browserExecutable = findSystemBrowser();
    const dataDir = createTempDir("ai-hub-v05-ui-data-");
    const customDefDir = createTempDir("ai-hub-v05-ui-def-");
    const copyTargetDir = createTempDir("ai-hub-v05-ui-copy-");
    const emptyPath = createTempDir("ai-hub-v05-ui-path-");

    fs.writeFileSync(path.join(copyTargetDir, "shot.png"), "KEEP-OLD-SHOT", "utf8");
    const seeded = seedJobWithArtifactAndBinding(dataDir);

    const env: Record<string, string> = {};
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
      env[key] = value;
    }
    env.PATH = path.dirname(process.execPath);
    env.HOME = emptyPath;
    env.USERPROFILE = emptyPath;
    env.LOCALAPPDATA = emptyPath;
    env.APPDATA = emptyPath;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry, "--data-dir", dataDir],
      cwd: dataDir,
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "v05-ui-host-client", version: "0.2.0" });
    await client.connect(transport);

    const panelRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
    const panelHtml = panelRes.contents[0] && "text" in panelRes.contents[0] ? panelRes.contents[0].text : "";
    assert.ok(panelHtml.length > 1000);

    const server = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(buildSimulatedHostHtml());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const browser = await chromium.launch({ executablePath: browserExecutable, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 375, height: 760 } });
      await page.exposeFunction("__mcpCallTool", async (name: string, args: Record<string, unknown>) => {
        return await client.callTool({ name, arguments: args });
      });

      const initialOpen = await client.callTool({ name: "hub_open", arguments: {} });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((payload) => {
        const win = window as unknown as { __hostBridge: { pendingInitialResult: unknown } };
        win.__hostBridge.pendingInitialResult = payload;
      }, initialOpen);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.locator("#btn-nav-settings").waitFor({ state: "visible", timeout: 10000 });

      // 1. Open Settings -> 项目 and configure global default save dir
      await frame.locator("#btn-nav-settings").click();
      await frame.locator('[data-action="settings-set-section"][data-section="project"]').click();
      await frame.locator('[data-testid="toolbox-default-dir-form"]').waitFor({ state: "visible" });
      await frame.locator('[data-testid="toolbox-default-dir-input"]').fill(customDefDir);
      await frame.locator('[data-testid="btn-save-default-dir"]').click();
      await frame.locator('[data-testid="toolbox-storage-message"]').waitFor({ state: "visible", timeout: 10000 });
      const labelAfterSave = await frame.locator('[data-testid="toolbox-default-dir-label"]').textContent();
      assert.ok(labelAfterSave?.includes("<custom-dir>/"));

      // 2. Open Task Center -> click 另存副本 with colliding filename
      await frame.locator("#btn-nav-tasks").click();
      await frame.locator(`[data-testid="job-artifact-${seeded.artifactId}"]`).waitFor({ state: "visible" });
      await frame.locator(`[data-testid="artifact-copy-target-${seeded.jobId}"]`).fill(copyTargetDir);
      await frame.locator(`[data-testid="btn-save-as-${seeded.artifactId}"]`).click();
      await frame.locator(`[data-testid="artifact-copy-feedback-${seeded.artifactId}"]`).waitFor({ state: "visible", timeout: 10000 });
      const fbText = await frame.locator(`[data-testid="artifact-copy-feedback-${seeded.artifactId}"]`).textContent();
      assert.ok(fbText?.includes("自动重命名"));
      assert.ok(fbText?.includes("原件已保留"));

      // Verify files on disk: original untouched, existing target untouched, renamed copy matches bytes
      assert.equal(fs.readFileSync(path.join(copyTargetDir, "shot.png"), "utf8"), "KEEP-OLD-SHOT");
      assert.deepEqual(fs.readFileSync(path.join(copyTargetDir, "shot (1).png")), seeded.bytes);
      assert.deepEqual(fs.readFileSync(seeded.originalPath), seeded.bytes);

      // Verify global default dir in Settings->项目 did NOT change
      await frame.locator("#btn-nav-settings").click();
      await frame.locator('[data-action="settings-set-section"][data-section="project"]').click();
      const labelLater = await frame.locator('[data-testid="toolbox-default-dir-label"]').textContent();
      assert.equal(labelLater, labelAfterSave);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await client.close();
      await transport.close();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(customDefDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(copyTargetDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      fs.rmSync(emptyPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
