import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FlowMultiAssetVideoRunner,
  assertFlowArgsMatchRealContract,
  buildRealFlowMultiAssetVideoArgv,
  encodeValidMp4,
  encodeValidPng,
  previewFlowMultiAssetVideoInputs,
  verifyAuthorizedAssetPath,
  type FlowMultiAssetUploader,
  type FlowRealCliExecutor,
} from "../../src/adapters/index.js";
import {
  FlowVideoDraftClientTracker,
  detectSensitivePatterns,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTestPng(dir: string, name: string, seed: number, width = 64, height = 64): string {
  const full = path.join(dir, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, encodeValidPng(width, height, seed));
  return full;
}

describe("R17 (#65) Flow multi-asset video (i2v / first_last_frame / r2v)", () => {
  it("builds exact real gflow-cli 0.124.0 argv for all 3 modes passing R03 assertFlowArgsMatchRealContract with ZERO t2v downgrade", () => {
    const tmpRoot = makeTempDir("ai-hub-r17-argv-");
    try {
      const authDir = path.join(tmpRoot, "authorized");
      const startImg = writeTestPng(authDir, "start.png", 1, 128, 72);
      const endImg = writeTestPng(authDir, "end.png", 2, 128, 72);
      const ref1 = writeTestPng(authDir, "hero.png", 3, 96, 96);
      const ref2 = writeTestPng(authDir, "bg.png", 4, 96, 96);

      // 1. i2v (single start frame)
      const pI2v = previewFlowMultiAssetVideoInputs({
        mode: "i2v",
        draftId: "draft-a",
        prompt: "camera slowly pushes in",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "draft-a" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
      });
      assert.equal(pI2v.ok, true);
      assert.equal(pI2v.cliSubcommand, "i2v");
      assert.equal(pI2v.downgradedToT2v, false);
      assert.equal(pI2v.generateCalls, 0);
      assert.ok(pI2v.cliArgvPreview);
      assert.equal(pI2v.cliArgvPreview[0], "video");
      assert.equal(pI2v.cliArgvPreview[1], "i2v");
      assert.equal(pI2v.cliArgvPreview[2], "camera slowly pushes in");
      assert.ok(pI2v.cliArgvPreview.includes("--initial-frame"));
      assert.equal(pI2v.cliArgvPreview.includes("--end-frame"), false);
      assert.equal(pI2v.cliArgvPreview.includes("--start-frame"), false);
      assert.equal(pI2v.cliArgvPreview.includes("--input-mode"), false);
      assert.equal(pI2v.cliArgvPreview.includes("--provider"), false);
      assert.equal(pI2v.cliArgvPreview.includes("--pool"), false);
      assert.doesNotThrow(() => assertFlowArgsMatchRealContract(pI2v.cliArgvPreview!));

      // 2. first_last_frame (start + end frame)
      const pFlf = previewFlowMultiAssetVideoInputs({
        mode: "first_last_frame",
        draftId: "draft-b",
        prompt: "smooth transition dawn to dusk",
        assets: [
          { role: "initial_frame", filePath: startImg, draftId: "draft-b" },
          { role: "end_frame", filePath: endImg, draftId: "draft-b" },
        ],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 60,
        lastCheckedSpecFingerprint: pI2v.limitCheck.specFingerprint,
      });
      assert.equal(pFlf.ok, true);
      assert.equal(pFlf.cliSubcommand, "i2v");
      assert.equal(pFlf.downgradedToT2v, false);
      assert.equal(pFlf.limitCheck.staleSpecInvalidated, true); // mode switch forced 5-dim re-check!
      assert.equal(pFlf.limitCheck.recheckRequired, true);
      assert.notEqual(pFlf.limitCheck.specFingerprint, pI2v.limitCheck.specFingerprint);
      assert.ok(pFlf.cliArgvPreview!.includes("--initial-frame"));
      assert.ok(pFlf.cliArgvPreview!.includes("--end-frame"));
      assert.doesNotThrow(() => assertFlowArgsMatchRealContract(pFlf.cliArgvPreview!));

      // 3. r2v (character/reference assets)
      const pR2v = previewFlowMultiAssetVideoInputs({
        mode: "r2v",
        draftId: "draft-c",
        prompt: "hero walks through ancient courtyard",
        assets: [
          { role: "reference", filePath: ref1, draftId: "draft-c", label: "主角" },
          { role: "reference", filePath: ref2, draftId: "draft-c", label: "庭院" },
        ],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 60,
        lastCheckedSpecFingerprint: pFlf.limitCheck.specFingerprint,
        referenceEntityIds: ["ent_hero_1"],
        referenceEntityNames: ["Hero"],
      });
      assert.equal(pR2v.ok, true);
      assert.equal(pR2v.cliSubcommand, "r2v");
      assert.equal(pR2v.downgradedToT2v, false);
      assert.equal(pR2v.limitCheck.staleSpecInvalidated, true);
      assert.equal(pR2v.cliArgvPreview![0], "video");
      assert.equal(pR2v.cliArgvPreview![1], "r2v");
      assert.equal(pR2v.cliArgvPreview!.filter((x) => x === "--ref").length, 2);
      assert.ok(pR2v.cliArgvPreview!.includes("--reference-entity"));
      assert.ok(pR2v.cliArgvPreview!.includes("--reference-entity-name"));
      assert.doesNotThrow(() => assertFlowArgsMatchRealContract(pR2v.cliArgvPreview!));

      // Direct argv builder verifies real dimensions & exact SHA-256 preserved
      assert.equal(pR2v.assets[0]!.width, 96);
      assert.equal(pR2v.assets[0]!.height, 96);
      assert.equal(pR2v.assets[0]!.sha256.length, 64);

      const rebuilt = buildRealFlowMultiAssetVideoArgv({
        mode: "r2v",
        prompt: "hero walks",
        assets: pR2v.assets,
        model: "omni-1.2-flash",
        aspect: "16:9",
        resolution: "720p",
        durationSeconds: 5,
        count: 1,
        maxCredits: 36,
        outDir: path.join(tmpRoot, "out"),
      });
      assert.equal(rebuilt[1], "r2v");
      assert.notEqual(rebuilt[1], "t2v");
      assert.equal(detectSensitivePatterns(pR2v.summaryNote).length, 0);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("enforces strict draft isolation, rejects unauthorized dirs, traversal, symlink escapes, and invalid combos with ZERO generateCalls", async () => {
    const tmpRoot = makeTempDir("ai-hub-r17-security-");
    const db = new HubDatabase(":memory:");
    try {
      const authDir = path.join(tmpRoot, "authorized");
      const secretDir = path.join(tmpRoot, "outside");
      const startImg = writeTestPng(authDir, "start.png", 10, 64, 64);
      const foreignImg = writeTestPng(authDir, "foreign.png", 11, 64, 64);
      const outsideImg = writeTestPng(secretDir, "outside.png", 12, 64, 64);

      // Try creating a symlink inside authorized pointing outside (Windows may require fallback skip if unprivileged)
      const escapeLinkPath = path.join(authDir, "escape-link.png");
      let symlinkCreated = false;
      try {
        fs.symlinkSync(outsideImg, escapeLinkPath, "file");
        symlinkCreated = true;
      } catch {
        // Unprivileged Windows environments may disallow file symlinks; traversal + outside dir still verified
      }

      let execCalls = 0;
      const countingExecutor: FlowRealCliExecutor = {
        async run() {
          execCalls += 1;
          return { exitCode: 0, stdout: "{}", stderr: "", timedOut: false };
        },
      };
      const runner = new FlowMultiAssetVideoRunner({
        db,
        managedRootDir: path.join(tmpRoot, "managed"),
        outRootDir: path.join(tmpRoot, "out"),
        executablePath: "gflow-mock",
        executor: countingExecutor,
      });

      // 1. Foreign draft bleed blocked
      const bleedRes = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "first_last_frame",
        draftId: "draft-current",
        prompt: "transition",
        assets: [
          { role: "initial_frame", filePath: startImg, draftId: "draft-current" },
          { role: "end_frame", filePath: foreignImg, draftId: "draft-other" },
        ],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 60,
      });
      assert.equal(bleedRes.ok, false);
      assert.equal(bleedRes.errorCode, "DRAFT_BLEED_BLOCKED");
      assert.equal(bleedRes.preview.foreignDraftBlockedCount, 1);
      assert.equal(bleedRes.generateCalls, 0);
      assert.equal(execCalls, 0);

      // 2. Unauthorized directory blocked
      const unauthRes = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "i2v",
        draftId: "draft-current",
        prompt: "move",
        assets: [{ role: "initial_frame", filePath: outsideImg, draftId: "draft-current" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 60,
      });
      assert.equal(unauthRes.ok, false);
      assert.equal(unauthRes.errorCode, "ASSET_UNAUTHORIZED");
      assert.equal(unauthRes.generateCalls, 0);
      assert.equal(execCalls, 0);

      // 3. Explicit traversal segment blocked
      const traversalCheck = verifyAuthorizedAssetPath(
        path.join(authDir, "..", "outside", "outside.png"),
        [authDir],
      );
      assert.equal(traversalCheck.ok, false);

      // 4. Symlink escape blocked (if host allowed creating symlink)
      if (symlinkCreated) {
        const symCheck = verifyAuthorizedAssetPath(escapeLinkPath, [authDir]);
        assert.equal(symCheck.ok, false);
      }

      // 5. Missing end frame in first_last_frame blocked
      const missingEnd = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "first_last_frame",
        draftId: "draft-current",
        prompt: "transition",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "draft-current" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 60,
      });
      assert.equal(missingEnd.ok, false);
      assert.equal(missingEnd.errorCode, "INVALID_INPUT");
      assert.equal(missingEnd.generateCalls, 0);
      assert.equal(execCalls, 0);

      // 6. Identical start & end frame rejected
      const dupEnd = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "first_last_frame",
        draftId: "draft-current",
        prompt: "transition",
        assets: [
          { role: "initial_frame", filePath: startImg, draftId: "draft-current" },
          { role: "end_frame", filePath: startImg, draftId: "draft-current" },
        ],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 60,
      });
      assert.equal(dupEnd.ok, false);
      assert.equal(dupEnd.errorCode, "INVALID_INPUT");
      assert.equal(dupEnd.generateCalls, 0);
      assert.equal(execCalls, 0);

      // 7. Unsupported resolution (1080p) & restricted single pool blocked
      const badRes = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "i2v",
        draftId: "draft-current",
        prompt: "move",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "draft-current" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "1080p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 60,
      });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.errorCode, "INVALID_INPUT");
      assert.equal(badRes.generateCalls, 0);

      const poolBlocked = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "i2v",
        draftId: "draft-current",
        prompt: "move",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "draft-current" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 60,
        onlyPool: "daily_flow_credits",
      });
      assert.equal(poolBlocked.ok, false);
      assert.equal(poolBlocked.errorCode, "CREDIT_POOL_UNVERIFIABLE");
      assert.equal(poolBlocked.generateCalls, 0);
      assert.equal(execCalls, 0);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("guarantees generateCalls=0 when pre-generation upload fails", async () => {
    const tmpRoot = makeTempDir("ai-hub-r17-upload-fail-");
    const db = new HubDatabase(":memory:");
    try {
      const authDir = path.join(tmpRoot, "authorized");
      const startImg = writeTestPng(authDir, "start.png", 20, 64, 64);

      let execCalls = 0;
      const executor: FlowRealCliExecutor = {
        async run() {
          execCalls += 1;
          return { exitCode: 0, stdout: "{}", stderr: "", timedOut: false };
        },
      };
      const failingUploader: FlowMultiAssetUploader = {
        async upload() {
          return { ok: false, errorMessage: "模拟上传网络中断" };
        },
      };

      const runner = new FlowMultiAssetVideoRunner({
        db,
        managedRootDir: path.join(tmpRoot, "managed"),
        outRootDir: path.join(tmpRoot, "out"),
        executablePath: "gflow-mock",
        executor,
        uploader: failingUploader,
      });

      const res = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "i2v",
        draftId: "draft-upload",
        prompt: "slow pan",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "draft-upload" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
        requestKey: "r17-upload-fail",
      });
      assert.equal(res.ok, false);
      assert.equal(res.errorCode, "UPLOAD_FAILED");
      assert.equal(res.submissionPhase, "unsubmitted");
      assert.equal(res.uploadCalls, 1);
      assert.equal(res.generateCalls, 0);
      assert.equal(execCalls, 0);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("retrieves playable MP4 with mediaId & input SHA-256 provenance across all 3 modes, rejects remote t2v downgrade, and locks timeout via R06", async () => {
    const tmpRoot = makeTempDir("ai-hub-r17-run-");
    const db = new HubDatabase(":memory:");
    try {
      const authDir = path.join(tmpRoot, "authorized");
      const startImg = writeTestPng(authDir, "start.png", 31, 128, 72);
      const endImg = writeTestPng(authDir, "end.png", 32, 128, 72);
      const ref1 = writeTestPng(authDir, "char.png", 33, 96, 96);

      const recordedArgvs: string[][] = [];
      let behavior: "normal" | "downgrade_t2v" | "missing_hash" | "timeout" = "normal";

      const executor: FlowRealCliExecutor = {
        async run(req) {
          recordedArgvs.push([...req.argv]);
          if (behavior === "timeout") {
            return { exitCode: null, stdout: "", stderr: "timed out", timedOut: true };
          }
          const outDir = req.argv[req.argv.indexOf("--out-dir") + 1]!;
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(
            path.join(outDir, "clip.mp4"),
            encodeValidMp4({ durationSeconds: 5, width: 1280, height: 720, seed: 42 }),
          );

          const modeCmd = req.argv[1]!;
          const inputShaList =
            modeCmd === "r2v"
              ? [previewRefHash]
              : req.argv.includes("--end-frame")
                ? [previewStartHash, previewEndHash]
                : [previewStartHash];

          return {
            exitCode: 0,
            stdout: JSON.stringify({
              media_id: `media_${modeCmd}_${recordedArgvs.length}`,
              out_file: "clip.mp4",
              mode: behavior === "downgrade_t2v" ? "t2v" : modeCmd,
              referenced_input_sha256s: behavior === "missing_hash" ? [] : inputShaList,
              credits_used: modeCmd === "r2v" ? 36 : 24,
              settlement_status: "settled",
            }),
            stderr: "",
            timedOut: false,
          };
        },
      };

      const previewStartHash = previewFlowMultiAssetVideoInputs({
        mode: "i2v",
        draftId: "d",
        prompt: "p",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
      }).assets[0]!.sha256;
      const previewEndHash = previewFlowMultiAssetVideoInputs({
        mode: "i2v",
        draftId: "d",
        prompt: "p",
        assets: [{ role: "initial_frame", filePath: endImg, draftId: "d" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
      }).assets[0]!.sha256;
      const previewRefHash = previewFlowMultiAssetVideoInputs({
        mode: "r2v",
        draftId: "d",
        prompt: "p",
        assets: [{ role: "reference", filePath: ref1, draftId: "d" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
      }).assets[0]!.sha256;

      const runner = new FlowMultiAssetVideoRunner({
        db,
        managedRootDir: path.join(tmpRoot, "managed"),
        outRootDir: path.join(tmpRoot, "out"),
        executablePath: "gflow-mock",
        executor,
      });

      // Success across all 3 modes
      const r1 = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "i2v",
        draftId: "d1",
        prompt: "pan left",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d1" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
        requestKey: "r17-ok-i2v",
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.downgradedToT2v, false);
      assert.equal(r1.playableVerified, true);
      assert.equal(r1.durationVerifiedSeconds, 5);
      assert.equal(r1.resolutionVerified, "1280x720");
      assert.deepEqual(r1.referencedInputSha256s, [previewStartHash]);

      const r2 = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "first_last_frame",
        draftId: "d2",
        prompt: "morph",
        assets: [
          { role: "initial_frame", filePath: startImg, draftId: "d2" },
          { role: "end_frame", filePath: endImg, draftId: "d2" },
        ],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
        requestKey: "r17-ok-flf",
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.downgradedToT2v, false);
      assert.equal(r2.referencedInputSha256s.length, 2);

      const r3 = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "r2v",
        draftId: "d3",
        prompt: "walk",
        assets: [{ role: "reference", filePath: ref1, draftId: "d3" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
        requestKey: "r17-ok-r2v",
      });
      assert.equal(r3.ok, true);
      assert.equal(r3.downgradedToT2v, false);
      assert.deepEqual(r3.referencedInputSha256s, [previewRefHash]);

      // Reject silent remote downgrade to t2v
      behavior = "downgrade_t2v";
      const dg = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "i2v",
        draftId: "d4",
        prompt: "pan",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d4" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
        requestKey: "r17-downgrade-t2v",
      });
      assert.equal(dg.ok, false);
      assert.equal(dg.errorCode, "DOWNGRADE_DETECTED");
      assert.equal(dg.downgradedToT2v, true);
      assert.equal(dg.submissionPhase, "outcome_unknown");

      // Reject remote receipt missing uploaded input SHA-256 hashes
      behavior = "missing_hash";
      const mh = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "r2v",
        draftId: "d5",
        prompt: "walk",
        assets: [{ role: "reference", filePath: ref1, draftId: "d5" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
        requestKey: "r17-missing-hash",
      });
      assert.equal(mh.ok, false);
      assert.equal(mh.errorCode, "DOWNGRADE_DETECTED");
      assert.equal(mh.submissionPhase, "outcome_unknown");

      // Timeout -> outcome_unknown + R06 anti-resubmit
      behavior = "timeout";
      const beforeTimeoutCount = recordedArgvs.length;
      const to = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "i2v",
        draftId: "d6",
        prompt: "fade",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d6" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
        requestKey: "r17-timeout-key",
      });
      assert.equal(to.ok, false);
      assert.equal(to.timedOut, true);
      assert.equal(to.submissionPhase, "outcome_unknown");
      assert.equal(recordedArgvs.length, beforeTimeoutCount + 1);

      const retry = await runner.runMultiAssetVideo({
        projectId: "proj-r17",
        mode: "i2v",
        draftId: "d6",
        prompt: "fade",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d6" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 50,
        requestKey: "r17-timeout-key",
      });
      assert.equal(retry.ok, false);
      assert.equal(retry.deduplicated, true);
      assert.equal(retry.generateCalls, 0);
      assert.equal(recordedArgvs.length, beforeTimeoutCount + 1); // ZERO duplicate generation!
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("Issue #81 Stage 05: enforces tracker race guards, SQLite scoped previews, previewId drift/expiry/file-SHA checks, and pre-idempotency executor check", async () => {
    const tmpRoot = makeTempDir("ai-hub-r17-stage05-");
    const db = new HubDatabase(":memory:");
    try {
      const authDir = path.join(tmpRoot, "authorized");
      const startImg = writeTestPng(authDir, "start.png", 51, 96, 64);
      const endImg = writeTestPng(authDir, "end.png", 52, 96, 64);

      // 1. Client tracker pure state-machine guards
      const tracker = new FlowVideoDraftClientTracker();
      const key1 = {
        projectId: "proj-a",
        accountAlias: "acct-1",
        mode: "i2v" as const,
        draftId: "d1",
        prompt: "p1",
        model: "omni-1.2-flash",
        aspect: "16:9",
        resolution: "720p",
        durationSeconds: 5,
        count: 1,
        authorizedInputDirs: [authDir],
        authorizedMaxCredits: 40,
        onlyPool: null,
        assets: [{ role: "initial_frame" as const, filePath: startImg }],
      };
      const tok1 = tracker.beginPreviewRequest(key1);
      const key2 = {
        ...key1,
        mode: "first_last_frame" as const,
        assets: [
          { role: "initial_frame" as const, filePath: startImg },
          { role: "end_frame" as const, filePath: endImg },
        ],
      };
      const editInfo = tracker.markEdited(key2);
      assert.equal(editInfo.changed, true);
      assert.equal(editInfo.dirty, true);
      const tok2 = tracker.beginPreviewRequest(key2);
      const p1Raw = previewFlowMultiAssetVideoInputs({
        ...key1,
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d1" }],
      });
      const p2Raw = previewFlowMultiAssetVideoInputs({
        ...key2,
        assets: [
          { role: "initial_frame", filePath: startImg, draftId: "d1" },
          { role: "end_frame", filePath: endImg, draftId: "d1" },
        ],
      });
      // R2 finishes first -> accepted, clears dirty
      assert.equal(tracker.applyPreviewResponse(tok2, p2Raw).accepted, true);
      assert.equal(tracker.isDirty(), false);
      // R1 arrives late (success) -> MUST be ignored
      assert.equal(tracker.applyPreviewResponse(tok1, p1Raw).accepted, false);
      assert.equal(tracker.getAcceptedPreview()?.mode, "first_last_frame");
      // R1 arrives late (error) -> MUST be ignored
      assert.equal(tracker.applyPreviewError(tok1).accepted, false);
      // Snapshot preview cross-project / cross-account / cross-draft / fingerprint drift rejected
      assert.equal(
        tracker.canAcceptSnapshotPreview(
          { ...p2Raw, projectId: "proj-b", accountAlias: "acct-1" },
          key2,
        ),
        false,
      );
      assert.equal(
        tracker.canAcceptSnapshotPreview(
          { ...p2Raw, projectId: "proj-a", accountAlias: "acct-2" },
          key2,
        ),
        false,
      );
      assert.equal(
        tracker.canAcceptSnapshotPreview(
          { ...p2Raw, projectId: "proj-a", accountAlias: "acct-1", draftId: "d-other" },
          key2,
        ),
        false,
      );
      assert.equal(
        tracker.canAcceptSnapshotPreview(
          { ...p2Raw, projectId: "proj-a", accountAlias: "acct-1", inputFingerprint: "fvd_tampered" },
          key2,
        ),
        false,
      );

      // 2. Scoped SQLite previews + previewId verification BEFORE idempotency lock
      let nowMs = Date.parse("2026-12-30T10:00:00.000Z");
      let execCalls = 0;
      const startHash = previewFlowMultiAssetVideoInputs({
        mode: "i2v",
        draftId: "d",
        prompt: "p",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
      }).assets[0]!.sha256;

      const runnerNoExec = new FlowMultiAssetVideoRunner({
        db,
        managedRootDir: path.join(tmpRoot, "managed-noexec"),
        outRootDir: path.join(tmpRoot, "out-noexec"),
        executablePath: null,
        executor: null,
        now: () => new Date(nowMs),
      });
      const unavail = await runnerNoExec.runMultiAssetVideo({
        projectId: "proj-a",
        accountAlias: "acct-1",
        mode: "i2v",
        draftId: "d1",
        prompt: "camera pan",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d1" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
        requestKey: "stage05-reuse-after-guard",
      });
      assert.equal(unavail.ok, false);
      assert.equal(unavail.errorCode, "ADAPTER_UNAVAILABLE");
      assert.equal(runnerNoExec.getLifecycle(unavail.jobId, "multi_video_1", "proj-a"), null);

      const runner = new FlowMultiAssetVideoRunner({
        db,
        managedRootDir: path.join(tmpRoot, "managed"),
        outRootDir: path.join(tmpRoot, "out"),
        executablePath: "gflow-mock",
        executor: {
          async run(req) {
            execCalls += 1;
            const outDir = req.argv[req.argv.indexOf("--out-dir") + 1]!;
            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(
              path.join(outDir, "ok.mp4"),
              encodeValidMp4({ durationSeconds: 5, width: 1280, height: 720, seed: 7 }),
            );
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                media_id: `media_s05_${execCalls}`,
                out_file: "ok.mp4",
                mode: "i2v",
                referenced_input_sha256s: [startHash],
                credits_used: 24,
                settlement_status: "settled",
              }),
              stderr: "",
              timedOut: false,
            };
          },
        },
        now: () => new Date(nowMs),
      });

      const prevA = runner.previewInputs({
        projectId: "proj-a",
        accountAlias: "acct-1",
        mode: "i2v",
        draftId: "d1",
        prompt: "camera pan",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d1" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
        ttlMs: 60_000,
      });
      assert.ok(prevA.previewId);
      assert.ok(runner.getLastPreview({ projectId: "proj-a", accountAlias: "acct-1" }));
      assert.equal(runner.getLastPreview({ projectId: "proj-b", accountAlias: "acct-1" }), null);
      assert.equal(runner.getLastPreview({ projectId: "proj-a", accountAlias: "acct-2" }), null);

      // Cross-project preview reuse rejected without locking idempotency key
      const crossProj = await runner.runMultiAssetVideo({
        projectId: "proj-b",
        accountAlias: "acct-1",
        previewId: prevA.previewId!,
        mode: "i2v",
        draftId: "d1",
        prompt: "camera pan",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d1" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
        requestKey: "stage05-reuse-after-guard",
      });
      assert.equal(crossProj.ok, false);
      assert.equal(crossProj.errorCode, "POLICY_CONFLICT");
      assert.equal(execCalls, 0);

      // Prompt drift rejected without locking idempotency key
      const drifted = await runner.runMultiAssetVideo({
        projectId: "proj-a",
        accountAlias: "acct-1",
        previewId: prevA.previewId!,
        mode: "i2v",
        draftId: "d1",
        prompt: "camera pan CHANGED",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d1" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
        requestKey: "stage05-reuse-after-guard",
      });
      assert.equal(drifted.ok, false);
      assert.equal(drifted.errorCode, "POLICY_CONFLICT");
      assert.equal(execCalls, 0);

      // Matching previewId succeeds using the SAME requestKey (proves earlier guards did not lock it)
      const okRun = await runner.runMultiAssetVideo({
        projectId: "proj-a",
        accountAlias: "acct-1",
        previewId: prevA.previewId!,
        mode: "i2v",
        draftId: "d1",
        prompt: "camera pan",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d1" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
        requestKey: "stage05-reuse-after-guard",
      });
      assert.equal(okRun.ok, true);
      assert.equal(execCalls, 1);

      // Expired previewId rejected with zero execution
      const expPrev = runner.previewInputs({
        projectId: "proj-a",
        accountAlias: "acct-1",
        mode: "i2v",
        draftId: "d2",
        prompt: "sunset",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d2" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
        ttlMs: 10_000,
      });
      nowMs += 20_000;
      const expiredRun = await runner.runMultiAssetVideo({
        projectId: "proj-a",
        accountAlias: "acct-1",
        previewId: expPrev.previewId!,
        mode: "i2v",
        draftId: "d2",
        prompt: "sunset",
        assets: [{ role: "initial_frame", filePath: startImg, draftId: "d2" }],
        authorizedInputDirs: [authDir],
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 40,
        requestKey: "stage05-expired-key",
      });
      assert.equal(expiredRun.ok, false);
      assert.equal(expiredRun.errorCode, "POLICY_CONFLICT");
      assert.equal(execCalls, 1);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
