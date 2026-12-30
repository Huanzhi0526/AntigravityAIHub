import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AiStudioMemberConnector,
  AiStudioStore,
  AttachmentChunkAssembler,
  PerUserIpcClient,
  PerUserIpcServer,
  assertExclusiveAiStudioVideoChannel,
  assertUnderstandingCannotSubstituteCreation,
  createNamedPipeVideoTransport,
  derivePerUserPipePath,
  getAiStudioVideoDualStatus,
  inspectMemberVideoBytes,
  reconcileMemberVideoRun,
  runMemberVideoCreation,
  runMemberVideoUnderstanding,
  validateStoryboardShotsStrictly,
  type AiStudioVideoMemberTransport,
  type NativeMessageEnvelope,
} from "../../src/adapters/aistudio/index.js";
import { HUB_ERROR_CODES, detectSensitivePatterns } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

// ------------------------------------------------------------
// Helpers: Synthetic valid ISO BMFF MP4 (with real mvhd duration & tkhd width/height)
// and valid EBML WebM (with Info Duration/TimecodeScale & Tracks PixelWidth/PixelHeight)
// ------------------------------------------------------------

function u32be(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function mp4Box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, 4, "ascii");
  return Buffer.concat([header, payload]);
}

function makeSyntheticMp4(options: {
  durationMs: number;
  width: number;
  height: number;
  mdatPayloadBytes?: number;
}): Buffer {
  const ftyp = mp4Box(
    "ftyp",
    Buffer.concat([
      Buffer.from("isom", "ascii"),
      u32be(0x200),
      Buffer.from("isom", "ascii"),
      Buffer.from("mp42", "ascii"),
    ]),
  );

  // mvhd v0: 100 bytes payload (timescale=1000 => duration is directly in ms)
  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload[0] = 0; // version 0
  mvhdPayload.writeUInt32BE(1000, 12); // timescale
  mvhdPayload.writeUInt32BE(options.durationMs, 16); // duration
  const mvhd = mp4Box("mvhd", mvhdPayload);

  // tkhd v0: 84 bytes payload (width at 76, height at 80 as 16.16 fixed-point)
  const tkhdPayload = Buffer.alloc(84);
  tkhdPayload[0] = 0; // version 0
  tkhdPayload.writeUInt32BE(options.width << 16, 76);
  tkhdPayload.writeUInt32BE(options.height << 16, 80);
  const tkhd = mp4Box("tkhd", tkhdPayload);
  const trak = mp4Box("trak", tkhd);

  const moov = mp4Box("moov", Buffer.concat([mvhd, trak]));
  const mdat = mp4Box("mdat", Buffer.alloc(options.mdatPayloadBytes ?? 64, 0x2a));
  return Buffer.concat([ftyp, moov, mdat]);
}

function ebmlEl(idBytes: number[], payload: Buffer): Buffer {
  const idBuf = Buffer.from(idBytes);
  const len = payload.length;
  let sizeBuf: Buffer;
  if (len < 127) {
    sizeBuf = Buffer.from([0x80 | len]);
  } else {
    sizeBuf = Buffer.from([0x40 | ((len >> 8) & 0x3f), len & 0xff]);
  }
  return Buffer.concat([idBuf, sizeBuf, payload]);
}

