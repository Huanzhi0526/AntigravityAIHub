import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

interface ProtoApi {
  setPreset(preset: string): void;
  setTheme(theme: "light" | "dark"): void;
  switchTab(tab: string): void;
  setFlowSetupState(setupState: string, jobState?: string, credits?: number): void;
  setAiBlockState(connState: string): void;
  getState(): {
    activeAccount: string;
    activeScope: string;
    bucket: {
      standingAuthGranted: boolean;
      budgets: {
        colabCuRemaining: number;
        colabTaskCuCap: number;
        flowCreditsRemaining: number;
        flowReservedCredits: number;
        hostFlashCallsCap: number;
        hostFlashCallsUsed: number;
      };
      aistudio: {
        chatTurns: Array<{ role: string; text: string }>;
        jobState: string;
      };
      flow: {
        jobState: string;
      };
    };
  };
}

declare global {
  interface Window {
    __hub04Proto?: ProtoApi;
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const prototypeHtmlPath = path.join(repoRoot, "方案附件", "AI-Hub-0.4-高保真交互原型.html");

const FORBIDDEN_DAILY_TERMS =
  /NOT_RUN|BLOCKED|windowsExecutionVerified|aux_pane_capable|No API key selected|命令契约|#[4-8]\d|\bR[0-3]\d\b|C:\\Users\\/i;

function findLocalChromiumExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("未找到本机 Chrome / Edge 可执行文件。");
}

describe("Issue #82 Stage 01 · 0.4 四页高保真交互原型全状态、多宽度、缩放、无障碍与安全隔离验收", () => {
  it("覆盖六态×四宽×四页及子模式首屏 <=600px、125%/150% 缩放纵横边界、IME 不吞字、ARIA Dialog 焦点陷阱与跨账号撤权隔离", async () => {
    assert.equal(fs.existsSync(prototypeHtmlPath), true, "0.4 高保真交互原型文件必须存在");
    const protoHtml = fs.readFileSync(prototypeHtmlPath, "utf-8");

    const httpServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(protoHtml);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/`;

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
    });

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];

    try {
      const context = await browser.newContext({ viewport: { width: 375, height: 600 } });
      const page = await context.newPage();

      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("request", (req) => {
        const url = req.url();
        if (!url.startsWith(baseUrl) && !url.startsWith("data:") && !url.startsWith("blob:")) {
          externalRequests.push(url);
        }
      });

      await page.goto(baseUrl);
      await page.getByTestId("panel-overview").waitFor({ state: "visible" });

      const widths = [320, 375, 420, 860] as const;
      const tabs = ["overview", "colab", "flow", "aistudio"] as const;
      const presets = ["first_use", "daily", "running", "blocked", "recovery", "completed"] as const;

      // 1. All 6 global presets × 4 widths × 4 tabs at strict 600px total height
      for (const preset of presets) {
        await page.evaluate((p) => window.__hub04Proto!.setPreset(p), preset);

        for (const width of widths) {
          await page.setViewportSize({ width, height: 600 });

          for (const tab of tabs) {
            await page.locator(`#tab-${tab}`).click();
            await page.getByTestId(`panel-${tab}`).waitFor({ state: "visible" });

            const check = await page.evaluate((currentTab) => {
              const docEl = document.documentElement;
              const shellEl = document.querySelector(".hub-shell") as HTMLElement;
              const mainEl = document.querySelector(".hub-main") as HTMLElement;
              mainEl.scrollTop = 0;

              let primaryInputSel = "";
              let primaryCtaSel = "";
              if (currentTab === "overview") {
                primaryInputSel = '[data-testid="quick-colab"]';
                primaryCtaSel = '[data-testid="quick-flow-image"]';
              } else if (currentTab === "colab") {
                primaryInputSel = document.querySelector('[data-testid="colab-hw-select"]')
                  ? '[data-testid="colab-hw-select"]'
                  : '[data-testid="colab-running-summary"]';
                primaryCtaSel = '[data-testid="colab-primary-cta"]';
              } else if (currentTab === "flow") {
                primaryInputSel = '[data-testid="flow-prompt-input"]';
                primaryCtaSel = '[data-testid="flow-primary-cta"]';
              } else {
                primaryInputSel = '[data-testid="aistudio-prompt-input"]';
                primaryCtaSel = '[data-testid="aistudio-primary-cta"]';
              }

              const inputEl = document.querySelector(primaryInputSel);
              const ctaEl = document.querySelector(primaryCtaSel);
              const inputRect = inputEl?.getBoundingClientRect();
              const ctaRect = ctaEl?.getBoundingClientRect();
              const shellRect = shellEl.getBoundingClientRect();

              const clippedButtons = Array.from(document.querySelectorAll("button"))
                .filter((b) => {
                  const r = b.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                })
                .filter((b) => {
                  const style = window.getComputedStyle(b);
                  return style.textOverflow === "ellipsis" || b.scrollWidth > b.clientWidth + 2;
                })
                .map((b) => (b.textContent || "").trim());

              return {
                docScrollWidth: docEl.scrollWidth,
                docClientWidth: docEl.clientWidth,
                mainScrollWidth: mainEl.scrollWidth,
                mainClientWidth: mainEl.clientWidth,
                shellBottom: Math.round(shellRect.bottom),
                inputFound: Boolean(inputEl),
                ctaFound: Boolean(ctaEl),
                inputTop: inputRect ? Math.round(inputRect.top) : -1,
                inputBottom: inputRect ? Math.round(inputRect.bottom) : -1,
                ctaTop: ctaRect ? Math.round(ctaRect.top) : -1,
                ctaBottom: ctaRect ? Math.round(ctaRect.bottom) : -1,
                clippedButtons,
                bodyText: document.body.innerText,
              };
            }, tab);

            assert.ok(
              check.docScrollWidth <= check.docClientWidth + 1 &&
                check.mainScrollWidth <= check.mainClientWidth + 1,
              `横向溢出 [${preset}/${width}x600/${tab}]`,
            );
            assert.ok(check.shellBottom <= 601, `容器纵向越界 [${preset}/${width}x600/${tab}]: ${check.shellBottom}`);
            assert.equal(check.inputFound, true);
            assert.equal(check.ctaFound, true);
            assert.ok(
              check.inputTop >= 0 && check.inputBottom <= 600,
              `核心输入不在首屏 [${preset}/${width}x600/${tab}]: ${check.inputTop}..${check.inputBottom}`,
            );
            assert.ok(
              check.ctaTop >= 0 && check.ctaBottom <= 600,
              `下一步主按钮不在首屏 [${preset}/${width}x600/${tab}]: ${check.ctaTop}..${check.ctaBottom}`,
            );
            assert.deepEqual(
              check.clippedButtons,
              [],
              `按钮文字截断 [${preset}/${width}x600/${tab}]: ${check.clippedButtons.join(", ")}`,
            );
            assert.equal(
              FORBIDDEN_DAILY_TERMS.test(check.bodyText),
              false,
              `日常页命中禁用开发术语 [${preset}/${tab}]: ${check.bodyText}`,
            );
          }
        }
      }

      // 2. Narrowest 320x600 sub-mode & expanded disclosure stress test (M-06 regression check)
      await page.setViewportSize({ width: 320, height: 600 });
      await page.evaluate(() => window.__hub04Proto!.setPreset("first_use"));

      // Overview quick links zero-spend check
      await page.locator("#tab-overview").click();
      const beforeQuickBudgets = await page.evaluate(() => window.__hub04Proto!.getState().bucket.budgets);
      await page.getByTestId("quick-colab").click();
      await page.getByTestId("colab-unified-launch-card").waitFor({ state: "visible" });
      await page.locator("#tab-overview").click();
      await page.getByTestId("quick-flow-video").click();
      await page.getByTestId("flow-composer-card").waitFor({ state: "visible" });
      const afterQuickBudgets = await page.evaluate(() => window.__hub04Proto!.getState().bucket.budgets);
      assert.deepEqual(afterQuickBudgets, beforeQuickBudgets, "总览快捷入口仅打开对应表单，不得误触任何消费");

      // Flow image with reference chip + install disclosure at 320x600
      await page.getByTestId("flow-tab-image").click();
      await page.getByTestId("flow-pick-ref-btn").click();
      await page.locator('[data-action="pick-sample"][data-sample-id="sample_coast"]').click();
      await page.getByTestId("flow-primary-cta").click(); // expand confirm_install
      const flowConfirmBox = await page.getByTestId("flow-primary-cta").boundingBox();
      assert.ok(
        flowConfirmBox && flowConfirmBox.y + flowConfirmBox.height <= 600,
        `320x600 带参考图芯片展开安装确认时主按钮仍须在首屏内: bottom=${flowConfirmBox ? flowConfirmBox.y + flowConfirmBox.height : -1}`,
      );
      await page.locator('[data-action="flow-cancel-install"]').click();

      // Flow video first+last frame chips at 320x600
      await page.getByTestId("flow-tab-video").click();
      await page.getByTestId("flow-vsub-frames").click();
      await page.locator("#btn-flow-vid-first").click();
      await page.locator('[data-action="pick-sample"][data-sample-id="sample_start"]').click();
      await page.locator("#btn-flow-vid-last").click();
      await page.locator('[data-action="pick-sample"][data-sample-id="sample_end"]').click();
      const flowFramesBox = await page.getByTestId("flow-primary-cta").boundingBox();
      assert.ok(
        flowFramesBox && flowFramesBox.y + flowFramesBox.height <= 600,
        `320x600 视频首尾帧双芯片下主按钮仍须在首屏内: bottom=${flowFramesBox ? flowFramesBox.y + flowFramesBox.height : -1}`,
      );

      // AI Studio all 5 sub-tabs at 320x600
      await page.locator("#tab-aistudio").click();
      for (const aiSub of ["chat", "image", "speech", "audio", "more"] as const) {
        await page.getByTestId(`ai-tool-${aiSub}`).click();
        const ctaBox = await page.getByTestId("aistudio-primary-cta").boundingBox();
        assert.ok(ctaBox && ctaBox.y + ctaBox.height <= 600, `320x600 AI Studio 子页 ${aiSub} 主按钮须在首屏内`);
      }

      // 3. Task 6-state coverage (草稿 / 排队 / 执行 / 等待核对 / 成功 / 失败) & zero false "成功" in first_use
      await page.evaluate(() => window.__hub04Proto!.setPreset("first_use"));
      await page.getByTestId("btn-nav-tasks").click();
      await page.getByTestId("panel-tasks").waitFor({ state: "visible" });
      for (const st of ["draft", "queued", "running", "reconciling", "succeeded", "failed"]) {
        assert.equal(
          await page.locator(`[data-testid="tasks-six-state-legend"] [data-state-chip="${st}"]`).count(),
          1,
          `任务六态说明必须包含 ${st}`,
        );
      }
      const firstUseStates = await page.evaluate(() =>
        Array.from(document.querySelectorAll("[data-testid^='task-row-']")).map((el) =>
          el.getAttribute("data-task-state"),
        ),
      );
      assert.ok(
        firstUseStates.every((s) => s === "draft"),
        `首次使用未执行任何任务时不得出现假成功状态: ${firstUseStates.join(",")}`,
      );
      await page.getByTestId("btn-sim-queue-and-fail").click();
      assert.equal(await page.locator('[data-task-state="queued"]').count() > 0, true);
      assert.equal(await page.locator('[data-task-state="failed"]').count() > 0, true);
      await page.keyboard.press("Escape");
      await page.getByTestId("panel-aistudio").waitFor({ state: "visible" });

      // 4. Chinese IME composition protection (H-01 regression check: DOM node identity preserved!)
      await page.locator("#tab-overview").click();
      const imeSearchCheck = await page.evaluate(() => {
        const inp = document.getElementById("overview-search-input") as HTMLInputElement;
        const originalRef = inp;
        inp.focus();
        inp.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "pei" }));
        inp.value = "pei";
        inp.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true, data: "pei" }));
        const sameDuringIme = document.getElementById("overview-search-input") === originalRef;
        inp.value = "音乐";
        inp.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "音乐" }));
        const sameAfterIme = document.getElementById("overview-search-input") === originalRef;
        const focusedAfterIme = document.activeElement === originalRef;
        const hasMusicResult = Boolean(document.querySelector('[data-testid="overview-search-results"]'));
        return { sameDuringIme, sameAfterIme, focusedAfterIme, val: inp.value, hasMusicResult };
      });
      assert.equal(imeSearchCheck.sameDuringIme, true, "IME 组词期间不得销毁重建搜索框 DOM 节点");
      assert.equal(imeSearchCheck.sameAfterIme, true, "IME 组词结束后不得销毁重建搜索框 DOM 节点");
      assert.equal(imeSearchCheck.focusedAfterIme, true);
      assert.equal(imeSearchCheck.val, "音乐");
      assert.equal(imeSearchCheck.hasMusicResult, true);

      // Clicking "音乐" capability search result must accurately land on more=music ("保存本机草稿")
      await page.locator('[data-testid="overview-search-results"] button').first().click();
      assert.equal(
        (await page.getByTestId("aistudio-primary-cta").innerText()).trim(),
        "保存本机草稿",
        "从总览搜索未接通音乐子功能跳入时必须精准定位至仅保存本机草稿",
      );

      // 5. ARIA Dialog focus auto-entry, Tab/Shift+Tab Focus Trap, background inert & focus restoration (H-08)
      await page.setViewportSize({ width: 375, height: 600 });
      await page.locator("#tab-flow").click();
      await page.getByTestId("flow-tab-image").click();
      await page.locator("#flow-count-select").focus();
      await page.keyboard.press("Tab");
      assert.equal(
        await page.evaluate(() => document.activeElement?.id),
        "flow-pick-ref-btn",
        "Tab 键应按表单顺序聚焦到 #flow-pick-ref-btn",
      );
      const focusRingStyle = await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle);
      assert.notEqual(focusRingStyle, "none", "键盘 Tab 聚焦必须激活 :focus-visible 可见轮廓环");

      await page.keyboard.press("Enter");
      await page.getByTestId("source-picker-dialog").waitFor({ state: "visible" });
      const dialogFocusEntered = await page.evaluate(() => {
        const dlg = document.querySelector('[role="dialog"]');
        const mainInert = document.querySelector("main.hub-main")?.hasAttribute("inert");
        return { inside: Boolean(dlg && dlg.contains(document.activeElement)), mainInert };
      });
      assert.equal(dialogFocusEntered.inside, true, "打开弹窗后焦点必须移入 role=dialog 内");
      assert.equal(dialogFocusEntered.mainInert, true, "弹窗打开期间底层视图必须标记 inert");

      for (let i = 0; i < 10; i += 1) {
        await page.keyboard.press("Tab");
        const stillInDialog = await page.evaluate(() =>
          Boolean(document.querySelector('[role="dialog"]')?.contains(document.activeElement)),
        );
        assert.equal(stillInDialog, true, `Tab 循环第 ${i + 1} 次焦点不得逃出弹窗`);
      }
      await page.keyboard.press("Shift+Tab");
      assert.equal(
        await page.evaluate(() =>
          Boolean(document.querySelector('[role="dialog"]')?.contains(document.activeElement)),
        ),
        true,
        "Shift+Tab 反向聚焦不得逃出弹窗",
      );
      await page.keyboard.press("Escape");
      assert.equal(
        await page.evaluate(() => document.activeElement?.id),
        "flow-pick-ref-btn",
        "关闭弹窗后焦点必须归还给触发按钮 #flow-pick-ref-btn",
      );

      // Drag & drop + clipboard paste on source picker (M-01)
      await page.locator("#flow-pick-ref-btn").click();
      await page.evaluate(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(["imgdata"], "拖放海浪草图.png", { type: "image/png" }));
        const zone = document.querySelector('[data-testid="picker-drop-zone"]')!;
        zone.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: dt }));
      });
      assert.ok(
        (await page.getByTestId("asset-chips-flowImage").innerText()).includes("拖放海浪草图.png"),
        "来源选择器必须支持拖放添加文件",
      );
      await page.evaluate(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(["clipdata"], "粘贴构图参考.png", { type: "image/png" }));
        const ev = new ClipboardEvent("paste", { bubbles: true, clipboardData: dt });
        document.dispatchEvent(ev);
      });
      assert.ok(
        (await page.getByTestId("asset-chips-flowImage").innerText()).includes("粘贴构图参考.png"),
        "编辑器必须支持剪贴板粘贴添加文件",
      );

      // 6. 125% & 150% CSS zoom + 150% OS DPI scaling: vertical shell containment (H-02) & zero overflow/clipping
      for (const preset of ["first_use", "running", "blocked", "completed"] as const) {
        await page.evaluate((p) => window.__hub04Proto!.setPreset(p), preset);
        for (const width of [320, 375, 420] as const) {
          await page.setViewportSize({ width, height: 600 });
          for (const zoomFactor of [1.25, 1.5] as const) {
            await page.evaluate((z) => {
              (document.documentElement.style as unknown as { zoom: string }).zoom = String(z);
            }, zoomFactor);

            for (const tab of tabs) {
              await page.locator(`#tab-${tab}`).click();
              await page.getByTestId(`panel-${tab}`).waitFor({ state: "visible" });
              const zMetrics = await page.evaluate(() => {
                const docEl = document.documentElement;
                const shellRect = (document.querySelector(".hub-shell") as HTMLElement).getBoundingClientRect();
                const mainEl = document.querySelector(".hub-main") as HTMLElement;
                const clipped = Array.from(document.querySelectorAll("button"))
                  .filter((b) => b.getBoundingClientRect().width > 0)
                  .filter((b) => b.scrollWidth > b.clientWidth + 2)
                  .map((b) => (b.textContent || "").trim());
                return {
                  docScrollWidth: docEl.scrollWidth,
                  docClientWidth: docEl.clientWidth,
                  mainScrollWidth: mainEl.scrollWidth,
                  mainClientWidth: mainEl.clientWidth,
                  shellBottom: Math.round(shellRect.bottom),
                  innerHeight: window.innerHeight,
                  clipped,
                };
              });
              assert.ok(
                zMetrics.shellBottom <= zMetrics.innerHeight + 2,
                `缩放 ${zoomFactor} 下 .hub-shell 纵向溢出视口 (${zMetrics.shellBottom} > ${zMetrics.innerHeight}) [${preset}/${width}/${tab}]`,
              );
              assert.ok(
                zMetrics.docScrollWidth <= zMetrics.docClientWidth + 1 &&
                  zMetrics.mainScrollWidth <= zMetrics.mainClientWidth + 1,
                `缩放 ${zoomFactor} 横向溢出 [${preset}/${width}/${tab}]`,
              );
              assert.deepEqual(zMetrics.clipped, [], `缩放 ${zoomFactor} 按钮文字截断: ${zMetrics.clipped.join(",")}`);
            }
          }
        }
      }
      await page.evaluate(() => {
        (document.documentElement.style as unknown as { zoom: string }).zoom = "";
      });

      // Light & Dark theme verification
      await page.setViewportSize({ width: 375, height: 600 });
      await page.evaluate(() => window.__hub04Proto!.setTheme("dark"));
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme")), "dark");
      await page.evaluate(() => window.__hub04Proto!.setTheme("light"));

      // 7. Deep cross-account isolation (H-04), Flow compatible reuse & blocked honesty (H-05, H-06), Colab files/checkpoint (H-07), and Revoke Auth lockdown (H-09)
      await page.evaluate(() => window.__hub04Proto!.setPreset("daily"));

      // Generate Flow image & AI Studio chat on Account Alpha
      await page.locator("#tab-flow").click();
      await page.getByTestId("flow-tab-image").click();
      await page.getByTestId("flow-prompt-input").fill("Alpha 专属海边灯塔机密草稿");
      await page.getByTestId("flow-primary-cta").click(); // 生成图片
      await page.getByTestId("flow-result-card").waitFor({ state: "visible" });

      await page.locator("#tab-aistudio").click();
      await page.getByTestId("ai-tool-chat").click();
      await page.getByTestId("aistudio-prompt-input").fill("Alpha 私有对话提问");
      await page.getByTestId("aistudio-primary-cta").click(); // 生成并带回右栏
      await page.getByTestId("aistudio-result-card").waitFor({ state: "visible" });

      // Switch to Account Beta -> verify ZERO leak of Alpha's draft, Flow result card, AI Studio chat turns, or balance
      await page.getByTestId("btn-proto-drawer").click();
      await page.getByTestId("btn-switch-account").click();

      const betaState = await page.evaluate(() => window.__hub04Proto!.getState());
      assert.equal(betaState.activeAccount, "测试账号 Beta");
      assert.equal(betaState.bucket.aistudio.chatTurns.length, 0, "切换至账号 Beta 后不得泄露 Alpha 的对话历史");
      assert.equal(await page.getByTestId("aistudio-result-card").count(), 0, "账号 Beta 不得显示 Alpha 的生成结果卡");

      // R2-02 regression: On Account Beta (initially empty chatTurns), running AI Studio "more=reasoning" must render non-empty result content
      await page.evaluate(() => window.__hub04Proto!.setPreset("daily"));
      await page.getByTestId("ai-tool-more").click();
      await page.getByTestId("ai-more-select").selectOption("reasoning");
      await page.getByTestId("aistudio-prompt-input").fill("Beta 账号独立推理方案比较");
      await page.getByTestId("aistudio-primary-cta").click();
      await page.getByTestId("aistudio-result-card").waitFor({ state: "visible" });
      assert.ok(
        (await page.getByTestId("aistudio-result-card").innerText()).includes("Beta 账号独立推理方案比较"),
        "非主种子账号在更多用途运行已接通子功能后必须展示本轮非空回答",
      );

      // R2-01 regression: Raising Colab single-task CU cap in Settings must auto-clear blocked_quota without contradictory alert
      await page.evaluate(() => window.__hub04Proto!.setPreset("blocked"));
      await page.locator("#tab-colab").click();
      assert.equal((await page.getByTestId("colab-primary-cta").innerText()).trim(), "将时长调整为 15 分钟");
      await page.getByTestId("btn-nav-settings").click();
      await page.getByTestId("setting-colab-cu-cap").selectOption("5");
      await page.getByTestId("btn-back-main").click();
      assert.equal(
        (await page.getByTestId("colab-primary-cta").innerText()).trim(),
        "开机",
        "在设置调高 Colab 单任务上限后必须自动解除超额受阻态",
      );

      await page.locator("#tab-flow").click();
      assert.equal(await page.getByTestId("flow-prompt-input").inputValue(), "", "账号 Beta 不得显示 Alpha 的提示词");
      assert.equal(await page.getByTestId("flow-result-card").count(), 0, "账号 Beta 不得显示 Alpha 的图片成果");

      // Switch back to Account Alpha -> verify Alpha's state & results are preserved
      await page.getByTestId("btn-proto-drawer").click();
      await page.getByTestId("btn-switch-account").click();
      assert.equal(await page.getByTestId("flow-result-card").count(), 1, "切回账号 Alpha 应恢复其原有成果卡");

      // Verify Flow compatible reuse state (Story 29) & blocked unknown cost state (Story 37)
      await page.evaluate(() => window.__hub04Proto!.setFlowSetupState("compatible_need_account"));
      await page.getByTestId("flow-compatible-reuse-card").waitFor({ state: "visible" });
      assert.equal((await page.getByTestId("flow-primary-cta").innerText()).trim(), "核对账号并连接");
      await page.getByTestId("flow-primary-cta").click();
      assert.equal((await page.getByTestId("flow-primary-cta").innerText()).trim(), "生成图片");

      // Verify AI Studio all 4 blocked states & honest quota-exhausted button + Drive popup zero extra Flash spend
      await page.locator("#tab-aistudio").click();
      for (const blk of ["blocked_paid_key", "blocked_account_mismatch", "blocked_quota", "blocked_unknown"]) {
        await page.evaluate((s) => window.__hub04Proto!.setAiBlockState(s), blk);
        await page.getByTestId("aistudio-blocked-alert").waitFor({ state: "visible" });
        if (blk === "blocked_quota") {
          assert.ok(
            (await page.getByTestId("aistudio-primary-cta").innerText()).includes("保存本机草稿"),
            "额度耗尽时不得提供虚假解锁按钮，必须引导保存本机草稿",
          );
          await page.getByTestId("aistudio-primary-cta").click();
          await page.getByTestId("aistudio-draft-saved-notice").waitFor({ state: "visible" });
        } else {
          await page.getByTestId("aistudio-save-draft-secondary").click();
          await page.getByTestId("aistudio-draft-saved-notice").waitFor({ state: "visible" });
        }
      }

      // Drive popup recovery preserves result without consuming another host Flash call
      await page.evaluate(() => window.__hub04Proto!.setPreset("recovery"));
      const flashBeforeClaim = await page.evaluate(() => window.__hub04Proto!.getState().bucket.budgets.hostFlashCallsUsed);
      await page.getByTestId("aistudio-primary-cta").click(); // 直接取回已保留结果
      await page.getByTestId("aistudio-result-card").waitFor({ state: "visible" });
      const flashAfterClaim = await page.evaluate(() => window.__hub04Proto!.getState().bucket.budgets.hostFlashCallsUsed);
      assert.equal(flashAfterClaim, flashBeforeClaim, "弹窗后直接取回已保留结果不得额外消耗宿主协调次数");

      // Colab remote files roundtrip, external machine guard, fold persistence & checkpoint recovery (H-07, M-08)
      await page.locator("#tab-colab").click();
      await page.getByTestId("colab-primary-cta").click(); // 复查平台释放状态
      await page.getByTestId("colab-reuse-select").selectOption("ext_notebook_l4");
      await page.getByTestId("colab-external-guard").waitFor({ state: "visible" });
      await page.getByTestId("colab-resume-checkpoint-btn").click();
      await page.getByTestId("colab-script-done").waitFor({ state: "visible" });

      await page.locator('details[data-fold-id="colab-remote-files"] > summary').click();
      await page.getByTestId("btn-colab-list-remote").click();
      await page.getByTestId("colab-remote-list").waitFor({ state: "visible" });
      await page.getByTestId("btn-colab-download-remote").click();
      assert.ok((await page.getByTestId("colab-file-notice").innerText()).includes("output_metrics.json"));
      const foldStayedOpen = await page
        .locator('details[data-fold-id="colab-remote-files"]')
        .evaluate((el) => el.hasAttribute("open"));
      assert.equal(foldStayedOpen, true, "折叠区内部按钮点击触发重绘后必须保持展开态");

      // Revoke standing authorization -> blocks Colab boot, script run, Flow submit, AI Studio run & Cross-platform step 3 (H-09)
      await page.evaluate(() => window.__hub04Proto!.setPreset("daily"));
      await page.getByTestId("btn-nav-settings").click();
      await page.getByTestId("btn-toggle-standing-auth").click();
      await page.getByTestId("btn-back-main").click();

      const snapBeforeRevokedClicks = await page.evaluate(() => window.__hub04Proto!.getState().bucket.budgets);

      await page.locator("#tab-overview").click();
      await page.locator('details[data-fold-id="overview-cross-platform"] > summary').click();
      await page.getByTestId("btn-resume-cross-step3").click();
      assert.ok((await page.getByTestId("proto-toast").innerText()).includes("已撤销"));

      await page.locator("#tab-colab").click();
      await page.getByTestId("colab-primary-cta").click();
      assert.equal(await page.getByTestId("colab-active-machine-card").count(), 0, "撤权后不得启动机器");
      await page.getByTestId("btn-colab-run-script").click();
      assert.equal(await page.getByTestId("colab-script-running").count(), 0, "撤权后不得运行脚本");

      await page.locator("#tab-flow").click();
      await page.getByTestId("flow-primary-cta").click();
      assert.equal(await page.getByTestId("flow-result-card").count(), 0, "撤权后不得执行 Flow 生成");

      await page.locator("#tab-aistudio").click();
      await page.getByTestId("aistudio-primary-cta").click();
      assert.equal(await page.getByTestId("aistudio-result-card").count(), 0, "撤权后不得执行 AI Studio 生成");

      const snapAfterRevokedClicks = await page.evaluate(() => window.__hub04Proto!.getState().bucket.budgets);
      assert.deepEqual(snapAfterRevokedClicks, snapBeforeRevokedClicks, "撤权拦截期间所有额度与调用次数必须零扣减");

      await context.close();

      assert.deepEqual(externalRequests, [], `离线原型严禁发起外部请求: ${externalRequests.join(", ")}`);
      assert.deepEqual(pageErrors, [], `原型运行零页面错误: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `原型运行零控制台/CSP 错误: ${consoleErrors.join("; ")}`);
    } finally {
      await browser.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
