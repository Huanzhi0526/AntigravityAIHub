import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { chromium } from "playwright-core";
import type { HubSnapshot } from "../../src/shared/index.js";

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
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("未找到本机 Chrome / Edge 可执行文件。");
}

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

function buildSimulatedHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Stage 02 Simulated Host</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = {
      pendingInitialResult: null,
      toolCallLog: [],
      pushToolResult(result) {
        const frame = document.getElementById("mcp-app-frame");
        if (!frame || !frame.contentWindow) return;
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: result
        }, "*");
      }
    };
    window.addEventListener("message", async (event) => {
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;
      if (msg.method === "ui/initialize") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2026-01-26",
            hostInfo: { name: "AntigravitySim", version: "2.43.1" },
            hostCapabilities: { serverTools: {}, openLinks: {}, message: {} },
            hostContext: { theme: "light", safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } }
          }
        }, "*");
        return;
      }
      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          const initial = window.__hostBridge.pendingInitialResult;
          window.__hostBridge.pendingInitialResult = null;
          window.__hostBridge.pushToolResult(initial);
        }
        return;
      }
      if (msg.method === "ui/message") {
        window.__lastCheck = msg.params;
        frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
        return;
      }
      if (msg.method === "tools/call" && msg.id !== undefined) {
        window.__hostBridge.toolCallLog.push({
          name: msg.params?.name,
          arguments: msg.params?.arguments || {}
        });
        try {
          const resp = await fetch("/api/call-tool", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: msg.params?.name, arguments: msg.params?.arguments || {} })
          });
          const payload = await resp.json();
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: payload }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: String(err) }
          }, "*");
        }
      }
    });
  </script>
