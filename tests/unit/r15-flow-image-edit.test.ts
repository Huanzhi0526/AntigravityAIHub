import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, it } from "node:test";
import {
  FLOW_IMAGE_EDIT_0_124_0_MATRIX,
  FlowRealImageEditRunner,
  LOCAL_EDIT_FULL_REDRAW_REJECTED,
  assertFlowArgsMatchRealContract,
  buildRealFlowImageEditArgv,
  encodeValidPng,
  isOpMarkedLocalFreeSafe,
  sanitizeAndValidateSvgOutput,
  verifyLocalMaskEditDiff,
  type FlowRealEditDriver,
  type FlowRealEditDriverInvocation,
} from "../../src/adapters/index.js";
import { HUB_ERROR_CODES, detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function sha256(buf: Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeSolidOrPatchedPng(
  width: number,
  height: number,
  baseRgb: [number, number, number],
  patch?: { x: number; y: number; w: number; h: number; rgb: [number, number, number] },
): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (b: Buffer): number => {
    let crc = 0xffffffff;
    for (let i = 0; i < b.length; i += 1) crc = crcTable[(crc ^ b[i]!) & 0xff]! ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, c]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x += 1) {
      const inPatch =
        patch &&
        x >= patch.x &&
        x < patch.x + patch.w &&
        y >= patch.y &&
        y < patch.y + patch.h;
      const rgb = inPatch ? patch.rgb : baseRgb;
      const o = y * stride + 1 + x * 4;
      raw[o] = rgb[0];
      raw[o + 1] = rgb[1];
      raw[o + 2] = rgb[2];
      raw[o + 3] = 255;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function setupR15TempEnv(driver?: FlowRealEditDriver | null) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r15-unit-"));
  const outRootDir = path.join(tmpDir, "edits-r15");
  fs.mkdirSync(outRootDir, { recursive: true });
  const srcPath = path.join(tmpDir, "original-source.png");
  const originalBytes = makeSolidOrPatchedPng(40, 40, [40, 80, 120]);
  fs.writeFileSync(srcPath, originalBytes);

  const db = new HubDatabase(path.join(tmpDir, "hub-data"));
  const project = db.ensureGlobalToolboxProject();
  let tick = 0;
  const runner = new FlowRealImageEditRunner({
    db,
    outRootDir,
    driver: driver ?? null,
    now: () => new Date(Date.parse("2026-12-30T02:00:00.000Z") + tick++ * 1000),
  });

  return {
    tmpDir,
    outRootDir,
    srcPath,
    originalBytes,
    originalSha: sha256(originalBytes),
    db,
    projectId: project.projectId,
    runner,
    cleanup() {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("R15 (#63) Flow real 0.124.0 image edit matrix, mask guard & lineage", () => {
  it("matches real gflow-cli 0.124.0 help fixture & never marks unverified cloud ops as local-free", () => {
    const fixturePath = path.resolve(process.cwd(), "tests/fixtures/gflow-0.124.0-help-sample.json");
    const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf-8")) as {
      version: string;
      commands: Array<{ path: string[]; spends_credits: boolean; params: Array<{ opts: string[] }> }>;
    };
    assert.equal(fixture.version, "0.124.0");
    const byPath = new Map(fixture.commands.map((c) => [c.path.join(" "), c]));

    for (const entry of FLOW_IMAGE_EDIT_0_124_0_MATRIX) {
      assert.equal(entry.unverifiedCloudNeverMarkedLocalFree, true);
      assert.equal(entry.realOnlineStatus, "NOT_RUN");

      if (entry.cliCommand) {
        const real = byPath.get(entry.cliCommand);
        assert.ok(real, `Fixture must contain ${entry.cliCommand}`);
        if (real.spends_credits) {
          assert.equal(entry.uploadsToCloud, true, `${entry.cliCommand} spends credits -> must disclose cloud`);
          assert.equal(
            isOpMarkedLocalFreeSafe(entry),
            false,
            `${entry.cliCommand} MUST NEVER be marked local-free`,
          );
          assert.notEqual(entry.quotaSource, "local_free");
        } else {
          assert.equal(entry.executionLocality, "local_only");
          assert.equal(isOpMarkedLocalFreeSafe(entry), true);
        }
      } else {
        // local_inpaint has NO CLI mask flag in gflow 0.124.0
        assert.equal(entry.opId, "local_inpaint");
        const i2iFlags = byPath.get("image i2i")!.params.flatMap((p) => p.opts);
        assert.equal(i2iFlags.includes("--mask"), false);
        assert.equal(i2iFlags.includes("--inpaint"), false);
        assert.equal(i2iFlags.includes("--region"), false);
        assert.equal(isOpMarkedLocalFreeSafe(entry), false);
      }
    }

    // Explicitly assert extract_layers & export_svg are unverified_cloud_op (not local_free)
    const layers = FLOW_IMAGE_EDIT_0_124_0_MATRIX.find((e) => e.opId === "extract_layers")!;
    const svg = FLOW_IMAGE_EDIT_0_124_0_MATRIX.find((e) => e.opId === "export_svg")!;
    assert.equal(layers.quotaSource, "unverified_cloud_op");
    assert.equal(svg.quotaSource, "unverified_cloud_op");
    assert.equal(detectSensitivePatterns(JSON.stringify(FLOW_IMAGE_EDIT_0_124_0_MATRIX)).length, 0);
  });

  it("builds valid real 0.124.0 argv passing R03 guard & rejects local_inpaint / paid provider", () => {
    const i2i = buildRealFlowImageEditArgv({
      opId: "reference_edit",
      prompt: "暖色电影光效",
      sourceRef: "src.png",
      modelId: "nano-banana",
      aspect: "16:9",
      resolution: "2k",
      outDir: "out",
    });
    assert.deepEqual(i2i.slice(0, 3), ["image", "i2i", "暖色电影光效"]);
    assert.ok(i2i.includes("--provider") && i2i.includes("flow"));
    assert.ok(!i2i.includes("--max-credits") && !i2i.includes("--pool") && !i2i.includes("--prompt"));
    assertFlowArgsMatchRealContract(i2i);

    const upscale = buildRealFlowImageEditArgv({
      opId: "upscale",
      mediaId: "mid_123",
      scale: "2k",
      outDir: "out",
    });
    assert.deepEqual(upscale, ["image", "upscale", "mid_123", "--scale", "2k", "--out", "out", "--json"]);
    assertFlowArgsMatchRealContract(upscale);

    const layers = buildRealFlowImageEditArgv({
      opId: "extract_layers",
      sourceRef: "src.png",
      prompt: "分离人物和背景",
      outDir: "out-layers",
    });
    assert.deepEqual(layers, ["image", "layers", "src.png", "--prompt", "分离人物和背景", "--out-dir", "out-layers", "--json"]);
    assertFlowArgsMatchRealContract(layers);

    const svg = buildRealFlowImageEditArgv({
      opId: "export_svg",
      prompt: "扁平科技图标",
      aspect: "1:1",
      sourceRef: "src.png",
      embedSvg: true,
      outDir: "out-svg",
    });
    assert.deepEqual(svg, ["image", "svg", "扁平科技图标", "--aspect", "1:1", "--image", "src.png", "--embed", "--out-dir", "out-svg", "--json"]);
    assertFlowArgsMatchRealContract(svg);

    const pptx = buildRealFlowImageEditArgv({
      opId: "svg_to_pptx",
      sourceRef: "deck.svg",
      outFile: "deck.pptx",
    });
    assert.deepEqual(pptx, ["image", "pptx", "deck.svg", "--out-file", "deck.pptx", "--json"]);
    assertFlowArgsMatchRealContract(pptx);

    // Reject local_inpaint CLI substitution & non-flow provider
    assert.throws(
      () => buildRealFlowImageEditArgv({ opId: "local_inpaint", prompt: "只改左下角", outDir: "out" }),
      /局部遮罩编辑参数/,
    );
    assert.throws(
      () => buildRealFlowImageEditArgv({ opId: "reference_edit", prompt: "test", sourceRef: "a.png", outDir: "out", provider: "gemini" }),
      /非 Flow 渠道/,
    );
    assert.throws(
      () => buildRealFlowImageEditArgv({ opId: "upscale", mediaId: "m1", scale: "16k", outDir: "out" }),
      /不支持的放大倍率/,
    );
    assert.throws(
      () => buildRealFlowImageEditArgv({ opId: "export_svg", prompt: "test", aspect: "21:9", outDir: "out" }),
      /image svg 不支持画幅/,
    );
  });

  it("preserves immutable v0 original SHA-256 across continuous lineage v0 -> v1 -> v2", async () => {
    const calls: FlowRealEditDriverInvocation[] = [];
    const env = setupR15TempEnv({
      async execute(inv) {
        calls.push(inv);
        if (inv.opId === "reference_edit") {
          return {
            outcome: "completed",
            bytes: makeSolidOrPatchedPng(40, 40, [90, 130, 170]),
            remoteRef: "rem_v1",
          };
        }
        return {
          outcome: "completed",
          bytes: makeSolidOrPatchedPng(80, 80, [90, 130, 170]),
          remoteRef: "rem_v2",
        };
      },
    });
    try {
      const v0 = env.runner.registerOriginal({
        projectId: env.projectId,
        sourceFilePath: env.srcPath,
        modelId: "nano-banana",
      });
      assert.equal(v0.versionLabel, "v0");
      assert.equal(v0.originalSha256, env.originalSha);
      assert.equal(v0.parentVersionId, null);

      const r1 = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "reference_edit",
        prompt: "调整为夕阳色调",
        modelId: "nano-banana",
        aspect: "1:1",
        requestKey: "req_v1",
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.record.versionLabel, "v1");
      assert.equal(r1.record.parentVersionId, v0.versionId);
      assert.equal(r1.record.originalSha256, env.originalSha);
      assert.equal(r1.record.actualEditScope, "full_image_redraw");
      assert.equal(r1.record.executionLocality, "cloud_upload");
      assert.equal(r1.record.quotaSource, "zero_credit_image_limit");

      const r2 = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: r1.record.versionId,
        opId: "upscale",
        prompt: "放大到 2K",
        scale: "2k",
        mediaId: "media_v1",
        requestKey: "req_v2",
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.record.versionLabel, "v2");
      assert.equal(r2.record.parentVersionId, r1.record.versionId);
      assert.equal(r2.record.originalSha256, env.originalSha);
      assert.equal(r2.record.actualEditScope, "upscale");
      assert.equal(r2.record.width, 80);
      assert.equal(r2.record.height, 80);

      // Verify v0 file on disk is 100% untouched byte-for-byte
      const v0DiskBytes = fs.readFileSync(path.join(env.outRootDir, v0.relativePath!));
      assert.equal(sha256(v0DiskBytes), env.originalSha);
      assert.equal(calls.length, 2);
      assertFlowArgsMatchRealContract(calls[0]!.argv);
      assertFlowArgsMatchRealContract(calls[1]!.argv);
    } finally {
      env.cleanup();
    }
  });

  it("hard-rejects full-image redraw substitution for local_inpaint and accepts verified masked edits", async () => {
    const maskRegion = { x: 10, y: 10, width: 10, height: 10 };
    const env = setupR15TempEnv({
      async execute(inv) {
        if (inv.requestKey === "local_claimed_redraw") {
          return {
            outcome: "completed",
            bytes: makeSolidOrPatchedPng(40, 40, [40, 80, 120], { x: 10, y: 10, w: 10, h: 10, rgb: [255, 0, 0] }),
            claimedActualScope: "full_image_redraw",
          };
        }
        if (inv.requestKey === "local_pixel_leak") {
          // Entire image changed (outside mask!) -> must be rejected!
          return {
            outcome: "completed",
            bytes: makeSolidOrPatchedPng(40, 40, [200, 100, 50]),
          };
        }
        // Legitimate strictly masked local edit
        return {
          outcome: "completed",
          bytes: makeSolidOrPatchedPng(40, 40, [40, 80, 120], { x: 10, y: 10, w: 10, h: 10, rgb: [220, 40, 40] }),
        };
      },
    });
    try {
      const v0 = env.runner.registerOriginal({ projectId: env.projectId, sourceFilePath: env.srcPath });

      // Missing mask rejected
      await assert.rejects(
        () =>
          env.runner.runEdit({
            projectId: env.projectId,
            parentVersionId: v0.versionId,
            opId: "local_inpaint",
            prompt: "局部修改",
            requestKey: "local_no_mask",
          }),
        /显式遮罩区域/,
      );

      // Driver claims full_image_redraw -> hard reject
      const bad1 = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "local_inpaint",
        prompt: "只改方块",
        maskRegion,
        requestKey: "local_claimed_redraw",
      });
      assert.equal(bad1.ok, false);
      assert.equal(bad1.errorCode, LOCAL_EDIT_FULL_REDRAW_REJECTED);
      assert.equal(bad1.record.status, "rejected_full_redraw");
      assert.equal(bad1.record.relativePath, null);

      // Pixels modified outside mask -> hard reject
      const bad2 = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "local_inpaint",
        prompt: "只改方块",
        maskRegion,
        requestKey: "local_pixel_leak",
      });
      assert.equal(bad2.ok, false);
      assert.equal(bad2.errorCode, LOCAL_EDIT_FULL_REDRAW_REJECTED);
      assert.equal(bad2.record.actualEditScope, "full_image_redraw");
      assert.ok((bad2.record.maskDiffStats?.outsideChangeRatio ?? 0) > 0.5);

      // Strictly inside mask -> verified & saved!
      const good = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "local_inpaint",
        prompt: "只改方块为红色",
        maskRegion,
        requestKey: "local_masked_ok",
      });
      assert.equal(good.ok, true);
      assert.equal(good.record.actualEditScope, "masked_local_verified");
      assert.equal(good.record.maskDiffStats?.maskVerified, true);
      assert.equal(good.record.maskDiffStats?.changedPixelsOutsideMask, 0);
      assert.equal(good.record.maskDiffStats?.changedPixelsInMask, 100);

      // Also directly verify helper on mismatched sizes
      const diffCheck = verifyLocalMaskEditDiff({
        sourceBytes: env.originalBytes,
        outputBytes: makeSolidOrPatchedPng(20, 20, [40, 80, 120]),
        maskRegion,
      });
      assert.equal(diffCheck.verified, false);
      assert.equal(diffCheck.actualEditScope, "full_image_redraw");
    } finally {
      env.cleanup();
    }
  });

  it("verifies layer extraction PNGs, enforces SVG XSS sanitization, blocks upscale shrink & preserves v0 on failure", async () => {
    const safeSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#1e293b"/></svg>`,
      "utf-8",
    );
    const xssSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><script>alert(1)</script></svg>`,
      "utf-8",
    );
    const extUseSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><use href="https://example.com/evil.svg#x"/></svg>`,
      "utf-8",
    );

    assert.equal(sanitizeAndValidateSvgOutput(safeSvg).ok, true);
    assert.equal(sanitizeAndValidateSvgOutput(xssSvg).ok, false);
    assert.equal(sanitizeAndValidateSvgOutput(extUseSvg).ok, false);

    const env = setupR15TempEnv({
      async execute(inv) {
        if (inv.requestKey === "layers_ok") {
          return {
            outcome: "completed",
            layerFiles: [
              { role: "background", fileName: "bg.png", bytes: encodeValidPng(40, 40, 10) },
              { role: "foreground", fileName: "fg.png", bytes: encodeValidPng(40, 40, 20) },
            ],
          };
        }
        if (inv.requestKey === "layers_bad") {
          return {
            outcome: "completed",
            layerFiles: [{ role: "bg", fileName: "bad.png", bytes: Buffer.from("<html>error</html>") }],
          };
        }
        if (inv.requestKey === "svg_xss") {
          return { outcome: "completed", bytes: xssSvg };
        }
        if (inv.requestKey === "svg_ok") {
          return { outcome: "completed", bytes: safeSvg };
        }
        if (inv.requestKey === "upscale_shrink") {
          return { outcome: "completed", bytes: makeSolidOrPatchedPng(20, 20, [10, 20, 30]) };
        }
        return { outcome: "cancelled", errorMessage: "用户主动取消" };
      },
    });
    try {
      const v0 = env.runner.registerOriginal({ projectId: env.projectId, sourceFilePath: env.srcPath });

      const layersOk = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "extract_layers",
        prompt: "提取前景",
        requestKey: "layers_ok",
      });
      assert.equal(layersOk.ok, true);
      assert.equal(layersOk.record.extraFiles.length, 2);
      assert.equal(layersOk.record.quotaSource, "unverified_cloud_op");
      assert.equal(layersOk.record.uploadsToCloud, true);

      const layersBad = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "extract_layers",
        prompt: "坏层",
        requestKey: "layers_bad",
      });
      assert.equal(layersBad.ok, false);
      assert.equal(layersBad.errorCode, "LAYER_INVALID_PNG");

      const svgBad = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "export_svg",
        prompt: "导出 SVG",
        requestKey: "svg_xss",
      });
      assert.equal(svgBad.ok, false);
      assert.equal(svgBad.errorCode, "SVG_XSS_BLOCKED");
      assert.equal(svgBad.record.relativePath, null);

      const svgOk = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "export_svg",
        prompt: "导出安全 SVG",
        requestKey: "svg_ok",
      });
      assert.equal(svgOk.ok, true);
      assert.equal(svgOk.record.actualEditScope, "svg_export");
      assert.equal(svgOk.record.quotaSource, "unverified_cloud_op");

      const shrink = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "upscale",
        prompt: "放大",
        scale: "4k",
        requestKey: "upscale_shrink",
      });
      assert.equal(shrink.ok, false);
      assert.equal(shrink.errorCode, "UPSCALE_DIMENSION_REGRESSION");
      assert.equal(shrink.record.quotaSource, "unverified_cloud_op");

      const cancelled = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "reference_edit",
        prompt: "取消",
        requestKey: "cancel_op",
      });
      assert.equal(cancelled.ok, false);
      assert.equal(cancelled.record.status, "cancelled_preserved");

      // v0 completely intact
      const v0Disk = fs.readFileSync(path.join(env.outRootDir, v0.relativePath!));
      assert.equal(sha256(v0Disk), env.originalSha);
    } finally {
      env.cleanup();
    }
  });

  it("blocks blind resubmit via R06 guard when previous request ended outcome_unknown", async () => {
    let driverCalls = 0;
    const env = setupR15TempEnv({
      async execute() {
        driverCalls += 1;
        return { outcome: "outcome_unknown", errorMessage: "远端响应超时，无法确认是否已生成" };
      },
    });
    try {
      const v0 = env.runner.registerOriginal({ projectId: env.projectId, sourceFilePath: env.srcPath });

      const first = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "reference_edit",
        prompt: "高风险超时请求",
        requestKey: "req_unknown_01",
      });
      assert.equal(first.ok, false);
      assert.equal(first.record.status, "outcome_unknown");
      assert.equal(first.resubmitBlocked, true);
      assert.equal(first.errorCode, HUB_ERROR_CODES.SUBMISSION_UNKNOWN);
      assert.equal(driverCalls, 1);

      // Second call with SAME requestKey MUST be hard-blocked WITHOUT calling driver again!
      const second = await env.runner.runEdit({
        projectId: env.projectId,
        parentVersionId: v0.versionId,
        opId: "reference_edit",
        prompt: "高风险超时请求",
        requestKey: "req_unknown_01",
      });
      assert.equal(second.ok, false);
      assert.equal(second.resubmitBlocked, true);
      assert.equal(second.errorCode, HUB_ERROR_CODES.SUBMISSION_UNKNOWN);
      assert.equal(driverCalls, 1, "R06 guard MUST prevent blind resubmit");

      // Read-only check_outcome succeeds in returning locked status
      const checked = env.runner.checkOutcomeByRequestKey(env.projectId, "req_unknown_01");
      assert.equal(checked?.status, "outcome_unknown");
    } finally {
      env.cleanup();
    }
  });
});
