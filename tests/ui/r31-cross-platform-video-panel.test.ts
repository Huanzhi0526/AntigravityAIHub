// R31 (#79): Playwright headless browser UI test for Overview cross-platform video assembly card.
// Verifies:
// 1. 4-stage progress & resume action rendered cleanly in Overview tab
// 2. Zero literal `NOT_RUN` in visible DOM text or HTML attributes of the daily overview view
// 3. Zero horizontal overflow at 375px narrow sidebar viewport
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createInitialViewState } from "../../src/panel/state.js";
import { renderOverviewView } from "../../src/panel/views/overview.js";
import { HubService } from "../../src/server/snapshot.js";
import { HubDatabase } from "../../src/storage/index.js";
import type { HostDiagnostics } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const cssPath = path.join(repoRoot, "src", "panel", "styles.css");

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

function makePngBytes(): Buffer {
  const crc32 = (buf: Buffer): number => {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      crc ^= buf[i]!;
      for (let j = 0; j < 8; j += 1) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(32, 0);
  ihdr.writeUInt32BE(32, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.alloc((1 + 32 * 3) * 32))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("R31 (#79) Overview cross-platform video card UI", () => {
  it("renders 4 stages, resume CTA, zero literal NOT_RUN, and zero 375px horizontal overflow", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r31-ui-"));
    const imgPath = path.join(tmpRoot, "ui_scene.png");
    fs.writeFileSync(imgPath, makePngBytes());

    const db = new HubDatabase(":memory:");
    const proj = db.upsertWorkspaceProject({
      workspacePath: tmpRoot,
      projectAlias: "R31UI测试项目",
    });
    const service = new HubService({ db });
    const host: HostDiagnostics = {
      clientName: "playwright-r31-test",
      clientVersion: "0.3.0",
      protocolVersion: "2025-03-26",
      supportsMcpUi: true,
      supportsAntigravityAuxPane: true,
      uiRenderMode: "aux_pane_capable",
      uiRenderNote: "受控隔离 UI 验证",
    };

    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
    try {
      const started = await service.handleCrossPlatformVideoR31(
        {
          action: "start",
          projectId: proj.projectId,
          accountAlias: "acct_ui_demo",
          title: "短片成片测试",
          executionTier: "isolated_controlled",
          selectedImages: [
            {
              filePath: imgPath,
              accountAlias: "acct_ui_demo",
              projectId: proj.projectId,
            },
          ],
          colabOwnership: "hub_owned",
          disposition: "release_after_run",
        },
        host,
        "panel",
      );
      const pid = started.result.pipeline!.pipelineId;
      const paused = await service.handleCrossPlatformVideoR31(
        {
          action: "run_all",
          projectId: proj.projectId,
          pipelineId: pid,
          simulateFault: "disconnected_stage4",
        },
        host,
        "panel",
      );

      const state = createInitialViewState();
      state.canCallServerTools = true;
      state.snapshot = paused.snapshot;
      assert.match(renderOverviewView(state, started.snapshot), /从断点继续/);
      const summary = paused.snapshot.crossPlatformVideoR31!;
      const other = { ...summary.pipelines[0]!, pipelineId: "r31_other", title: "另一条任务" };
      state.crossPlatformManifest = { pipelineId: pid, json: '{"title":"<demo>"}' };
      const multiple = renderOverviewView(state, { ...paused.snapshot,
        crossPlatformVideoR31: { ...summary, pipelines: [other, ...summary.pipelines] } });
      assert.equal(multiple.match(/data-testid="cross-platform-video-card"/g)?.length, 2);
      assert.equal(multiple.match(/&lt;demo&gt;/g)?.length, 1);
      assert.ok(!multiple.includes(tmpRoot));
      const htmlFragment = renderOverviewView(state, paused.snapshot);

      // Strict hygiene: zero literal NOT_RUN anywhere in HTML (text or attributes)
      assert.equal(/NOT_RUN/.test(htmlFragment), false, "总览日常页严禁出现字面量 NOT_RUN");
      assert.ok(htmlFragment.includes("跨平台成片"));
      assert.ok(htmlFragment.includes("从断点继续"));

      const css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
      const fullDoc = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><main class="hub-shell">${htmlFragment}</main></body></html>`;

      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
      });
      const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
      await page.setContent(fullDoc, { waitUntil: "domcontentloaded" });

      const check = await page.evaluate(() => {
        const doc = document.documentElement;
        const section = document.querySelector("[data-testid='cross-platform-video-section']");
        const resumeBtn = document.querySelector("[data-testid='btn-cross-platform-resume']");
        const card = document.querySelector("[data-testid='cross-platform-video-card']");
        return {
          scrollWidth: doc.scrollWidth,
          clientWidth: doc.clientWidth,
          hasSection: Boolean(section),
          hasCard: Boolean(card),
          hasResumeBtn: Boolean(resumeBtn),
          stageCount: document.querySelectorAll(".r31-stage-item").length,
          bodyText: document.body.innerText,
        };
      });

      assert.equal(check.hasSection, true);
      assert.equal(check.hasCard, true);
      assert.equal(check.hasResumeBtn, true);
      assert.equal(check.stageCount, 4);
      assert.equal(/NOT_RUN/.test(check.bodyText), false);
      assert.ok(
        check.scrollWidth <= check.clientWidth + 1,
        `375px 窄栏出现横向溢出：scrollWidth=${check.scrollWidth} > clientWidth=${check.clientWidth}`,
      );
    } finally {
      if (browser) await browser.close().catch(() => undefined);
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