function makeSyntheticWebm(options: {
  durationMs: number;
  width: number;
  height: number;
}): Buffer {
  const ebmlHeader = ebmlEl(
    [0x1a, 0x45, 0xdf, 0xa3],
    ebmlEl([0x42, 0x82], Buffer.from("webm", "ascii")),
  );
  const timecodeScale = Buffer.alloc(4);
  timecodeScale.writeUInt32BE(1_000_000, 0); // 1ms per tick
  const durBuf = Buffer.alloc(8);
  durBuf.writeDoubleBE(options.durationMs, 0);
  const info = ebmlEl(
    [0x15, 0x49, 0xa9, 0x66],
    Buffer.concat([ebmlEl([0x2a, 0xd7, 0xb1], timecodeScale), ebmlEl([0x44, 0x89], durBuf)]),
  );
  const wBuf = Buffer.alloc(2);
  wBuf.writeUInt16BE(options.width, 0);
  const hBuf = Buffer.alloc(2);
  hBuf.writeUInt16BE(options.height, 0);
  const videoEl = ebmlEl(
    [0xe0],
    Buffer.concat([ebmlEl([0xb0], wBuf), ebmlEl([0xba], hBuf)]),
  );
  const trackEntry = ebmlEl([0xae], videoEl);
  const tracks = ebmlEl([0x16, 0x54, 0xae, 0x6b], trackEntry);
  const cluster = ebmlEl([0x1f, 0x43, 0xb6, 0x75], Buffer.alloc(16, 0x11));
  const segment = ebmlEl([0x18, 0x53, 0x80, 0x67], Buffer.concat([info, tracks, cluster]));
  return Buffer.concat([ebmlHeader, segment]);
}

function makeVerifiedIsolatedStore(tempDir: string): {
  store: AiStudioStore;
  hubDb: HubDatabase;
  connector: AiStudioMemberConnector;
  projectId: string;
} {
  const store = new AiStudioStore(path.join(tempDir, "aistudio.sqlite"));
  const hubDb = new HubDatabase(path.join(tempDir, "hub-data"));
  const projectId = "proj_a1b2c3d4e5f6";
  const connector = new AiStudioMemberConnector({
    store,
    executionMode: "isolated_protocol_harness",
  });
  // Directly seed verified_bound session for isolated harness testing (productionUnlocked stays FALSE!)
  store.upsertMemberConnectionRecord({
    projectId,
    connectorKind: "native_messaging_ipc",
    executionMode: "isolated_protocol_harness",
    state: "verified_bound",
    boundTabId: "tab-r27-01",
    remoteSessionRef: "sess-r27-01",
    accountAlias: "member-alias-01",
    expectedAccountAlias: "member-alias-01",
    membershipConfirmed: true,
    billingConfirmed: "member_web_free_verified",
    activeModel: "gemini-2.5-pro",
    verifiedPageUrl: "https://aistudio.google.com/generate-video",
    lastVerifiedAt: "2026-12-30T00:00:00.000Z",
    pauseReason: null,
    pauseCode: null,
    updatedAt: "2026-12-30T00:00:00.000Z",
  });
  return { store, hubDb, connector, projectId };
}

async function startMockNamedPipeServer(
  endpoint: string,
  handler: (req: NativeMessageEnvelope) => NativeMessageEnvelope,
): Promise<{ close: () => Promise<void> }> {
  const srv = new PerUserIpcServer({
    endpoint,
    handler: async (req) => handler(req),
  });
  await srv.start();
  return { close: () => srv.close() };
}

