import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  CREDIT_POOL_UNVERIFIABLE,
  FlowVideoEditPipelineEngine,
  ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN,
  assertFlowArgsMatchRealContract,
  assertIndependentVideoEditQuote,
  buildRealFlowSceneCreateArgv,
  buildRealFlowSceneShowArgv,
  buildRealFlowVideoAssembleArgv,
  buildRealFlowVideoEditArgv,
  buildRealFlowVideoExtendArgv,
  buildVideoEditStepDisclosure,
  computeFlowVideoEditSpecFingerprint,
  encodeValidMp4,
  inspectFlowImageBytes,
  inspectPlayableVideoFile,
} from "../../src/adapters/index.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { SubmissionGuardLedger } from "../../src/worker/submission-guard.js";

function sha256(buf: Uint8Array | Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeTempDb(): { db: HubDatabase; dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r18-unit-"));
  const db = new HubDatabase(path.join(dir, "hub.sqlite"));
  return {
    db,
    dir,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("R18 (#66) Flow video edit real 0.124.0 contract, lineage, local export & zero-regen resume", () => {
  it("builds real gflow-cli 0.124.0 extend/edit/assemble/scene argv passing R03 contract guard", () => {
    const extArgv = buildRealFlowVideoExtendArgv({
      source: "wf_v0_123",
      prompts: "slow pan toward lighthouse",
      aspect: "16:9",
      durationSeconds: 5,
      segments: 2,
      projectRef: "proj_demo",
      maxCredits: 25,
    });
    assert.doesNotThrow(() => assertFlowArgsMatchRealContract(extArgv));
    assert.equal(extArgv[0], "video");
    assert.equal(extArgv[1], "extend");
    assert.equal(extArgv[2], "wf_v0_123");
    assert.equal(extArgv[3], "slow pan toward lighthouse");
    assert.ok(extArgv.includes("--segments"));
    assert.ok(extArgv.includes("--max-credits"));
    for (const forbidden of ["--provider", "--source", "--model", "--resolution", "--count", "--prompt"]) {
      assert.ok(!extArgv.includes(forbidden), `video extend must not include ${forbidden}`);
    }

    const editArgv = buildRealFlowVideoEditArgv({
      source: "wf_ext1_456",
      prompt: "golden hour warm lighting",
      model: "omni-1.2-flash",
      aspect: "16:9",
      resolution: "720p",
      count: 1,
      outDir: "outputs/edit",
      maxCredits: 30,
    });
    assert.doesNotThrow(() => assertFlowArgsMatchRealContract(editArgv));
    assert.equal(editArgv[0], "video");
    assert.equal(editArgv[1], "edit");
    assert.equal(editArgv[2], "wf_ext1_456");
    assert.equal(editArgv[3], "golden hour warm lighting");
    assert.ok(!editArgv.includes("--provider"));
    assert.ok(!editArgv.includes("--source"));
    assert.ok(!editArgv.includes("--prompt"));

    const assembleArgv = buildRealFlowVideoAssembleArgv({
      clips: ["v0.mp4", "ext1.mp4"],
      outFile: "exports/final.mp4",
    });
    assert.doesNotThrow(() => assertFlowArgsMatchRealContract(assembleArgv));

    const sceneCreateArgv = buildRealFlowSceneCreateArgv({
      projectRef: "proj_demo",
      clipRefs: ["wf_v0_123:0-5", "wf_ext1_456:0-5"],
    });
    assert.doesNotThrow(() => assertFlowArgsMatchRealContract(sceneCreateArgv));
    assert.equal(sceneCreateArgv[0], "scene");
    assert.equal(sceneCreateArgv[1], "create");

    const sceneShowArgv = buildRealFlowSceneShowArgv({
      sceneRef: "scene_01",
      projectRef: "proj_demo",
    });
    assert.doesNotThrow(() => assertFlowArgsMatchRealContract(sceneShowArgv));

    // Confirm fake 0.2 video extend flags remain hard-blocked
    assert.throws(() =>
      assertFlowArgsMatchRealContract(["video", "extend", "--source", "wf_1", "--prompt", "hi"]),
    );
    assert.throws(() =>
      assertFlowArgsMatchRealContract(["video", "extend", "wf_1", "hi", "--model", "omni-1.2"]),
    );
    assert.throws(() =>
      assertFlowArgsMatchRealContract(["video", "edit", "wf_1", "hi", "--provider", "flow"]),
    );
  });

  it("hard-rejects reusing original creation quote & single-pool unverifiable requests", () => {
    const now = new Date("2026-12-30T03:00:00Z");
    const future = new Date("2026-12-30T04:00:00Z").toISOString();
    const fp = computeFlowVideoEditSpecFingerprint({
      operation: "video_extend",
      sourceVersionId: "v0",
      aspect: "16:9",
      durationSeconds: 5,
      segments: 1,
    });

    // 1. quoteKind === original_creation_quote
    const reusedKind = assertIndependentVideoEditQuote({
      operation: "video_extend",
      sourceVersionId: "v0",
      specFingerprint: fp,
      quote: {
        quoteId: "q_orig_1",
        quoteKind: "original_creation_quote",
        operation: "video_extend",
        sourceVersionId: "v0",
        specFingerprint: fp,
        quotedCredits: 20,
        authorizedMaxCredits: 30,
        expiresAt: future,
      },
      now,
    });
    assert.equal(reusedKind.ok, false);
    assert.equal(reusedKind.code, ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN);

    // 2. quoteId matching originalCreationQuoteId
    const reusedId = assertIndependentVideoEditQuote({
      operation: "video_extend",
      sourceVersionId: "v0",
      specFingerprint: fp,
      originalCreationQuoteId: "q_t2v_origin_99",
      quote: {
        quoteId: "q_t2v_origin_99",
        quoteKind: "independent_extend_quote",
        operation: "video_extend",
        sourceVersionId: "v0",
        specFingerprint: fp,
        quotedCredits: 20,
        authorizedMaxCredits: 30,
        expiresAt: future,
      },
      now,
    });
    assert.equal(reusedId.ok, false);
    assert.equal(reusedId.code, ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN);

    // 3. Cross-operation quote reuse (edit quote passed to extend)
    const crossOp = assertIndependentVideoEditQuote({
      operation: "video_extend",
      sourceVersionId: "v0",
      specFingerprint: fp,
      quote: {
        quoteId: "q_edit_1",
        quoteKind: "independent_edit_quote",
        operation: "video_edit",
        sourceVersionId: "v0",
        specFingerprint: fp,
        quotedCredits: 20,
        authorizedMaxCredits: 30,
        expiresAt: future,
      },
      now,
    });
    assert.equal(crossOp.ok, false);
    assert.equal(crossOp.code, ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN);

    // 4. Restricted single-pool without isolation proof
    const poolBlocked = assertIndependentVideoEditQuote({
      operation: "video_extend",
      sourceVersionId: "v0",
      specFingerprint: fp,
      onlyPool: "daily_flow_credits",
      poolIsolationProven: false,
      quote: {
        quoteId: "q_ext_valid",
        quoteKind: "independent_extend_quote",
        operation: "video_extend",
        sourceVersionId: "v0",
        specFingerprint: fp,
        quotedCredits: 20,
        authorizedMaxCredits: 30,
        expiresAt: future,
      },
      now,
    });
    assert.equal(poolBlocked.ok, false);
    assert.equal(poolBlocked.code, CREDIT_POOL_UNVERIFIABLE);

    // 5. Explicit per-step disclosure clearly separates local 0-credit vs cloud upload/spend
    const disclosures = buildVideoEditStepDisclosure(
      [
        { kind: "extract_frame", framePosition: "first" },
        {
          kind: "video_extend",
          prompt: "continue",
          aspect: "16:9",
          durationSeconds: 5,
          segments: 1,
          quote: {
            quoteId: "q_t2v_origin_99",
            quoteKind: "original_creation_quote",
            operation: "video_extend",
            sourceVersionId: "v0",
            specFingerprint: fp,
            quotedCredits: 20,
            authorizedMaxCredits: 30,
            expiresAt: future,
          },
        },
        { kind: "arrange_shots", shotOrderVersionIds: ["v0", "ext1"] },
        { kind: "export_playable_scene", outFile: "exports/scene.mp4" },
      ],
      { defaultSourceVersionId: "v0", originalCreationQuoteId: "q_t2v_origin_99", now },
    );

    assert.equal(disclosures[0]!.locality, "local_zero_credit");
    assert.equal(disclosures[0]!.requiresNetwork, false);
    assert.equal(disclosures[0]!.uploadsToCloud, false);
    assert.equal(disclosures[0]!.requiresIndependentQuote, false);
    assert.equal(disclosures[0]!.estimatedCredits, 0);

    assert.equal(disclosures[1]!.locality, "cloud_spend");
    assert.equal(disclosures[1]!.requiresNetwork, true);
    assert.equal(disclosures[1]!.uploadsToCloud, true);
    assert.equal(disclosures[1]!.requiresIndependentQuote, true);
    assert.equal(disclosures[1]!.quoteGuardOk, false);
    assert.equal(disclosures[1]!.quoteGuardErrorCode, ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN);
    assert.ok(disclosures[1]!.real0124Argv);

    assert.equal(disclosures[2]!.locality, "local_zero_credit");
    assert.equal(disclosures[3]!.locality, "local_zero_credit");
    assert.equal(disclosures[3]!.requiresNetwork, false);
    assert.equal(disclosures[3]!.uploadsToCloud, false);
  });

  it("preserves immutable v0 -> ext1 -> edit2 lineage, extracts local PNG frame, reorders/trims & exports playable MP4", async () => {
    const { db, dir, cleanup } = makeTempDb();
    try {
      const now = new Date("2026-12-30T03:00:00Z");
      const future = new Date("2026-12-30T05:00:00Z").toISOString();
      const origMp4 = encodeValidMp4({ seed: 1, durationSeconds: 5, width: 1280, height: 720 });
      const extMp4 = encodeValidMp4({ seed: 2, durationSeconds: 5, width: 1280, height: 720 });
      const editMp4 = encodeValidMp4({ seed: 3, durationSeconds: 4, width: 1280, height: 720 });

      const origSha = sha256(origMp4);
      const calls: string[] = [];

      const engine = new FlowVideoEditPipelineEngine({
        db,
        storageRootDir: path.join(dir, "r18"),
        now: () => now,
        cloudExecutor: async (req) => {
          calls.push(req.stepId);
          assertFlowArgsMatchRealContract(req.argv);
          if (req.kind === "video_extend") {
            return {
              ok: true,
              remoteRef: "wf_ext1",
              creditsUsed: 18,
              outputBytes: extMp4,
              durationSeconds: 5,
              resolution: "1280x720",
            };
          }
          return {
            ok: true,
            remoteRef: "wf_edit2",
            creditsUsed: 22,
            outputBytes: editMp4,
            durationSeconds: 4,
            resolution: "1280x720",
          };
        },
      });

      const extFp = computeFlowVideoEditSpecFingerprint({
        operation: "video_extend",
        sourceVersionId: "v0",
        aspect: "16:9",
        durationSeconds: 5,
        segments: 1,
      });
      const editFp = computeFlowVideoEditSpecFingerprint({
        operation: "video_edit",
        sourceVersionId: "ext1",
        aspect: "16:9",
        model: "omni-1.2-flash",
        resolution: "720p",
        count: 1,
      });

      const created = engine.createPipeline({
        pipelineId: "pipe_lineage_1",
        projectId: "global",
        title: "灯塔短片编辑",
        originalBytes: origMp4,
        originalVersionId: "v0",
        originalDurationSeconds: 5,
        originalResolution: "1280x720",
        originalCreationQuoteId: "q_t2v_origin",
        steps: [
          { stepId: "s1_frame", kind: "extract_frame", sourceVersionId: "v0", framePosition: "first" },
          {
            stepId: "s2_ext",
            kind: "video_extend",
            sourceVersionId: "v0",
            prompt: "camera pans left",
            aspect: "16:9",
            durationSeconds: 5,
            segments: 1,
            quote: {
              quoteId: "q_ext_independent_1",
              quoteKind: "independent_extend_quote",
              operation: "video_extend",
              sourceVersionId: "v0",
              specFingerprint: extFp,
              quotedCredits: 18,
              authorizedMaxCredits: 25,
              expiresAt: future,
            },
          },
          {
            stepId: "s3_edit",
            kind: "video_edit",
            sourceVersionId: "ext1",
            prompt: "sunset warm grading",
            model: "omni-1.2-flash",
            aspect: "16:9",
            resolution: "720p",
            count: 1,
            quote: {
              quoteId: "q_edit_independent_2",
              quoteKind: "independent_edit_quote",
              operation: "video_edit",
              sourceVersionId: "ext1",
              specFingerprint: editFp,
              quotedCredits: 22,
              authorizedMaxCredits: 30,
              expiresAt: future,
            },
          },
          { stepId: "s4_order", kind: "arrange_shots", shotOrderVersionIds: ["edit1", "v0", "ext1"] },
          {
            stepId: "s5_trim",
            kind: "trim_timeline",
            trims: [
              { versionId: "v0", trimStartSeconds: 1, trimEndSeconds: 4 },
              { versionId: "ext1", trimStartSeconds: 0, trimEndSeconds: 4 },
            ],
          },
          { stepId: "s6_export", kind: "export_playable_scene" },
        ],
      });

      assert.equal(created.originalSha256, origSha);
      const run = await engine.runPipeline(created.pipelineId);
      assert.equal(run.pipeline.status, "completed");
      assert.equal(run.regeneratedExistingClips, 0);
      assert.deepEqual(calls, ["s2_ext", "s3_edit"]);

      // Lineage preserved: v0 -> ext1 -> edit1 (immutable original untouched!)
      const labels = run.pipeline.lineage.map((n) => n.label);
      assert.ok(labels.includes("v0"));
      assert.ok(labels.includes("frame_first"));
      assert.ok(labels.includes("ext1"));
      assert.ok(labels.includes("edit1"));
      assert.ok(labels.includes("export"));
      assert.equal(run.pipeline.originalPreserved, true);
      assert.equal(run.pipeline.originalSha256, origSha);

      const integrity = engine.verifyLineageIntegrity(created.pipelineId);
      assert.equal(integrity.ok, true);
      assert.equal(integrity.originalPreserved, true);

      // Local PNG frame verified
      const frameNode = run.pipeline.lineage.find((n) => n.label === "frame_first")!;
      const frameAbs = path.join(dir, "r18", created.pipelineId, frameNode.relativePath);
      const imgCheck = inspectFlowImageBytes(fs.readFileSync(frameAbs));
      assert.equal(imgCheck.decodable, true);

      // Timeline reorder & trim applied: edit1(4s) + v0(3s) + ext1(4s) = 11s
      const ordered = run.pipeline.timelineShots.slice().sort((a, b) => a.order - b.order);
      assert.equal(ordered[0]!.effectiveDurationSeconds, 4);
      assert.equal(ordered[1]!.effectiveDurationSeconds, 3);
      assert.equal(ordered[2]!.effectiveDurationSeconds, 4);

      // Playable MP4 export + manifest verified
      assert.ok(run.pipeline.exportedDeliverablePath);
      assert.ok(run.pipeline.exportedManifestPath);
      const expAbs = path.join(dir, "r18", created.pipelineId, run.pipeline.exportedDeliverablePath);
      const verified = inspectPlayableVideoFile(expAbs, {
        expectedDurationSeconds: 11,
        expectedResolution: "720p",
      });
      assert.equal(verified.ok, true);
      assert.equal(verified.playable, true);
      assert.equal(verified.durationSeconds, 11);

      const manifestAbs = path.join(dir, "r18", created.pipelineId, run.pipeline.exportedManifestPath);
      const manifest = JSON.parse(fs.readFileSync(manifestAbs, "utf-8")) as {
        locality: string;
        creditsUsed: number;
        regeneratedExistingClips: number;
        deliverableSha256: string;
      };
      assert.equal(manifest.locality, "local_zero_credit");
      assert.equal(manifest.creditsUsed, 0);
      assert.equal(manifest.regeneratedExistingClips, 0);
      assert.equal(manifest.deliverableSha256, run.pipeline.exportedDeliverableSha256);

      // Sensitive scan = 0
      assert.equal(detectSensitivePatterns(fs.readFileSync(manifestAbs, "utf-8")).length, 0);
    } finally {
      cleanup();
    }
  });

  it("resumes from checkpoint after cancel, mid-edit disconnect (R06 outcome_unknown), and export failure with 0 clip regeneration", async () => {
    const { db, dir, cleanup } = makeTempDb();
    try {
      const now = new Date("2026-12-30T03:00:00Z");
      const future = new Date("2026-12-30T05:00:00Z").toISOString();
      const origMp4 = encodeValidMp4({ seed: 10, durationSeconds: 5 });
      const extMp4 = encodeValidMp4({ seed: 20, durationSeconds: 5 });
      const editMp4 = encodeValidMp4({ seed: 30, durationSeconds: 5 });
      const origSha = sha256(origMp4);

      const cloudInvocations: Record<string, number> = { s1_ext: 0, s2_edit: 0 };
      let shouldDisconnectEdit = true;
      let shouldFailExport = true;

      const engine = new FlowVideoEditPipelineEngine({
        db,
        storageRootDir: path.join(dir, "r18-resume"),
        now: () => now,
        cloudExecutor: async (req) => {
          cloudInvocations[req.stepId] = (cloudInvocations[req.stepId] ?? 0) + 1;
          if (req.stepId === "s1_ext") {
            return {
              ok: true,
              remoteRef: "wf_ext_ok",
              creditsUsed: 15,
              outputBytes: extMp4,
              durationSeconds: 5,
            };
          }
          if (shouldDisconnectEdit) {
            return {
              ok: false,
              disconnected: true,
              remoteRef: "wf_edit_lost",
              errorMessage: "网络中断，云端编辑响应失联",
            };
          }
          return {
            ok: true,
            remoteRef: "wf_edit_ok",
            creditsUsed: 20,
            outputBytes: editMp4,
            durationSeconds: 5,
          };
        },
        beforeExportWrite: () => {
          if (shouldFailExport) {
            shouldFailExport = false;
            throw new Error("模拟磁盘瞬时写入失败");
          }
        },
      });

      const extFp = computeFlowVideoEditSpecFingerprint({
        operation: "video_extend",
        sourceVersionId: "v0",
        aspect: "16:9",
        durationSeconds: 5,
        segments: 1,
      });
      const editFp = computeFlowVideoEditSpecFingerprint({
        operation: "video_edit",
        sourceVersionId: "ext1",
        aspect: "16:9",
        model: "omni-1.2-flash",
        resolution: "720p",
        count: 1,
      });

      engine.createPipeline({
        pipelineId: "pipe_resume_1",
        projectId: "global",
        title: "断点续接验收",
        originalBytes: origMp4,
        originalVersionId: "v0",
        originalDurationSeconds: 5,
        steps: [
          {
            stepId: "s1_ext",
            kind: "video_extend",
            sourceVersionId: "v0",
            prompt: "extend shot",
            aspect: "16:9",
            durationSeconds: 5,
            segments: 1,
            quote: {
              quoteId: "q_ext_r",
              quoteKind: "independent_extend_quote",
              operation: "video_extend",
              sourceVersionId: "v0",
              specFingerprint: extFp,
              quotedCredits: 15,
              authorizedMaxCredits: 20,
              expiresAt: future,
            },
          },
          {
            stepId: "s2_edit",
            kind: "video_edit",
            sourceVersionId: "ext1",
            prompt: "edit lighting",
            model: "omni-1.2-flash",
            aspect: "16:9",
            resolution: "720p",
            count: 1,
            quote: {
              quoteId: "q_edit_r",
              quoteKind: "independent_edit_quote",
              operation: "video_edit",
              sourceVersionId: "ext1",
              specFingerprint: editFp,
              quotedCredits: 20,
              authorizedMaxCredits: 25,
              expiresAt: future,
            },
          },
          { stepId: "s3_export", kind: "export_playable_scene" },
        ],
      });

      // Attempt 1: s1_ext succeeds, s2_edit disconnects -> outcome_unknown
      const firstRun = await engine.runPipeline("pipe_resume_1");
      assert.equal(firstRun.pipeline.status, "outcome_unknown");
      assert.equal(cloudInvocations.s1_ext, 1);
      assert.equal(cloudInvocations.s2_edit, 1);

      // Verify R06 SubmissionGuardLedger recorded outcome_unknown!
      const guardLedger = new SubmissionGuardLedger(db);
      const editLifecycle = guardLedger.getStepLifecycle("pipe_resume_1", "s2_edit");
      assert.ok(editLifecycle);
      assert.equal(editLifecycle.submissionPhase, "outcome_unknown");
      assert.equal(editLifecycle.remoteRef, "wf_edit_lost");

      // Attempt 2: Calling resume MUST NOT blindly resubmit outcome_unknown step or regenerate s1_ext!
      const blockedResume = await engine.resumeVideoEditPipeline("pipe_resume_1");
      assert.equal(blockedResume.pipeline.status, "outcome_unknown");
      assert.equal(blockedResume.skippedCompletedSteps, 1);
      assert.equal(blockedResume.regeneratedExistingClips, 0);
      assert.equal(cloudInvocations.s1_ext, 1);
      assert.equal(cloudInvocations.s2_edit, 1);

      // Cancel keeps unknown step as outcome_unknown (cancel does not imply refund!)
      const afterCancel = engine.cancelVideoEditPipeline("pipe_resume_1", "暂时取消导出");
      assert.equal(afterCancel.status, "outcome_unknown");
      assert.equal(afterCancel.steps[1]!.status, "outcome_unknown");
      assert.equal(afterCancel.steps[2]!.status, "cancelled");

      // Reconcile s2_edit via verified redownload (zero regeneration!)
      shouldDisconnectEdit = false;
      const reconciled = engine.reconcileUnknownStep("pipe_resume_1", "s2_edit", {
        outcome: "attach_verified_download",
        outputBytes: editMp4,
        remoteRef: "wf_edit_lost",
        creditsUsed: 20,
        durationSeconds: 5,
      });
      assert.equal(reconciled.steps[1]!.status, "completed");
      assert.equal(cloudInvocations.s2_edit, 1); // ZERO blind resubmit!

      // Attempt 3: Resume hits simulated export failure -> s1_ext and s2_edit skipped!
      const exportFailRun = await engine.resumeVideoEditPipeline("pipe_resume_1");
      assert.equal(exportFailRun.pipeline.status, "failed");
      assert.equal(exportFailRun.pipeline.steps[2]!.status, "failed");
      assert.equal(exportFailRun.skippedCompletedSteps, 2);
      assert.equal(exportFailRun.regeneratedExistingClips, 0);
      assert.equal(cloudInvocations.s1_ext, 1);
      assert.equal(cloudInvocations.s2_edit, 1);

      // Attempt 4: Resume after transient export failure succeeds! Both cloud clips untouched!
      const finalRun = await engine.resumeVideoEditPipeline("pipe_resume_1");
      assert.equal(finalRun.pipeline.status, "completed");
      assert.equal(finalRun.skippedCompletedSteps, 2);
      assert.equal(finalRun.regeneratedExistingClips, 0);
      assert.equal(cloudInvocations.s1_ext, 1);
      assert.equal(cloudInvocations.s2_edit, 1);
      assert.equal(finalRun.pipeline.originalSha256, origSha);
      assert.equal(finalRun.pipeline.originalPreserved, true);
      assert.ok(finalRun.pipeline.exportedDeliverablePath);
    } finally {
      cleanup();
    }
  });

  it("never fakes cloud success when no cloudExecutor is configured", async () => {
    const { db, dir, cleanup } = makeTempDb();
    try {
      const future = new Date(Date.now() + 3600_000).toISOString();
      const origMp4 = encodeValidMp4({ seed: 7, durationSeconds: 5 });
      const fp = computeFlowVideoEditSpecFingerprint({
        operation: "video_extend",
        sourceVersionId: "v0",
        aspect: "16:9",
        durationSeconds: 5,
        segments: 1,
      });

      const engine = new FlowVideoEditPipelineEngine({
        db,
        storageRootDir: path.join(dir, "r18-offline"),
        cloudExecutor: null,
      });
      engine.createPipeline({
        pipelineId: "pipe_offline_1",
        projectId: "global",
        title: "离线边界校验",
        originalBytes: origMp4,
        originalVersionId: "v0",
        steps: [
          {
            stepId: "s_ext_offline",
            kind: "video_extend",
            sourceVersionId: "v0",
            prompt: "extend offline",
            aspect: "16:9",
            durationSeconds: 5,
            segments: 1,
            quote: {
              quoteId: "q_ext_offline",
              quoteKind: "independent_extend_quote",
              operation: "video_extend",
              sourceVersionId: "v0",
              specFingerprint: fp,
              quotedCredits: 15,
              authorizedMaxCredits: 20,
              expiresAt: future,
            },
          },
        ],
      });

      const res = await engine.runPipeline("pipe_offline_1");
      assert.equal(res.pipeline.status, "failed");
      assert.equal(res.pipeline.liveOnlineVerified, false);
      assert.equal(res.pipeline.steps[0]!.errorCode, "ADAPTER_UNAVAILABLE");
      assert.equal(res.pipeline.originalPreserved, true);
    } finally {
      cleanup();
    }
  });
});
