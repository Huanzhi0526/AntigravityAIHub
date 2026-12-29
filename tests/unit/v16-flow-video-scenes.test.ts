import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildFlowVideoExtendArgv,
  buildFlowVideoScenesSummary,
  encodeValidMp4,
  exportFlowVideoSceneDeliverable,
  getFlowVideoEditCapabilities,
  getFlowVideoSceneStorageRoot,
  inspectFlowImageBytes,
  listFlowVideoVersions,
  manageFlowVideoScene,
  registerOriginalFlowVideoClip,
  runFlowVideoEditOperation,
} from "../../src/adapters/index.js";
import { FLOW_OFFICIAL_URL } from "../../src/adapters/flow/constants.js";
import { HubDatabase, HUB_MIGRATIONS } from "../../src/storage/index.js";

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v16-unit-"));
  const db = new HubDatabase(dir);
  const project = db.ensureGlobalToolboxProject();
  return { dir, db, projectId: project.projectId };
}

describe("V16 (#36) Flow Video Editing & Scene Delivery Engine (Unit)", () => {
  it("keeps core HUB_MIGRATIONS at v5 and classifies all 5 operations with clear boundaries", () => {
    assert.equal(HUB_MIGRATIONS[HUB_MIGRATIONS.length - 1]?.version, 5);
    const caps = getFlowVideoEditCapabilities();
    assert.equal(caps.length, 5);

    const byOp = new Map(caps.map((c) => [c.operation, c]));
    assert.equal(byOp.get("extend_clip")?.defaultBoundary, "cloud_regeneration");
    assert.equal(byOp.get("extend_clip")?.billable, true);
    assert.equal(byOp.get("extend_clip")?.requiresQuote, true);
    assert.equal(byOp.get("extend_clip")?.providerLocked, "flow");
    assert.equal(byOp.get("extend_clip")?.thirdPartyAllowed, false);

    assert.equal(byOp.get("edit_video")?.defaultBoundary, "web_handoff");
    assert.deepEqual(byOp.get("edit_video")?.supportedBoundaries, [
      "web_handoff",
      "cloud_regeneration",
    ]);
    assert.equal(byOp.get("edit_video")?.providerLocked, "flow");
    assert.equal(byOp.get("edit_video")?.thirdPartyAllowed, false);

    for (const localOp of ["extract_frame", "arrange_scenes", "export_scene_deliverable"] as const) {
      assert.equal(byOp.get(localOp)?.defaultBoundary, "local_processing");
      assert.equal(byOp.get(localOp)?.billable, false);
      assert.equal(byOp.get(localOp)?.cloudCreditsExpected, "zero");
      assert.equal(byOp.get(localOp)?.providerLocked, "local");
    }
  });

  it("enforces mandatory re-quote, --provider flow lock, and blocks unauthorized third-party endpoints/providers", () => {
    const { dir, db, projectId } = makeTempDb();
    try {
      const mp4 = encodeValidMp4({ durationSeconds: 5, seed: 11 });
      const orig = registerOriginalFlowVideoClip({
        db,
        projectId,
        title: "镜头 A 原片",
        bytes: mp4,
        remoteId: "flow_rm_001",
        remoteArtifactRef: "flow_rm_001#mp4",
      });

      // Missing quote MUST be blocked (COST_UNKNOWN)
      const noQuote = runFlowVideoEditOperation({
        db,
        projectId,
        operation: "extend_clip",
        sourceVersionId: orig.versionId,
      });
      assert.equal(noQuote.ok, false);
      assert.equal(noQuote.quoteRequired, true);
      assert.equal(noQuote.cloudCreditsUsed, 0);
      assert.equal(noQuote.derivedVersion, null);

      // Expired quote MUST be blocked
      const expiredQuote = runFlowVideoEditOperation({
        db,
        projectId,
        operation: "extend_clip",
        sourceVersionId: orig.versionId,
        quotedCredits: 12,
        quoteExpiresAt: "2020-01-01T00:00:00.000Z",
        now: new Date("2026-12-29T08:00:00.000Z"),
      });
      assert.equal(expiredQuote.ok, false);
      assert.equal(expiredQuote.quoteRequired, true);

      // Mismatched spec key quote MUST be blocked
      const wrongSpec = runFlowVideoEditOperation({
        db,
        projectId,
        operation: "extend_clip",
        sourceVersionId: orig.versionId,
        durationSeconds: 8,
        quotedCredits: 12,
        quoteSpecKey: "extend_clip|veo-3-fast|5s|720p|16:9",
      });
      assert.equal(wrongSpec.ok, false);
      assert.equal(wrongSpec.quoteRequired, true);

      // Third-party provider / endpoint / model MUST throw BILLING_RISK_BLOCKED
      assert.throws(() =>
        runFlowVideoEditOperation({
          db,
          projectId,
          operation: "extend_clip",
          sourceVersionId: orig.versionId,
          provider: "runway",
          quotedCredits: 10,
        }),
      );
      assert.throws(() =>
        runFlowVideoEditOperation({
          db,
          projectId,
          operation: "edit_video",
          sourceVersionId: orig.versionId,
          endpointUrl: "https://third-party.example.com/edit",
        }),
      );
      assert.throws(() =>
        runFlowVideoEditOperation({
          db,
          projectId,
          operation: "extend_clip",
          sourceVersionId: orig.versionId,
          modelId: "sora-2",
          quotedCredits: 10,
        }),
      );

      // Valid quote produces locked --provider flow command argv and never overwrites original
      const quoted = runFlowVideoEditOperation({
        db,
        projectId,
        operation: "extend_clip",
        sourceVersionId: orig.versionId,
        quotedCredits: 14,
        creditCap: 20,
      });
      assert.equal(quoted.ok, true);
      assert.equal(quoted.boundaryKind, "cloud_regeneration");
      assert.equal(quoted.providerLocked, "flow");
      assert.equal(quoted.thirdPartyEndpointsUsed, 0);
      assert.ok(quoted.commandArgv?.includes("--provider"));
      assert.equal(quoted.commandArgv?.[quoted.commandArgv.indexOf("--provider") + 1], "flow");
      assert.equal(quoted.commandArgv?.[quoted.commandArgv.indexOf("--max-credits") + 1], "14");

      // Controlled extend writes derived version WITHOUT overwriting original
      const extMp4 = encodeValidMp4({ durationSeconds: 8, seed: 22 });
      const extended = runFlowVideoEditOperation({
        db,
        projectId,
        operation: "extend_clip",
        sourceVersionId: orig.versionId,
        durationSeconds: 8,
        quotedCredits: 14,
        actualCredits: 12,
        resultBytes: extMp4,
      });
      assert.equal(extended.ok, true);
      assert.equal(extended.cloudCreditsUsed, 12);
      assert.equal(extended.derivedVersion?.parentClipId, orig.versionId);
      assert.equal(extended.derivedVersion?.rootClipId, orig.versionId);
      assert.notEqual(extended.derivedVersion?.relativePath, orig.relativePath);
      assert.notEqual(extended.derivedVersion?.sha256, orig.sha256);

      // Verify original file on disk is 100% untouched
      const root = getFlowVideoSceneStorageRoot(db, projectId);
      const diskOrigSha = crypto
        .createHash("sha256")
        .update(fs.readFileSync(path.join(root, orig.relativePath)))
        .digest("hex");
      assert.equal(diskOrigSha, orig.sha256);

      // Build argv helper locks provider
      const argv = buildFlowVideoExtendArgv({
        sourceRemoteId: "flow_rm_001",
        modelId: "veo-3-fast",
        durationSeconds: 5,
        resolution: "720p",
        creditCap: 10,
      });
      assert.equal(argv[argv.indexOf("--provider") + 1], "flow");
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts frame locally (0 credits), supports web handoff + validated import, preserves lineage, verifies preview===export parity, and pinpoints missing clips without regenerating", () => {
    const { dir, db, projectId } = makeTempDb();
    try {
      const mp4A = encodeValidMp4({ durationSeconds: 5, seed: 1 });
      const mp4B = encodeValidMp4({ durationSeconds: 4, seed: 2 });
      const mp4Edited = encodeValidMp4({ durationSeconds: 5, seed: 3 });

      const clipA = registerOriginalFlowVideoClip({
        db,
        projectId,
        title: "开场远景",
        bytes: mp4A,
        durationSeconds: 5,
        remoteId: "rm_clip_a",
        remoteArtifactRef: "rm_clip_a#mp4",
      });
      const clipB = registerOriginalFlowVideoClip({
        db,
        projectId,
        title: "主角特写",
        bytes: mp4B,
        durationSeconds: 4,
        remoteId: "rm_clip_b",
        remoteArtifactRef: "rm_clip_b#mp4",
      });

      // Local frame extraction: 0 credits, decodable PNG, original untouched
      const frameRes = runFlowVideoEditOperation({
        db,
        projectId,
        operation: "extract_frame",
        sourceVersionId: clipA.versionId,
        framePosition: "keyframe",
      });
      assert.equal(frameRes.ok, true);
      assert.equal(frameRes.boundaryKind, "local_processing");
      assert.equal(frameRes.cloudCreditsUsed, 0);
      assert.equal(frameRes.derivedVersion?.mimeType, "image/png");
      assert.equal(frameRes.derivedVersion?.parentClipId, clipA.versionId);
      assert.equal(frameRes.derivedVersion?.rootClipId, clipA.versionId);

      const root = getFlowVideoSceneStorageRoot(db, projectId);
      const frameCheck = inspectFlowImageBytes(
        fs.readFileSync(path.join(root, frameRes.derivedVersion!.relativePath)),
      );
      assert.equal(frameCheck.decodable, true);

      // Web handoff request locates exact original clip ref with official Flow URL
      const handoff = runFlowVideoEditOperation({
        db,
        projectId,
        operation: "edit_video",
        sourceVersionId: clipB.versionId,
        boundaryKind: "web_handoff",
      });
      assert.equal(handoff.ok, true);
      assert.equal(handoff.cloudCreditsUsed, 0);
      assert.equal(handoff.handoff?.officialUrl, FLOW_OFFICIAL_URL);
      assert.equal(handoff.handoff?.remoteId, "rm_clip_b");
      assert.equal(handoff.handoff?.originalSha256, clipB.sha256);

      // Reject corrupt web import
      assert.throws(() =>
        runFlowVideoEditOperation({
          db,
          projectId,
          operation: "edit_video",
          sourceVersionId: clipB.versionId,
          boundaryKind: "web_handoff",
          handoffRef: handoff.handoff!.handoffRef,
          resultBytes: Buffer.from("<html>error</html>"),
        }),
      );

      // Valid web handoff import preserves original clipB
      const imported = runFlowVideoEditOperation({
        db,
        projectId,
        operation: "edit_video",
        sourceVersionId: clipB.versionId,
        boundaryKind: "web_handoff",
        handoffRef: handoff.handoff!.handoffRef,
        resultBytes: mp4Edited,
      });
      assert.equal(imported.ok, true);
      assert.equal(imported.derivedVersion?.origin, "web_handoff_import");
      assert.equal(imported.derivedVersion?.parentClipId, clipB.versionId);
      assert.equal(imported.derivedVersion?.rootClipId, clipB.versionId);

      // Arrange scene: A -> frame -> B_edited, then move B_edited up before frame
      let scene = manageFlowVideoScene({
        db,
        projectId,
        sceneAction: "create_scene",
        title: "主预告场景",
        versionIds: [
          clipA.versionId,
          frameRes.derivedVersion!.versionId,
          imported.derivedVersion!.versionId,
        ],
      });
      assert.equal(scene.clips.length, 3);
      const bEntry = scene.clips[2]!;
      scene = manageFlowVideoScene({
        db,
        projectId,
        sceneAction: "move_up",
        sceneId: scene.sceneId,
        clipEntryId: bEntry.clipEntryId,
      });
      assert.deepEqual(
        scene.clips.map((c) => c.versionId),
        [clipA.versionId, imported.derivedVersion!.versionId, frameRes.derivedVersion!.versionId],
      );

      // Export deliverable: preview === export parity 100%, 0 credits, 0 regenerations
      const exported = exportFlowVideoSceneDeliverable({
        db,
        projectId,
        sceneId: scene.sceneId,
      });
      assert.equal(exported.ok, true);
      assert.equal(exported.cloudCreditsUsed, 0);
      assert.equal(exported.regenerateCalls, 0);
      assert.equal(exported.previewMatchesExport, true);
      assert.deepEqual(exported.previewOrder, exported.exportOrder);
      assert.equal(exported.manifest?.parityHash, exported.scene.parityHash);
      assert.ok(exported.manifestRelativePath);

      const diskManifest = JSON.parse(
        fs.readFileSync(path.join(root, exported.manifestRelativePath!), "utf-8"),
      );
      assert.deepEqual(
        diskManifest.clips.map((c: { versionId: string }) => c.versionId),
        scene.clips.map((c) => c.versionId),
      );

      // Simulate missing clip on disk -> export pinpoints exact clip & remote ref, 0 blind regeneration!
      const bDiskPath = path.join(root, imported.derivedVersion!.relativePath);
      fs.unlinkSync(bDiskPath);
      const missingExport = exportFlowVideoSceneDeliverable({
        db,
        projectId,
        sceneId: scene.sceneId,
      });
      assert.equal(missingExport.ok, false);
      assert.equal(missingExport.regenerateCalls, 0);
      assert.equal(missingExport.cloudCreditsUsed, 0);
      assert.equal(missingExport.missingClips.length, 1);
      assert.equal(missingExport.missingClips[0]?.versionId, imported.derivedVersion!.versionId);
      assert.equal(missingExport.missingClips[0]?.clipOrder, 2);
      assert.equal(missingExport.missingClips[0]?.remoteArtifactRef, "rm_clip_b#mp4");
      assert.equal(missingExport.missingClips[0]?.recommendedAction, "redownload_only");

      // Snapshot summary matches persisted state
      const summary = buildFlowVideoScenesSummary(db, projectId);
      assert.equal(summary.versions.length, listFlowVideoVersions(db, projectId).length);
      assert.equal(summary.scenes.length, 1);
      assert.equal(summary.missingClipCount, 1);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
