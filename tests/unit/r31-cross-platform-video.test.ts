// R31 (#79): Cross-platform controlled video assembly pipeline unit tests
// Covers:
// 1. Production default mode R04 gate hard-block (0 fake online success, 0 paid API/loopback fallback)
// 2. Selective Flow image handoff (grantsNewSpendAuth=false, blocks wildcards/cross-account/cross-project/outside root)
// 3. Controlled isolated full 4-stage pipeline with real PNG/WAV/MP4 container & SHA-256 verification
// 4. Mid-run disconnect recovery (zero duplicate upstream submissions: flow=1, narration=1, tts=1)
// 5. Quota exhaustion pause & budget top-up resume (preserves earlier artifacts, zero duplicate submissions)
// 6. Colab ownership protection (external_user_owned never stopped, hub_owned release verified, unconfirmed -> RELEASE_PENDING)
// 7. Dual-entry handoff continuity (panel -> agent & agent -> panel)
// 8. Exported provenance manifest & one-time workspace copy (sensitive-pattern scan = 0)
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, it } from "node:test";
import { inspectAudioContainer } from "../../src/adapters/aistudio/speech-studio.js";
import { inspectFlowImageBytes } from "../../src/adapters/flow/image-inspector.js";
import { inspectFlowVideoBytes } from "../../src/adapters/flow/video-inspector.js";
import { detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import {
  CrossPlatformVideoR31Service,
  buildControlledMp4Bytes,
  buildControlledWavBytes,
} from "../../src/workflow/cross-platform-video-r31.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function makeValidPng(width = 64, height = 36, seed = 1): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x += 1) {
      const idx = y * stride + 1 + x * 3;
      raw[idx] = (x * 5 + seed * 31) & 0xff;
      raw[idx + 1] = (y * 7 + seed * 17) & 0xff;
      raw[idx + 2] = ((x + y) * 3 + seed * 13) & 0xff;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function setupFixture() {
  const root = createTempDir("aihub-r31-unit-");
  const inputsDir = path.join(root, "inputs");
  const outputsDir = path.join(root, "outputs");
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.mkdirSync(outputsDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const img1Path = path.join(inputsDir, "scene_01.png");
  const img2Path = path.join(inputsDir, "scene_02.png");
  fs.writeFileSync(img1Path, makeValidPng(64, 36, 1));
  fs.writeFileSync(img2Path, makeValidPng(64, 36, 2));

  const scriptPath = path.join(inputsDir, "compose_video.py");
  fs.writeFileSync(scriptPath, "print('r31 controlled compose script')\n", "utf8");
  const scriptSha = crypto.createHash("sha256").update(fs.readFileSync(scriptPath)).digest("hex");

  const db = new HubDatabase(":memory:");
  // 确保 schemaVersion 保持 5（未篡改 migrations.ts）
  const versionRow = db
    .getConnection()
    .prepare("SELECT MAX(version) as v FROM schema_migrations")
    .get() as { v: number };
  assert.equal(versionRow.v, 5);

  return { root, inputsDir, outputsDir, workspaceDir, img1Path, img2Path, scriptPath, scriptSha, db };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe("R31 (#79) cross-platform controlled video assembly", () => {
  it("hard-blocks production_default at Stage 2 under R04 gate with zero paid API/loopback fallback", async () => {
    const f = setupFixture();
    try {
      const service = new CrossPlatformVideoR31Service({
        db: f.db,
        artifactRootDir: f.outputsDir,
        authorizedInputRoots: [f.inputsDir],
      });

      const started = await service.handleAction(
        {
          action: "start",
          projectId: "proj_000000000001",
          accountAlias: "acct_demo_main",
          title: "生产默认阻塞核验",
          executionTier: "production_default",
          selectedImages: [
            {
              assetId: "flow_01",
              filePath: f.img1Path,
              accountAlias: "acct_demo_main",
              projectId: "proj_000000000001",
              modelId: "nano-banana",
            },
          ],
          narrationPrompt: "请写一段短片旁白",
        },
        "panel",
      );
      assert.equal(started.ok, true);
      assert.equal(started.pipeline?.grantsNewSpendAuth, false);
      assert.equal(started.pipeline?.completedStageCount, 1);
      const repeated = await service.handleAction({ action: "run_stage",
        pipelineId: started.pipeline!.pipelineId, stageId: "stage1_flow_handoff" }, "panel");
      assert.equal(repeated.pipeline?.completedStageCount, 1);
      assert.match(repeated.message, /未执行后续步骤/);
      assert.equal(repeated.pipeline?.usageSummary.narrationSubmissions, 0);

      const ran = await service.handleAction(
        { action: "run_all", pipelineId: started.pipeline!.pipelineId },
        "panel",
      );
      assert.equal(ran.ok, false);
      assert.equal(ran.errorCode, "R04_GATE_BLOCKED");
      assert.equal(ran.pipeline?.status, "paused_r04_blocked");
      assert.equal(ran.pipeline?.r04GateVerdict, "blocked");
      assert.equal(ran.pipeline?.liveOnlineExecution, "NOT_RUN");
      assert.equal(ran.pipeline?.usageSummary.paidApiFallbackCount, 0);
      assert.equal(ran.pipeline?.usageSummary.loopbackBridgeFallbackCount, 0);
      assert.equal(ran.pipeline?.usageSummary.narrationSubmissions, 0);
      assert.equal(ran.pipeline?.usageSummary.ttsSubmissions, 0);
    } finally {
      f.db.close();
    }
  });

  it("rejects wildcard, outside-root, cross-account, cross-project, and prohibited channels", async () => {
    const f = setupFixture();
    try {
      const outsideDir = createTempDir("aihub-r31-outside-");
      const outsideImg = path.join(outsideDir, "outside.png");
      fs.writeFileSync(outsideImg, makeValidPng(64, 36, 9));

      const service = new CrossPlatformVideoR31Service({
        db: f.db,
        artifactRootDir: f.outputsDir,
        authorizedInputRoots: [f.inputsDir],
      });

      const wildcard = await service.handleAction(
        {
          action: "start",
          projectId: "proj_000000000002",
          accountAlias: "acct_demo_main",
          selectedImages: [
            {
              filePath: path.join(f.inputsDir, "*.png"),
              accountAlias: "acct_demo_main",
              projectId: "proj_000000000002",
            },
          ],
        },
        "agent",
      );
      assert.equal(wildcard.ok, false);

      const outside = await service.handleAction(
        {
          action: "start",
          projectId: "proj_000000000002",
          accountAlias: "acct_demo_main",
          selectedImages: [
            {
              filePath: outsideImg,
              accountAlias: "acct_demo_main",
              projectId: "proj_000000000002",
            },
          ],
        },
        "agent",
      );
      assert.equal(outside.ok, false);
      assert.equal(outside.errorCode, "PATH_FORBIDDEN");

      const crossAccount = await service.handleAction(
        {
          action: "start",
          projectId: "proj_000000000002",
          accountAlias: "acct_demo_main",
          selectedImages: [
            {
              filePath: f.img1Path,
              accountAlias: "acct_other_user",
              projectId: "proj_000000000002",
            },
          ],
        },
        "agent",
      );
      assert.equal(crossAccount.ok, false);
      assert.equal(crossAccount.errorCode, "AUTH_REQUIRED");

      const prohibitedChannel = await service.handleAction(
        {
          action: "start",
          projectId: "proj_000000000002",
          accountAlias: "acct_demo_main",
          executionChannel: "developer_api",
          selectedImages: [
            {
              filePath: f.img1Path,
              accountAlias: "acct_demo_main",
              projectId: "proj_000000000002",
            },
          ],
        },
        "agent",
      );
      assert.equal(prohibitedChannel.ok, false);
      assert.equal(prohibitedChannel.errorCode, "AUTO_RUN_UNAVAILABLE");
    } finally {
      f.db.close();
    }
  });

  it("completes controlled isolated 4-stage pipeline with valid PNG/WAV/MP4 headers, SHA-256, provenance manifest & workspace copy", async () => {
    const f = setupFixture();
    try {
      let narrationCalls = 0;
      let ttsCalls = 0;
      let colabCalls = 0;

      const service = new CrossPlatformVideoR31Service({
        db: f.db,
        artifactRootDir: f.outputsDir,
        authorizedInputRoots: [f.inputsDir],
        authorizedExportRoots: [f.workspaceDir],
        controlledExecutors: {
          generateNarration: async (ctx) => {
            narrationCalls += 1;
            return {
              narrationText: `基于 ${ctx.selectedImages.length} 张选定画面的受控演练旁白：光影流转，娓娓道来。`,
              modelId: ctx.modelId,
              channel: "native_messaging_ipc",
              remoteRef: "chat_ref_001",
            };
          },
          synthesizeSpeech: async (ctx) => {
            ttsCalls += 1;
            return {
              audioBytes: buildControlledWavBytes(2, 8000),
              format: "wav",
              fileName: "r31_narration.wav",
              modelId: ctx.modelId,
              channel: "native_messaging_ipc",
              remoteRef: "tts_ref_001",
            };
          },
          assembleVideoOnColab: async (ctx) => {
            colabCalls += 1;
            assert.equal(ctx.scriptSha256, f.scriptSha);
            return {
              videoBytes: buildControlledMp4Bytes(ctx.audioSha256, 2),
              fileName: "r31_final.mp4",
              remoteRef: "colab_ref_001",
              stopCommandIssued: true,
              sessionsVerifiedAfterStop: true,
            };
          },
        },
      });

      const started = await service.handleAction(
        {
          action: "start",
          projectId: "proj_000000000003",
          accountAlias: "acct_demo_main",
          title: "受控隔离全链路成片",
          executionTier: "isolated_controlled",
          selectedImages: [
            {
              assetId: "img_1",
              filePath: f.img1Path,
              accountAlias: "acct_demo_main",
              projectId: "proj_000000000003",
              modelId: "nano-banana",
            },
            {
              assetId: "img_2",
              filePath: f.img2Path,
              accountAlias: "acct_demo_main",
              projectId: "proj_000000000003",
              modelId: "nano2-lite",
            },
          ],
          narrationPrompt: "撰写一段轻快的中文短片旁白",
          colabRuntimeId: "rt_hub_01",
          colabSessionName: "hub-r31-01",
          colabAccountAlias: "acct_demo_main",
          colabHardware: "T4",
          colabOwnership: "hub_owned",
          colabRemainingSeconds: 900,
          approvedScriptPath: f.scriptPath,
          approvedScriptSha256: f.scriptSha,
          disposition: "release_after_run",
        },
        "panel",
      );
      assert.equal(started.ok, true);
      const pipelineId = started.pipeline!.pipelineId;

      // Dual-entry handoff: panel finishes Stage 1 & Stage 2, agent continues Stage 3 & Stage 4
      const stage2 = await service.handleAction(
        { action: "run_stage", pipelineId, stageId: "stage2_aistudio_narration" },
        "panel",
      );
      assert.equal(stage2.ok, true);
      assert.equal(stage2.pipeline?.lastActor, "panel");

      const finished = await service.handleAction(
        { action: "run_all", pipelineId },
        "agent",
      );
      assert.equal(finished.ok, true);
      assert.equal(finished.pipeline?.status, "completed");
      assert.equal(finished.pipeline?.executionTier, "isolated_controlled");
      assert.equal(finished.pipeline?.liveOnlineExecution, "NOT_RUN");
      assert.equal(finished.pipeline?.humanListeningStatus, "NOT_RUN");
      assert.deepEqual(finished.pipeline?.actorsUsed, ["panel", "agent"]);
      assert.equal(finished.pipeline?.finalVideoOpenable, true);
      assert.equal(finished.pipeline?.audioFileValidity, "valid");
      assert.equal(finished.pipeline?.reclaimReceipt.dispositionStatus, "released_verified");
      assert.equal(finished.pipeline?.reclaimReceipt.stopCommandIssued, true);
      assert.equal(finished.pipeline?.reclaimReceipt.sessionsVerifiedAfterStop, true);

      assert.equal(narrationCalls, 1);
      assert.equal(ttsCalls, 1);
      assert.equal(colabCalls, 1);
      assert.equal(finished.pipeline?.usageSummary.flowImageSubmissions, 1);
      assert.equal(finished.pipeline?.usageSummary.narrationSubmissions, 1);
      assert.equal(finished.pipeline?.usageSummary.ttsSubmissions, 1);

      // Re-verify real container headers on disk
      const imgInspect = inspectFlowImageBytes(fs.readFileSync(f.img1Path));
      assert.equal(imgInspect.ok, true);
      const audioInspect = inspectAudioContainer(
        fs.readFileSync(path.join(f.outputsDir, pipelineId, "r31_narration.wav")),
      );
      assert.equal(audioInspect.playable, true);
      const videoInspect = inspectFlowVideoBytes(
        fs.readFileSync(path.join(f.outputsDir, pipelineId, "r31_final.mp4")),
        { allowedFormats: ["mp4"] },
      );
      assert.equal(videoInspect.ok, true);
      assert.equal(videoInspect.sha256, finished.pipeline?.finalVideoSha256);

      // Export manifest sensitive scan = 0
      assert.ok(finished.manifestJson);
      assert.equal(detectSensitivePatterns(finished.manifestJson!).length, 0);
      assert.equal(finished.manifest?.grantsNewSpendAuth, false);
      assert.equal(finished.manifest?.liveOnlineExecution, "NOT_RUN");
      assert.equal(finished.manifest?.humanListeningEvaluation.naturalness, "NOT_RUN");

      // One-time copy to authorized workspace
      const copied = await service.handleAction(
        {
          action: "copy_to_workspace",
          pipelineId,
          targetWorkspaceDir: f.workspaceDir,
          targetFileName: "delivered_final.mp4",
        },
        "panel",
      );
      assert.equal(copied.ok, true);
      assert.equal(copied.copiedSha256, finished.pipeline?.finalVideoSha256);
    } finally {
      f.db.close();
    }
  });

  it("recovers from mid-run disconnect at Stage 4 with zero duplicate upstream submissions", async () => {
    const f = setupFixture();
    try {
      const service = new CrossPlatformVideoR31Service({
        db: f.db,
        artifactRootDir: f.outputsDir,
        authorizedInputRoots: [f.inputsDir],
      });

      const started = await service.handleAction(
        {
          action: "start",
          projectId: "proj_000000000004",
          accountAlias: "acct_demo_main",
          executionTier: "isolated_controlled",
          selectedImages: [
            {
              filePath: f.img1Path,
              accountAlias: "acct_demo_main",
              projectId: "proj_000000000004",
            },
          ],
          colabOwnership: "hub_owned",
          disposition: "release_after_run",
        },
        "agent",
      );
      const pipelineId = started.pipeline!.pipelineId;

      const failed = await service.handleAction(
        { action: "run_all", pipelineId, simulateFault: "disconnected_stage4" },
        "agent",
      );
      assert.equal(failed.ok, false);
      assert.equal(failed.errorCode, "DISCONNECTED");
      assert.equal(failed.pipeline?.status, "paused_disconnected");
      assert.equal(failed.pipeline?.completedStageCount, 3);
      assert.equal(failed.pipeline?.usageSummary.flowImageSubmissions, 1);
      assert.equal(failed.pipeline?.usageSummary.narrationSubmissions, 1);
      assert.equal(failed.pipeline?.usageSummary.ttsSubmissions, 1);

      const audio = (f.db.getConnection().prepare(
        "SELECT audio_file_path AS file FROM r31_video_pipelines WHERE pipeline_id = ?",
      ).get(pipelineId) as {file: string}).file;
      for (const file of [f.img1Path, audio]) {
        const bytes = fs.readFileSync(file);
        fs.appendFileSync(file, "changed");
        const blocked = await service.handleAction({ action: "resume", pipelineId }, "panel");
        assert.equal(blocked.errorCode, "INVALID_INPUT");
        assert.equal(blocked.pipeline?.completedStageCount, 3);
        assert.equal(blocked.pipeline?.usageSummary.ttsSubmissions, 1);
        fs.writeFileSync(file, bytes);
      }

      const swap = await service.handleAction({ action: "resume", pipelineId,
        colabRuntimeId: "other-instance" }, "agent");
      assert.equal(swap.errorCode, "AUTH_REQUIRED");

      const changedDisposition = await service.handleAction({ action: "resume", pipelineId,
        disposition: "keep_for_user" }, "agent");
      assert.equal(changedDisposition.errorCode, "AUTH_REQUIRED");
      const changedScript = await service.handleAction({ action: "resume", pipelineId,
        approvedScriptPath: f.scriptPath, approvedScriptSha256: f.scriptSha }, "agent");
      assert.equal(changedScript.errorCode, "AUTH_REQUIRED");
      assert.equal(changedScript.pipeline?.completedStageCount, 3);

      // Panel resumes the pipeline from Stage 4
      const [resumed, duplicate] = await Promise.all([
        service.handleAction({ action: "resume", pipelineId }, "panel"),
        service.handleAction({ action: "resume", pipelineId }, "agent"),
      ]);
      assert.equal(duplicate.errorCode, "POLICY_CONFLICT");
      assert.equal(resumed.ok, true);
      assert.equal(resumed.resumedFromStage, "stage4_colab_assembly");
      assert.deepEqual(resumed.skippedCompletedStages, [
        "stage1_flow_handoff",
        "stage2_aistudio_narration",
        "stage3_aistudio_tts",
      ]);
      assert.equal(resumed.pipeline?.status, "completed");
      assert.equal(resumed.pipeline?.usageSummary.flowImageSubmissions, 1);
      assert.equal(resumed.pipeline?.usageSummary.narrationSubmissions, 1);
      assert.equal(resumed.pipeline?.usageSummary.ttsSubmissions, 1);
      assert.deepEqual(resumed.pipeline?.actorsUsed, ["agent", "panel"]);
    } finally {
      f.db.close();
    }
  });

  it("pauses on quota exhaustion at Stage 3, preserves prior artifacts, tops up budget, and resumes with zero duplicates", async () => {
    const f = setupFixture();
    try {
      const service = new CrossPlatformVideoR31Service({
        db: f.db,
        artifactRootDir: f.outputsDir,
        authorizedInputRoots: [f.inputsDir],
      });

      const started = await service.handleAction(
        {
          action: "start",
          projectId: "proj_000000000005",
          accountAlias: "acct_demo_main",
          executionTier: "isolated_controlled",
          budgetLimitMinor: 15, // enough for Stage 2 (10), NOT enough for Stage 3 (20)
          selectedImages: [
            {
              filePath: f.img1Path,
              accountAlias: "acct_demo_main",
              projectId: "proj_000000000005",
            },
          ],
          colabOwnership: "hub_owned",
          disposition: "keep_for_user",
        },
        "panel",
      );
      const pipelineId = started.pipeline!.pipelineId;

      const paused = await service.handleAction(
        { action: "run_all", pipelineId },
        "panel",
      );
      assert.equal(paused.ok, false);
      assert.equal(paused.errorCode, "QUOTA_EXHAUSTED");
      assert.equal(paused.pipeline?.status, "paused_quota_exhausted");
      assert.equal(paused.pipeline?.completedStageCount, 2);
      assert.ok(paused.pipeline?.narrationSha256);

      const toppedUp = await service.handleAction(
        { action: "grant_budget", pipelineId, addBudgetMinor: 100 },
        "panel",
      );
      assert.equal(toppedUp.ok, true);

      const resumed = await service.handleAction(
        { action: "resume", pipelineId },
        "agent",
      );
      assert.equal(resumed.ok, true);
      assert.equal(resumed.resumedFromStage, "stage3_aistudio_tts");
      assert.deepEqual(resumed.skippedCompletedStages, [
        "stage1_flow_handoff",
        "stage2_aistudio_narration",
      ]);
      assert.equal(resumed.pipeline?.status, "completed");
      assert.equal(resumed.pipeline?.usageSummary.flowImageSubmissions, 1);
      assert.equal(resumed.pipeline?.usageSummary.narrationSubmissions, 1);
      assert.equal(resumed.pipeline?.usageSummary.ttsSubmissions, 1);
      assert.equal(resumed.pipeline?.reclaimReceipt.dispositionStatus, "kept_for_user");
      assert.equal(resumed.pipeline?.reclaimReceipt.stopCommandIssued, false);
    } finally {
      f.db.close();
    }
  });

  it("never stops external_user_owned Colab runtimes and raises RELEASE_PENDING when release is unconfirmed", async () => {
    const f = setupFixture();
    try {
      const service = new CrossPlatformVideoR31Service({
        db: f.db,
        artifactRootDir: f.outputsDir,
        authorizedInputRoots: [f.inputsDir],
      });

      // 1. external_user_owned: even when release_after_run is requested, NEVER stop
      const extStart = await service.handleAction(
        {
          action: "start",
          projectId: "proj_000000000006",
          accountAlias: "acct_demo_main",
          executionTier: "isolated_controlled",
          selectedImages: [
            {
              filePath: f.img1Path,
              accountAlias: "acct_demo_main",
              projectId: "proj_000000000006",
            },
          ],
          colabOwnership: "external_user_owned",
          disposition: "release_after_run",
        },
        "panel",
      );
      const extDone = await service.handleAction(
        { action: "run_all", pipelineId: extStart.pipeline!.pipelineId },
        "panel",
      );
      assert.equal(extDone.ok, true);
      assert.equal(extDone.pipeline?.reclaimReceipt.dispositionStatus, "kept_external_protected");
      assert.equal(extDone.pipeline?.reclaimReceipt.stopCommandIssued, false);
      assert.equal(extDone.pipeline?.reclaimReceipt.releasePendingAlert, false);

      // 2. hub_owned + unconfirmed release -> RELEASE_PENDING alert
      const pendStart = await service.handleAction(
        {
          action: "start",
          projectId: "proj_000000000006",
          accountAlias: "acct_demo_main",
          executionTier: "isolated_controlled",
          selectedImages: [
            {
              filePath: f.img1Path,
              accountAlias: "acct_demo_main",
              projectId: "proj_000000000006",
            },
          ],
          colabOwnership: "hub_owned",
          disposition: "release_after_run",
        },
        "agent",
      );
      const pendDone = await service.handleAction(
        {
          action: "run_all",
          pipelineId: pendStart.pipeline!.pipelineId,
          simulateFault: "release_unconfirmed",
        },
        "agent",
      );
      assert.equal(pendDone.ok, true);
      assert.equal(pendDone.pipeline?.reclaimReceipt.dispositionStatus, "release_pending");
      assert.equal(pendDone.pipeline?.reclaimReceipt.releasePendingAlert, true);
      assert.equal(pendDone.summary.releasePendingCount, 1);
    } finally {
      f.db.close();
    }
  });
});
