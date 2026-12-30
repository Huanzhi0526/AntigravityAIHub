import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import zlib from "node:zlib";
import {
  AiStudioImageMemberChannel,
  AiStudioMemberConnector,
  AiStudioNanoBananaStudio,
  AiStudioStore,
  CHROME_NM_PROTOCOL_VERSION,
  PerUserIpcClient,
  PerUserIpcServer,
  assertExclusiveAiStudioImageChannel,
  type NativeMessageEnvelope,
} from "../../src/adapters/aistudio/index.js";
import { computeCrc32 } from "../../src/adapters/flow/image-inspector.js";
import { HUB_ERROR_CODES, HubError, detectSensitivePatterns } from "../../src/shared/index.js";

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(computeCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeValidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height);
  for (let y = 0; y < height; y += 1) {
    const start = y * rowStride;
    raw[start] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[start + 1 + x * 3] = rgb[0];
      raw[start + 1 + x * 3 + 1] = rgb[1];
      raw[start + 1 + x * 3 + 2] = rgb[2];
    }
  }
  return Buffer.concat([
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", zlib.deflateSync(raw)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makePipeEndpoint(tag: string): string {
  const rand = crypto.randomBytes(4).toString("hex");
  return process.platform === "win32"
    ? `\\\\.\\pipe\\ai-hub-aistudio-nm-r22-${tag}-${rand}`
    : path.join(os.tmpdir(), `ai-hub-aistudio-nm-r22-${tag}-${rand}.sock`);
}

function sha256Hex(buf: Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeIsolatedHarness(params: {
  dir: string;
  endpoint: string;
  model: string;
  accountAlias: string;
}) {
  const store = new AiStudioStore(params.dir);
  const ipcClient = new PerUserIpcClient({ endpoint: params.endpoint, timeoutMs: 2_500 });
  const connector = new AiStudioMemberConnector({
    store,
    executionMode: "isolated_protocol_harness",
    ipcClient,
  });
  const studio = new AiStudioNanoBananaStudio(store, {
    artifactDir: path.join(params.dir, "aistudio-images"),
  });
  const channel = new AiStudioImageMemberChannel({
    store,
    memberConnector: connector,
    nanoBananaStudio: studio,
    ipcClient,
  });
  return { store, ipcClient, connector, studio, channel };
}

function makeOkObservation(params: {
  tabId?: string;
  remoteSessionRef?: string;
  accountAlias?: string;
  activeModel?: string;
}): Record<string, unknown> {
  return {
    tabId: params.tabId ?? "tab-r22-01",
    pageUrl: "https://aistudio.google.com/generate-image",
    remoteSessionRef: params.remoteSessionRef ?? "sess_r22_001",
    sessionActive: true,
    loginRequired: false,
    accountAlias: params.accountAlias ?? "acct-r22-demo",
    membershipConfirmed: true,
    billingState: "member_web_free_verified",
    billingEvidence: "网页会员日额度已正面核实（无付费 API 项目）",
    paidProjectDetected: false,
    apiKeyDetected: false,
    activeModel: params.activeModel ?? "nano-banana",
  };
}

describe("R22 (#70) AI Studio Nano Banana member image & iterative edit", () => {
  it("fails closed under default production R04/R20 gate (0 fake send, 0 Flow crossover, 0 paid API fallback)", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r22-prod-"));
    const store = new AiStudioStore(tempDir);
    const connector = new AiStudioMemberConnector({ store, executionMode: "production" });
    const studio = new AiStudioNanoBananaStudio(store, {
      artifactDir: path.join(tempDir, "aistudio-images"),
    });
    const channel = new AiStudioImageMemberChannel({
      store,
      memberConnector: connector,
      nanoBananaStudio: studio,
    });

    const projectId = "proj_000000000001";
    try {
      const status = channel.getMemberChannelStatus(projectId, {
        requiredModel: "nano-banana",
        expectedAccountAlias: "acct-r22-demo",
      });
      assert.equal(status.ticketId, "R22-issue-70");
      assert.equal(status.platform, "aistudio");
      assert.equal(status.channelLocked, "aistudio_web");
      assert.equal(status.channelIsolationBadge, "AI Studio 独立渠道（不混用 Flow）");
      assert.equal(status.memberGateState, "r04_blocked");
      assert.equal(status.productionUnlocked, false);
      assert.equal(status.r04Verdict, "blocked");
      assert.equal(status.canSubmitMemberOnline, false);
      assert.equal(status.flowCrossChargeCount, 0);
      assert.equal(status.flowFallbackCount, 0);
      assert.equal(status.paidApiFallbackCount, 0);

      const submitRes = await channel.submitMemberImageTurn({
        projectId,
        operation: "generate",
        modelId: "nano-banana",
        prompt: "测试默认生产环境门禁必须阻断",
      });
      assert.equal(submitRes.ok, false);
      assert.equal(submitRes.blockedByGate, true);
      assert.equal(submitRes.outcome, "blocked");
      assert.equal(submitRes.flowCrossChargeCount, 0);
      assert.equal(submitRes.flowFallbackCount, 0);
      assert.equal(submitRes.paidApiFallbackCount, 0);
      assert.equal(studio.listVersions(projectId).length, 0);

      // Reconcile under production gate also stays honestly blocked
      const recRes = await channel.reconcileMemberImageTurn({
        projectId,
        remoteSessionRef: "sess_r22_fake",
      });
      assert.equal(recRes.ok, false);
      assert.equal(recRes.outcome, "blocked");
      assert.equal(recRes.blindResubmitPrevented, true);

      assert.equal(detectSensitivePatterns(JSON.stringify(status)).length, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(submitRes)).length, 0);
    } finally {
      store.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("hard-rejects Flow channel mixing, developer API fallback, and loopback bridge", () => {
    for (const badChannel of [
      "flow",
      "gflow",
      "flow_image",
      "flow_nano_banana",
      "google_flow",
      "developer_api",
      "gemini_api",
      "api_key",
      "paid_api",
      "loopback_http_bridge",
      "local_mock_chromium",
      "manual_copy_paste",
    ]) {
      assert.throws(
        () => assertExclusiveAiStudioImageChannel(badChannel),
        (err: unknown) =>
          err instanceof HubError && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );
    }
    assert.equal(assertExclusiveAiStudioImageChannel("aistudio_web"), "aistudio_web");
    assert.equal(assertExclusiveAiStudioImageChannel(undefined), "aistudio_web");
  });

  it("supports isolated Native Messaging IPC text-to-image, reference image, v0->v1->v2 lineage, per-model usage, and anti-Flow response guard", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r22-ipc-"));
    const refPath = path.join(tempDir, "ref.png");
    fs.writeFileSync(refPath, makeValidPng(16, 16, [250, 210, 80]));

    const v0Png = makeValidPng(32, 32, [220, 80, 60]);
    const v1Png = makeValidPng(32, 32, [70, 200, 110]);
    const v2Png = makeValidPng(32, 32, [60, 110, 235]);
    const proPng = makeValidPng(32, 32, [180, 70, 220]);

    const endpoint = makePipeEndpoint("lineage");
    let activeModel = "nano-banana";
    let forceFlowChannelInResponse = false;
    let imageCallCount = 0;

    const server = new PerUserIpcServer({
      endpoint,
      handler: async (frame: NativeMessageEnvelope): Promise<NativeMessageEnvelope> => {
        if (frame.type === "session_observe") {
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: frame.id,
            type: "session_observe_result",
            timestamp: new Date().toISOString(),
            payload: makeOkObservation({ activeModel }),
          };
        }
        if (frame.type === "image_generate" || frame.type === "image_edit") {
          imageCallCount += 1;
          if (forceFlowChannelInResponse) {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: frame.id,
              type: `${frame.type}_result` as NativeMessageEnvelope["type"],
              timestamp: new Date().toISOString(),
              payload: {
                status: "saved",
                channel: "flow",
                flowCrossChargeCount: 1,
                imageBytesBase64: v1Png.toString("base64"),
              },
            };
          }
          const bytes =
            frame.payload.modelId === "nano-banana-pro"
              ? proPng
              : imageCallCount === 1
                ? v0Png
                : imageCallCount === 2
                  ? v1Png
                  : v2Png;
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: frame.id,
            type: `${frame.type}_result` as NativeMessageEnvelope["type"],
            timestamp: new Date().toISOString(),
            payload: {
              status: "saved",
              channel: "aistudio_web",
              flowCrossChargeCount: 0,
              remoteSessionRef: "sess_r22_001",
              remoteTaskRef: `task_r22_${imageCallCount}`,
              accountAlias: "acct-r22-demo",
              imageBytesBase64: bytes.toString("base64"),
            },
          };
        }
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: frame.id,
          type: "error",
          timestamp: new Date().toISOString(),
          payload: { code: "UNSUPPORTED", message: "unsupported" },
        };
      },
    });

    await server.start();
    const { store, connector, studio, channel } = makeIsolatedHarness({
      dir: tempDir,
      endpoint,
      model: "nano-banana",
      accountAlias: "acct-r22-demo",
    });

    try {
      const projectId = "proj_000000000002";
      const bound = await connector.verifyAndBindSession(projectId, {
        expectedAccountAlias: "acct-r22-demo",
      });
      assert.equal(bound.ok, true);
      assert.equal(bound.productionUnlocked, false); // R04 remains honestly false!

      // v0 text-to-image
      const v0 = await channel.submitMemberImageTurn({
        projectId,
        operation: "generate",
        modelId: "nano-banana",
        prompt: "生成森林小屋原图 v0",
        aspectRatio: "1:1",
      });
      assert.equal(v0.ok, true);
      assert.equal(v0.outcome, "saved");
      assert.equal(v0.platform, "aistudio");
      assert.equal(v0.channelLocked, "aistudio_web");
      assert.equal(v0.flowCrossChargeCount, 0);
      assert.equal(v0.version?.sha256, sha256Hex(v0Png));
      assert.equal(v0.version?.revisionIndex, 0);

      // v1 edit
      const v1 = await channel.submitMemberImageTurn({
        projectId,
        operation: "edit",
        parentVersionId: v0.version!.versionId,
        modelId: "nano-banana",
        prompt: "添加黄昏暖光 v1",
      });
      assert.equal(v1.ok, true);
      assert.equal(v1.version?.parentVersionId, v0.version!.versionId);
      assert.equal(v1.version?.chainId, v0.version!.chainId);
      assert.equal(v1.version?.revisionIndex, 1);
      assert.equal(v1.version?.originalSha256, v0.version!.sha256);

      // v2 edit
      const v2 = await channel.submitMemberImageTurn({
        projectId,
        operation: "edit",
        parentVersionId: v1.version!.versionId,
        modelId: "nano-banana",
        prompt: "添加薄雾与灯笼 v2",
      });
      assert.equal(v2.ok, true);
      assert.equal(v2.version?.parentVersionId, v1.version!.versionId);
      assert.equal(v2.version?.chainId, v0.version!.chainId);
      assert.equal(v2.version?.revisionIndex, 2);
      assert.equal(v2.version?.originalSha256, v0.version!.sha256);
      assert.equal(v2.originalUntouchedVerified, true);

      // Reject spoofed Flow response with cross-charge
      forceFlowChannelInResponse = true;
      const badResp = await channel.submitMemberImageTurn({
        projectId,
        operation: "edit",
        parentVersionId: v2.version!.versionId,
        modelId: "nano-banana",
        prompt: "伪造 Flow 渠道响应应被拦截",
      });
      assert.equal(badResp.ok, false);
      assert.equal(badResp.errorCode, HUB_ERROR_CODES.POLICY_CONFLICT);
      assert.equal(badResp.flowCrossChargeCount, 0);
      assert.equal(badResp.originalUntouchedVerified, true);
      forceFlowChannelInResponse = false;

      // Verify v0, v1, v2 bytes on disk remain 100% untouched
      const v0Disk = studio.getArtifactDiskPath(projectId, v0.version!.versionId)!;
      const v1Disk = studio.getArtifactDiskPath(projectId, v1.version!.versionId)!;
      const v2Disk = studio.getArtifactDiskPath(projectId, v2.version!.versionId)!;
      assert.equal(sha256Hex(fs.readFileSync(v0Disk)), sha256Hex(v0Png));
      assert.equal(sha256Hex(fs.readFileSync(v1Disk)), sha256Hex(v1Png));
      assert.equal(sha256Hex(fs.readFileSync(v2Disk)), sha256Hex(v2Png));

      // Bind Nano Banana Pro and generate with reference image
      activeModel = "nano-banana-pro";
      await connector.verifyAndBindSession(projectId, {
        expectedAccountAlias: "acct-r22-demo",
      });
      const proRes = await channel.submitMemberImageTurn({
        projectId,
        operation: "generate",
        modelId: "nano-banana-pro",
        prompt: "使用参考图生成 Pro 版",
        referencePaths: [refPath],
      });
      assert.equal(proRes.ok, true);
      assert.equal(proRes.version?.modelId, "nano-banana-pro");
      assert.equal(proRes.version?.referenceInputs.length, 1);

      // Verify independent per-model usage ledger & lineage
      const status = channel.getMemberChannelStatus(projectId);
      assert.equal(status.flowCrossChargeCount, 0);
      assert.equal(status.totalVerifiedVersions, 4);
      const nbUsage = status.modelUsageByModel.find((u) => u.modelId === "nano-banana")!;
      const proUsage = status.modelUsageByModel.find((u) => u.modelId === "nano-banana-pro")!;
      assert.equal(nbUsage.verifiedCount, 3);
      assert.equal(nbUsage.failedOrCancelledCount, 1);
      assert.equal(nbUsage.flowCrossChargeCount, 0);
      assert.equal(proUsage.verifiedCount, 1);
      assert.equal(proUsage.flowCrossChargeCount, 0);

      const mainChain = status.lineageChains.find((c) => c.chainId === v0.version!.chainId)!;
      assert.equal(mainChain.nodeCount, 3);
      assert.deepEqual(
        mainChain.nodes.map((n) => n.revisionIndex),
        [0, 1, 2],
      );
      assert.equal(detectSensitivePatterns(JSON.stringify(status)).length, 0);
    } finally {
      store.close();
      await server.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves all prior versions on failure, cancellation, account switch, and blocks blind resubmit on outcome_unknown (R06 reconcile-only)", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-r22-recovery-"));
    const v0Png = makeValidPng(24, 24, [150, 120, 90]);
    const recoveredPng = makeValidPng(24, 24, [90, 200, 180]);
    const endpoint = makePipeEndpoint("recovery");

    let activeAccount = "acct-alpha";
    let mode: "ok" | "fail" | "cancel" | "unknown" = "ok";
    let reconcileOutcome: "saved" | "unsubmitted" | "still_unknown" = "still_unknown";
    let generateCalls = 0;
    let reconcileCalls = 0;

    const server = new PerUserIpcServer({
      endpoint,
      handler: async (frame: NativeMessageEnvelope): Promise<NativeMessageEnvelope> => {
        if (frame.type === "session_observe") {
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: frame.id,
            type: "session_observe_result",
            timestamp: new Date().toISOString(),
            payload: makeOkObservation({
              accountAlias: activeAccount,
              remoteSessionRef: "sess_rec_01",
            }),
          };
        }
        if (frame.type === "image_generate" || frame.type === "image_edit") {
          generateCalls += 1;
          if (mode === "fail") {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: frame.id,
              type: "error",
              timestamp: new Date().toISOString(),
              payload: { code: "REMOTE_FAIL", message: "远端生成失败", status: "failed" },
            };
          }
          if (mode === "cancel") {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: frame.id,
              type: `${frame.type}_result` as NativeMessageEnvelope["type"],
              timestamp: new Date().toISOString(),
              payload: { status: "cancelled", channel: "aistudio_web", message: "用户取消本轮" },
            };
          }
          if (mode === "unknown") {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: frame.id,
              type: `${frame.type}_result` as NativeMessageEnvelope["type"],
              timestamp: new Date().toISOString(),
              payload: {
                status: "outcome_unknown",
                channel: "aistudio_web",
                remoteSessionRef: "sess_rec_01",
                remoteTaskRef: "task_unk_99",
                message: "连接中断，结果不明",
              },
            };
          }
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: frame.id,
            type: `${frame.type}_result` as NativeMessageEnvelope["type"],
            timestamp: new Date().toISOString(),
            payload: {
              status: "saved",
              channel: "aistudio_web",
              flowCrossChargeCount: 0,
              remoteSessionRef: "sess_rec_01",
              remoteTaskRef: `task_ok_${generateCalls}`,
              accountAlias: activeAccount,
              imageBytesBase64: v0Png.toString("base64"),
            },
          };
        }
        if (frame.type === "image_reconcile") {
          reconcileCalls += 1;
          assert.equal(frame.payload.reconcileOnly, true);
          if (reconcileOutcome === "saved") {
            return {
              protocolVersion: CHROME_NM_PROTOCOL_VERSION,
              id: frame.id,
              type: "image_reconcile_result",
              timestamp: new Date().toISOString(),
              payload: {
                status: "saved",
                remoteTaskRef: "task_unk_99",
                imageBytesBase64: recoveredPng.toString("base64"),
              },
            };
          }
          return {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: frame.id,
            type: "image_reconcile_result",
            timestamp: new Date().toISOString(),
            payload: { status: reconcileOutcome, remoteTaskRef: "task_unk_99" },
          };
        }
        return {
          protocolVersion: CHROME_NM_PROTOCOL_VERSION,
          id: frame.id,
          type: "error",
          timestamp: new Date().toISOString(),
          payload: { code: "UNSUPPORTED", message: "unsupported" },
        };
      },
    });

    await server.start();
    const { store, connector, studio, channel } = makeIsolatedHarness({
      dir: tempDir,
      endpoint,
      model: "nano-banana",
      accountAlias: "acct-alpha",
    });

    try {
      const projectId = "proj_000000000003";
      await connector.verifyAndBindSession(projectId, { expectedAccountAlias: "acct-alpha" });
      const v0 = await channel.submitMemberImageTurn({
        projectId,
        operation: "generate",
        modelId: "nano-banana",
        prompt: "原图 v0",
      });
      assert.equal(v0.ok, true);
      const v0Disk = studio.getArtifactDiskPath(projectId, v0.version!.versionId)!;
      const v0Sha = sha256Hex(v0Png);

      // 1. Failure preserves v0
      mode = "fail";
      const failRes = await channel.submitMemberImageTurn({
        projectId,
        operation: "edit",
        parentVersionId: v0.version!.versionId,
        prompt: "失败改图",
      });
      assert.equal(failRes.outcome, "failed");
      assert.equal(failRes.originalUntouchedVerified, true);
      assert.equal(sha256Hex(fs.readFileSync(v0Disk)), v0Sha);

      // 2. Cancellation preserves v0
      mode = "cancel";
      const cancelRes = await channel.submitMemberImageTurn({
        projectId,
        operation: "edit",
        parentVersionId: v0.version!.versionId,
        prompt: "取消改图",
      });
      assert.equal(cancelRes.outcome, "cancelled");
      assert.equal(cancelRes.originalUntouchedVerified, true);
      assert.equal(sha256Hex(fs.readFileSync(v0Disk)), v0Sha);

      // 3. Account switch blocks edit and preserves v0
      activeAccount = "acct-beta";
      await connector.verifyAndBindSession(projectId, { expectedAccountAlias: "acct-beta" });
      const switchRes = await channel.submitMemberImageTurn({
        projectId,
        operation: "edit",
        parentVersionId: v0.version!.versionId,
        prompt: "切号后续改应被阻止",
      });
      assert.equal(switchRes.ok, false);
      assert.equal(switchRes.errorCode, HUB_ERROR_CODES.ACCOUNT_MISMATCH);
      assert.equal(switchRes.originalUntouchedVerified, true);
      assert.equal(sha256Hex(fs.readFileSync(v0Disk)), v0Sha);

      // Switch back to original account
      activeAccount = "acct-alpha";
      await connector.verifyAndBindSession(projectId, { expectedAccountAlias: "acct-alpha" });

      // 4. outcome_unknown locks chain & prevents blind resubmit
      mode = "unknown";
      const unkRes = await channel.submitMemberImageTurn({
        projectId,
        operation: "edit",
        parentVersionId: v0.version!.versionId,
        requestKey: "rk-unk-01",
        prompt: "断线结果未明改图",
      });
      assert.equal(unkRes.outcome, "outcome_unknown");
      assert.equal(unkRes.originalUntouchedVerified, true);
      const callsBeforeDup = generateCalls;

      // Attempting duplicate submit on same chain MUST throw SUBMISSION_UNKNOWN and NOT call IPC generate!
      await assert.rejects(
        () =>
          channel.submitMemberImageTurn({
            projectId,
            operation: "edit",
            parentVersionId: v0.version!.versionId,
            requestKey: "rk-unk-02",
            prompt: "尝试盲目重投",
          }),
        (err: unknown) =>
          err instanceof HubError && err.code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      );
      assert.equal(generateCalls, callsBeforeDup, "Must NOT re-send generation while outcome_unknown!");

      // Reconcile with wrong remoteSessionRef -> blocked!
      const wrongRef = await channel.reconcileMemberImageTurn({
        projectId,
        turnId: unkRes.turn!.turnId,
        remoteSessionRef: "sess_wrong_99",
      });
      assert.equal(wrongRef.ok, false);
      assert.equal(wrongRef.outcome, "blocked");
      assert.equal(reconcileCalls, 0);

      // Reconcile still_unknown -> keeps lock!
      reconcileOutcome = "still_unknown";
      const stillUnk = await channel.reconcileMemberImageTurn({
        projectId,
        turnId: unkRes.turn!.turnId,
        remoteSessionRef: "sess_rec_01",
      });
      assert.equal(stillUnk.outcome, "still_unknown");
      assert.equal(stillUnk.canRetry, false);
      assert.equal(reconcileCalls, 1);

      // Reconcile returns saved with real PNG -> recovers without resubmitting or overwriting v0!
      reconcileOutcome = "saved";
      const savedRec = await channel.reconcileMemberImageTurn({
        projectId,
        turnId: unkRes.turn!.turnId,
        remoteSessionRef: "sess_rec_01",
      });
      assert.equal(savedRec.ok, true);
      assert.equal(savedRec.reconciled, true);
      assert.equal(savedRec.outcome, "saved");
      assert.equal(savedRec.canRetry, false);
      assert.equal(savedRec.blindResubmitPrevented, true);
      assert.equal(savedRec.originalUntouchedVerified, true);
      assert.equal(generateCalls, callsBeforeDup, "Reconcile must NEVER re-invoke image_generate/edit!");
      assert.equal(savedRec.version?.parentVersionId, v0.version!.versionId);
      assert.equal(savedRec.version?.revisionIndex, 1);
      assert.equal(sha256Hex(fs.readFileSync(v0Disk)), v0Sha);
      const v1Disk = studio.getArtifactDiskPath(projectId, savedRec.version!.versionId)!;
      assert.equal(sha256Hex(fs.readFileSync(v1Disk)), sha256Hex(recoveredPng));

      assert.equal(detectSensitivePatterns(JSON.stringify(savedRec)).length, 0);
    } finally {
      store.close();
      await server.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
