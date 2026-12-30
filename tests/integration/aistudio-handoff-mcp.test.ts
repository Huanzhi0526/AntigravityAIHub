import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { PURE_PLAYGROUND_URL } from "../../src/adapters/aistudio/sanitizer.js";
import type { AiStudioHandoffResult } from "../../src/server/snapshot.js";
import { detectSensitivePatterns, type HubSnapshot } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

async function connectServer(options: {
  dataDir: string;
  cwd: string;
  withUiExtensions: boolean;
}) {
  const capabilities = options.withUiExtensions
    ? {
        extensions: {
          "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
          "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
        },
      }
    : {};

  const client = new Client(
    { name: options.withUiExtensions ? "antigravity-t04-sim" : "headless-t04-sim", version: "2.43.1" },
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

function getText(result: { content?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textBlock = blocks.find(
    (b): b is { type: "text"; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return textBlock?.text ?? "";
}

describe("AI Studio T04 MCP stdio integration (billing risk, pure entry, local drafts, isolation, restart)", () => {
  it("verifies hub_handoff risk states, pure URL, attachment pre-check, secret scrubbing, cross-project isolation, and server restart recovery", async () => {
    const dataDir = createTempDir("ai-hub-t04-mcp-data-");
    const isolatedCwd = createTempDir("ai-hub-t04-mcp-cwd-");
    const assetDir = createTempDir("ai-hub-t04-mcp-assets-");

    const refImagePath = path.join(assetDir, "hero_costume.png");
    const notesPath = path.join(assetDir, "color_palette.txt");
    const envPath = path.join(assetDir, ".env");
    const pemPath = path.join(assetDir, "client.pem");
    const cookiesPath = path.join(assetDir, "cookies.sqlite");

    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x10, 0x20, 0x30, 0x40]);
    const notesBytes = Buffer.from("配色方案：青黛 #123e36 + 暖金 #d8a648", "utf-8");
    fs.writeFileSync(refImagePath, imgBytes);
    fs.writeFileSync(notesPath, notesBytes);
    fs.writeFileSync(envPath, "API_KEY=secret", "utf-8");
    fs.writeFileSync(pemPath, "-----BEGIN PRIVATE KEY-----", "utf-8");
    fs.writeFileSync(cookiesPath, "sqlite-placeholder", "utf-8");

    const expectedImgSha = crypto.createHash("sha256").update(imgBytes).digest("hex");
    let savedDraftId = "";
    let projectAId = "";
    let projectBId = "";

    try {
      const { client, transport } = await connectServer({
        dataDir,
        cwd: isolatedCwd,
        withUiExtensions: true,
      });

      try {
        // 1. Verify hub_handoff & hub_app_aistudio_draft visibility metadata
        const tools = (await client.listTools()).tools;
        const handoffTool = tools.find((t) => t.name === "hub_handoff");
        const appDraftTool = tools.find((t) => t.name === "hub_app_aistudio_draft");
        assert.ok(handoffTool, "hub_handoff must be registered");
        assert.ok(appDraftTool, "hub_app_aistudio_draft must be registered");

        const handoffMeta = handoffTool._meta as { ui?: { visibility?: string[] } } | undefined;
        assert.deepEqual(handoffMeta?.ui?.visibility, ["model", "app"]);
        const appDraftMeta = appDraftTool._meta as { ui?: { visibility?: string[] } } | undefined;
        assert.deepEqual(appDraftMeta?.ui?.visibility, ["app"]);

        // Reject unknown extra arguments by strict schema
        let unknownFieldRejected = false;
        try {
          const badRes = await client.callTool({
            name: "hub_handoff",
            arguments: { action: "get_playground_entry", maliciousArg: "blocked" },
          });
          unknownFieldRejected = Boolean(badRes.isError);
        } catch {
          unknownFieldRejected = true;
        }
        assert.equal(unknownFieldRejected, true);

        // 2. In 0.2 Global Toolbox mode, save_draft without selecting a project routes cleanly into Global Toolbox
        // (strictly isolated from any legacy/workspace project registered later).
        const unboundDraftRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "save_draft",
            title: "全局默认草稿",
            promptText: "无需创建项目即可保存草稿",
          },
        });
        assert.equal(unboundDraftRes.isError, false);
        const unboundPayload = unboundDraftRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.equal(unboundPayload.projectId, "proj_000000000000");

        // 3. Register Project A and Project B
        const openA = await client.callTool({
          name: "hub_open",
          arguments: {
            workspacePath: "D:\\IsolatedProjects\\StudioAlpha",
            projectAlias: "角色项目 A",
            sessionId: "sess-alpha",
          },
        });
        projectAId = (openA.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

        const openB = await client.callTool({
          name: "hub_open",
          arguments: {
            workspacePath: "D:\\IsolatedProjects\\StudioBeta",
            projectAlias: "独立项目 B",
            sessionId: "sess-beta",
          },
        });
        projectBId = (openB.structuredContent as unknown as HubSnapshot).activeProject!.projectId;

        // 4. Verify three billing states + four hard-blocking risks on Project A
        // 4a. Normal free_tier_verified with unknown web limit (honestly 未知, separated from local_counter)
        const freeRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "sync_observation",
            projectId: projectAId,
            sessionId: "sess-alpha",
            expectedAccountAlias: "会员主号",
            accountAlias: "会员主号",
            selectedModel: "gemini-2.5-pro",
            pageMode: "playground_normal",
            observedPageUrl: PURE_PLAYGROUND_URL,
            pageStructureVerified: true,
            billingIndicator: "free_tier",
            hasPaidApiKey: false,
            hasLinkedBillingProject: false,
          },
        });
        assert.equal(freeRes.isError, false);
        const freePayload = freeRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.equal(freePayload.aistudio.billingState, "free_tier_verified");
        assert.equal(freePayload.aistudio.canProceedToWebSubmit, true);
        assert.equal(freePayload.aistudio.riskBlocks.length, 0);
        assert.equal(freePayload.aistudio.webVisibleLimit.displayText, "未知");
        assert.equal(freePayload.aistudio.webVisibleLimit.source, "unknown");
        assert.equal(freePayload.aistudio.localDailyCountForModel.count, 0);
        assert.equal(freePayload.aistudio.localDailyCountForModel.source, "local_counter");
        assert.equal(freePayload.counters.externalUploadCount, 0);
        assert.equal(freePayload.counters.webRunCount, 0);
        assert.equal(freePayload.counters.paidApiFallbackCount, 0);

        // 4b. Paid API Key / Paid Billing Project -> hard block
        const paidRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "sync_observation",
            projectId: projectAId,
            sessionId: "sess-alpha",
            accountAlias: "会员主号",
            selectedModel: "gemini-2.5-pro",
            pageMode: "playground_normal",
            pageStructureVerified: true,
            billingIndicator: "paid_billing",
            hasPaidApiKey: true,
          },
        });
        assert.equal(paidRes.isError, false);
        const paidPayload = paidRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.equal(paidPayload.aistudio.billingState, "paid_key_detected");
        assert.equal(paidPayload.aistudio.canProceedToWebSubmit, false);
        assert.ok(paidPayload.aistudio.riskBlocks.some((b) => b.category === "paid_key_detected"));
        assert.equal(paidPayload.counters.paidApiFallbackCount, 0);
        assert.ok(getText(paidRes).includes("付费 API 回退"));

        // 4c. Unknown billing state -> hard block
        const unknownRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "sync_observation",
            projectId: projectAId,
            sessionId: "sess-alpha",
            accountAlias: "会员主号",
            selectedModel: "gemini-2.5-pro",
            pageMode: "playground_normal",
            pageStructureVerified: true,
            billingIndicator: "unknown",
          },
        });
        const unknownPayload = unknownRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.equal(unknownPayload.aistudio.billingState, "billing_unknown");
        assert.equal(unknownPayload.aistudio.canProceedToWebSubmit, false);
        assert.ok(unknownPayload.aistudio.riskBlocks.some((b) => b.category === "billing_unknown"));

        // 4d. Page change + account switch + login challenge
        const comboRiskRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "sync_observation",
            projectId: projectAId,
            sessionId: "sess-alpha",
            accountAlias: "误切测试号",
            pageMode: "agents_mode",
            pageStructureVerified: false,
            loginChallengeDetected: true,
            billingIndicator: "free_tier",
          },
        });
        const comboPayload = comboRiskRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.equal(comboPayload.aistudio.canProceedToWebSubmit, false);
        const categories = new Set(comboPayload.aistudio.riskBlocks.map((b) => b.category));
        assert.ok(categories.has("login_challenge"));
        assert.ok(categories.has("page_structure_changed"));
        assert.ok(categories.has("account_mismatch"));
        assert.equal(comboPayload.counters.paidApiFallbackCount, 0);

        // Restore Project A to verified free state with visible web limit
        await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "sync_observation",
            projectId: projectAId,
            sessionId: "sess-alpha",
            expectedAccountAlias: "会员主号",
            accountAlias: "会员主号",
            selectedModel: "gemini-2.5-pro",
            pageMode: "playground_normal",
            pageStructureVerified: true,
            billingIndicator: "free_tier",
            webVisibleDailyLimit: 50,
            webVisibleRemaining: 48,
          },
        });

        // 5. Pure normal Playground URL check (dirty URL gets stripped to exact pure entry)
        const fakeApiKey = "AI" + "zaSyMcpTestDirtyKey9876543210abcd";
        const entryRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "get_playground_entry",
            entryUrl: `https://aistudio.google.com/prompts/custom?prompt=leak&key=${fakeApiKey}#hash`,
          },
        });
        assert.equal(entryRes.isError, false);
        const entryPayload = entryRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.equal(entryPayload.playgroundEntry?.url, PURE_PLAYGROUND_URL);
        assert.equal(entryPayload.playgroundEntry?.sanitized, true);
        assert.equal(detectSensitivePatterns(JSON.stringify(entryPayload)).length, 0);
        assert.equal(detectSensitivePatterns(getText(entryRes)).length, 0);

        // 6a. Unapproved attachmentPaths MUST be rejected first; then panel approves assetDir for Project A
        const unauthInspect = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "inspect_attachments",
            projectId: projectAId,
            sessionId: "sess-alpha",
            attachmentPaths: [refImagePath],
          },
        });
        assert.equal(unauthInspect.isError, true);

        const propAssetDir = await client.callTool({
          name: "hub_policy",
          arguments: {
            action: "propose",
            projectId: projectAId,
            sessionId: "sess-alpha",
            reason: "Approve Project A assetDir for AI Studio handoff attachments",
            changes: {
              accountAlias: "会员主号",
              allowedPlatforms: ["aistudio"],
              allowedActions: ["aistudio:analyze"],
              addAllowedInputDirs: [{ path: assetDir, label: "测试附件目录" }],
            },
          },
        });
        assert.equal(Boolean(propAssetDir.isError), false);
        const propAssetData = (
          propAssetDir.structuredContent as {
            result: { proposal: { proposalId: string; basePolicyVersion: number } };
          }
        ).result;
        const panelReadA = await client.callTool({
          name: "hub_app_confirm_policy",
          arguments: { projectId: projectAId, sessionId: "sess-alpha", decision: "approve" },
        });
        const panelSnapA = (panelReadA.structuredContent as { snapshot: HubSnapshot }).snapshot;
        const pendingAssetProp = panelSnapA.policy.pendingProposals.find(
          (p) => p.proposalId === propAssetData.proposal.proposalId,
        )!;
        const confAssetDir = await client.callTool({
          name: "hub_app_confirm_policy",
          arguments: {
            projectId: projectAId,
            sessionId: "sess-alpha",
            proposalId: propAssetData.proposal.proposalId,
            basePolicyVersion: propAssetData.proposal.basePolicyVersion,
            decision: "approve",
            challengeToken: pendingAssetProp.challengeToken,
          },
        });
        assert.equal(Boolean(confAssetDir.isError), false);

        // Pre-check safe attachments via inspect_attachments (zero upload)
        const inspectRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "inspect_attachments",
            projectId: projectAId,
            sessionId: "sess-alpha",
            attachmentPaths: [refImagePath, notesPath],
          },
        });
        assert.equal(inspectRes.isError, false);
        const inspectPayload = inspectRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.equal(inspectPayload.attachments?.length, 2);
        assert.equal(inspectPayload.counters.externalUploadCount, 0);
        assert.equal(inspectPayload.counters.webRunCount, 0);
        assert.equal(inspectPayload.counters.paidApiFallbackCount, 0);

        // 6b. Reject sensitive attachments (.env, .pem, cookies.sqlite) & URL & .. traversal
        for (const badPath of [
          envPath,
          pemPath,
          cookiesPath,
          "https://example.com/ref.png",
          `${assetDir}${path.sep}..${path.sep}secret.txt`,
        ]) {
          const rej = await client.callTool({
            name: "hub_handoff",
            arguments: {
              action: "save_draft",
              projectId: projectAId,
              sessionId: "sess-alpha",
              title: "应被拦截的草稿",
              promptText: "测试拦截",
              attachmentPaths: [badPath],
            },
          });
          assert.equal(rej.isError, true, `Path must be blocked: ${badPath}`);
          const rejPayload = rej.structuredContent as unknown as AiStudioHandoffResult;
          assert.ok(
            rejPayload.error?.code === "SENSITIVE_ATTACHMENT_BLOCKED" ||
              rejPayload.error?.code === "INVALID_INPUT",
          );
        }

        // 7. Save draft with valid local attachments + injected secrets in prompt to verify deep scrubbing
        const fakeCookie = "__Secure-" + "1PSID=McpTestCookieSecret777";
        const fakeBearer = "Bearer " + "McpTestBearerSecretToken777";
        const fakeEmail = "leaked.user@" + "example.com";
        const fakeUserPath = "C:\\" + "Users\\LeakUser\\Desktop\\note.txt";

        const saveRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "save_draft",
            projectId: projectAId,
            sessionId: "sess-alpha",
            title: `角色设定提取 ${fakeEmail}`,
            targetModel: "gemini-2.5-pro",
            promptText: `请提取角色服装与配色并生成 4 条构图差异。\n（意外粘贴：${fakeApiKey} ${fakeCookie} ${fakeBearer} ${fakeUserPath}）`,
            attachmentPaths: [refImagePath, notesPath],
          },
        });
        assert.equal(saveRes.isError, false);
        const savePayload = saveRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.ok(savePayload.draft);
        savedDraftId = savePayload.draft.draftId;
        assert.equal(savePayload.draft.attachmentCount, 2);
        const imgAtt = savePayload.draft.attachments.find((a) => a.fileName === "hero_costume.png");
        assert.ok(imgAtt);
        assert.equal(imgAtt.sha256, expectedImgSha);
        assert.equal(imgAtt.sizeBytes, imgBytes.length);
        assert.equal(imgAtt.mimeType, "image/png");
        assert.equal(imgAtt.uploadState, "local_only_not_uploaded");
        assert.equal(savePayload.counters.externalUploadCount, 0);
        assert.equal(savePayload.counters.webRunCount, 0);
        assert.equal(savePayload.counters.paidApiFallbackCount, 0);

        // Verify ZERO secrets in save response & exported diagnostics
        assert.equal(detectSensitivePatterns(JSON.stringify(savePayload)).length, 0);
        assert.equal(detectSensitivePatterns(getText(saveRes)).length, 0);

        const diagRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "export_diagnostics",
            projectId: projectAId,
            sessionId: "sess-alpha",
          },
        });
        assert.equal(diagRes.isError, false);
        const diagPayload = diagRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.equal(diagPayload.diagnostics?.sensitiveLeakCheckPassed, true);
        assert.equal(diagPayload.diagnostics?.pureUrlVerified, true);
        assert.equal(diagPayload.diagnostics?.counters.externalUploadCount, 0);
        assert.equal(diagPayload.diagnostics?.counters.webRunCount, 0);
        assert.equal(diagPayload.diagnostics?.counters.paidApiFallbackCount, 0);
        assert.equal(detectSensitivePatterns(JSON.stringify(diagPayload)).length, 0);
        assert.equal(detectSensitivePatterns(getText(diagRes)).length, 0);

        // 8. Close draft editing view (persisted closed, remains recoverable!)
        const closeRes = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "close_draft",
            projectId: projectAId,
            sessionId: "sess-alpha",
            draftId: savedDraftId,
          },
        });
        assert.equal(closeRes.isError, false);
        const closePayload = closeRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.equal(closePayload.closedDraftId, savedDraftId);
        assert.equal(closePayload.aistudio.activeDraftId, null);
        assert.equal(closePayload.aistudio.drafts[0]?.viewState, "closed");

        // 9. Verify Project B isolation & empty-args {} session zero leakage
        const listB = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "list_drafts",
            projectId: projectBId,
            sessionId: "sess-beta",
          },
        });
        assert.equal(listB.isError, false);
        assert.equal((listB.structuredContent as unknown as AiStudioHandoffResult).drafts?.length, 0);

        const stealAttempt = await client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "get_draft",
            projectId: projectBId,
            sessionId: "sess-beta",
            draftId: savedDraftId,
          },
        });
        assert.equal(stealAttempt.isError, true);
        assert.equal(
          (stealAttempt.structuredContent as unknown as AiStudioHandoffResult).error?.code,
          "DRAFT_NOT_FOUND",
        );

        const emptyLaunch = await client.callTool({
          name: "hub_open",
          arguments: {},
        });
        const emptySnap = emptyLaunch.structuredContent as unknown as HubSnapshot;
        assert.equal(emptySnap.projectResolution, "resolved");
        assert.equal(emptySnap.scopeMode, "global");
        assert.equal(emptySnap.activeProject?.projectId, "proj_000000000000");
        assert.equal(emptySnap.aistudio?.drafts.length, 1);
        assert.equal(emptySnap.aistudio?.drafts[0]?.title, "全局默认草稿");
        assert.ok(!JSON.stringify(emptySnap).includes("角色设定提取"));
      } finally {
        await client.close();
        await transport.close();
      }

      // 10. Spawn a BRAND-NEW headless MCP Server child process pointing at the SAME --data-dir!
      // Verify full recovery of Project A's closed draft, attachment manifest, observation, AND headless text parity!
      const restarted = await connectServer({
        dataDir,
        cwd: isolatedCwd,
        withUiExtensions: false,
      });

      try {
        const recoverRes = await restarted.client.callTool({
          name: "hub_handoff",
          arguments: {
            action: "get_draft",
            projectId: projectAId,
            sessionId: "sess-alpha",
            draftId: savedDraftId,
          },
        });
        assert.equal(recoverRes.isError, false);
        const recoverPayload = recoverRes.structuredContent as unknown as AiStudioHandoffResult;
        assert.equal(recoverPayload.draft?.draftId, savedDraftId);
        assert.ok(recoverPayload.draft?.title.includes("角色设定提取"));
        assert.ok(recoverPayload.draft?.promptText.includes("请提取角色服装与配色"));
        assert.equal(recoverPayload.draft?.attachmentCount, 2);
        assert.equal(
          recoverPayload.draft?.attachments.find((a) => a.fileName === "hero_costume.png")?.sha256,
          expectedImgSha,
        );
        assert.equal(recoverPayload.aistudio.billingState, "free_tier_verified");
        assert.equal(recoverPayload.aistudio.webVisibleLimit.remaining, 48);
        assert.equal(recoverPayload.counters.externalUploadCount, 0);
        assert.equal(recoverPayload.counters.webRunCount, 0);
        assert.equal(recoverPayload.counters.paidApiFallbackCount, 0);

        const statusRes = await restarted.client.callTool({
          name: "hub_status",
          arguments: { projectId: projectAId, sessionId: "sess-alpha" },
        });
        const statusText = getText(statusRes);
        assert.ok(statusText.includes("普通非付费网页"));
        assert.ok(statusText.includes("剩余 48 / 50 次/日"));
        assert.ok(statusText.includes("本机今日计数=0 次"));
        assert.ok(statusText.includes(PURE_PLAYGROUND_URL));
        assert.equal(detectSensitivePatterns(statusText).length, 0);
      } finally {
        await restarted.client.close();
        await restarted.transport.close();
      }

      // 11. Confirm raw SQLite files on disk contain ZERO injected secrets!
      for (const dbFile of ["ai-hub.sqlite", "aistudio-state.sqlite"]) {
        const full = path.join(dataDir, dbFile);
        if (fs.existsSync(full)) {
          const raw = fs.readFileSync(full).toString("latin1");
          assert.ok(!raw.includes("McpTestDirtyKey"), `${dbFile} leaked API key`);
          assert.ok(!raw.includes("McpTestCookieSecret777"), `${dbFile} leaked cookie`);
          assert.ok(!raw.includes("McpTestBearerSecretToken777"), `${dbFile} leaked bearer token`);
          assert.ok(!raw.includes("leaked.user@"), `${dbFile} leaked email`);
          assert.ok(!raw.includes("LeakUser"), `${dbFile} leaked user path`);
        }
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(isolatedCwd, { recursive: true, force: true });
      fs.rmSync(assetDir, { recursive: true, force: true });
    }
  });
});