</body>
</html>`;
}

function unwrapSnapshot(res: { structuredContent?: unknown }): HubSnapshot {
  const sc = res.structuredContent as Record<string, unknown> | undefined;
  if (sc && typeof sc === "object" && "snapshot" in sc && sc.snapshot) {
    return sc.snapshot as HubSnapshot;
  }
  return sc as unknown as HubSnapshot;
}

describe("0.4 Stage 02 (#82) 右栏交互验证：零消费直达、125%/150%缩放防裁切、迟到跨范围丢弃、受控素材选择器与重开恢复", () => {
  it("验证总览零消费直达、缩放布局不溢出、跨项目迟到响应零串写、素材选取/预览/移除及关闭重开恢复", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s02-ui-data-"));
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s02-ui-home-"));
    const wsAlpha = path.join(homeDir, "proj-alpha");
    const wsBeta = path.join(homeDir, "proj-beta");
    const wsGamma = path.join(homeDir, "proj-gamma");
    const pickerSamplePng = path.join(homeDir, "sample-ref.png");
    const pickerSecretEnv = path.join(homeDir, ".env");
    fs.mkdirSync(wsAlpha, { recursive: true });
    fs.mkdirSync(wsBeta, { recursive: true });
    fs.mkdirSync(wsGamma, { recursive: true });
    // Minimal valid 1x1 PNG
    fs.writeFileSync(
      pickerSamplePng,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    fs.writeFileSync(pickerSecretEnv, "API_KEY=do_not_stage\n", "utf-8");

    const client = new Client({ name: "stage02-ui-host", version: "0.4.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: homeDir,
      env: buildIsolatedOfflineEnv(homeDir),
      stderr: "pipe",
    });

    let artificialDelayNextGlobalDraftMs = 0;
    let delaySelectProjectId: string | null = null;
    let delaySelectProjectMs = 0;
    let httpServer: http.Server | null = null;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;

    try {
      await client.connect(transport);
      const panelRes = await client.readResource({ uri: "ui://ai-hub/panel.html" });
      const panelHtml = (panelRes.contents[0] as { text: string }).text;

      // Pre-create Project Alpha (with a draft) and Project Beta so we can test rapid switching & late response discard
      const alphaReg = await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "Alpha工作区", workspacePath: wsAlpha, sessionId: "reg-alpha" },
      });
      assert.equal(alphaReg.isError, false);
      const projAlphaId = unwrapSnapshot(alphaReg).activeProject!.projectId;

      await client.callTool({
        name: "hub_app_select_project",
        arguments: { projectId: projAlphaId },
      });
      const alphaDraftSaved = await client.callTool({
        name: "hub_app_global_draft",
        arguments: {
          action: "save_global_draft",
          title: "Alpha迟到草稿标题",
          promptText: "Alpha迟到草稿正文不得串入Beta",
          sharedWithAgent: false,
        },
      });
      assert.equal(alphaDraftSaved.isError, false);
      const alphaDraftId = (
        alphaDraftSaved.structuredContent as { globalDraft: { draftId: string } }
      ).globalDraft.draftId;

      const betaReg = await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "Beta工作区", workspacePath: wsBeta, sessionId: "reg-beta" },
      });
      assert.equal(betaReg.isError, false);
      const projBetaId = unwrapSnapshot(betaReg).activeProject!.projectId;

      const gammaReg = await client.callTool({
        name: "hub_open",
        arguments: { projectAlias: "Gamma工作区", workspacePath: wsGamma, sessionId: "reg-gamma" },
      });
      assert.equal(gammaReg.isError, false);
      const projGammaId = unwrapSnapshot(gammaReg).activeProject!.projectId;

      // Switch primary session back to Alpha before opening panel
      const initialOpen = await client.callTool({
        name: "hub_app_select_project",
        arguments: { projectId: projAlphaId },
      });

      const hostHtml = buildSimulatedHostHtml();
      httpServer = http.createServer(async (req, res) => {
        if (req.method === "GET" && req.url === "/") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(hostHtml);
          return;
        }
        if (req.method === "GET" && req.url === "/panel.html") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(panelHtml);
          return;
        }
        if (req.method === "POST" && req.url === "/api/call-tool") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
            name: string;
            arguments: Record<string, unknown>;
          };
          const delayMs =
            body.name === "hub_app_global_draft" && artificialDelayNextGlobalDraftMs > 0
              ? artificialDelayNextGlobalDraftMs
              : body.name === "hub_app_select_project" &&
                  delaySelectProjectId &&
                  body.arguments?.projectId === delaySelectProjectId
                ? delaySelectProjectMs
                : 0;
          if (body.name === "hub_app_global_draft" && delayMs > 0) {
            artificialDelayNextGlobalDraftMs = 0;
          }
          if (
            body.name === "hub_app_select_project" &&
            delaySelectProjectId &&
            body.arguments?.projectId === delaySelectProjectId
          ) {
            delaySelectProjectId = null;
          }
          const toolResult = await client.callTool({
            name: body.name,
            arguments: body.arguments,
          });
          if (delayMs > 0) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(toolResult));
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", () => resolve()));
      const port = (httpServer.address() as AddressInfo).port;
      browser = await chromium.launch({
        executablePath: findLocalChromiumExecutable(),
        headless: true,
      });

      const context = await browser.newContext({ viewport: { width: 375, height: 600 } });
      context.setDefaultTimeout(8000);
      const page = await context.newPage();
      await page.addInitScript((initPayload) => {
        window.addEventListener("DOMContentLoaded", () => {
          const w = window as unknown as { __hostBridge?: { pendingInitialResult: unknown } };
          if (w.__hostBridge) {
            w.__hostBridge.pendingInitialResult = initPayload;
          }
        });
      }, initialOpen);

      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" });
      const frame = page.frameLocator("#mcp-app-frame");
      await frame.getByTestId("active-project-name").waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await frame.getByTestId("active-project-name").innerText(), "Alpha工作区");

      // 1. Overview zero-spend quick openers & no blocked AI Studio recommendations or duplicate unconfigured aside
      await frame.getByTestId("overview-quick-openers").waitFor({ state: "visible" });
      assert.equal(
        await frame.getByTestId("overview-quick-open-aistudio").count(),
        0,
        "Blocked AI Studio capabilities must NOT occupy Overview quick recommendations",
      );
      assert.equal(
        await frame.locator(".overview-aside").count(),
        0,
        "Unconfigured duplicate platform status aside must be removed",
      );

      // Click Flow Image quick opener -> enters Flow image form with zero spend calls
      await frame.getByTestId("overview-quick-open-flow-image").click();
      await frame.locator("#flow-prompt-input").waitFor({ state: "visible" });
      const callNamesAfterQuickOpen = await page.evaluate(() => {
        const w = window as unknown as { __hostBridge: { toolCallLog: Array<{ name: string }> } };
        return w.__hostBridge.toolCallLog.map((x) => x.name);
      });
      assert.ok(
        !callNamesAfterQuickOpen.some((n) => n.includes("submit") || n.includes("execute")),
        "Overview quick opener must never auto-submit or spend",
      );

      // 2. CSS Zoom 125% and 150% at 320x600 and 375x600: .hub-shell height: 100% prevents vertical clipping & horizontal overflow
      for (const width of [320, 375]) {
        await page.setViewportSize({ width, height: 600 });
        for (const zoom of ["1.25", "1.5"]) {
          const metrics = await frame.locator(".hub-shell").evaluate((shell, z) => {
            document.documentElement.style.zoom = z;
            const rect = shell.getBoundingClientRect();
            const docEl = document.documentElement;
            const footer = document.querySelector(".hub-footer")?.getBoundingClientRect();
            return {
              shellBottom: rect.bottom,
              footerBottom: footer?.bottom ?? 0,
              scrollWidth: docEl.scrollWidth,
              clientWidth: docEl.clientWidth,
            };
          }, zoom);
          assert.ok(
            metrics.footerBottom <= 602,
            `Footer clipped under zoom ${zoom} at ${width}x600: bottom=${metrics.footerBottom}`,
          );
          assert.ok(
            metrics.scrollWidth <= metrics.clientWidth + 1,
            `Horizontal overflow under zoom ${zoom} at ${width}x600: ${metrics.scrollWidth} > ${metrics.clientWidth}`,
          );
        }
      }
      await page.setViewportSize({ width: 375, height: 600 });
      await frame.locator(".hub-shell").evaluate(() => {
        document.documentElement.style.zoom = "1";
      });

      // 3. Source Picker modal: ARIA dialog + inert background + Tab trap + file import + preview + remove + sensitive block
      const openPickerBtn = frame.getByTestId("btn-open-source-picker-flow_image_refs");
      await openPickerBtn.click();
      const dialog = frame.getByTestId("source-picker-dialog");
      await dialog.waitFor({ state: "visible" });
      assert.equal(await dialog.getAttribute("role"), "dialog");
      assert.equal(await dialog.getAttribute("aria-modal"), "true");
      assert.notEqual(
        await frame.locator("main.view").getAttribute("inert"),
        null,
        "Background main view must be marked inert while Source Picker modal is open",
      );

      // Uploading sensitive `.env` file must be blocked with inline alert and 0 chips added
      await frame.getByTestId("source-picker-file-input").setInputFiles(pickerSecretEnv);
      await frame.getByTestId("source-picker-error").waitFor({ state: "visible" });
      const errText = await frame.getByTestId("source-picker-error").innerText();
      assert.ok(errText.includes("敏感文件"));
      assert.equal(await frame.locator("[data-testid^='source-chip-flow_image_refs-']").count(), 0);

      // Uploading valid `sample-ref.png` stages file, adds chip, and syncs `#flow-image-refs-input`
      await frame.getByTestId("source-picker-file-input").setInputFiles(pickerSamplePng);
      await frame.getByTestId("source-picker-candidate-list").waitFor({ state: "visible" });

      // M6.5: Verify keyboard Tab / Shift+Tab focus trap wraps strictly inside `#source-picker-dialog`!
      const closeBtn = frame.getByTestId("btn-close-source-picker");
      await closeBtn.focus();
      await page.keyboard.press("Shift+Tab");
      const wrappedToInside = await frame.locator("#source-picker-dialog").evaluate((dlg) => {
        return dlg.contains(document.activeElement);
      });
      assert.equal(wrappedToInside, true, "Shift+Tab on first focusable must stay trapped inside modal");
      for (let i = 0; i < 14; i += 1) {
        await page.keyboard.press("Tab");
      }
      const stillTrappedAfterTabs = await frame.locator("#source-picker-dialog").evaluate((dlg) => {
        return dlg.contains(document.activeElement);
      });
      assert.equal(stillTrappedAfterTabs, true, "Repeated Tab presses must never escape modal dialog");

      // Escape key closes modal, removes `inert` from header/nav/main/footer, and returns focus cleanly
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      assert.equal(
        await frame.locator("main.view").getAttribute("inert"),
        null,
        "Background main.view inert attribute must be removed after modal closes",
      );
      assert.equal(await frame.locator("header.hub-header").getAttribute("inert"), null);

      // M4 + M6.5: Test inline `drop` of sensitive `.env` while modal is CLOSED -> visible inline error alert!
      await frame.getByTestId("source-picker-box-flow_image_refs").evaluate((box) => {
        const dt = new DataTransfer();
        dt.items.add(new File(["SECRET=1"], ".env", { type: "text/plain" }));
        box.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
        box.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      });
      await frame
        .getByTestId("source-picker-inline-error-flow_image_refs")
        .waitFor({ state: "visible" });
      assert.ok(
        (await frame.getByTestId("source-picker-inline-error-flow_image_refs").innerText()).includes(
          "敏感文件",
        ),
      );

      // M6.5: Test inline clipboard `paste` of a valid PNG onto `.source-picker-box`!
      const pngBase64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      await frame.getByTestId("source-picker-box-flow_image_refs").evaluate((box, b64) => {
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
        const dt = new DataTransfer();
        dt.items.add(new File([arr], "pasted-clip.png", { type: "image/png" }));
        const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
        box.dispatchEvent(ev);
      }, pngBase64);
      await page.waitForTimeout(250);
      assert.ok(
        (await frame.getByTestId("source-chip-list-flow_image_refs").innerText()).includes(
          "pasted-clip.png",
        ),
        "Inline paste event must stage and attach pasted-clip.png chip",
      );

      const chipList = frame.getByTestId("source-chip-list-flow_image_refs");
      await chipList.waitFor({ state: "visible" });
      assert.ok((await chipList.innerText()).includes("sample-ref.png"));

      const syncedRefsVal = await frame.locator("#flow-image-refs-input").inputValue();
      assert.ok(syncedRefsVal.includes("sample-ref.png"), "Selected chip must sync to backing refs field");

      // Toggle inline preview on chip, then remove chip
      const previewBtn = frame.locator("[data-testid^='source-chip-preview-flow_image_refs-']").first();
      await previewBtn.click();
      await frame
        .locator("[data-testid^='source-chip-preview-panel-flow_image_refs-']")
        .first()
        .waitFor({ state: "visible" });

      // Re-add one chip and test late cross-project response discard + Source Picker scope reset!
      await frame.locator("#tab-overview").click();
      await frame.getByTestId(`global-draft-item-${alphaDraftId}`).waitFor({ state: "visible" });

      // Delay the Alpha `get_global_draft` response by 450ms while switching immediately to Project Beta!
      artificialDelayNextGlobalDraftMs = 450;
      await frame.getByTestId(`global-draft-item-${alphaDraftId}`).click();

      // Immediately switch active project to Beta via Settings -> Project while Alpha's get_global_draft is in flight!
      await frame.getByTestId("footer-context-btn").click();
      const switchBetaBtn = frame
        .locator(`[data-action="select-project"][data-project-id="${projBetaId}"]`)
        .first();
      await switchBetaBtn.waitFor({ state: "visible" });
      await switchBetaBtn.click();

      await assert.doesNotReject(async () => {
        await frame.getByTestId("active-project-name").waitFor({ state: "visible" });
      });
      // Wait 650ms for Alpha's delayed response to arrive AFTER Beta is active
      await page.waitForTimeout(650);

      assert.equal(
        await frame.getByTestId("active-project-name").innerText(),
        "Beta工作区",
        "Late response from Alpha must NEVER revert active project from Beta",
      );

      // Return to Overview in Beta -> Alpha's late `get_global_draft` must NOT have opened Alpha's draft in Beta!
      await frame.locator("#tab-overview").click();
      assert.equal(
        await frame.locator("#global-draft-form").count(),
        0,
        "Late get_global_draft response from Alpha must be discarded and NOT open draft form in Beta",
      );

      // Check Flow tab in Beta -> Alpha's Source Picker chip must have been cleared on project switch!
      await frame.locator("#tab-flow").click();
      assert.equal(
        await frame.getByTestId("source-chip-list-flow_image_refs").count(),
        0,
        "Source Picker chips from Alpha must be cleared on switch to Beta",
      );
      assert.equal(await frame.locator("#flow-image-refs-input").inputValue(), "");

      // H4 + M6.5: Consecutive rapid project switches `Alpha/Beta -> Gamma` where first switch is slow (450ms) and second switch is fast!
      await frame.getByTestId("footer-context-btn").click();
      delaySelectProjectId = projAlphaId;
      delaySelectProjectMs = 450;
      const switchAlphaSlowBtn = frame
        .locator(`[data-action="select-project"][data-project-id="${projAlphaId}"]`)
        .first();
      const switchGammaFastBtn = frame
        .locator(`[data-action="select-project"][data-project-id="${projGammaId}"]`)
        .first();
      await switchAlphaSlowBtn.waitFor({ state: "visible" });
      // Click Alpha (delayed 450ms), then immediately click Gamma (0ms) via DOM click while Alpha switch is in flight!
      await switchAlphaSlowBtn.evaluate((el) => (el as HTMLButtonElement).click());
      await switchGammaFastBtn.evaluate((el) => (el as HTMLButtonElement).click());
      await page.waitForTimeout(650);
      assert.equal(
        await frame.getByTestId("active-project-name").innerText(),
        "Gamma工作区",
        "Superseded slow select_project(Alpha) must NOT overwrite fast select_project(Gamma)",
      );

      // Switch back to Beta to verify Flow editor prompt + Source Picker chip persistence + Agent reconciling task in Overview & Task Center!
      await frame
        .locator(`[data-action="select-project"][data-project-id="${projBetaId}"]`)
        .first()
        .click();
      await page.waitForTimeout(150);
      assert.equal(await frame.getByTestId("active-project-name").innerText(), "Beta工作区");

      // Also test chip removal + Flow composer prompt & chip persistence across close & reopen in Beta!
      await frame.locator("#tab-flow").click();
      await frame.getByTestId("btn-open-source-picker-flow_image_refs").click();
      await frame.getByTestId("source-picker-file-input").setInputFiles(pickerSamplePng);
      await frame.getByTestId("source-picker-candidate-list").waitFor({ state: "visible" });
      await frame.getByTestId("btn-close-source-picker").click();
      await frame.getByTestId("source-chip-list-flow_image_refs").waitFor({ state: "visible" });
      await frame.locator("[data-testid^='source-chip-remove-flow_image_refs-']").first().click();
      assert.equal(await frame.getByTestId("source-chip-list-flow_image_refs").count(), 0);
      assert.equal(await frame.locator("#flow-image-refs-input").inputValue(), "");

      // Now type a Flow prompt AND stage a reference image chip in Beta, wait 300ms for autosave, AND create an Agent reconciling task!
      await frame.locator("#flow-prompt-input").fill("Beta跨重开恢复的编辑器提示词");
      await frame.getByTestId("btn-open-source-picker-flow_image_refs").click();
      await frame.getByTestId("source-picker-file-input").setInputFiles(pickerSamplePng);
      await frame.getByTestId("source-picker-candidate-list").waitFor({ state: "visible" });
      await frame.getByTestId("btn-close-source-picker").click();
      await page.waitForTimeout(350);

      // Approve Beta policy and dispatch + interrupt an Agent scoped task so Overview & Task Center surface `等待核对`!
      await client.callTool({
        name: "hub_policy",
        arguments: {
          projectId: projBetaId,
          action: "propose",
          reason: "Beta共享任务测试授权",
          changes: {
            accountAlias: "acct-beta-ui",
            allowedPlatforms: ["flow", "aistudio"],
            allowedActions: ["flow:generate_image", "aistudio:analyze"],
            flow: {
              allowedCreditPools: ["daily_flow_credits"],
              flowCredits: { accountCycleLimit: 10, projectLimit: 6, taskLimit: 4 },
            },
          },
        },
      });
      // Re-save Flow draft & global draft under acct-beta-ui after approving policy? Better yet: let's verify draft recovery BEFORE account change, then verify Agent reconciling task!
      // 4. Panel Close & Reopen Persistence: save a Beta global draft too, close page, reopen new page, verify BOTH global draft AND Flow composer prompt + Source Picker chip recovered!
      await frame.locator("#tab-overview").click();
      await frame.getByTestId("btn-global-draft-new").click();
      await frame.locator("#global-draft-title").fill("Beta持久化恢复草稿");
      await frame.locator("#global-draft-prompt").fill("关闭侧栏再重开仍可恢复");
      await frame.getByTestId("btn-global-draft-save").click();
      await frame
        .locator("[data-testid^='global-draft-item-']")
        .first()
        .waitFor({ state: "visible" });

      await frame.locator("#tab-aistudio").click();
      await frame.getByTestId("aistudio-tool-chat").click();
      await frame.locator("#studio-text").fill("不发给宿主的私有问题");
      await frame.getByTestId("btn-open-source-picker-aistudio_chat").waitFor();
      await frame.locator('[data-action="studio-save"]').click();
      await frame.getByText("已保存本机草稿，未上传。").first().waitFor();
      await frame.locator("#tab-overview").click();
      await page.close();

      // Reopen a brand-new panel page against the same running Hub server
      const reopenSnap = await client.callTool({
        name: "hub_open",
        arguments: { projectId: projBetaId },
      });
      const page2 = await context.newPage();
      await page2.addInitScript((initPayload) => {
        window.addEventListener("DOMContentLoaded", () => {
          const w = window as unknown as { __hostBridge?: { pendingInitialResult: unknown } };
          if (w.__hostBridge) {
            w.__hostBridge.pendingInitialResult = initPayload;
          }
        });
      }, reopenSnap);
      await page2.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" });
      const frame2 = page2.frameLocator("#mcp-app-frame");
      await frame2.getByTestId("active-project-name").waitFor({ state: "visible", timeout: 10000 });
      assert.equal(await frame2.getByTestId("active-project-name").innerText(), "Beta工作区");
      await frame2
        .locator("[data-testid^='global-draft-item-']")
        .first()
        .waitFor({ state: "visible", timeout: 5000 });
      const listText = await frame2.getByTestId("global-drafts-list").innerText();
      assert.ok(
        listText.includes("Beta持久化恢复草稿"),
        `Reopened panel must recover Beta's persisted draft, got: ${listText}`,
      );

      // H8: Switch to Flow tab on reopened panel -> verify Flow prompt AND Source Picker chip were recovered intact from server!
      await frame2.locator("#tab-flow").click();
      assert.equal(
        await frame2.locator("#flow-prompt-input").inputValue(),
        "Beta跨重开恢复的编辑器提示词",
      );
      await frame2.getByTestId("source-chip-list-flow_image_refs").waitFor({ state: "visible" });
      assert.ok(
        (await frame2.getByTestId("source-chip-list-flow_image_refs").innerText()).includes(
          "sample-ref",
        ),
      );

      await frame2.locator("#tab-aistudio").click();
      await frame2.getByTestId("aistudio-tool-chat").click();
      assert.equal(await frame2.locator("#studio-text").inputValue(), "不发给宿主的私有问题");
      await frame2.locator("#tab-overview").click();

      // H8: Approve Beta policy, dispatch an Agent task and mark it `reconciling`, then verify Overview priority alert + Task Center 6-state item + one-click reconcile!
      const pollBeta = unwrapSnapshot(
        await client.callTool({ name: "hub_app_poll", arguments: { refresh: true } }),
      );
      const betaPendingProp = pollBeta.policy.pendingProposals[0]!;
      await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId: projBetaId,
          proposalId: betaPendingProp.proposalId,
          basePolicyVersion: betaPendingProp.basePolicyVersion,
          decision: "approve",
          challengeToken: betaPendingProp.challengeToken,
        },
      });
      const agentDisp = await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "dispatch",
          projectId: projBetaId,
          platform: "flow",
          toolId: "image",
          channel: "flow_cli",
          modelId: "Nano Banana",
          promptText: "Agent发起断线待核对任务",
          requestKey: "req-beta-ui-reconcile-1",
          budgetUnitKey: "flow_credits",
          budgetUnitLabel: "积分",
          requiredMinor: 2,
        },
      });
      assert.equal(agentDisp.isError, false);
      const agentTaskId = (
        agentDisp.structuredContent as {
          result: { dispatchOutcome: { task: { taskId: string } } };
        }
      ).result.dispatchOutcome.task.taskId;
      await client.callTool({
        name: "hub_scoped_task",
        arguments: {
          action: "mark_interrupted",
          projectId: projBetaId,
          taskId: agentTaskId,
          reason: "Agent连接中断需右栏核对",
        },
      });

      await frame2.locator("#tab-overview").click();
      await frame2.locator("#btn-refresh").click();
      await frame2.getByTestId("overview-priority-reconciling").waitFor({ state: "visible" });
      await frame2.locator("#btn-nav-tasks").click();
      await frame2.getByTestId(`scoped-task-item-${agentTaskId}`).waitFor({ state: "visible" });
      assert.equal(
        await frame2.getByTestId(`scoped-task-status-${agentTaskId}`).innerText(),
        "等待核对",
      );
      await frame2.getByTestId(`btn-scoped-task-reconcile-${agentTaskId}`).click();
      await page2.waitForTimeout(250);
      assert.equal(
        await frame2.getByTestId(`scoped-task-status-${agentTaskId}`).innerText(),
        "草稿",
      );
      await frame2.locator("#btn-tasks-back").click();
      await frame2.locator("#tab-aistudio").click();
      for (const tool of ["speech", "image", "audio", "chat"]) {
        await frame2.getByTestId("aistudio-tool-" + tool).click();
        for (const width of [320, 375, 420, 860]) {
          await page2.setViewportSize({ width, height: 600 });
          const box = await frame2.locator('[data-action="studio-save"]').boundingBox();
          assert.ok(box && box.y >= 0 && box.y + box.height <= 600, tool + " " + width + JSON.stringify(box));
          assert.ok(await frame2.locator("html").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        }
        if (tool !== "chat") await frame2.locator("#studio-back").click();
      }
      assert.equal(await frame2.locator("#studio-text").inputValue(), "");
      await frame2.locator("#studio-text").fill("另外一份私有草稿");
      await frame2.locator('[data-patch-key="studio-check"] [data-action="studio-expand"]').click();
      await frame2.locator('[data-action="studio-check"]').click();
      await page2.waitForFunction(() => "__lastCheck" in window, null, { timeout: 5000 });
      const message = await page2.evaluate(() => (window as unknown as {
        __lastCheck: { _meta: Record<string, {target: string}>; content: {text: string}[] }
      }).__lastCheck);
      assert.equal(message._meta["com.google.antigravity/message"]?.target, "new");
      const instruction = message.content[0]!.text;
      assert.ok(!instruction.includes("私有"));
      const report = await client.callTool({ name: "hub_scoped_task", arguments: {
        action: "browser_report", projectId: projBetaId, taskId: instruction.match(/stask_[a-f0-9]+/)![0],
        receiptNonce: instruction.match(/rcpt_[a-f0-9]+/)![0], observation: "paid_key",
      }});
      assert.equal(report.isError, false);
      await frame2.locator("#btn-refresh").click();
      await frame2.getByText(/已选择付费密钥/).first().waitFor({timeout: 8000});
      assert.equal(await frame2.getByText(/等待回报/).count(), 0);
      await frame2.locator('[data-action="studio-check"]').click();
      await frame2.getByText(/等待回报/).first().waitFor({timeout: 8000});
      await frame2.getByRole("button", { name: "停止接收检查结果" }).click();
      await frame2.getByText(/已停止接收只读检查/).first().waitFor({timeout: 8000});
      assert.equal(await frame2.getByText(/等待回报/).count(), 0);
      await page2.close();
      await context.close();
    } finally {
      if (browser) {
        await browser.close().catch(() => undefined);
      }
      if (httpServer) {
        await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      }
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
      await fs.promises.rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    }
  });
});
