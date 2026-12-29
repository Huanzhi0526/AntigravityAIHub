import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FlowImageEditor,
  assertFlowEditProvider,
  encodeValidPng,
  inspectEditedImageBytes,
  type FlowImageEditDriver,
  type FlowImageEditDriverRequest,
} from "../../src/adapters/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { HUB_ERROR_CODES, HubError } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function sha256Of(buf: Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function setupV14Fixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v14-unit-"));
  const inputsDir = path.join(tmpDir, "authorized-inputs");
  const outsideDir = path.join(tmpDir, "outside-secret");
  const outputsDir = path.join(tmpDir, "AIHub", "outputs");
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(outputsDir, { recursive: true });

  const originalBytes = encodeValidPng(120, 80, 17);
  const originalRelPath = "AIHub/outputs/orig-img-01.png";
  const originalAbsPath = path.join(tmpDir, originalRelPath);
  fs.writeFileSync(originalAbsPath, originalBytes);
  const originalSha = sha256Of(originalBytes);

  const authRefPath = path.join(inputsDir, "style-ref.png");
  fs.writeFileSync(authRefPath, encodeValidPng(64, 64, 33));

  const outsideRefPath = path.join(outsideDir, "secret-ref.png");
  fs.writeFileSync(outsideRefPath, encodeValidPng(64, 64, 99));

  const validSvgText = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100" viewBox="0 0 160 100"><rect x="4" y="4" width="152" height="92" fill="#2b6cb0"/></svg>`;
  const validSvgPath = path.join(inputsDir, "edited-safe.svg");
  fs.writeFileSync(validSvgPath, validSvgText, "utf-8");

  const xssSvgText = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>alert(1)</script><rect width="100" height="100"/></svg>`;
  const xssSvgPath = path.join(inputsDir, "edited-xss.svg");
  fs.writeFileSync(xssSvgPath, xssSvgText, "utf-8");

  const webPngBytes = encodeValidPng(160, 120, 77);
  const webPngPath = path.join(inputsDir, "edited-web.png");
  fs.writeFileSync(webPngPath, webPngBytes);

  const db = new HubDatabase(path.join(tmpDir, "hub-data"));
  const proj = db.upsertWorkspaceProject({ workspacePath: tmpDir, projectAlias: "v14-unit" });
  const policyEngine = new PolicyEngine({ db });

  const proposal = policyEngine.handlePolicyRequest(
    {
      projectId: proj.projectId,
      action: "propose",
      reason: "V14 单元授权配置",
      changes: {
        accountAlias: "acct-v14",
        outputDirScope: "AIHub/outputs",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        addAllowedInputDirs: [{ path: inputsDir, label: "已授权参考图目录" }],
        flow: {
          flowCredits: {
            accountCycleLimit: 30,
            projectLimit: 30,
            taskLimit: 30,
            safetyMargin: 0,
          },
          imageCount: {
            accountCycleLimit: 10,
            projectLimit: 10,
            taskLimit: 10,
            safetyMargin: 0,
          },
          allowedCreditPools: ["daily_flow_credits", "monthly_flow_credits"],
        },
      },
    },
    "agent",
  );
  policyEngine.confirmPolicyProposal({
    projectId: proj.projectId,
    proposalId: proposal.proposal!.proposalId,
    basePolicyVersion: proposal.proposal!.basePolicyVersion,
    challengeToken: proposal.proposal!.challengeToken!,
    decision: "approve",
  });

  // Seed a minimal job, step, and Flow image artifact in DB
  const nowIso = "2026-12-29T08:00:00.000Z";
  const jobId = "job_v14_src_01";
  const stepId = "flow_img_1";
  const artifactId = "art_v14_orig_01";
  const conn = db.getConnection();
  conn
    .prepare(
      `INSERT INTO task_plans (plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, created_at)
       VALUES ('plan_v14_01', ?, 1, 'V14 原图任务', 'AIHub/outputs', 1, '{}', ?)`,
    )
    .run(proj.projectId, nowIso);
  conn
    .prepare(
      `INSERT INTO jobs (job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias, submitted_policy_version, effective_policy_version, goal, output_dir, status, execution_mode, total_steps, created_at, updated_at)
       VALUES (?, ?, 'plan_v14_01', 'rk_v14_01', 'fp_v14_01', 'acct-v14', 1, 1, 'V14 原图任务', 'AIHub/outputs', 'completed', 'real', 1, ?, ?)`,
    )
    .run(jobId, proj.projectId, nowIso, nowIso);
  conn
    .prepare(
      `INSERT INTO job_steps (job_id, step_id, step_order, title, platform, action, depends_on_json, step_spec_json, status, updated_at)
       VALUES (?, ?, 1, '生成原图', 'flow', 'flow:generate_image', '[]', '{}', 'completed', ?)`,
    )
    .run(jobId, stepId, nowIso);
  conn
    .prepare(
      `INSERT INTO job_artifacts (artifact_id, job_id, step_id, project_id, platform, kind, title, relative_path, mime_type, size_bytes, sha256, verification_status, verification_note, is_simulated, created_at)
       VALUES (?, ?, ?, ?, 'flow', 'image', '原图 #1', ?, 'image/png', ?, ?, 'verified', 'ok', 0, ?)`,
    )
    .run(
      artifactId,
      jobId,
      stepId,
      proj.projectId,
      originalRelPath,
      originalBytes.byteLength,
      originalSha,
      nowIso,
    );

  const cleanup = () => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return {
    tmpDir,
    db,
    proj,
    jobId,
    artifactId,
    originalRelPath,
    originalAbsPath,
    originalBytes,
    originalSha,
    authRefPath,
    outsideRefPath,
    validSvgPath,
    validSvgText,
    xssSvgPath,
    xssSvgText,
    webPngPath,
    webPngBytes,
    cleanup,
  };
}

describe("V14 (#34) Flow image editing, upscale, asset extraction & lineage", () => {
  it("reports per-operation capability, honest routing (direct vs web_handoff vs blocked) and locks provider to flow", () => {
    const f = setupV14Fixture();
    try {
      const driver: FlowImageEditDriver = {
        supportsDirectEdit: true,
        supportsUpscale: true,
        supportsExtractAsset: true,
        supportsInpaint: false,
        async executeEdit(req) {
          return { bytes: encodeValidPng(240, 160, req.versionNumber * 10) };
        },
      };

      const editor = new FlowImageEditor({
        db: f.db,
        editDriver: driver,
        clock: () => new Date("2026-12-29T08:10:00.000Z"),
        dailyLimitByOperation: { upscale: 2 },
      });

      // Provider lock
      assert.equal(assertFlowEditProvider(undefined), "flow");
      assert.equal(assertFlowEditProvider("flow"), "flow");
      assert.throws(
        () => editor.inspectCapability({ projectId: f.proj.projectId, operation: "upscale", provider: "openai" }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );
      assert.throws(
        () => editor.inspectCapability({ projectId: f.proj.projectId, operation: "reference_edit", provider: "gemini-api" }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );

      // Direct operations with driver
      const refCap = editor.inspectCapability({
        projectId: f.proj.projectId,
        operation: "reference_edit",
        sourceArtifactId: f.artifactId,
      });
      assert.equal(refCap.channel, "direct");
      assert.equal(refCap.providerLocked, "flow");
      assert.equal(refCap.sourceSha256, f.originalSha);
      assert.equal(refCap.sourceDimensions, "120×80");

      const upCap = editor.inspectCapability({
        projectId: f.proj.projectId,
        operation: "upscale",
        sourceArtifactId: f.artifactId,
      });
      assert.equal(upCap.channel, "direct");
      assert.equal(upCap.dailyCountLimit, 2);
      assert.equal(upCap.dailyCountRemaining, 2);

      const extCap = editor.inspectCapability({
        projectId: f.proj.projectId,
        operation: "extract_asset",
        sourceArtifactId: f.artifactId,
      });
      assert.equal(extCap.channel, "direct");

      // Honest web_handoff routing when CLI lacks mask editor / SVG API
      const inpaintCap = editor.inspectCapability({
        projectId: f.proj.projectId,
        operation: "inpaint_local",
        sourceArtifactId: f.artifactId,
      });
      assert.equal(inpaintCap.channel, "web_handoff");
      assert.equal(inpaintCap.requiresWebMaskEditor, true);

      const svgCap = editor.inspectCapability({
        projectId: f.proj.projectId,
        operation: "svg_edit",
        sourceArtifactId: f.artifactId,
      });
      assert.equal(svgCap.channel, "web_handoff");

      // Blocked when credits insufficient
      const lowCreditCap = editor.inspectCapability({
        projectId: f.proj.projectId,
        operation: "reference_edit",
        sourceArtifactId: f.artifactId,
        availableCredits: 0,
      });
      assert.equal(lowCreditCap.channel, "blocked");
      assert.match(lowCreditCap.reason, /余额不足/);

      // Blocked when extra ref is unauthorized
      const unauthCap = editor.inspectCapability({
        projectId: f.proj.projectId,
        operation: "reference_edit",
        sourceArtifactId: f.artifactId,
        extraReferencePaths: [f.outsideRefPath],
      });
      assert.equal(unauthCap.channel, "blocked");
      assert.match(unauthCap.reason, /未授权/);

      // Blocked when Flow disabled
      const disabledEditor = new FlowImageEditor({
        db: f.db,
        editDriver: driver,
        flowDisabled: () => true,
      });
      const disabledCap = disabledEditor.inspectCapability({
        projectId: f.proj.projectId,
        operation: "upscale",
        sourceArtifactId: f.artifactId,
      });
      assert.equal(disabledCap.channel, "blocked");
      assert.match(disabledCap.reason, /禁用/);
    } finally {
      f.cleanup();
    }
  });

  it("maintains strict lineage (v1 -> v2 edit -> v3 upscale), preserves original even on failure, and blocks unauthorized refs", async () => {
    const f = setupV14Fixture();
    try {
      const seenRequests: FlowImageEditDriverRequest[] = [];
      let failNext = false;

      const driver: FlowImageEditDriver = {
        supportsDirectEdit: true,
        supportsUpscale: true,
        supportsExtractAsset: true,
        async executeEdit(req) {
          seenRequests.push(req);
          if (failNext) {
            throw new Error("模拟远端临时失败");
          }
          if (req.operation === "upscale") {
            return { bytes: encodeValidPng(240, 160, 202), creditsCharged: 1 };
          }
          return { bytes: encodeValidPng(120, 80, 101), creditsCharged: 2 };
        },
      };

      const editor = new FlowImageEditor({
        db: f.db,
        editDriver: driver,
        clock: () => new Date("2026-12-29T08:15:00.000Z"),
        dailyLimitByOperation: { upscale: 1 },
      });

      // Unauthorized extra reference MUST throw PATH_FORBIDDEN before running driver
      await assert.rejects(
        () =>
          editor.executeOrPrepareEdit({
            projectId: f.proj.projectId,
            sourceArtifactId: f.artifactId,
            operation: "reference_edit",
            instruction: "尝试带上未授权参考图",
            extraReferencePaths: [f.outsideRefPath],
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );
      assert.equal(seenRequests.length, 0);

      // Third-party provider MUST throw POLICY_CONFLICT before running driver
      await assert.rejects(
        () =>
          editor.executeOrPrepareEdit({
            projectId: f.proj.projectId,
            sourceArtifactId: f.artifactId,
            operation: "reference_edit",
            instruction: "尝试切换供应商",
            provider: "dall-e",
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );
      assert.equal(seenRequests.length, 0);

      // Step 1: v2 reference_edit with authorized ref
      const v2Res = await editor.executeOrPrepareEdit({
        projectId: f.proj.projectId,
        sourceArtifactId: f.artifactId,
        operation: "reference_edit",
        instruction: "调整为暖色调光影",
        extraReferencePaths: [f.authRefPath],
      });
      assert.equal(v2Res.ok, true);
      assert.equal(v2Res.channel, "direct");
      assert.equal(v2Res.originalPreserved, true);
      assert.equal(v2Res.originalSha256, f.originalSha);
      assert.equal(v2Res.version!.versionNumber, 2);
      assert.equal(v2Res.version!.origin, "direct_exec");
      assert.equal(v2Res.version!.sourceArtifactId, f.artifactId);
      assert.equal(v2Res.version!.sourceSha256, f.originalSha);
      assert.deepEqual(v2Res.version!.extraRefLabels, ["已授权参考图目录/style-ref.png"]);
      assert.equal(seenRequests[0]!.provider, "flow");

      // Step 2: v3 upscale continuing from v2 (parentVersionId = v2.versionId)
      const v3Res = await editor.executeOrPrepareEdit({
        projectId: f.proj.projectId,
        sourceArtifactId: f.artifactId,
        parentVersionId: v2Res.version!.versionId,
        operation: "upscale",
        instruction: "放大 2 倍",
        upscaleFactor: 2,
      });
      assert.equal(v3Res.ok, true);
      assert.equal(v3Res.version!.versionNumber, 3);
      assert.equal(v3Res.version!.parentVersionId, v2Res.version!.versionId);
      assert.equal(v3Res.version!.sourceArtifactId, f.artifactId);
      assert.equal(v3Res.version!.sourceSha256, f.originalSha);
      assert.equal(v3Res.version!.dimensionsDisplay, "240×160");

      // Daily limit (1) for upscale is now exhausted -> blocked!
      const blockedUpscale = await editor.executeOrPrepareEdit({
        projectId: f.proj.projectId,
        sourceArtifactId: f.artifactId,
        operation: "upscale",
        instruction: "超限放大",
      });
      assert.equal(blockedUpscale.ok, false);
      assert.equal(blockedUpscale.channel, "blocked");
      assert.equal(blockedUpscale.originalPreserved, true);

      // Step 3: Driver failure MUST NOT overwrite original file or corrupt SHA-256
      failNext = true;
      const failRes = await editor.executeOrPrepareEdit({
        projectId: f.proj.projectId,
        sourceArtifactId: f.artifactId,
        operation: "extract_asset",
        instruction: "模拟失败的素材提取",
      });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.originalPreserved, true);
      assert.equal(failRes.version!.status, "failed");

      // Verify original file bytes & SHA-256 are 100% untouched
      assert.equal(sha256Of(fs.readFileSync(f.originalAbsPath)), f.originalSha);

      // Verify lineage tree order: v1 original -> v2 reference_edit -> v3 upscale -> v4 failed extract
      const lineage = editor.listVersions(f.proj.projectId, { sourceArtifactId: f.artifactId });
      assert.equal(lineage.length, 4);
      assert.equal(lineage[0]!.versionNumber, 1);
      assert.equal(lineage[0]!.origin, "original");
      assert.equal(lineage[0]!.parentVersionId, null);
      assert.equal(lineage[1]!.versionNumber, 2);
      assert.equal(lineage[1]!.parentVersionId, lineage[0]!.versionId);
      assert.equal(lineage[2]!.versionNumber, 3);
      assert.equal(lineage[2]!.parentVersionId, lineage[1]!.versionId);
      assert.equal(lineage[3]!.versionNumber, 4);
      assert.equal(lineage[3]!.status, "failed");
    } finally {
      f.cleanup();
    }
  });

  it("validates web handoff import with task attribution, XSS-safe SVG checks, and explicit web_handoff_import origin", async () => {
    const f = setupV14Fixture();
    try {
      const editor = new FlowImageEditor({
        db: f.db,
        clock: () => new Date("2026-12-29T08:20:00.000Z"),
      });

      // Prepare SVG edit web handoff
      const handoff = await editor.executeOrPrepareEdit({
        projectId: f.proj.projectId,
        sourceArtifactId: f.artifactId,
        operation: "svg_edit",
        instruction: "转绘并编辑矢量 SVG",
      });
      assert.equal(handoff.ok, true);
      assert.equal(handoff.channel, "web_handoff");
      assert.ok(handoff.handoffRef);
      assert.equal(handoff.version!.status, "waiting_web_handoff");

      // Direct inspect checks for unsafe SVGs
      assert.equal(inspectEditedImageBytes(Buffer.from(f.xssSvgText)).ok, false);
      assert.equal(
        inspectEditedImageBytes(Buffer.from(`<svg width="10" height="10" onload="alert(1)"></svg>`)).ok,
        false,
      );
      assert.equal(
        inspectEditedImageBytes(
          Buffer.from(`<svg width="10" height="10"><a href="javascript:alert(1)"></a></svg>`),
        ).ok,
        false,
      );
      assert.equal(
        inspectEditedImageBytes(
          Buffer.from(`<svg width="10" height="10"><foreignObject><div>hi</div></foreignObject></svg>`),
        ).ok,
        false,
      );
      assert.equal(
        inspectEditedImageBytes(
          Buffer.from(`<svg width="10" height="10"><image href="https://evil.example/x.png"/></svg>`),
        ).ok,
        false,
      );
      assert.equal(inspectEditedImageBytes(Buffer.from("<html>error</html>")).ok, false);
      assert.equal(inspectEditedImageBytes(f.originalBytes.subarray(0, 20)).ok, false);

      // 1. Reject XSS SVG on import
      assert.throws(
        () =>
          editor.importEditedImage({
            projectId: f.proj.projectId,
            handoffRef: handoff.handoffRef,
            filePath: f.xssSvgPath,
          }),
        (err: unknown) =>
          err instanceof HubError && err.code === HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      );

      // 2. Reject task attribution mismatch (wrong jobId / wrong sourceArtifactId)
      assert.throws(
        () =>
          editor.importEditedImage({
            projectId: f.proj.projectId,
            handoffRef: handoff.handoffRef,
            jobId: "job_wrong_999",
            filePath: f.validSvgPath,
          }),
        (err: unknown) =>
          err instanceof HubError && err.code === HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
      );
      assert.throws(
        () =>
          editor.importEditedImage({
            projectId: f.proj.projectId,
            handoffRef: handoff.handoffRef,
            sourceArtifactId: "art_wrong_999",
            filePath: f.validSvgPath,
          }),
        (err: unknown) =>
          err instanceof HubError && err.code === HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
      );

      // 3. Reject unauthorized import filePath
      assert.throws(
        () =>
          editor.importEditedImage({
            projectId: f.proj.projectId,
            handoffRef: handoff.handoffRef,
            filePath: f.outsideRefPath,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );

      // 4. Reject importing original file onto itself
      assert.throws(
        () =>
          editor.importEditedImage({
            projectId: f.proj.projectId,
            handoffRef: handoff.handoffRef,
            filePath: f.originalAbsPath,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );

      // 5. Accept safe SVG import -> origin = web_handoff_import, original preserved
      const imported = editor.importEditedImage({
        projectId: f.proj.projectId,
        handoffRef: handoff.handoffRef,
        jobId: f.jobId,
        sourceArtifactId: f.artifactId,
        filePath: f.validSvgPath,
      });
      assert.equal(imported.ok, true);
      assert.equal(imported.origin, "web_handoff_import");
      assert.equal(imported.version.origin, "web_handoff_import");
      assert.equal(imported.version.status, "completed");
      assert.equal(imported.format, "svg");
      assert.equal(imported.dimensionsDisplay, "160×100");
      assert.equal(imported.originalPreserved, true);
      assert.equal(imported.originalSha256, f.originalSha);

      // 6. Duplicate replay of same handoffRef is blocked
      assert.throws(
        () =>
          editor.importEditedImage({
            projectId: f.proj.projectId,
            handoffRef: handoff.handoffRef,
            filePath: f.webPngPath,
          }),
        (err: unknown) =>
          err instanceof HubError && err.code === HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      );

      // 7. Upscale on the imported SVG version MUST be blocked (vector format)
      const svgUpscaleCap = editor.inspectCapability({
        projectId: f.proj.projectId,
        operation: "upscale",
        sourceArtifactId: imported.version.versionId,
      });
      assert.equal(svgUpscaleCap.channel, "blocked");
      assert.match(svgUpscaleCap.reason, /矢量/);

      // 8. Also test importing a valid PNG via web_handoff (inpaint_local)
      const inpaintHandoff = await editor.executeOrPrepareEdit({
        projectId: f.proj.projectId,
        sourceArtifactId: f.artifactId,
        operation: "inpaint_local",
        instruction: "局部移除背景杂物",
      });
      assert.equal(inpaintHandoff.channel, "web_handoff");
      const pngImport = editor.importEditedImage({
        projectId: f.proj.projectId,
        handoffRef: inpaintHandoff.handoffRef,
        filePath: f.webPngPath,
      });
      assert.equal(pngImport.ok, true);
      assert.equal(pngImport.origin, "web_handoff_import");
      assert.equal(pngImport.dimensionsDisplay, "160×120");
      assert.equal(sha256Of(fs.readFileSync(f.originalAbsPath)), f.originalSha);
    } finally {
      f.cleanup();
    }
  });
});
