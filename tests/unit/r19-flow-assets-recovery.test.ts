import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FLOW_ASSETS_R19_IMAGE_DOWNLOAD_LIMITATION,
  FlowRealAssetRecoveryService,
  assertFlowArgsMatchRealContract,
  buildRealFlowDataDownloadArgv,
  buildRealFlowDataListArgv,
  buildRealFlowDataMediaCheckArgv,
  encodeValidMp4,
  encodeValidPng,
  type FlowRealCliExecutor,
} from "../../src/adapters/index.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeTempDirs(prefix: string): { root: string; artifacts: string; managed: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const artifacts = path.join(root, "artifacts");
  const managed = path.join(root, "managed");
  fs.mkdirSync(artifacts, { recursive: true });
  fs.mkdirSync(managed, { recursive: true });
  return { root, artifacts, managed };
}

describe("R19 (#67) Flow real 0.124.0 assets, reusable characters & zero-regen recovery", () => {
  it("isolates images, videos & reusable characters by account and blocks cross-account scope mixing", () => {
    const db = new HubDatabase(":memory:");
    const dirs = makeTempDirs("ai-hub-r19-unit-iso-");
    try {
      const svc = new FlowRealAssetRecoveryService({
        db,
        artifactsRootDir: dirs.artifacts,
        managedRootDir: dirs.managed,
      });

      const imgA = svc.upsertAssetRecord({
        assetId: "asset_a_img_1",
        accountId: "acct_alpha",
        jobId: "job_a_101",
        mediaId: "media_a_img_001",
        assetKind: "image",
        title: "Alpha 海报",
        relativePath: "alpha/poster.png",
      });
      const vidA = svc.upsertAssetRecord({
        assetId: "asset_a_vid_1",
        accountId: "acct_alpha",
        jobId: "job_a_102",
        mediaId: "media_a_vid_001",
        assetKind: "video",
        title: "Alpha 短片",
        relativePath: "alpha/clip.mp4",
      });
      const charA = svc.registerReusableCharacter({
        characterId: "char_a_hero",
        accountId: "acct_alpha",
        name: "林海角色",
        description: "主视觉可复用角色",
        sourceJobId: "job_a_101",
        sourceMediaId: "media_a_img_001",
        tags: ["主角", "古风"],
      });

      const imgB = svc.upsertAssetRecord({
        assetId: "asset_b_img_1",
        accountId: "acct_beta",
        jobId: "job_b_201",
        mediaId: "media_b_img_999",
        assetKind: "image",
        title: "Beta 私密图",
      });
      const charB = svc.registerReusableCharacter({
        characterId: "char_b_other",
        accountId: "acct_beta",
        name: "Beta 角色",
        sourceJobId: "job_b_201",
        sourceMediaId: "media_b_img_999",
      });

      const alphaAssets = svc.listAssetsByAccount("acct_alpha");
      assert.equal(alphaAssets.some((a) => a.assetId === imgA.assetId && a.jobId === "job_a_101" && a.mediaId === "media_a_img_001"), true);
      assert.equal(alphaAssets.some((a) => a.assetId === vidA.assetId && a.jobId === "job_a_102" && a.mediaId === "media_a_vid_001"), true);
      assert.equal(alphaAssets.some((a) => a.assetId === imgB.assetId), false);

      const alphaChars = svc.listReusableCharactersByAccount("acct_alpha");
      assert.equal(alphaChars.length, 1);
      assert.equal(alphaChars[0]?.characterId, charA.characterId);
      assert.equal(alphaChars[0]?.sourceJobId, "job_a_101");
      assert.equal(alphaChars[0]?.sourceMediaId, "media_a_img_001");

      // Same-account preview succeeds
      const okPreview = svc.previewSelectedAssetScope({
        accountId: "acct_alpha",
        assetIds: [imgA.assetId, vidA.assetId],
        characterIds: [charA.characterId],
      });
      assert.equal(okPreview.ok, true);
      assert.equal(okPreview.assets.length, 2);
      assert.equal(okPreview.characters.length, 1);
      assert.equal(okPreview.crossAccountBlockedCount, 0);
      assert.equal(okPreview.localRequestKeyIsNotRemoteDedupProof, true);

      // Cross-account preview MUST reject
      assert.throws(() => {
        svc.previewSelectedAssetScope({
          accountId: "acct_alpha",
          assetIds: [imgA.assetId, imgB.assetId],
          characterIds: [charB.characterId],
        });
      });

      // Non-throwing preview reports exact blocked count and excludes foreign items
      const blockedPreview = svc.previewSelectedAssetScope({
        accountId: "acct_alpha",
        assetIds: [imgA.assetId, imgB.assetId],
        characterIds: [charB.characterId],
        throwOnCrossAccount: false,
      });
      assert.equal(blockedPreview.ok, false);
      assert.equal(blockedPreview.crossAccountBlockedCount, 2);
      assert.deepEqual(blockedPreview.assets.map((a) => a.assetId), [imgA.assetId]);
      assert.equal(blockedPreview.characters.length, 0);
    } finally {
      fs.rmSync(dirs.root, { recursive: true, force: true });
      db.close();
    }
  });

  it("builds real 0.124.0 data list/media/download argv passing R03 guard and forbids images on data download", () => {
    const listImagesArgv = buildRealFlowDataListArgv({ kind: "images", profile: "p1", limit: 20 });
    assert.deepEqual(listImagesArgv, ["data", "list", "images", "--profile", "p1", "--limit", "20", "--json"]);
    assert.doesNotThrow(() => assertFlowArgsMatchRealContract(listImagesArgv));

    const checkArgv = buildRealFlowDataMediaCheckArgv({ mediaId: "med-123", profile: "p1" });
    assert.deepEqual(checkArgv, ["data", "media", "med-123", "--check", "--profile", "p1", "--json"]);
    assert.doesNotThrow(() => assertFlowArgsMatchRealContract(checkArgv));

    const dlArgv = buildRealFlowDataDownloadArgv({
      mediaId: "med-vid-456",
      outDir: path.join(os.tmpdir(), "r19-out"),
      assetKind: "video",
      profile: "p1",
    });
    assert.deepEqual(dlArgv[0], "data");
    assert.deepEqual(dlArgv[1], "download");
    assert.ok(dlArgv.includes("--out"));
    assert.ok(dlArgv.includes("--json"));
    assert.doesNotThrow(() => assertFlowArgsMatchRealContract(dlArgv));

    // Fake legacy commands remain blocked by R03
    assert.throws(() => assertFlowArgsMatchRealContract(["media", "status", "med-123"]));
    assert.throws(() => assertFlowArgsMatchRealContract(["media", "download", "med-123"]));

    // data download is strictly video-only in 0.124.0
    assert.throws(() =>
      buildRealFlowDataDownloadArgv({
        mediaId: "med-img-789",
        outDir: path.join(os.tmpdir(), "r19-out"),
        assetKind: "image",
      }),
    );
  });

  it("recovers disconnected video via .part + MP4 container + SHA-256 verification with zero regeneration", async () => {
    const db = new HubDatabase(":memory:");
    const dirs = makeTempDirs("ai-hub-r19-unit-vid-");
    const validMp4 = encodeValidMp4({ width: 1280, height: 720, durationSeconds: 5 });
    const expectedSha = sha256(validMp4);
    const seenArgvs: string[][] = [];

    const mockExecutor: FlowRealCliExecutor = {
      async run(req) {
        assertFlowArgsMatchRealContract(req.argv);
        seenArgvs.push([...req.argv]);
        if (req.argv[0] === "data" && req.argv[1] === "media") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ media_id: "media_vid_ok", status: "succeeded", available: true }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.argv[0] === "data" && req.argv[1] === "download") {
          const outIdx = req.argv.indexOf("--out");
          const outDir = req.argv[outIdx + 1]!;
          const outFile = path.join(outDir, "recovered.mp4");
          fs.writeFileSync(outFile, validMp4);
          return {
            exitCode: 0,
            stdout: JSON.stringify({ media_id: "media_vid_ok", path: outFile }),
            stderr: "",
            timedOut: false,
          };
        }
        throw new Error(`Unexpected command: ${req.argv.join(" ")}`);
      },
    };

    try {
      const svc = new FlowRealAssetRecoveryService({
        db,
        artifactsRootDir: dirs.artifacts,
        managedRootDir: dirs.managed,
        executablePath: "mock-gflow",
        executor: mockExecutor,
      });

      svc.upsertAssetRecord({
        assetId: "asset_vid_lost",
        accountId: "acct_alpha",
        jobId: "job_vid_99",
        mediaId: "media_vid_ok",
        assetKind: "video",
        title: "断线待补取视频",
        relativePath: "alpha/vid_ok.mp4",
        expectedSizeBytes: validMp4.length,
        expectedSha256: expectedSha,
        submissionPhase: "saved",
        recoveryStatus: "missing_local",
      });

      const res = await svc.recoverMediaByOriginalId({
        accountId: "acct_alpha",
        assetId: "asset_vid_lost",
      });

      assert.equal(res.ok, true);
      assert.equal(res.outcome, "recovered");
      assert.equal(res.status, "redownload_recovered");
      assert.equal(res.regenerateCalls, 0);
      assert.equal(res.usedFakeCommand, false);
      assert.equal(res.partFileCleaned, true);
      assert.equal(res.verifiedFormat, "mp4");
      assert.equal(res.verifiedSha256, expectedSha);
      assert.equal(res.sizeBytes, validMp4.length);
      assert.equal(seenArgvs.length, 2);
      assert.deepEqual(seenArgvs[0]?.slice(0, 4), ["data", "media", "media_vid_ok", "--check"]);
      assert.deepEqual(seenArgvs[1]?.slice(0, 3), ["data", "download", "media_vid_ok"]);

      const savedFull = path.join(dirs.artifacts, "alpha", "vid_ok.mp4");
      assert.equal(fs.existsSync(savedFull), true);
      assert.equal(sha256(fs.readFileSync(savedFull)), expectedSha);

      // Ensure zero leftover .part files
      const siblings = fs.readdirSync(path.join(dirs.artifacts, "alpha"));
      assert.equal(siblings.some((f) => f.endsWith(".part")), false);

      // Calling recover again preserves already-valid local file without calling CLI or overwriting
      const second = await svc.recoverMediaByOriginalId({
        accountId: "acct_alpha",
        assetId: "asset_vid_lost",
      });
      assert.equal(second.ok, true);
      assert.equal(second.outcome, "preserved_existing");
      assert.equal(second.preservedExistingFile, true);
      assert.equal(second.regenerateCalls, 0);
      assert.equal(seenArgvs.length, 2); // No extra CLI calls!
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(res)), []);
    } finally {
      fs.rmSync(dirs.root, { recursive: true, force: true });
      db.close();
    }
  });

  it("handles image recovery honestly without calling video-only data download and with zero regeneration", async () => {
    const db = new HubDatabase(":memory:");
    const dirs = makeTempDirs("ai-hub-r19-unit-img-");
    const executed: string[][] = [];

    const mockExecutor: FlowRealCliExecutor = {
      async run(req) {
        assertFlowArgsMatchRealContract(req.argv);
        executed.push([...req.argv]);
        if (req.argv[0] === "data" && req.argv[1] === "download") {
          throw new Error("MUST NEVER call data download on images!");
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            media_id: "media_img_555",
            status: "completed",
            media_type: "image",
          }),
          stderr: "",
          timedOut: false,
        };
      },
    };

    try {
      const svc = new FlowRealAssetRecoveryService({
        db,
        artifactsRootDir: dirs.artifacts,
        managedRootDir: dirs.managed,
        executablePath: "mock-gflow",
        executor: mockExecutor,
      });

      svc.upsertAssetRecord({
        assetId: "asset_img_missing",
        accountId: "acct_alpha",
        jobId: "job_img_555",
        mediaId: "media_img_555",
        assetKind: "image",
        title: "缺失原图",
        relativePath: "alpha/missing.png",
        submissionPhase: "saved",
        recoveryStatus: "missing_local",
      });

      const res = await svc.recoverMediaByOriginalId({
        accountId: "acct_alpha",
        assetId: "asset_img_missing",
      });

      assert.equal(res.ok, false);
      assert.equal(res.outcome, "image_download_unsupported");
      assert.equal(res.status, "image_download_unsupported");
      assert.equal(res.imageDownloadUnsupportedHonest, true);
      assert.equal(res.regenerateCalls, 0);
      assert.equal(res.usedFakeCommand, false);
      assert.equal(executed.length, 1);
      assert.deepEqual(executed[0]?.slice(0, 4), ["data", "media", "media_img_555", "--check"]);
      assert.ok(res.reason.includes("data download") && res.reason.includes(FLOW_ASSETS_R19_IMAGE_DOWNLOAD_LIMITATION.slice(0, 12)));
    } finally {
      fs.rmSync(dirs.root, { recursive: true, force: true });
      db.close();
    }
  });

  it("preserves existing valid batch files when remote video is expired, missing, or download is corrupt", async () => {
    const db = new HubDatabase(":memory:");
    const dirs = makeTempDirs("ai-hub-r19-unit-preserve-");
    const siblingPng = encodeValidPng(32, 32);
    const siblingPath = path.join(dirs.artifacts, "alpha", "sibling_ok.png");
    fs.mkdirSync(path.dirname(siblingPath), { recursive: true });
    fs.writeFileSync(siblingPath, siblingPng);
    const siblingSha = sha256(siblingPng);

    let mode: "corrupt" | "expired" | "missing" = "corrupt";
    const mockExecutor: FlowRealCliExecutor = {
      async run(req) {
        assertFlowArgsMatchRealContract(req.argv);
        if (req.argv[0] === "data" && req.argv[1] === "media") {
          if (mode === "expired") {
            return {
              exitCode: 410,
              stdout: JSON.stringify({ status: "expired", error: "retention expired" }),
              stderr: "expired",
              timedOut: false,
            };
          }
          if (mode === "missing") {
            return {
              exitCode: 404,
              stdout: JSON.stringify({ status: "not_found", exists: false }),
              stderr: "not found",
              timedOut: false,
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({ status: "succeeded", available: true }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.argv[0] === "data" && req.argv[1] === "download") {
          const outIdx = req.argv.indexOf("--out");
          const outDir = req.argv[outIdx + 1]!;
          const badFile = path.join(outDir, "bad.mp4");
          fs.writeFileSync(badFile, Buffer.from("<html>error gateway</html>", "utf-8"));
          return {
            exitCode: 0,
            stdout: JSON.stringify({ path: badFile }),
            stderr: "",
            timedOut: false,
          };
        }
        throw new Error(`Unexpected command: ${req.argv.join(" ")}`);
      },
    };

    try {
      const svc = new FlowRealAssetRecoveryService({
        db,
        artifactsRootDir: dirs.artifacts,
        managedRootDir: dirs.managed,
        executablePath: "mock-gflow",
        executor: mockExecutor,
      });

      svc.upsertAssetRecord({
        assetId: "asset_vid_problem",
        accountId: "acct_alpha",
        jobId: "job_batch_1",
        mediaId: "media_vid_problem",
        assetKind: "video",
        relativePath: "alpha/problem.mp4",
        recoveryStatus: "missing_local",
      });

      // 1. Corrupt download rejected + .part cleaned + sibling preserved
      mode = "corrupt";
      const corruptRes = await svc.recoverMediaByOriginalId({
        accountId: "acct_alpha",
        assetId: "asset_vid_problem",
      });
      assert.equal(corruptRes.ok, false);
      assert.equal(corruptRes.outcome, "corrupt_rejected");
      assert.equal(corruptRes.partFileCleaned, true);
      assert.equal(corruptRes.regenerateCalls, 0);
      assert.equal(fs.existsSync(path.join(dirs.artifacts, "alpha", "problem.mp4")), false);
      assert.equal(sha256(fs.readFileSync(siblingPath)), siblingSha);
      assert.equal(fs.readdirSync(path.join(dirs.artifacts, "alpha")).some((f) => f.endsWith(".part")), false);

      // 2. Expired remote preserves sibling
      mode = "expired";
      const expiredRes = await svc.recoverMediaByOriginalId({
        accountId: "acct_alpha",
        assetId: "asset_vid_problem",
      });
      assert.equal(expiredRes.ok, false);
      assert.equal(expiredRes.outcome, "expired_remote");
      assert.equal(expiredRes.regenerateCalls, 0);
      assert.equal(sha256(fs.readFileSync(siblingPath)), siblingSha);

      // 3. Missing remote preserves sibling
      mode = "missing";
      const missingRes = await svc.recoverMediaByOriginalId({
        accountId: "acct_alpha",
        assetId: "asset_vid_problem",
      });
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.outcome, "missing_remote");
      assert.equal(missingRes.regenerateCalls, 0);
      assert.equal(sha256(fs.readFileSync(siblingPath)), siblingSha);
    } finally {
      fs.rmSync(dirs.root, { recursive: true, force: true });
      db.close();
    }
  });

  it("holds missing mediaId + outcome_unknown in pending_reconcile with localRequestKeyIsNotRemoteDedupProof=true", async () => {
    const db = new HubDatabase(":memory:");
    const dirs = makeTempDirs("ai-hub-r19-unit-unknown-");
    let execCalls = 0;

    const mockExecutor: FlowRealCliExecutor = {
      async run() {
        execCalls += 1;
        throw new Error("MUST NOT call any CLI command when mediaId is missing and outcome_unknown!");
      },
    };

    try {
      const svc = new FlowRealAssetRecoveryService({
        db,
        artifactsRootDir: dirs.artifacts,
        managedRootDir: dirs.managed,
        executablePath: "mock-gflow",
        executor: mockExecutor,
      });

      svc.upsertAssetRecord({
        assetId: "asset_unknown_1",
        accountId: "acct_alpha",
        jobId: "job_unknown_77",
        mediaId: null,
        requestKey: "local-req-key-77",
        assetKind: "video",
        submissionPhase: "outcome_unknown",
        recoveryStatus: "pending_reconcile",
      });

      const res = await svc.recoverMediaByOriginalId({
        accountId: "acct_alpha",
        assetId: "asset_unknown_1",
      });

      assert.equal(res.ok, false);
      assert.equal(res.outcome, "pending_reconcile");
      assert.equal(res.status, "pending_reconcile");
      assert.equal(res.localRequestKeyIsNotRemoteDedupProof, true);
      assert.equal(res.regenerateCalls, 0);
      assert.equal(res.commandsExecuted.length, 0);
      assert.equal(execCalls, 0);
      assert.equal(res.requestKey, "local-req-key-77");
      assert.ok(res.reason.includes("requestKey"));
      assert.ok(res.reason.includes("待核对"));
    } finally {
      fs.rmSync(dirs.root, { recursive: true, force: true });
      db.close();
    }
  });
});
