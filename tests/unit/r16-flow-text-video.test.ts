import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { assertFlowArgsMatchRealContract } from "../../src/adapters/flow/command-contract.js";
import {
  FLOW_VIDEO_0_124_0_ASPECTS,
  FLOW_VIDEO_0_124_0_INPUT_MODES,
  FLOW_VIDEO_0_124_0_MODELS,
  FLOW_VIDEO_0_124_0_RESOLUTIONS,
  FlowRealTextToVideoRunner,
  buildRealFlowVideoT2vArgv,
  computeFlowVideo5DimSpecKey,
  encodeValidMp4,
  encodeValidWebm,
  evaluateFlowVideoLimitAndPoolGuard,
  extractMp4StreamMetadata,
  inspectPlayableVideoFile,
  verifyFlowVideoPreSubmitCliContract,
  type FlowRealCliExecutor,
} from "../../src/adapters/index.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("R16 (#64) Flow text-to-video real gflow-cli 0.124.0 contract & guards", () => {
  it("computes unique 5-dim specKey & fingerprint and invalidates stale check on ANY parameter change", () => {
    const base = computeFlowVideo5DimSpecKey({
      model: "omni-1.2-flash",
      durationSeconds: 5,
      resolution: "720p",
      count: 1,
      inputMode: "t2v",
      aspect: "16:9",
    });

    const variants = [
      computeFlowVideo5DimSpecKey({ model: "omni-1.2", durationSeconds: 5, resolution: "720p", count: 1, inputMode: "t2v", aspect: "16:9" }),
      computeFlowVideo5DimSpecKey({ model: "omni-1.2-flash", durationSeconds: 8, resolution: "720p", count: 1, inputMode: "t2v", aspect: "16:9" }),
      computeFlowVideo5DimSpecKey({ model: "omni-1.2-flash", durationSeconds: 5, resolution: "360p", count: 1, inputMode: "t2v", aspect: "16:9" }),
      computeFlowVideo5DimSpecKey({ model: "omni-1.2-flash", durationSeconds: 5, resolution: "720p", count: 2, inputMode: "t2v", aspect: "16:9" }),
      computeFlowVideo5DimSpecKey({ model: "omni-1.2-flash", durationSeconds: 5, resolution: "720p", count: 1, inputMode: "i2v", aspect: "16:9" }),
      computeFlowVideo5DimSpecKey({ model: "omni-1.2-flash", durationSeconds: 5, resolution: "720p", count: 1, inputMode: "t2v", aspect: "9:16" }),
    ];

    const fingerprints = new Set([base.specFingerprint]);
    for (const v of variants) {
      assert.notEqual(v.specKey, base.specKey);
      assert.notEqual(v.specFingerprint, base.specFingerprint);
      assert.equal(fingerprints.has(v.specFingerprint), false);
      fingerprints.add(v.specFingerprint);
    }

    // Passing stale fingerprint into evaluateFlowVideoLimitAndPoolGuard flags staleSpecInvalidated
    const rechecked = evaluateFlowVideoLimitAndPoolGuard({
      model: "omni-1.2-flash",
      durationSeconds: 8,
      resolution: "720p",
      count: 1,
      inputMode: "t2v",
      aspect: "16:9",
      authorizedMaxCredits: 100,
      lastCheckedSpecFingerprint: base.specFingerprint,
    });
    assert.equal(rechecked.ok, true);
    assert.equal(rechecked.staleSpecInvalidated, true);
    assert.equal(rechecked.recheckRequired, true);
    assert.notEqual(rechecked.specFingerprint, base.specFingerprint);
  });

  it("builds ONLY real 0.124.0 video t2v argv passing R03 assertFlowArgsMatchRealContract", () => {
    assert.deepEqual([...FLOW_VIDEO_0_124_0_MODELS], [
      "omni-1.2-flash",
      "omni-1.2",
      "veo-lite",
      "veo-lite-lp",
    ]);
    assert.deepEqual([...FLOW_VIDEO_0_124_0_RESOLUTIONS], ["360p", "720p"]);
    assert.deepEqual([...FLOW_VIDEO_0_124_0_ASPECTS], ["9:16", "16:9"]);
    assert.deepEqual([...FLOW_VIDEO_0_124_0_INPUT_MODES], [
      "t2v",
      "i2v",
      "first_last_frame",
      "r2v",
    ]);

    const argv = buildRealFlowVideoT2vArgv({
      prompt: "sunset over quiet lake",
      model: "omni-1.2-flash",
      aspect: "16:9",
      resolution: "720p",
      durationSeconds: 5,
      count: 1,
      maxCredits: 24,
      outDir: "outputs/flow-t2v",
    });

    assert.equal(argv[0], "video");
    assert.equal(argv[1], "t2v");
    assert.equal(argv[2], "sunset over quiet lake"); // positional prompt!
    assert.ok(argv.includes("--max-credits"));
    assert.ok(argv.includes("--out-dir"));
    assert.ok(argv.includes("--json"));
    assert.equal(argv[argv.indexOf("--duration") + 1], "5"); // plain numeric string matching 0.124.0 fixture

    // ZERO forbidden legacy/fake flags or commands
    for (const forbidden of ["--provider", "--pool", "--item-index", "--idempotency-key", "--prompt", "-o", "--output", "quote"]) {
      assert.equal(argv.includes(forbidden), false, `Forbidden token leaked: ${forbidden}`);
    }

    assert.doesNotThrow(() => assertFlowArgsMatchRealContract(argv));
  });

  it("rejects hallucinated 0.2 models (veo-3-fast), 1080p, 1:1, and fake video quote / --pool / --provider", () => {
    const badModel = evaluateFlowVideoLimitAndPoolGuard({
      model: "veo-3-fast",
      durationSeconds: 5,
      resolution: "720p",
      count: 1,
      inputMode: "t2v",
      aspect: "16:9",
      authorizedMaxCredits: 50,
    });
    assert.equal(badModel.ok, false);
    assert.equal(badModel.guardCode, "INVALID_INPUT");
    assert.equal(badModel.paidApiFallbackAllowed, false);

    const badRes = evaluateFlowVideoLimitAndPoolGuard({
      model: "omni-1.2-flash",
      durationSeconds: 5,
      resolution: "1080p",
      count: 1,
      inputMode: "t2v",
      aspect: "16:9",
      authorizedMaxCredits: 50,
    });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.guardCode, "INVALID_INPUT");

    const badAspect = evaluateFlowVideoLimitAndPoolGuard({
      model: "omni-1.2-flash",
      durationSeconds: 5,
      resolution: "720p",
      count: 1,
      inputMode: "t2v",
      aspect: "1:1",
      authorizedMaxCredits: 50,
    });
    assert.equal(badAspect.ok, false);
    assert.equal(badAspect.guardCode, "INVALID_INPUT");

    assert.throws(() => assertFlowArgsMatchRealContract(["video", "quote", "--model", "omni-1.2-flash"]));
    assert.throws(() =>
      assertFlowArgsMatchRealContract(["video", "t2v", "hello", "--pool", "daily_flow_credits"]),
    );
    assert.throws(() =>
      assertFlowArgsMatchRealContract(["video", "t2v", "hello", "--provider", "flow"]),
    );
  });

  it("blocks over-limit, unknown-price (11-15s), and unprovable single-pool restrictions with ZERO API fallback", async () => {
    const tmpRoot = makeTempDir("ai-hub-r16-guard-");
    try {
      // Unknown price (15s) -> COST_UNKNOWN
      const unknownPrice = evaluateFlowVideoLimitAndPoolGuard({
        model: "omni-1.2-flash",
        durationSeconds: 15,
        resolution: "720p",
        count: 1,
        inputMode: "t2v",
        aspect: "16:9",
        authorizedMaxCredits: 500,
      });
      assert.equal(unknownPrice.ok, false);
      assert.equal(unknownPrice.guardCode, "COST_UNKNOWN");
      assert.equal(unknownPrice.cliArgvPreview, null);
      assert.equal(unknownPrice.paidApiFallbackAllowed, false);

      // Over independent limit -> BUDGET_BLOCKED
      const overCap = evaluateFlowVideoLimitAndPoolGuard({
        model: "omni-1.2",
        durationSeconds: 5,
        resolution: "720p",
        count: 2,
        inputMode: "t2v",
        aspect: "16:9",
        authorizedMaxCredits: 50, // 40 * 2 = 80 > 50
      });
      assert.equal(overCap.ok, false);
      assert.equal(overCap.guardCode, "BUDGET_BLOCKED");
      assert.equal(overCap.paidApiFallbackAllowed, false);

      // Restricted single pool without proven isolation -> CREDIT_POOL_UNVERIFIABLE (hard stop!)
      const poolBlocked = evaluateFlowVideoLimitAndPoolGuard({
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        count: 1,
        inputMode: "t2v",
        aspect: "16:9",
        authorizedMaxCredits: 100,
        onlyPool: "daily_flow_credits",
        poolIsolationProven: false,
      });
      assert.equal(poolBlocked.ok, false);
      assert.equal(poolBlocked.guardCode, "CREDIT_POOL_UNVERIFIABLE");
      assert.equal(poolBlocked.hubErrorCode, "BILLING_RISK_BLOCKED");
      assert.equal(poolBlocked.poolIsolationStatus, "unverifiable_blocked");
      assert.equal(poolBlocked.paidApiFallbackAllowed, false);
      assert.equal(poolBlocked.cliArgvPreview, null);

      // CLI pre-submit rejection check (exit code 45 for --max-credits=0, ZERO fake quote/--pool)
      const calls: string[][] = [];
      const mockExecutor: FlowRealCliExecutor = {
        async run(req) {
          calls.push([...req.argv]);
          return {
            exitCode: 45,
            stdout: "",
            stderr: "credit cap exceeded: --max-credits=0",
            timedOut: false,
          };
        },
      };
      const contractCheck = await verifyFlowVideoPreSubmitCliContract({
        executablePath: "gflow-mock",
        executor: mockExecutor,
        managedRootDir: path.join(tmpRoot, "managed"),
        outDir: path.join(tmpRoot, "out"),
      });
      assert.equal(contractCheck.overLimitRejectedBeforeSpend, true);
      assert.equal(contractCheck.overLimitExitCode, 45);
      assert.equal(contractCheck.unknownPriceRejectedBeforeSpend, true);
      assert.equal(contractCheck.usedFakeQuoteCommand, false);
      assert.equal(contractCheck.usedFakePoolFlag, false);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]![0], "video");
      assert.equal(calls[0]![1], "t2v");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("retrieves playable MP4 & WebM, verifies duration/resolution/mediaId/settlement status, and locks timeout to outcome_unknown with ZERO duplicate generation", async () => {
    const tmpRoot = makeTempDir("ai-hub-r16-run-");
    const db = new HubDatabase(":memory:");
    try {
      const project = db.ensureGlobalToolboxProject();
      const outRoot = path.join(tmpRoot, "out");
      const managedRoot = path.join(tmpRoot, "managed");

      // Case 1: Valid playable MP4 (settled)
      let callCount = 0;
      const settledExec: FlowRealCliExecutor = {
        async run(req) {
          callCount += 1;
          assert.doesNotThrow(() => assertFlowArgsMatchRealContract(req.argv));
          const outDirIdx = req.argv.indexOf("--out-dir");
          const outDir = req.argv[outDirIdx + 1]!;
          fs.mkdirSync(outDir, { recursive: true });
          const mp4Bytes = encodeValidMp4({ durationSeconds: 5, width: 1280, height: 720, seed: 7 });
          const filePath = path.join(outDir, "clip-1.mp4");
          fs.writeFileSync(filePath, mp4Bytes);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              media_id: "media_r16_001",
              out_file: "clip-1.mp4",
              credits_used: 20,
              settlement_status: "settled",
            }),
            stderr: "",
            timedOut: false,
          };
        },
      };

      const runner = new FlowRealTextToVideoRunner({
        db,
        managedRootDir: managedRoot,
        outRootDir: outRoot,
        executablePath: "gflow-mock",
        executor: settledExec,
      });

      const okRes = await runner.runTextToVideo({
        projectId: project.projectId,
        requestKey: "r16-req-ok-1",
        prompt: "mountain sunrise drone shot",
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 30,
      });

      assert.equal(okRes.ok, true);
      assert.equal(okRes.submissionPhase, "saved");
      assert.equal(okRes.mediaId, "media_r16_001");
      assert.equal(okRes.settlementStatus, "settled");
      assert.equal(okRes.chargedCredits, 20);
      assert.equal(okRes.playableVerified, true);
      assert.equal(okRes.containerFormat, "mp4");
      assert.equal(okRes.durationVerifiedSeconds, 5);
      assert.equal(okRes.resolutionVerified, "1280x720");
      assert.equal(okRes.duplicateGenerationCount, 0);
      assert.equal(okRes.paidApiFallbackCount, 0);
      assert.equal(callCount, 1);

      // Re-sending same requestKey MUST be deduplicated (ZERO second CLI call!)
      const dupRes = await runner.runTextToVideo({
        projectId: project.projectId,
        requestKey: "r16-req-ok-1",
        prompt: "mountain sunrise drone shot",
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        count: 1,
        authorizedMaxCredits: 30,
      });
      assert.equal(dupRes.ok, false);
      assert.equal(dupRes.deduplicated, true);
      assert.equal(dupRes.duplicateGenerationCount, 0);
      assert.equal(callCount, 1);

      // Case 2: Valid WebM container helper check
      const webmPath = path.join(tmpRoot, "sample.webm");
      fs.writeFileSync(webmPath, encodeValidWebm({ seed: 2 }));
      const webmCheck = inspectPlayableVideoFile(webmPath);
      assert.equal(webmCheck.ok, true);
      assert.equal(webmCheck.format, "webm");
      assert.equal(webmCheck.playable, true);

      // Direct MP4 metadata check
      const mp4Meta = extractMp4StreamMetadata(encodeValidMp4({ durationSeconds: 8, width: 720, height: 1280 }));
      assert.equal(mp4Meta.durationSeconds, 8);
      assert.equal(mp4Meta.resolution, "720x1280");

      // Case 3: Playable MP4 with pending_settlement stays honest
      const pendingRunner = new FlowRealTextToVideoRunner({
        db,
        managedRootDir: managedRoot,
        outRootDir: outRoot,
        executablePath: "gflow-mock",
        executor: {
          async run(req) {
            const outDir = req.argv[req.argv.indexOf("--out-dir") + 1]!;
            fs.mkdirSync(outDir, { recursive: true });
            fs.writeFileSync(
              path.join(outDir, "clip-pending.mp4"),
              encodeValidMp4({ durationSeconds: 5, width: 1280, height: 720, seed: 9 }),
            );
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                media_id: "media_r16_pending",
                out_file: "clip-pending.mp4",
                settlement_status: "pending_settlement",
              }),
              stderr: "",
              timedOut: false,
            };
          },
        },
      });
      const pendingRes = await pendingRunner.runTextToVideo({
        projectId: project.projectId,
        requestKey: "r16-req-pending-1",
        prompt: "city rain reflection",
        model: "veo-lite",
        durationSeconds: 5,
        resolution: "720p",
        aspect: "16:9",
        authorizedMaxCredits: 30,
      });
      assert.equal(pendingRes.ok, true);
      assert.equal(pendingRes.settlementStatus, "pending_settlement");
      assert.equal(pendingRes.submissionPhase, "pending_settlement");

      // Case 4: Creation timeout -> outcome_unknown, ZERO duplicate generation on retry!
      let timeoutCalls = 0;
      const timeoutRunner = new FlowRealTextToVideoRunner({
        db,
        managedRootDir: managedRoot,
        outRootDir: outRoot,
        executablePath: "gflow-mock",
        executor: {
          async run() {
            timeoutCalls += 1;
            return { exitCode: null, stdout: "", stderr: "timed out", timedOut: true };
          },
        },
      });
      const toRes = await timeoutRunner.runTextToVideo({
        projectId: project.projectId,
        requestKey: "r16-req-timeout-1",
        prompt: "forest fog pan",
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "360p",
        aspect: "9:16",
        authorizedMaxCredits: 20,
      });
      assert.equal(toRes.ok, false);
      assert.equal(toRes.timedOut, true);
      assert.equal(toRes.submissionPhase, "outcome_unknown");
      assert.equal(toRes.errorCode, "SUBMISSION_UNKNOWN");
      assert.equal(timeoutCalls, 1);

      const retryRes = await timeoutRunner.runTextToVideo({
        projectId: project.projectId,
        requestKey: "r16-req-timeout-1",
        prompt: "forest fog pan",
        model: "omni-1.2-flash",
        durationSeconds: 5,
        resolution: "360p",
        aspect: "9:16",
        authorizedMaxCredits: 20,
      });
      assert.equal(retryRes.ok, false);
      assert.equal(retryRes.deduplicated, true);
      assert.equal(retryRes.submissionPhase, "outcome_unknown");
      assert.equal(timeoutCalls, 1); // ZERO duplicate generation!

      assert.equal(detectSensitivePatterns(JSON.stringify(okRes)).length, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(toRes)).length, 0);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
