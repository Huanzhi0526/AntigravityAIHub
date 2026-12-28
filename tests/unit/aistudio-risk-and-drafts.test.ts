import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AiStudioAdapter,
  AiStudioStore,
  PURE_PLAYGROUND_URL,
  assertPurePlaygroundUrl,
  evaluateAiStudioObservation,
  getPurePlaygroundUrl,
  inspectLocalAttachment,
  inspectLocalAttachments,
} from "../../src/adapters/aistudio/index.js";
import { HUB_ERROR_CODES, detectSensitivePatterns, isHubError } from "../../src/shared/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("AI Studio billing three-state verification and four risk hard-blocks", () => {
  it("verifies normal free_tier_verified Playground session and separates web visible limit from local daily count", () => {
    const dir = createTempDir("ai-hub-t04-unit-free-");
    try {
      const store = new AiStudioStore(dir);
      const adapter = new AiStudioAdapter(store);
      const projectId = "proj_111111111111";

      // Seed local counter for gemini-2.5-pro ONLY (does not imply web remaining quota!)
      store.incrementLocalCounter(projectId, "gemini-2.5-pro", 3);

      // Case 1: Web page does NOT display visible daily limit -> must honestly mark 未知 (NEVER 0!)
      const resUnknownLimit = adapter.syncObservation(projectId, {
        expectedAccountAlias: "会员主号",
        accountAlias: "会员主号",
        selectedModel: "gemini-2.5-pro",
        pageMode: "playground_normal",
        observedPageUrl: PURE_PLAYGROUND_URL,
        pageStructureVerified: true,
        billingIndicator: "free_tier",
        hasPaidApiKey: false,
        hasLinkedBillingProject: false,
        dataSourceLabel: "普通 Playground 页面只读核验",
      });

      assert.equal(resUnknownLimit.observation.billingState, "free_tier_verified");
      assert.equal(resUnknownLimit.observation.canProceedToWebSubmit, true);
      assert.equal(resUnknownLimit.observation.riskBlocks.length, 0);
      assert.equal(resUnknownLimit.overview.webVisibleLimit.available, false);
      assert.equal(resUnknownLimit.overview.webVisibleLimit.dailyLimit, null);
      assert.equal(resUnknownLimit.overview.webVisibleLimit.remaining, null);
      assert.equal(resUnknownLimit.overview.webVisibleLimit.source, "unknown");
      assert.equal(resUnknownLimit.overview.webVisibleLimit.displayText, "未知");
      assert.equal(resUnknownLimit.overview.localDailyCountForModel.count, 3);
      assert.equal(resUnknownLimit.overview.localDailyCountForModel.source, "local_counter");
      assert.equal(resUnknownLimit.overview.counters.externalUploadCount, 0);
      assert.equal(resUnknownLimit.overview.counters.webRunCount, 0);
      assert.equal(resUnknownLimit.overview.counters.paidApiFallbackCount, 0);

      // Case 2: Web page visibly displays daily limit & remaining -> platform_verified independently from local count
      const resVisibleLimit = adapter.syncObservation(projectId, {
        expectedAccountAlias: "会员主号",
        accountAlias: "会员主号",
        selectedModel: "gemini-2.5-pro",
        pageMode: "playground_normal",
        pageStructureVerified: true,
        billingIndicator: "free_tier",
        webVisibleDailyLimit: 50,
        webVisibleRemaining: 42,
      });

      assert.equal(resVisibleLimit.overview.webVisibleLimit.available, true);
      assert.equal(resVisibleLimit.overview.webVisibleLimit.source, "platform_verified");
      assert.equal(resVisibleLimit.overview.webVisibleLimit.dailyLimit, 50);
      assert.equal(resVisibleLimit.overview.webVisibleLimit.remaining, 42);
      assert.ok(resVisibleLimit.overview.webVisibleLimit.displayText.includes("42 / 50"));
      assert.equal(resVisibleLimit.overview.localDailyCountForModel.count, 3);
      assert.equal(resVisibleLimit.overview.localDailyCountForModel.source, "local_counter");

      // Switching model shows independent local counter (0 for gemini-2.5-flash)
      const resFlash = adapter.syncObservation(projectId, {
        expectedAccountAlias: "会员主号",
        accountAlias: "会员主号",
        selectedModel: "gemini-2.5-flash",
        pageMode: "playground_normal",
        pageStructureVerified: true,
        billingIndicator: "free_tier",
      });
      assert.equal(resFlash.overview.localDailyCountForModel.model, "gemini-2.5-flash");
      assert.equal(resFlash.overview.localDailyCountForModel.count, 0);

      store.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hard-blocks paid key / paid billing, unknown billing, page change, account switch, and login challenge with 0 paid API fallback", () => {
    // 1. Paid API Key / Linked Paid Billing Project
    const paidEval = evaluateAiStudioObservation(
      {
        expectedAccountAlias: "会员主号",
        accountAlias: "会员主号",
        selectedModel: "gemini-2.5-pro",
        pageMode: "playground_normal",
        pageStructureVerified: true,
        billingIndicator: "free_tier", // even if caller misreports free_tier, hasPaidApiKey overrides fail-closed!
        hasPaidApiKey: true,
      },
      { storedExpectedAccountAlias: "会员主号", previousObservedAccountAlias: "会员主号" },
    );
    assert.equal(paidEval.billingState, "paid_key_detected");
    assert.equal(paidEval.canProceedToWebSubmit, false);
    const paidBlock = paidEval.riskBlocks.find((b) => b.category === "paid_key_detected");
    assert.ok(paidBlock);
    assert.equal(paidBlock.code, HUB_ERROR_CODES.BILLING_RISK_BLOCKED);
    assert.equal(paidBlock.possibleCharge, true);
    assert.ok(paidBlock.reason.includes("付费 API 回退次数恒为 0"));

    // Paid badge text detection
    const paidBadgeEval = evaluateAiStudioObservation(
      {
        accountAlias: "会员主号",
        selectedModel: "gemini-2.5-pro",
        pageMode: "playground_normal",
        billingBadgeText: "Paid Tier 1 · Billing enabled",
      },
      { storedExpectedAccountAlias: "会员主号", previousObservedAccountAlias: null },
    );
    assert.equal(paidBadgeEval.billingState, "paid_key_detected");
    assert.equal(paidBadgeEval.canProceedToWebSubmit, false);

    // 2. Billing unknown state
    const unknownBillingEval = evaluateAiStudioObservation(
      {
        accountAlias: "会员主号",
        selectedModel: "gemini-2.5-pro",
        pageMode: "playground_normal",
        pageStructureVerified: true,
        billingIndicator: "unknown",
      },
      { storedExpectedAccountAlias: "会员主号", previousObservedAccountAlias: null },
    );
    assert.equal(unknownBillingEval.billingState, "billing_unknown");
    assert.equal(unknownBillingEval.canProceedToWebSubmit, false);
    assert.ok(unknownBillingEval.riskBlocks.some((b) => b.category === "billing_unknown"));

    // 3. Page structure change & non-normal Playground modes (API key page, Agents mode, DOM change)
    const apiKeyPageEval = evaluateAiStudioObservation(
      {
        accountAlias: "会员主号",
        observedPageUrl: "https://aistudio.google.com/app/apikey",
        billingIndicator: "free_tier",
      },
      { storedExpectedAccountAlias: "会员主号", previousObservedAccountAlias: null },
    );
    assert.equal(apiKeyPageEval.pageMode, "api_key_page");
    assert.equal(apiKeyPageEval.billingState, "billing_unknown");
    assert.equal(apiKeyPageEval.canProceedToWebSubmit, false);
    assert.ok(apiKeyPageEval.riskBlocks.some((b) => b.category === "page_structure_changed"));

    const agentsPageEval = evaluateAiStudioObservation(
      {
        accountAlias: "会员主号",
        observedPageUrl: "https://aistudio.google.com/apps",
        billingIndicator: "free_tier",
      },
      { storedExpectedAccountAlias: "会员主号", previousObservedAccountAlias: null },
    );
    assert.equal(agentsPageEval.pageMode, "agents_mode");
    assert.equal(agentsPageEval.canProceedToWebSubmit, false);
    assert.ok(agentsPageEval.riskBlocks.some((b) => b.category === "page_structure_changed"));

    const domChangedEval = evaluateAiStudioObservation(
      {
        accountAlias: "会员主号",
        pageMode: "playground_normal",
        pageStructureVerified: false,
        billingIndicator: "free_tier",
      },
      { storedExpectedAccountAlias: "会员主号", previousObservedAccountAlias: null },
    );
    assert.equal(domChangedEval.pageMode, "dom_changed");
    assert.equal(domChangedEval.canProceedToWebSubmit, false);
    assert.ok(domChangedEval.riskBlocks.some((b) => b.category === "page_structure_changed"));

    // 4. Account mismatch / account switch
    const mismatchEval = evaluateAiStudioObservation(
      {
        accountAlias: "工作副号",
        selectedModel: "gemini-2.5-pro",
        pageMode: "playground_normal",
        pageStructureVerified: true,
        billingIndicator: "free_tier",
      },
      { storedExpectedAccountAlias: "会员主号", previousObservedAccountAlias: "会员主号" },
    );
    assert.equal(mismatchEval.canProceedToWebSubmit, false);
    const mismatchBlock = mismatchEval.riskBlocks.find((b) => b.category === "account_mismatch");
    assert.ok(mismatchBlock);
    assert.equal(mismatchBlock.code, HUB_ERROR_CODES.ACCOUNT_MISMATCH);
    assert.ok(mismatchBlock.reason.includes("工作副号"));
    assert.ok(mismatchBlock.reason.includes("会员主号"));

    // 5. Login challenge / session expired
    const loginEval = evaluateAiStudioObservation(
      {
        observedPageUrl: "https://accounts.google.com/v3/signin/identifier",
        loginChallengeDetected: true,
        billingIndicator: "free_tier",
      },
      { storedExpectedAccountAlias: "会员主号", previousObservedAccountAlias: null },
    );
    assert.equal(loginEval.pageMode, "login_challenge");
    assert.equal(loginEval.canProceedToWebSubmit, false);
    const loginBlock = loginEval.riskBlocks.find((b) => b.category === "login_challenge");
    assert.ok(loginBlock);
    assert.equal(loginBlock.code, HUB_ERROR_CODES.AUTH_REQUIRED);
    assert.equal(loginBlock.possibleCharge, false);
  });

  it("enforces pure normal Playground entry URL free of prompt text, attachments, or credentials", () => {
    const clean = getPurePlaygroundUrl();
    assert.equal(clean.url, PURE_PLAYGROUND_URL);
    assert.equal(clean.sanitized, false);
    assertPurePlaygroundUrl(clean.url);

    const fakeKey = "AI" + "zaSyDemoDirtyUrlKey1234567890abcdef";
    const dirty = getPurePlaygroundUrl(
      `https://aistudio.google.com/prompts/custom?prompt=secret&key=${fakeKey}&file=a.png#frag`,
    );
    assert.equal(dirty.url, PURE_PLAYGROUND_URL);
    assert.equal(dirty.sanitized, true);
    assert.ok(dirty.strippedReasons.length >= 2);
    assert.equal(detectSensitivePatterns(dirty.url).length, 0);
    assert.ok(!dirty.url.includes("?"));
    assert.ok(!dirty.url.includes("#"));
    assert.ok(!dirty.url.includes("prompt="));
    assert.ok(!dirty.url.includes("secret"));
    assert.ok(!dirty.url.includes("a.png"));
    assert.ok(!dirty.url.includes("DemoDirtyUrlKey"));

    // Reject non-aistudio hosts
    assert.throws(
      () => getPurePlaygroundUrl("https://evil.example.com/prompts/new_chat"),
      (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
    );
  });
});