describe("R27 (#75) AI Studio dual video understanding & creation member channel", () => {
  it("stays strictly r04_blocked in production mode with zero uploads, zero Flow borrowing, and natural Chinese summary", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r27-prod-"));
    let store: AiStudioStore | undefined;
    let hubDb: HubDatabase | undefined;
    try {
      store = new AiStudioStore(path.join(tmpDir, "aistudio.sqlite"));
      hubDb = new HubDatabase(path.join(tmpDir, "hub-data"));
      const connector = new AiStudioMemberConnector({ store, executionMode: "production" });
      const projectId = "proj_f6e5d4c3b2a1";
      const videoPath = path.join(tmpDir, "sample.mp4");
      fs.writeFileSync(videoPath, makeSyntheticMp4({ durationMs: 5000, width: 1280, height: 720 }));

      let transportCalls = 0;
      const transport: AiStudioVideoMemberTransport = {
        transportKind: "native_messaging_ipc",
        channelOrigin: "aistudio_web",
        async understandVideo() {
          transportCalls += 1;
          throw new Error("should never run in production R04-blocked mode");
        },
        async checkCreationEligibility() {
          transportCalls += 1;
          throw new Error("should never run in production R04-blocked mode");
        },
        async createVideo() {
          transportCalls += 1;
          throw new Error("should never run in production R04-blocked mode");
        },
        async reconcileVideoTask() {
          return { status: "unknown" };
        },
      };

      const dual = getAiStudioVideoDualStatus({ projectId, store, memberConnector: connector });
      assert.equal(dual.r04Verdict, "blocked");
      assert.equal(dual.productionUnlocked, false);
      assert.equal(dual.understanding.availabilityStatus, "r04_blocked");
      assert.equal(dual.creation.availabilityStatus, "r04_blocked");
      assert.equal(dual.understanding.liveOnlineStatus, "NOT_RUN");
      assert.equal(dual.creation.liveOnlineStatus, "NOT_RUN");
      assert.equal(dual.understandingDoesNotSubstituteCreation, true);
      assert.equal(dual.flowCrossChannelBlocked, true);
      assert.equal(dual.flowCrossChargeCount, 0);
      assert.equal(dual.paidApiFallbackCount, 0);
      assert.equal(dual.summaryZh.includes("NOT_RUN"), false, "summaryZh must use natural Chinese without literal NOT_RUN");
      assert.equal(detectSensitivePatterns(JSON.stringify(dual)).length, 0);

      const uRes = await runMemberVideoUnderstanding(
        {
          projectId,
          requestKey: "rk-prod-u1",
          filePath: videoPath,
          authorizedDirs: [tmpDir],
          promptText: "提取分镜",
          disclosureConfirmed: true,
        },
        { store, memberConnector: connector, hubDb, transport },
      );
      assert.equal(uRes.ok, false);
      assert.equal(uRes.state, "r04_blocked");
      assert.equal(uRes.uploadCalls, 0);
      assert.equal(transportCalls, 0);

      const cRes = await runMemberVideoCreation(
        {
          projectId,
          requestKey: "rk-prod-c1",
          promptText: "生成海边日落视频",
          outputDir: path.join(tmpDir, "out"),
        },
        { store, memberConnector: connector, hubDb, transport },
      );
      assert.equal(cRes.ok, false);
      assert.equal(cRes.state, "r04_blocked");
      assert.equal(cRes.flowCrossChargeCount, 0);
      assert.equal(cRes.paidApiFallbackCount, 0);
      assert.equal(transportCalls, 0);

    } finally {
      store?.close();
      hubDb?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("hard-blocks Flow / gflow / Veo / paid Developer API / loopback bridge channels and artifacts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r27-flow-"));
    let store: AiStudioStore | undefined;
    let hubDb: HubDatabase | undefined;
    try {
      for (const bad of [
        "flow",
        "gflow",
        "flow_veo",
        "google_flow",
        "flow_credits",
        "developer_api",
        "gemini_api",
        "api_key",
        "paid_api",
        "loopback_http_bridge",
      ]) {
        assert.throws(
          () => assertExclusiveAiStudioVideoChannel(bad),
          (err: unknown) => (err as { code?: string }).code === HUB_ERROR_CODES.CHANNEL_CHANGED,
          `expected CHANNEL_CHANGED for prohibited channel ${bad}`,
        );
      }

      const ctx = makeVerifiedIsolatedStore(tmpDir);
      store = ctx.store;
      hubDb = ctx.hubDb;
      const { connector, projectId } = ctx;
      const outDir = path.join(tmpDir, "out");
      const mp4 = makeSyntheticMp4({ durationMs: 4000, width: 1280, height: 720 });

      const sneakyFlowTransport: AiStudioVideoMemberTransport = {
        transportKind: "native_messaging_ipc",
        channelOrigin: "aistudio_web",
        async understandVideo() {
          throw new Error("unused");
        },
        async checkCreationEligibility() {
          return {
            channelOrigin: "aistudio_web",
            eligible: true,
            nonPaidConfirmed: true,
            billingChannel: "aistudio_web_membership",
            quotaSummary: "每日剩余 2 次",
            quotaRemaining: 2,
          };
        },
        async createVideo() {
          return {
            channelOrigin: "flow_veo", // attempting to smuggle Flow video!
            bytes: mp4,
          };
        },
        async reconcileVideoTask() {
          return { status: "unknown" };
        },
      };

      await assert.rejects(
        () =>
          runMemberVideoCreation(
            {
              projectId,
              requestKey: "rk-sneaky-flow",
              promptText: "尝试偷用 Flow 视频",
              outputDir: outDir,
            },
            { store: ctx.store, memberConnector: connector, hubDb: ctx.hubDb, transport: sneakyFlowTransport },
          ),
        (err: unknown) => (err as { code?: string }).code === HUB_ERROR_CODES.CHANNEL_CHANGED,
      );

      // Even passing sourceArtifactOrigin="flow_artifact" must fail before execution
      await assert.rejects(
        () =>
          runMemberVideoCreation(
            {
              projectId,
              requestKey: "rk-flow-artifact",
              promptText: "借用 Flow 产物",
              outputDir: outDir,
              sourceArtifactOrigin: "flow_artifact",
            },
            { store: ctx.store, memberConnector: connector, hubDb: ctx.hubDb, transport: sneakyFlowTransport },
          ),
        (err: unknown) => (err as { code?: string }).code === HUB_ERROR_CODES.CHANNEL_CHANGED,
      );

    } finally {
      store?.close();
      hubDb?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies video understanding via real Named Pipe IPC with disclosure refusal 0-upload, strict [0,durationMs] shots, and non-substitution for creation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r27-under-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r27-out-"));
    const endpoint = derivePerUserPipePath({ testNamespace: `r27u-${crypto.randomBytes(4).toString("hex")}` });
    const assembler = new AttachmentChunkAssembler();
    let ipcUnderstandCalls = 0;

    const server = await startMockNamedPipeServer(endpoint, (msg) => {
      if (msg.type === "attachment_chunk") {
        const res = assembler.acceptChunk(msg.payload as never);
        return {
          protocolVersion: 1,
          id: msg.id,
          type: "attachment_chunk_ack",
          timestamp: new Date().toISOString(),
          payload: { ok: true, complete: res.complete },
        };
      }
      if (msg.type === "video_understand") {
        ipcUnderstandCalls += 1;
        return {
          protocolVersion: 1,
          id: msg.id,
          type: "video_understand_result",
          timestamp: new Date().toISOString(),
          payload: {
            channelOrigin: "aistudio_web",
            sourceArtifactSha256: msg.payload.sourceArtifactSha256,
            remoteSessionRef: "sess-r27-01",
            remoteTaskRef: "task-u-01",
            summaryText: "城市晨景转场至海边日出。",
            storyboardShots: [
              { shotIndex: 0, startMs: 0, endMs: 2500, description: "城市高楼晨光", contentCheckSummary: "匹配开头画面" },
              { shotIndex: 1, startMs: 2500, endMs: 6000, description: "海岸线航拍", contentCheckSummary: "匹配结尾画面" },
              { shotIndex: 2, startMs: 5000, endMs: 9500, description: "越界时间点分镜" }, // > 6000ms -> unknown
              { shotIndex: 3, startMs: 4000, endMs: 1000, description: "倒置时间点分镜" }, // start > end -> unknown
              { shotIndex: 4, startMs: -100, endMs: 500, description: "负数时间点分镜" }, // < 0 -> unknown
            ],
            modelName: "gemini-2.5-pro",
          },
        };
      }
      return {
        protocolVersion: 1,
        id: msg.id,
        type: "error",
        timestamp: new Date().toISOString(),
        payload: { code: "UNKNOWN", message: "unsupported" },
      };
    });

    let store: AiStudioStore | undefined;
    let hubDb: HubDatabase | undefined;
    try {
      const ctx = makeVerifiedIsolatedStore(tmpDir);
      store = ctx.store;
      hubDb = ctx.hubDb;
      const { connector, projectId } = ctx;
      const mp4Bytes = makeSyntheticMp4({ durationMs: 6000, width: 1280, height: 720 });
      const mp4Path = path.join(tmpDir, "clip.mp4");
      fs.writeFileSync(mp4Path, mp4Bytes);
      const expectedSha = crypto.createHash("sha256").update(mp4Bytes).digest("hex");

      const outsideMp4 = path.join(outsideDir, "secret.mp4");
      fs.writeFileSync(outsideMp4, mp4Bytes);

      const ipcClient = new PerUserIpcClient({ endpoint });
      const transport = createNamedPipeVideoTransport(ipcClient);

      // 1. Unauthorized directory -> hard reject, 0 uploads
      await assert.rejects(
        () =>
          runMemberVideoUnderstanding(
            {
              projectId,
              requestKey: "rk-outside",
              filePath: outsideMp4,
              authorizedDirs: [tmpDir],
              promptText: "越界路径",
              disclosureConfirmed: true,
            },
            { store: ctx.store, memberConnector: connector, hubDb: ctx.hubDb, transport },
          ),
        (err: unknown) => (err as { code?: string }).code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );
      assert.equal(ipcUnderstandCalls, 0);

      // 2. Pre-upload disclosure rejected -> cancelled_zero_upload, uploadCalls=0!
      const refused = await runMemberVideoUnderstanding(
        {
          projectId,
          requestKey: "rk-refuse",
          filePath: mp4Path,
          authorizedDirs: [tmpDir],
          promptText: "用户拒绝上传",
          disclosureRejected: true,
        },
        { store, memberConnector: connector, hubDb, transport },
      );
      assert.equal(refused.ok, false);
      assert.equal(refused.state, "cancelled_zero_upload");
      assert.equal(refused.uploadCalls, 0);
      assert.equal(ipcUnderstandCalls, 0);
      assert.equal(refused.disclosure?.sourceArtifactSha256, expectedSha);

      // 3. Confirmed upload via real Named Pipe IPC -> strict [0, 6000] shot validation
      const okRes = await runMemberVideoUnderstanding(
        {
          projectId,
          requestKey: "rk-ok-u",
          filePath: mp4Path,
          authorizedDirs: [tmpDir],
          promptText: "提取分镜与时间点",
          disclosureConfirmed: true,
        },
        { store, memberConnector: connector, hubDb, transport },
      );
      assert.equal(okRes.ok, true);
      assert.equal(okRes.state, "completed_verified");
      assert.equal(okRes.uploadCalls, 1);
      assert.equal(ipcUnderstandCalls, 1);
      assert.equal(okRes.sourceArtifactSha256, expectedSha);
      assert.equal(okRes.sourceDurationMs, 6000);
      assert.equal(okRes.storyboardShots.length, 5);
      assert.equal(okRes.storyboardShots[0]?.timestampStatus, "verified");
      assert.equal(okRes.storyboardShots[1]?.timestampStatus, "verified");
      assert.equal(okRes.storyboardShots[2]?.timestampStatus, "unknown");
      assert.equal(okRes.storyboardShots[2]?.startMs, null);
      assert.equal(okRes.storyboardShots[3]?.timestampStatus, "unknown");
      assert.equal(okRes.storyboardShots[4]?.timestampStatus, "unknown");

      // 4. CRITICAL: Understanding pass NEVER implies Creation pass!
      assert.equal(okRes.dualStatus.understanding.lastRunState, "completed_verified");
      assert.equal(okRes.dualStatus.creation.lastRunState, "not_run");
      assert.equal(okRes.dualStatus.creation.billingEligible, false);
      assert.equal(okRes.dualStatus.creation.nonPaidConfirmed, false);
      const subCheck = assertUnderstandingCannotSubstituteCreation(okRes.dualStatus);
      assert.equal(subCheck.creationIndependent, true);
      assert.equal(subCheck.creationReady, false);

      // 5. Provenance mismatch must be rejected
      const badProvTransport: AiStudioVideoMemberTransport = {
        ...transport,
        async understandVideo(req) {
          return {
            channelOrigin: "aistudio_web",
            sourceArtifactSha256: "0".repeat(64),
            summaryText: "fake",
            storyboardShots: [{ startMs: 0, endMs: 1000, description: "fake" }],
          };
        },
      };
      const badRes = await runMemberVideoUnderstanding(
        {
          projectId,
          requestKey: "rk-bad-prov",
          filePath: mp4Path,
          authorizedDirs: [tmpDir],
          promptText: "来源校验",
          disclosureConfirmed: true,
        },
        { store, memberConnector: connector, hubDb, transport: badProvTransport },
      );
      assert.equal(badRes.ok, false);
      assert.equal(badRes.errorCode, "SOURCE_PROVENANCE_MISMATCH");

      // Validate direct helper for NaN/missing timestamps
      const directShots = validateStoryboardShotsStrictly(
        [{ startMs: Number.NaN, endMs: 500, description: "NaN shot" }],
        3000,
      );
      assert.equal(directShots[0]?.timestampStatus, "unknown");

    } finally {
      store?.close();
      hubDb?.close();
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("verifies WebM & MP4 video creation specs, independent eligibility, atomic .part save, and R06 outcome_unknown reconcile-only guard", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r27-create-"));
    let store: AiStudioStore | undefined;
    let hubDb: HubDatabase | undefined;
    try {
      const ctx = makeVerifiedIsolatedStore(tmpDir);
      store = ctx.store;
      hubDb = ctx.hubDb;
      const { connector, projectId } = ctx;
      const outDir = path.join(tmpDir, "created");

      const webmBytes = makeSyntheticWebm({ durationMs: 4000, width: 1280, height: 720 });
      const webmInspect = inspectMemberVideoBytes(webmBytes);
      assert.equal(webmInspect.ok, true);
      assert.equal(webmInspect.spec?.format, "webm");
      assert.equal(webmInspect.spec?.durationMs, 4000);
      assert.equal(webmInspect.spec?.width, 1280);
      assert.equal(webmInspect.spec?.height, 720);

      const mp4Bytes = makeSyntheticMp4({ durationMs: 5000, width: 1920, height: 1080 });
      const mp4Sha = crypto.createHash("sha256").update(mp4Bytes).digest("hex");

      // 1. Ineligible / non-paid unconfirmed -> blocked cleanly
      const ineligibleTransport: AiStudioVideoMemberTransport = {
        transportKind: "native_messaging_ipc",
        channelOrigin: "aistudio_web",
        async understandVideo() {
          throw new Error("unused");
        },
        async checkCreationEligibility() {
          return {
            channelOrigin: "aistudio_web",
            eligible: true,
            nonPaidConfirmed: false,
            billingChannel: "aistudio_web_membership",
            quotaSummary: "无法确认是否免费",
          };
        },
        async createVideo() {
          throw new Error("must not submit when nonPaidConfirmed=false");
        },
        async reconcileVideoTask() {
          return { status: "unknown" };
        },
      };
      const blockRes = await runMemberVideoCreation(
        {
          projectId,
          requestKey: "rk-c-unpaid",
          promptText: "非付费未确认",
          outputDir: outDir,
        },
        { store, memberConnector: connector, hubDb, transport: ineligibleTransport },
      );
      assert.equal(blockRes.ok, false);
      assert.equal(blockRes.errorCode, "BILLING_RISK_BLOCKED");

      // 2. Valid creation with real MP4 spec verification & atomic .part save
      const goodTransport: AiStudioVideoMemberTransport = {
        transportKind: "native_messaging_ipc",
        channelOrigin: "aistudio_web",
        async understandVideo() {
          throw new Error("unused");
        },
        async checkCreationEligibility() {
          return {
            channelOrigin: "aistudio_web",
            eligible: true,
            nonPaidConfirmed: true,
            billingChannel: "aistudio_web_membership",
            quotaSummary: "每日剩余 3 次",
            quotaRemaining: 3,
          };
        },
        async createVideo() {
          return {
            channelOrigin: "aistudio_web",
            remoteSessionRef: "sess-r27-01",
            remoteTaskRef: "task-c-01",
            format: "mp4",
            bytes: mp4Bytes,
            expectedSha256: mp4Sha,
          };
        },
        async reconcileVideoTask() {
          return { status: "unknown" };
        },
      };

      const cOk = await runMemberVideoCreation(
        {
          projectId,
          requestKey: "rk-c-ok",
          promptText: "海边黄昏航拍镜头",
          outputDir: outDir,
          targetDurationMs: 5000,
          minWidth: 1280,
          minHeight: 720,
          expectedSha256: mp4Sha,
        },
        { store, memberConnector: connector, hubDb, transport: goodTransport },
      );
      assert.equal(cOk.ok, true);
      assert.equal(cOk.state, "completed_verified");
      assert.equal(cOk.outputSpec?.format, "mp4");
      assert.equal(cOk.outputSpec?.durationMs, 5000);
      assert.equal(cOk.outputSpec?.width, 1920);
      assert.equal(cOk.outputSpec?.height, 1080);
      assert.equal(cOk.outputSpec?.sha256, mp4Sha);
      assert.equal(cOk.flowCrossChargeCount, 0);
      assert.equal(cOk.paidApiFallbackCount, 0);
      assert.ok(cOk.outputFilePath && fs.existsSync(cOk.outputFilePath));
      // No leftover .part files
      assert.equal(fs.readdirSync(outDir).some((f) => f.endsWith(".part")), false);

      // 3. Corrupt HTML response masquerading as MP4 -> rejected cleanly
      const htmlTransport: AiStudioVideoMemberTransport = {
        ...goodTransport,
        async createVideo() {
          return {
            channelOrigin: "aistudio_web",
            bytes: Buffer.from("<!doctype html><html>error</html>"),
          };
        },
      };
      const badOut = await runMemberVideoCreation(
        {
          projectId,
          requestKey: "rk-c-html",
          promptText: "损坏文件测试",
          outputDir: outDir,
        },
        { store, memberConnector: connector, hubDb, transport: htmlTransport },
      );
      assert.equal(badOut.ok, false);
      assert.equal(badOut.errorCode, "OUTPUT_SPEC_INVALID");

      // 4. R06 outcome_unknown anti-resubmit & reconcile-only recovery
      let createAttempts = 0;
      const flakyTransport: AiStudioVideoMemberTransport = {
        ...goodTransport,
        async createVideo() {
          createAttempts += 1;
          throw new Error("socket disconnected mid-submit");
        },
        async reconcileVideoTask(req) {
          return {
            channelOrigin: "aistudio_web",
            status: "completed",
            remoteTaskRef: "task-c-recovered",
            bytes: mp4Bytes,
            expectedSha256: mp4Sha,
          };
        },
      };

      const unknownRes = await runMemberVideoCreation(
        {
          projectId,
          requestKey: "rk-c-unknown",
          promptText: "断线对账测试",
          outputDir: outDir,
        },
        { store, memberConnector: connector, hubDb, transport: flakyTransport },
      );
      assert.equal(unknownRes.ok, false);
      assert.equal(unknownRes.state, "outcome_unknown");
      assert.equal(createAttempts, 1);

      // Blind resubmit MUST throw SUBMISSION_UNKNOWN without calling transport.createVideo again!
      await assert.rejects(
        () =>
          runMemberVideoCreation(
            {
              projectId,
              requestKey: "rk-c-unknown",
              promptText: "盲目重投尝试",
              outputDir: outDir,
            },
            { store: ctx.store, memberConnector: connector, hubDb: ctx.hubDb, transport: flakyTransport },
          ),
        (err: unknown) => (err as { code?: string }).code === HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      );
      assert.equal(createAttempts, 1, "R06 guard must prevent blind resubmit");

      // Reconcile-only fetches original artifact with zero regeneration!
      const recRes = await reconcileMemberVideoRun(
        {
          projectId,
          requestKey: "rk-c-unknown",
          outputDir: outDir,
        },
        { store, memberConnector: connector, hubDb, transport: flakyTransport },
      );
      assert.equal(recRes.ok, true);
      assert.equal(recRes.resolvedState, "reconciled_completed");
      assert.equal(recRes.resolvedPhase, "saved");
      assert.equal(recRes.reconcileOnlyZeroRegeneration, true);
      assert.equal(recRes.resubmitBlocked, true);
      assert.equal(recRes.outputSpec?.sha256, mp4Sha);
      assert.equal(createAttempts, 1);
    } finally {
      store?.close();
      hubDb?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
