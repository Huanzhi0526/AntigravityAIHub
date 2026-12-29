import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { chromium } from "playwright-core";
import { encodeValidPng } from "../../src/adapters/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function findLocalChromiumExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("未在本机找到 Chrome 或 Edge 可执行文件。");
}

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#1e1e1e}
iframe{border:0;width:100%;height:100%;display:block}
</style></head>
<body><iframe id="panel" sandbox="allow-scripts allow-same-origin" src="/panel"></iframe>
<script>
const iframe = document.getElementById("panel");
async function rpc(method, params) {
  const res = await fetch("/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params })
  });
  return res.json();
}
window.addEventListener("message", async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
  if (msg.id === undefined || !msg.method) return;
  if (msg.method === "ui/initialize") {
    iframe.contentWindow.postMessage({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2026-01-26",
        hostInfo: { name: "v14-test-host", version: "0.1.0" },
        hostCapabilities: { serverTools: {}, openLinks: {} },
        hostContext: { theme: "dark", styles: { variables: {} } }
      }
    }, "*");
    return;
  }
  if (msg.method === "tools/call") {
    const out = await rpc("tools/call", msg.params);
    iframe.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: out }, "*");
    return;
  }
  iframe.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
});
</script></body></html>`;
}

describe("V14 (#34) headless Chromium panel UI: Flow edit mode image edit & lineage", () => {
  it("shows live channel status, prepares web handoff, imports safe SVG, compares lineage, and continues editing from derived version", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v14-ui-"));
    const dataDir = path.join(tmpDir, "hub-data");
    const inputsDir = path.join(tmpDir, "authorized-inputs");
    const outputsDir = path.join(tmpDir, "AIHub", "outputs");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(outputsDir, { recursive: true });

    const originalBytes = encodeValidPng(100, 80, 61);
    const originalRel = "AIHub/outputs/ui-orig-1.png";
    const originalAbs = path.join(tmpDir, originalRel);
    fs.writeFileSync(originalAbs, originalBytes);
    const originalSha = crypto.createHash("sha256").update(originalBytes).digest("hex");

    const safeSvgPath = path.join(inputsDir, "ui-edit.svg");
    fs.writeFileSync(
      safeSvgPath,
      `<svg xmlns="http://www.w3.org/2000/svg" width="140" height="100" viewBox="0 0 140 100"><rect width="140" height="100" fill="#4a5568"/></svg>`,
      "utf-8",
    );

    const seedDb = new HubDatabase(dataDir);
    const proj = seedDb.upsertWorkspaceProject({ workspacePath: tmpDir, projectAlias: "v14-ui" });
    const nowIso = "2026-12-29T08:08:00.000Z";
    const conn = seedDb.getConnection();
    const realInputs = fs.realpathSync(inputsDir);
    conn
      .prepare(
        `INSERT INTO project_policies (project_id, policy_version, account_alias, time_zone, cycle_type, output_dir_scope, allowed_platforms_json, allowed_actions_json, colab_config_json, flow_config_json, aistudio_config_json, updated_at)
         VALUES (?, 1, 'acct-v14-ui', 'Asia/Shanghai', 'daily', 'AIHub/outputs', '["flow"]', '["flow:generate_image"]', '{}', '{}', '{}', ?)`,
      )
      .run(proj.projectId, nowIso);
    conn
      .prepare(
        `INSERT INTO project_allowed_dirs (dir_id, project_id, label, real_path, path_fingerprint, created_at)
         VALUES ('dir_v14_ui', ?, 'UI授权目录', ?, 'fp_v14_ui', ?)`,
      )
      .run(proj.projectId, realInputs, nowIso);
    conn
      .prepare(
        `INSERT INTO task_plans (plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, created_at)
         VALUES ('plan_v14_ui', ?, 1, 'Flow UI 原图', 'AIHub/outputs', 1, '{}', ?)`,
      )
      .run(proj.projectId, nowIso);
    conn
      .prepare(
        `INSERT INTO jobs (job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias, submitted_policy_version, effective_policy_version, goal, output_dir, status, execution_mode, total_steps, created_at, updated_at)
         VALUES ('job_v14_ui', ?, 'plan_v14_ui', 'rk_v14_ui', 'fp_v14_ui', 'acct-v14-ui', 1, 1, 'Flow UI 原图', 'AIHub/outputs', 'completed', 'real', 1, ?, ?)`,
      )
      .run(proj.projectId, nowIso, nowIso);
    conn
      .prepare(
        `INSERT INTO job_steps (job_id, step_id, step_order, title, platform, action, depends_on_json, step_spec_json, status, updated_at)
         VALUES ('job_v14_ui', 'flow_img_1', 1, '生图', 'flow', 'flow:generate_image', '[]', '{}', 'completed', ?)`,
      )
      .run(nowIso);
    conn
      .prepare(
        `INSERT INTO job_artifacts (artifact_id, job_id, step_id, project_id, platform, kind, title, relative_path, mime_type, size_bytes, sha256, verification_status, verification_note, is_simulated, created_at)
         VALUES ('art_v14_ui_1', 'job_v14_ui', 'flow_img_1', ?, 'flow', 'image', '原图', ?, 'image/png', ?, ?, 'verified', 'ok', 0, ?)`,
      )
      .run(proj.projectId, originalRel, originalBytes.byteLength, originalSha, nowIso);
    conn
      .prepare(
        `CREATE TABLE IF NOT EXISTS flow_image_items (
          item_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, step_id TEXT NOT NULL, project_id TEXT NOT NULL,
          item_index INTEGER NOT NULL, total_items INTEGER NOT NULL, model_id TEXT NOT NULL, aspect_ratio TEXT NOT NULL,
          expected_width INTEGER NULL, expected_height INTEGER NULL, reference_image_labels_json TEXT NOT NULL DEFAULT '[]',
          credit_pool TEXT NULL, credit_cap_passed INTEGER NULL, quoted_credits INTEGER NULL, actual_credits INTEGER NULL,
          image_count_charged INTEGER NOT NULL DEFAULT 0, charge_basis TEXT NOT NULL DEFAULT 'not_charged',
          charge_evidence TEXT NOT NULL DEFAULT 'ok', remote_id TEXT NULL, remote_artifact_ref TEXT NULL,
          relative_path TEXT NULL, mime_type TEXT NULL, size_bytes INTEGER NULL, sha256 TEXT NULL,
          width INTEGER NULL, height INTEGER NULL, decodable INTEGER NULL, dimensions_ok INTEGER NULL, digest_ok INTEGER NULL,
          duplicate_detected INTEGER NOT NULL DEFAULT 0, duplicate_of_step_id TEXT NULL, inspection_summary TEXT NULL,
          status TEXT NOT NULL DEFAULT 'completed', blocked_code TEXT NULL, blocked_reason TEXT NULL,
          redownload_count INTEGER NOT NULL DEFAULT 0, resubmit_count INTEGER NOT NULL DEFAULT 0,
          batch_rerun_blocked_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          UNIQUE (job_id, step_id)
        )`,
      )
      .run();
    conn
      .prepare(
        `INSERT INTO flow_image_items (
          item_id, job_id, step_id, project_id, item_index, total_items, model_id, aspect_ratio,
          relative_path, mime_type, size_bytes, sha256, width, height, decodable, dimensions_ok, digest_ok,
          status, created_at, updated_at
        ) VALUES ('art_v14_ui_1', 'job_v14_stdio_none', 'flow_img_1', ?, 1, 1, 'nano-banana', '4:3',
          ?, 'image/png', ?, ?, 100, 80, 1, 1, 1, 'completed', ?, ?)`,
      )
      .run(proj.projectId, originalRel, originalBytes.byteLength, originalSha, nowIso, nowIso);
    // Ensure job_id matches actual job for clean lineage
    conn
      .prepare("UPDATE flow_image_items SET job_id = 'job_v14_ui' WHERE item_id = 'art_v14_ui_1'")
      .run();
    seedDb.close();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: {
        ...process.env,
        AI_HUB_DATA_DIR: dataDir,
        AI_HUB_FLOW_DISABLE_PATH_LOOKUP: "true",
        AI_HUB_COLAB_DISABLE_PATH_LOOKUP: "true",
      },
    });
    const client = new Client({ name: "v14-ui-host", version: "0.1.0" });
    let httpServer: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await client.connect(transport);
      await client.callTool({
        name: "hub_open",
        arguments: { projectId: proj.projectId, tab: "flow" },
      });

      const resRead = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelContent = resRead.contents.find((c) => c.mimeType === RESOURCE_MIME_TYPE);
      assert.ok(panelContent && "text" in panelContent);
      const panelHtml = panelContent.text;

      httpServer = http.createServer(async (req, res) => {
        if (req.method === "GET" && req.url === "/") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(buildSimulatedHostHtml());
          return;
        }
        if (req.method === "GET" && req.url === "/panel") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.method === "POST" && req.url === "/rpc") {
          const chunks: Buffer[] = [];
          for await (const ch of req) chunks.push(ch as Buffer);
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
            method: string;
            params: { name: string; arguments?: Record<string, unknown> };
          };
          const out = await client.callTool({
            name: payload.params.name,
            arguments: payload.params.arguments ?? {},
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", resolve));
      const { port } = httpServer.address() as AddressInfo;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
      });
      const page = await browser.newPage({ viewport: { width: 420, height: 860 } });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });

      const frame = page.frameLocator("#panel");
      await frame.locator("#tab-flow").waitFor({ state: "visible", timeout: 10000 });
      await frame.locator("#tab-flow").click();
      await frame.locator('[data-action="flow-set-mode"][data-flow-mode="edit"]').click();

      const editSection = frame.locator('[data-testid="flow-image-edit-section"]');
      await editSection.waitFor({ state: "visible", timeout: 5000 });

      // Source metadata shows original SHA-256 prefix & dimensions
      const metaText = await frame.locator('[data-testid="flow-edit-source-meta"]').innerText();
      assert.match(metaText, /100×80/);
      assert.match(metaText, new RegExp(originalSha.slice(0, 12)));

      // Select inpaint_local -> live capability inspect shows 网页接手
      await frame.locator('[data-testid="flow-edit-operation"]').selectOption("inpaint_local");
      await frame.locator('[data-testid="btn-flow-edit-inspect"]').click();
      await frame.locator('[data-testid="flow-edit-feedback"]').waitFor({ state: "visible", timeout: 5000 });
      const badgeInpaint = await frame.locator('[data-testid="flow-edit-channel-badge"]').innerText();
      assert.equal(badgeInpaint.trim(), "网页接手");

      // Select svg_edit -> fill instruction -> execute/prepare -> creates v2 waiting_web_handoff
      await frame.locator('[data-testid="flow-edit-operation"]').selectOption("svg_edit");
      await frame.locator('[data-testid="flow-edit-instruction"]').fill("导出为安全矢量图标");
      await frame.locator('[data-testid="btn-flow-edit-execute"]').click();

      const lineageList = frame.locator('[data-testid="flow-image-lineage-list"]');
      await lineageList.locator("li").nth(1).waitFor({ state: "visible", timeout: 5000 });
      const lineageBeforeImport = await lineageList.innerText();
      assert.match(lineageBeforeImport, /v1 · 原图/);
      assert.match(lineageBeforeImport, /v2 · SVG 编辑/);
      assert.match(lineageBeforeImport, /待网页导入/);

      // Open import details, fill authorized SVG path, click import
      await editSection.locator("details summary").click();
      await frame.locator('[data-testid="flow-edit-import-path"]').fill(safeSvgPath);
      await frame.locator('[data-testid="btn-flow-edit-import"]').click();

      // Wait until v2 status becomes 已完成 with origin 网页导入 and Continue Editing button appears
      const continueBtn = lineageList.locator('[data-action="flow-edit-continue"]').nth(1);
      await continueBtn.waitFor({ state: "visible", timeout: 5000 });
      const lineageAfterImport = await lineageList.innerText();
      assert.match(lineageAfterImport, /网页导入/);
      assert.match(lineageAfterImport, /140×100/);

      // Click "基于此版本继续编辑" on v2
      await continueBtn.click();
      const feedbackAfterContinue = await frame.locator('[data-testid="flow-edit-feedback"]').innerText();
      assert.match(feedbackAfterContinue, /继续编辑/);

      // Original file on disk remains 100% untouched
      assert.equal(
        crypto.createHash("sha256").update(fs.readFileSync(originalAbs)).digest("hex"),
        originalSha,
      );
    } finally {
      if (browser) await browser.close();
      if (httpServer) await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
