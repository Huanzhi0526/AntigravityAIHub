import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import zlib from "node:zlib";
import {
  AiStudioAdapter,
  AiStudioNanoBananaStudio,
  AiStudioStore,
  ensureAiStudioImageSchema,
} from "../../src/adapters/aistudio/index.js";
import { computeCrc32 } from "../../src/adapters/flow/image-inspector.js";
import { HUB_ERROR_CODES, isHubError } from "../../src/shared/index.js";

// Build a genuine, CRC-verified, zlib-compressed RGB PNG of exact dimensions and color.
function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(computeCrc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeValidPng(width: number, height: number, rgb: [number, number, number]): Uint8Array {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < width; x += 1) {
      const p = rowStart + 1 + x * 3;
      raw[p] = rgb[0];
      raw[p + 1] = rgb[1];
      raw[p + 2] = rgb[2];
    }
  }
  const idatData = zlib.deflateSync(raw);
  return new Uint8Array(
    Buffer.concat([
      sig,
      makePngChunk("IHDR", ihdr),
      makePngChunk("IDAT", idatData),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

function sha256Of(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

describe("V20 (#40) AI Studio Nano Banana Image & Iterative Editing", () => {
  const tempDirs: string[] = [];

  function makeEnv() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v20-unit-"));
    tempDirs.push(dir);
    const store = new AiStudioStore(dir);
    const adapter = new AiStudioAdapter(store);
    const studio = new AiStudioNanoBananaStudio(store, {
      artifactDir: path.join(dir, "aistudio-images"),
    });
    const projectId = "proj_0123456789ab";
    adapter.syncObservation(projectId, {
      accountAlias: "acct-demo-free",
      selectedModel: "nano-banana",
      pageMode: "specialized_tool",
      observedPageUrl: "https://aistudio.google.com/generate-image",
      billingIndicator: "free_tier",
      webVisibleLimitText: "网页限额待核对",
      dataSourceLabel: "受控单元测试观测",
      sampledAt: "2026-12-29T08:00:00.000Z",
    });
    return { dir, store, adapter, studio, projectId };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("initializes schema idempotently and discloses models, channel lock, account and limits", () => {
    const { dir, store, adapter, studio, projectId } = makeEnv();
    // Repeated schema ensure must be a clean no-op
    ensureAiStudioImageSchema(store.getDatabase());
    ensureAiStudioImageSchema(store.getDatabase());

    const refPath = path.join(dir, "ref-sample.png");
    fs.writeFileSync(refPath, makeValidPng(16, 16, [10, 120, 220]));

    const overview = adapter.getOverviewDetail(projectId);
    const inspect = studio.inspectCapabilities(
      {
        projectId,
        modelId: "Nano Banana Pro",
        aspectRatio: "16:9",
        count: 2,
        referencePaths: [refPath],
      },
      overview,
    );

    assert.equal(inspect.models.length, 2);
    assert.equal(inspect.activeModel.modelId, "nano-banana-pro");
    assert.equal(inspect.activeModel.maxReferenceImages, 8);
    assert.equal(inspect.aspectRatio, "16:9");
    assert.equal(inspect.count, 2);
    assert.equal(inspect.referenceInputs.length, 1);
    assert.equal(inspect.channelKind, "ai_studio_web");
    assert.equal(inspect.providerLocked, "aistudio_web");
    assert.equal(inspect.flowFallbackCount, 0);
    assert.equal(inspect.paidApiFallbackCount, 0);
    assert.equal(inspect.accountAlias, "acct-demo-free");
    assert.equal(inspect.canAutoSubmit, false); // no controlled driver registered yet

    // Block sensitive .env reference inputs
    const envFile = path.join(dir, ".env");
    fs.writeFileSync(envFile, "SECRET=placeholder\n");
    assert.throws(
      () =>
        studio.inspectCapabilities(
          { projectId, referencePaths: [envFile] },
          overview,
        ),
      (err) => isHubError(err) && err.code === HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
    );

    // Block non-image reference files
    const txtFile = path.join(dir, "notes.txt");
    fs.writeFileSync(txtFile, "not an image\n");
    assert.throws(
      () =>
        studio.inspectCapabilities(
          { projectId, referencePaths: [txtFile] },
          overview,
        ),
      (err) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
    );
    store.close();
  });

  it("strictly locks provider to aistudio_web and rejects flow/developer_api with POLICY_CONFLICT", async () => {
    const { store, adapter, studio, projectId } = makeEnv();
    const overview = adapter.getOverviewDetail(projectId);

    for (const forbidden of ["flow", "developer_api", "paid_api"]) {
      assert.throws(
        () => studio.inspectCapabilities({ projectId, provider: forbidden }, overview),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );
      await assert.rejects(
        () =>
          studio.generateInitial(
            { projectId, prompt: "test", provider: forbidden },
            overview,
          ),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );
    }
    store.close();
  });

  it("generates v0 and executes 2 consecutive iterative edits (v0 -> v1 -> v2) without overwriting original", async () => {
    const { store, adapter, studio, projectId } = makeEnv();
    const v0Bytes = makeValidPng(16, 16, [255, 80, 40]);
    const v1Bytes = makeValidPng(16, 16, [40, 200, 120]);
    const v2Bytes = makeValidPng(16, 16, [60, 110, 250]);
    const expectedOrder = [v0Bytes, v1Bytes, v2Bytes];
    let callCount = 0;

    studio.setControlledDriver(async (req) => {
      assert.equal(req.channelKind, "ai_studio_web");
      assert.equal(req.providerLocked, "aistudio_web");
      const bytes = expectedOrder[callCount]!;
      callCount += 1;
      if (req.operation === "edit") {
        assert.ok(req.parentImageBytes && req.parentImageBytes.byteLength > 0);
        assert.ok(req.parentSha256);
      }
      return { imageBytes: bytes };
    });

    const overview = adapter.getOverviewDetail(projectId);
    const r0 = await studio.generateInitial(
      {
        projectId,
        modelId: "nano-banana",
        prompt: "首版：晨光中的几何陶瓷杯",
        aspectRatio: "1:1",
        count: 1,
        verifyAspectRatio: true,
      },
      overview,
    );
    assert.equal(r0.version.revisionIndex, 0);
    assert.equal(r0.version.parentVersionId, null);
    assert.equal(r0.version.executionOrigin, "generated_controlled");
    assert.equal(r0.version.isVerifiedReal, true);
    assert.equal(r0.version.sha256, sha256Of(v0Bytes));
    assert.equal(r0.version.originalSha256, sha256Of(v0Bytes));
    assert.ok(r0.version.artifactPath?.startsWith("aistudio-images/"));
    assert.equal(r0.flowFallbackCount, 0);
    assert.equal(r0.paidApiFallbackCount, 0);

    // Edit 1: v0 -> v1
    const r1 = await studio.editFromVersion(
      {
        projectId,
        parentVersionId: r0.version.versionId,
        prompt: "第 1 次改图：改为柔和蓝绿色釉面",
        verifyAspectRatio: true,
      },
      overview,
    );
    assert.equal(r1.version.revisionIndex, 1);
    assert.equal(r1.version.chainId, r0.version.chainId);
    assert.equal(r1.version.parentVersionId, r0.version.versionId);
    assert.equal(r1.version.originalSha256, sha256Of(v0Bytes));
    assert.equal(r1.version.sha256, sha256Of(v1Bytes));
    assert.notEqual(r1.version.artifactPath, r0.version.artifactPath);
    assert.equal(r1.originalUntouchedVerified, true);

    // Edit 2: v1 -> v2
    const r2 = await studio.editFromVersion(
      {
        projectId,
        parentVersionId: r1.version.versionId,
        prompt: "第 2 次改图：改为深海蓝背景并保持杯型",
        verifyAspectRatio: true,
      },
      overview,
    );
    assert.equal(r2.version.revisionIndex, 2);
    assert.equal(r2.version.chainId, r0.version.chainId);
    assert.equal(r2.version.parentVersionId, r1.version.versionId);
    assert.equal(r2.version.originalSha256, sha256Of(v0Bytes));
    assert.equal(r2.version.sha256, sha256Of(v2Bytes));
    assert.notEqual(r2.version.artifactPath, r1.version.artifactPath);
    assert.notEqual(r2.version.artifactPath, r0.version.artifactPath);
    assert.equal(r2.originalUntouchedVerified, true);

    // Verify all 3 distinct files exist on disk with exact original SHA-256 untouched
    const p0 = studio.getArtifactDiskPath(projectId, r0.version.versionId)!;
    const p1 = studio.getArtifactDiskPath(projectId, r1.version.versionId)!;
    const p2 = studio.getArtifactDiskPath(projectId, r2.version.versionId)!;
    assert.equal(sha256Of(fs.readFileSync(p0)), sha256Of(v0Bytes));
    assert.equal(sha256Of(fs.readFileSync(p1)), sha256Of(v1Bytes));
    assert.equal(sha256Of(fs.readFileSync(p2)), sha256Of(v2Bytes));

    // Selecting v1 switches active selection cleanly while preserving v0 and v2
    const selectedV1 = studio.selectVersion(projectId, r1.version.versionId);
    assert.equal(selectedV1.isSelected, true);
    const list = studio.listVersions(projectId, { chainId: r0.version.chainId });
    assert.equal(list.length, 3);
    assert.equal(list.filter((v) => v.isSelected).length, 1);
    assert.equal(list.find((v) => v.versionId === r1.version.versionId)?.isSelected, true);

    // Preview returns verified data URL matching exact SHA-256
    const preview = studio.getPreviewDataUrl(projectId, r0.version.versionId);
    assert.ok(preview.dataUrl.startsWith("data:image/png;base64,"));
    assert.equal(preview.width, 16);
    assert.equal(preview.height, 16);
    assert.equal(preview.sha256, sha256Of(v0Bytes));
    store.close();
  });

  it("blocks auto-submit on billing change, preserves prompt & original on error, and rejects fake bytes", async () => {
    const { dir, store, adapter, studio, projectId } = makeEnv();
    const v0Bytes = makeValidPng(16, 16, [180, 90, 90]);
    studio.setControlledDriver(async () => ({ imageBytes: v0Bytes }));

    const freeOverview = adapter.getOverviewDetail(projectId);
    const v0 = await studio.generateInitial(
      { projectId, prompt: "原图素材" },
      freeOverview,
    );
    assert.equal(v0.version.isVerifiedReal, true);

    // 1. Billing switches to paid_key_detected -> auto-submit blocked, never marked generated!
    adapter.syncObservation(projectId, {
      accountAlias: "acct-demo-free",
      selectedModel: "nano-banana",
      pageMode: "specialized_tool",
      observedPageUrl: "https://aistudio.google.com/generate-image",
      billingIndicator: "paid_billing",
      hasPaidApiKey: true,
      dataSourceLabel: "受控单元测试观测",
      sampledAt: "2026-12-29T08:05:00.000Z",
    });
    const paidOverview = adapter.getOverviewDetail(projectId);
    const blockedEdit = await studio.editFromVersion(
      {
        projectId,
        parentVersionId: v0.version.versionId,
        prompt: "计费变化后尝试改图",
      },
      paidOverview,
    );
    assert.equal(blockedEdit.blockedByBilling, true);
    assert.equal(blockedEdit.version.executionOrigin, "waiting_web_handoff");
    assert.equal(blockedEdit.version.isVerifiedReal, false);
    assert.equal(blockedEdit.version.prompt, "计费变化后尝试改图");
    assert.equal(blockedEdit.originalUntouchedVerified, true);

    // Selecting unverified draft/waiting_web_handoff must fail
    assert.throws(
      () => studio.selectVersion(projectId, blockedEdit.version.versionId),
      (err) => isHubError(err) && err.code === HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
    );

    // 2. Restore free tier, simulate execution error -> preserves prompt & original untouched
    adapter.syncObservation(projectId, {
      accountAlias: "acct-demo-free",
      selectedModel: "nano-banana",
      pageMode: "specialized_tool",
      observedPageUrl: "https://aistudio.google.com/generate-image",
      billingIndicator: "free_tier",
      dataSourceLabel: "受控单元测试观测",
      sampledAt: "2026-12-29T08:10:00.000Z",
    });
    studio.setControlledDriver(async () => {
      throw new Error("模拟远端临时超时");
    });
    const failedEdit = await studio.editFromVersion(
      {
        projectId,
        parentVersionId: v0.version.versionId,
        prompt: "失败时必须保留此提示词",
      },
      adapter.getOverviewDetail(projectId),
    );
    assert.equal(failedEdit.version.executionOrigin, "failed");
    assert.equal(failedEdit.version.isVerifiedReal, false);
    assert.equal(failedEdit.version.prompt, "失败时必须保留此提示词");
    assert.equal(failedEdit.originalUntouchedVerified, true);

    // 3. Reject HTML error page disguised as PNG on web handoff import
    const fakeHtmlPath = path.join(dir, "fake.png");
    fs.writeFileSync(fakeHtmlPath, "<!doctype html><html><body>error</body></html>");
    assert.throws(
      () =>
        studio.importWebHandoffImage(
          { projectId, localImagePath: fakeHtmlPath, targetVersionId: blockedEdit.version.versionId },
          adapter.getOverviewDetail(projectId),
        ),
      (err) => isHubError(err) && err.code === HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
    );

    // 4. Real PNG import fulfills the waiting_web_handoff version with explicit imported_web_handoff origin
    const importedBytes = makeValidPng(24, 18, [30, 160, 200]);
    const imported = studio.importWebHandoffImage(
      {
        projectId,
        targetVersionId: blockedEdit.version.versionId,
        imageBytesBase64: Buffer.from(importedBytes).toString("base64"),
      },
      adapter.getOverviewDetail(projectId),
    );
    assert.equal(imported.version.executionOrigin, "imported_web_handoff");
    assert.equal(imported.version.isVerifiedReal, true);
    assert.equal(imported.version.sha256, sha256Of(importedBytes));
    assert.equal(imported.version.originalSha256, sha256Of(v0Bytes));
    store.close();
  });
});