describe("AI Studio attachment pre-check, deep redaction, project isolation, and restart recovery", () => {
  it("computes real SHA-256 and metadata for safe local files while hard-blocking URLs, traversal, and sensitive files", () => {
    const dir = createTempDir("ai-hub-t04-att-");
    try {
      const safePng = path.join(dir, "character_ref.png");
      const safeTxt = path.join(dir, "style_notes.md");
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
      const txtBytes = Buffer.from("# 角色服装设定\n主色调：墨绿与米白\n", "utf-8");
      fs.writeFileSync(safePng, pngBytes);
      fs.writeFileSync(safeTxt, txtBytes);

      const expectedPngHash = crypto.createHash("sha256").update(pngBytes).digest("hex");
      const expectedTxtHash = crypto.createHash("sha256").update(txtBytes).digest("hex");

      const manifest = inspectLocalAttachments([safePng, safeTxt]);
      assert.equal(manifest.length, 2);

      const pngItem = manifest.find((m) => m.fileName === "character_ref.png");
      const txtItem = manifest.find((m) => m.fileName === "style_notes.md");
      assert.ok(pngItem);
      assert.ok(txtItem);
      assert.equal(pngItem.mimeType, "image/png");
      assert.equal(pngItem.sizeBytes, pngBytes.length);
      assert.equal(pngItem.sha256, expectedPngHash);
      assert.equal(pngItem.uploadState, "local_only_not_uploaded");
      assert.equal(txtItem.mimeType, "text/markdown");
      assert.equal(txtItem.sha256, expectedTxtHash);
      assert.equal(detectSensitivePatterns(JSON.stringify(manifest)).length, 0);

      // Create sensitive files & sensitive subdirectories to verify hard-blocking
      const envFile = path.join(dir, ".env");
      const envLocalFile = path.join(dir, ".env.local");
      const pemFile = path.join(dir, "server.pem");
      const keyFile = path.join(dir, "private.key");
      const cookiesFile = path.join(dir, "cookies.sqlite");
      const credsFile = path.join(dir, "application_default_credentials.json");
      const sshDir = path.join(dir, ".ssh");
      fs.mkdirSync(sshDir, { recursive: true });
      const sshKeyFile = path.join(sshDir, "id_ed25519");
      const geminiConfigDir = path.join(dir, ".gemini", "config");
      fs.mkdirSync(geminiConfigDir, { recursive: true });
      const geminiConfigFile = path.join(geminiConfigDir, "config.json");

      for (const f of [
        envFile,
        envLocalFile,
        pemFile,
        keyFile,
        cookiesFile,
        credsFile,
        sshKeyFile,
        geminiConfigFile,
      ]) {
        fs.writeFileSync(f, "placeholder", "utf-8");
        assert.throws(
          () => inspectLocalAttachment(f),
          (err: unknown) =>
            isHubError(err) && err.code === HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
          `Sensitive file must be blocked: ${path.basename(f)}`,
        );
      }

      // Verify symlink target inspection if OS permits creating symlinks in temp dir
      const symlinkPath = path.join(dir, "innocent_link.txt");
      let symlinkCreated = false;
      try {
        fs.symlinkSync(pemFile, symlinkPath);
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        assert.throws(
          () => inspectLocalAttachment(symlinkPath),
          (err: unknown) =>
            isHubError(err) && err.code === HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
          "Symlink pointing to a sensitive .pem file must be blocked after realpathSync",
        );
      }

      // Reject URLs, traversal, relative paths, and directories
      const badInputs = [
        "https://aistudio.google.com/file.png",
        "file:///C:/temp/a.png",
        `${dir}${path.sep}..${path.sep}secret.txt`,
        "relative/file.txt",
        dir, // directory instead of file
      ];
      for (const bad of badInputs) {
        assert.throws(
          () => inspectLocalAttachment(bad),
          (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
          `Invalid attachment path must be rejected: ${bad}`,
        );
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deeply redacts injected API keys, cookies, tokens, emails, and user paths across storage, outputs, and diagnostics", () => {
    const dir = createTempDir("ai-hub-t04-redact-");
    try {
      const store = new AiStudioStore(dir);
      const adapter = new AiStudioAdapter(store);
      const projectId = "proj_aaaaaaaaaaaa";

      const fakeApiKey = "AI" + "zaSyInjectedSecretKey0123456789xyz";
      const fakeOauth = "ya" + "29.a0AfH6SMFakeOAuthToken123456789";
      const fakeCookieA = "SID=" + "g.a000FakeSidCookieValue999";
      const fakeCookieB = "__Secure-" + "1PSID=FakeSecureCookie888";
      const fakeBearer = "Bearer " + "FakeSuperSecretBearerToken999";
      const fakeEmail = "owner.private@" + "example.com";
      const fakeWinPath = "C:\\" + "Users\\RealOwner\\Documents\\secret.txt";

      adapter.syncObservation(projectId, {
        accountAlias: fakeEmail,
        selectedModel: `gemini-2.5-pro ${fakeApiKey}`,
        pageMode: "playground_normal",
        observedPageUrl: `https://aistudio.google.com/prompts/new_chat?key=${fakeApiKey}`,
        pageStructureVerified: true,
        billingIndicator: "free_tier",
        billingBadgeText: `Free tier ${fakeCookieA}; ${fakeCookieB}`,
        dataSourceLabel: `source ${fakeWinPath} ${fakeBearer} ${fakeOauth}`,
      });

      const saved = adapter.saveDraft(projectId, {
        title: `角色分析 ${fakeEmail} ${fakeApiKey}`,
        targetModel: "gemini-2.5-pro",
        promptText: `请提取特征，忽略意外粘贴的 ${fakeCookieA}; ${fakeCookieB}; ${fakeBearer}; ${fakeOauth}; ${fakeWinPath}`,
      });

      const diag = adapter.exportDiagnostics(projectId);
      const combinedOutput = JSON.stringify({ saved, diag });
      assert.equal(detectSensitivePatterns(combinedOutput).length, 0);
      assert.ok(!combinedOutput.includes("InjectedSecretKey"));
      assert.ok(!combinedOutput.includes("FakeOAuthToken"));
      assert.ok(!combinedOutput.includes("FakeSidCookieValue"));
      assert.ok(!combinedOutput.includes("FakeSecureCookie888"));
      assert.ok(!combinedOutput.includes("FakeSuperSecretBearerToken"));
      assert.ok(!combinedOutput.includes("owner.private@"));
      assert.ok(!combinedOutput.includes("RealOwner"));

      // Account alias deterministically derived from email without leaking email
      assert.ok(diag.accountAlias.startsWith("已脱敏账号#"));
      assert.equal(diag.sensitiveLeakCheckPassed, true);

      store.close();

      // Inspect raw SQLite bytes on disk to confirm ZERO raw secrets were persisted!
      const rawDbText = fs.readFileSync(path.join(dir, "aistudio-state.sqlite")).toString("latin1");
      assert.ok(!rawDbText.includes("InjectedSecretKey"));
      assert.ok(!rawDbText.includes("FakeSecureCookie888"));
      assert.ok(!rawDbText.includes("FakeSidCookieValue"));
      assert.ok(!rawDbText.includes("owner.private@"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists drafts across close & store reopen while strictly isolating Project A and Project B", () => {
    const dataDir = createTempDir("ai-hub-t04-persist-");
    const assetDir = createTempDir("ai-hub-t04-assets-");
    try {
      const refFile = path.join(assetDir, "ref_pose.png");
      fs.writeFileSync(refFile, Buffer.from("fake-png-content-for-hash-check", "utf-8"));

      const projA = "proj_aaaaaaaaaaaa";
      const projB = "proj_bbbbbbbbbbbb";

      const store1 = new AiStudioStore(dataDir);
      const adapter1 = new AiStudioAdapter(store1);

      const savedA = adapter1.saveDraft(projA, {
        title: "项目 A 角色分析草稿",
        targetModel: "gemini-2.5-pro",
        promptText: "请输出角色服饰、主配色与 4 条构图差异。",
        attachmentPaths: [refFile],
      });
      assert.equal(savedA.draft.attachmentCount, 1);
      assert.equal(savedA.draft.viewState, "open");

      // Close draft view (persisted as closed, data stays on disk)
      const closed = adapter1.closeDraft(projA, savedA.draft.draftId);
      assert.equal(closed.closedDraftId, savedA.draft.draftId);
      assert.equal(closed.overview.activeDraftId, null);
      assert.equal(closed.overview.drafts[0]?.viewState, "closed");

      store1.close();

      // Reopen store from disk (simulating process restart)
      const store2 = new AiStudioStore(dataDir);
      const adapter2 = new AiStudioAdapter(store2);

      // Project B sees ZERO drafts from Project A and gets DRAFT_NOT_FOUND on cross-project lookup
      assert.equal(adapter2.listDrafts(projB).length, 0);
      assert.throws(
        () => adapter2.getDraft(projB, savedA.draft.draftId),
        (err: unknown) => isHubError(err) && err.code === HUB_ERROR_CODES.DRAFT_NOT_FOUND,
      );

      // Project A recovers full draft and pre-checked attachment manifest intact
      const recovered = adapter2.getDraft(projA, savedA.draft.draftId, { reopenView: true });
      assert.equal(recovered.draft.draftId, savedA.draft.draftId);
      assert.equal(recovered.draft.title, "项目 A 角色分析草稿");
      assert.equal(recovered.draft.promptText, "请输出角色服饰、主配色与 4 条构图差异。");
      assert.equal(recovered.draft.attachmentCount, 1);
      assert.equal(recovered.draft.attachments[0]?.fileName, "ref_pose.png");
      assert.equal(recovered.draft.attachments[0]?.sha256, savedA.draft.attachments[0]?.sha256);
      assert.equal(recovered.draft.viewState, "open");
      assert.equal(recovered.overview.activeDraftId, savedA.draft.draftId);

      store2.close();
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(assetDir, { recursive: true, force: true });
    }
  });
});
