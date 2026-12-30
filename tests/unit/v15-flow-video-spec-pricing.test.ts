import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_FLOW_VIDEO_DURATION_SECONDS,
  FLOW_VIDEO_MODEL_CAPABILITIES,
  checkFlowVideoSpecCompatibility,
  computeFlowVideoSpecKey,
  type FlowVideoInputMode,
} from "../../src/adapters/flow/constants.js";
import {
  FlowVideoStepDriver,
  assertFlowVideoCommandArgv,
  validateFlowVideoStepParams,
  type FlowVideoCommandExecutor,
  type FlowVideoCommandRequest,
} from "../../src/adapters/flow/video-driver.js";
import { inspectFlowVideoBytes } from "../../src/adapters/flow/video-inspector.js";
import { PolicyEngine, type PlanQuoteProvider, type StepQuoteRequest, type StepQuoteResult } from "../../src/policy/index.js";
import { HUB_ERROR_CODES } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { CompositeStepDriver, WorkerEngine } from "../../src/worker/index.js";

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, 4, "ascii");
  return Buffer.concat([header, payload]);
}

function encodeValidMp4(payloadSize = 256): Buffer {
  const ftypPayload = Buffer.concat([
    Buffer.from("isom", "ascii"),
    Buffer.from([0x00, 0x00, 0x02, 0x00]),
    Buffer.from("isomiso2mp41", "ascii"),
  ]);
  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt32BE(1000, 12);
  mvhdPayload.writeUInt32BE(5000, 16);
  const moov = box("moov", box("mvhd", mvhdPayload));
  const mdatPayload = Buffer.alloc(payloadSize, 0x42);
  return Buffer.concat([box("ftyp", ftypPayload), moov, box("mdat", mdatPayload)]);
}

function encodeValidWebm(): Buffer {
  const docType = Buffer.concat([Buffer.from([0x42, 0x82, 0x84]), Buffer.from("webm", "ascii")]);
  const ebml = Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | docType.length]),
    docType,
  ]);
  const infoPayload = Buffer.alloc(16, 0x11);
  const cluster = Buffer.concat([
    Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x80 | infoPayload.length]),
    infoPayload,
  ]);
  const seg = Buffer.concat([
    Buffer.from([0x18, 0x53, 0x80, 0x67, 0x80 | cluster.length]),
    cluster,
  ]);
  return Buffer.concat([ebml, seg]);
}

function makeMinimalPng(): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde,
  ]);
}

function makeMinimalJpeg(): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
}

function getFlag(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

function setupTestEnv(options?: {
  initialNow?: Date;
  quoteHandler?: (req: StepQuoteRequest) => StepQuoteResult;
  cliHandler?: (req: FlowVideoCommandRequest) => {
    exitCode: number;
    stdout: string;
    stderr?: string;
  };
}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v15-unit-"));
  const dbPath = path.join(tempRoot, "hub.sqlite");
  const workspaceDir = path.join(tempRoot, "workspace");
  const authDir = path.join(tempRoot, "authorized-assets");
  const forbiddenDir = path.join(tempRoot, "outside-secret");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(authDir, { recursive: true });
  fs.mkdirSync(forbiddenDir, { recursive: true });

  const startImg = path.join(authDir, "start.png");
  const endImg = path.join(authDir, "end.jpg");
  const ref1 = path.join(authDir, "ref1.png");
  const ref2 = path.join(authDir, "ref2.png");
  const ref3 = path.join(authDir, "ref3.png");
  const ref4 = path.join(authDir, "ref4.png");
  const fakePng = path.join(authDir, "fake.png");
  const txtFile = path.join(authDir, "notes.txt");
  const outsideImg = path.join(forbiddenDir, "outside.png");

  fs.writeFileSync(startImg, makeMinimalPng());
  fs.writeFileSync(endImg, makeMinimalJpeg());
  fs.writeFileSync(ref1, makeMinimalPng());
  fs.writeFileSync(ref2, makeMinimalPng());
  fs.writeFileSync(ref3, makeMinimalPng());
  fs.writeFileSync(ref4, makeMinimalPng());
  fs.writeFileSync(fakePng, "NOT_A_REAL_PNG_FILE", "utf-8");
  fs.writeFileSync(txtFile, "plain text", "utf-8");
  fs.writeFileSync(outsideImg, makeMinimalPng());

  let nowMs = (options?.initialNow ?? new Date("2026-12-29T08:00:00.000Z")).getTime();
  const clock = () => new Date(nowMs);
  const advanceMs = (ms: number) => {
    nowMs += ms;
  };

  const db = new HubDatabase(path.join(tempRoot, "data"));
  const project = db.upsertWorkspaceProject({
    projectAlias: "V15 测试项目",
    workspacePath: workspaceDir,
  });

  const quoteProvider: PlanQuoteProvider = {
    async getStepQuote(req): Promise<StepQuoteResult> {
      if (options?.quoteHandler) {
        return options.quoteHandler(req);
      }
      if (req.platform === "flow" && req.action === "flow:generate_video") {
        const mode: FlowVideoInputMode = req.videoInputMode ?? "text_to_video";
        const model = (req.modelId ?? "veo-3-fast").toLowerCase();
        const dur = req.durationSeconds ?? DEFAULT_FLOW_VIDEO_DURATION_SECONDS;
        const res = (req.resolution ?? "720p").toLowerCase();
        const aspect = req.aspectRatio ?? "16:9";
        const specKey = computeFlowVideoSpecKey({
          modelId: model,
          durationSeconds: dur,
          resolution: res,
          aspectRatio: aspect,
          videoInputMode: mode,
        });
        const credits = res === "1080p" ? 16 : dur === 8 ? 14 : dur === 4 ? 8 : 10;
        return {
          known: true,
          flowCreditsPerItem: credits,
          creditPool: req.creditPool ?? "daily_flow_credits",
          mediaType: "video",
          videoQuoteVerified: true,
          quoteSpecFingerprint: specKey,
          quoteExpiresAt: new Date(clock().getTime() + 10 * 60 * 1000).toISOString(),
          note: `spec quote ${specKey}`,
        };
      }
      return { known: true, note: "ok" };
    },
  };

  const policyEngine = new PolicyEngine({ db, quoteProvider, clock });
  const proposal = policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId: project.projectId,
      changes: {
        accountAlias: "v15_user_a",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_video", "flow:generate_image"],
        addAllowedInputDirs: [{ path: authDir, label: "已授权视频素材" }],
        flow: {
          flowCredits: { accountCycleLimit: 200, projectLimit: 200, taskLimit: 100, safetyMargin: 0 },
          imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10 },
          videoCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10 },
          allowedCreditPools: ["daily_flow_credits", "monthly_flow_credits"],
        },
      },
    },
    "panel",
  );
  assert.ok(proposal.proposal);
  policyEngine.confirmPolicyProposal({
    projectId: project.projectId,
    proposalId: proposal.proposal!.proposalId,
    basePolicyVersion: proposal.proposal!.basePolicyVersion,
    decision: "approve",
    challengeToken: proposal.proposal!.challengeToken,
  });

  const executor: FlowVideoCommandExecutor = {
    async run(req) {
      if (options?.cliHandler) {
        const out = options.cliHandler(req);
        return {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr ?? "",
          timedOut: false,
        };
      }
      const head = `${req.argv[0]} ${req.argv[1]}`;
      const model = getFlag(req.argv, "--model") ?? "veo-3-fast";
      const durStr = getFlag(req.argv, "--duration") ?? "5s";
      const durNum = Number.parseInt(durStr, 10) || 5;
      const res = getFlag(req.argv, "--resolution") ?? "720p";
      const aspect = getFlag(req.argv, "--aspect") ?? "16:9";
      const mode = getFlag(req.argv, "--input-mode") ?? "text_to_video";
      const pool = getFlag(req.argv, "--pool") ?? "daily_flow_credits";
      const specKey = `${model}|${durNum}s|${res}|${aspect}|${mode}`;
      const credits = res === "1080p" ? 16 : durNum === 8 ? 14 : durNum === 4 ? 8 : 10;

      if (head === "video quote") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            provider: "flow",
            media_type: "video",
            quote_scope: "video",
            video_quote_verified: true,
            model,
            duration_seconds: durNum,
            resolution: res,
            aspect_ratio: aspect,
            input_mode: mode,
            spec_key: specKey,
            credit_pool: pool,
            credits_per_item: credits,
            available_credits: 200,
            quote_expires_at: new Date(clock().getTime() + 10 * 60 * 1000).toISOString(),
          }),
          stderr: "",
          timedOut: false,
        };
      }

      if (head === "video t2v" || head === "video i2v") {
        const outPath = getFlag(req.argv, "--output")!;
        const mp4 = encodeValidMp4(300);
        fs.writeFileSync(outPath, mp4);
        const sha = crypto.createHash("sha256").update(mp4).digest("hex");
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            provider: "flow",
            state: "ready",
            remote_id: `fvid_rm_${durNum}_${res}`,
            remote_artifact_ref: `fvid_rm_${durNum}_${res}#v1`,
            actual_credits: credits,
            credit_pool: pool,
            expected_size_bytes: mp4.byteLength,
            expected_sha256: sha,
          }),
          stderr: "",
          timedOut: false,
        };
      }

      return { exitCode: 1, stdout: "", stderr: "unexpected command", timedOut: false };
    },
  };

  const videoDriver = new FlowVideoStepDriver({
    db,
    policyEngine,
    executor,
    contractMode: "legacy_0_2",
    now: clock,
    pollIntervalMs: 5,
    maxPolls: 3,
    mode: "simulated",
  });

  const driver = new CompositeStepDriver({ fallback: videoDriver, drivers: { flow: videoDriver } });
  const worker = new WorkerEngine({
    db,
    policyEngine,
    driver,
    clock,
  });

  return {
    tempRoot,
    db,
    project,
    policyEngine,
    videoDriver,
    worker,
    authDir,
    startImg,
    endImg,
    ref1,
    ref2,
    ref3,
    ref4,
    fakePng,
    txtFile,
    outsideImg,
    clock,
    advanceMs,
    cleanup() {
      db.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

describe("V15 (#35) Flow Video Spec-Bound Pricing, 4 Input Modes & Drift Guards", () => {
  it("supports all 4 video input modes with canonical specKey and compatibility matrix", async () => {
    const env = setupTestEnv();
    try {
      assert.equal(FLOW_VIDEO_MODEL_CAPABILITIES["veo-3-fast"].inputModes.includes("reference_assets"), false);
      assert.equal(FLOW_VIDEO_MODEL_CAPABILITIES["veo-2"].resolutions.includes("1080p"), false);
      assert.equal(checkFlowVideoSpecCompatibility({
        modelId: "veo-3-fast",
        durationSeconds: 4,
        resolution: "720p",
        aspectRatio: "16:9",
        videoInputMode: "text_to_video",
      }).ok, true);

      // 1. text_to_video (4s 720p)
      const p1 = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "文生视频 4s",
        steps: [{
          stepId: "s_t2v",
          title: "文字生成",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3-fast",
          durationSeconds: 4,
          resolution: "720p",
          aspectRatio: "16:9",
          videoInputMode: "text_to_video",
          prompt: "慢镜海浪",
        }],
      });
      assert.equal(p1.canDispatch, true);

      // 2. image_to_video
      const p2 = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "图生视频",
        steps: [{
          stepId: "s_i2v",
          title: "图片生视频",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3-fast",
          durationSeconds: 5,
          resolution: "720p",
          aspectRatio: "16:9",
          videoInputMode: "image_to_video",
          startFramePath: env.startImg,
          prompt: "镜头推进",
        }],
      });
      assert.equal(p2.canDispatch, true);

      // 3. first_last_frame
      const p3 = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "首尾帧过渡",
        steps: [{
          stepId: "s_flf",
          title: "首尾帧",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3",
          durationSeconds: 8,
          resolution: "1080p",
          aspectRatio: "16:9",
          videoInputMode: "first_last_frame",
          startFramePath: env.startImg,
          endFramePath: env.endImg,
          prompt: "平滑过渡",
        }],
      });
      assert.equal(p3.canDispatch, true);

      // 4. reference_assets (veo-3 supports up to 3)
      const p4 = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "参考素材视频",
        steps: [{
          stepId: "s_ref",
          title: "角色参考",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3",
          durationSeconds: 5,
          resolution: "720p",
          aspectRatio: "9:16",
          videoInputMode: "reference_assets",
          referenceAssetPaths: [env.ref1, env.ref2],
          prompt: "角色转身",
        }],
      });
      assert.equal(p4.canDispatch, true);

      // Submit first_last_frame via previewPlan -> submitPlan & verify specKey + MP4 container + SHA-256 persisted
      const flfPlan = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "执行首尾帧视频",
        steps: [{
          stepId: "s_flf",
          title: "首尾帧",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3",
          durationSeconds: 8,
          resolution: "1080p",
          aspectRatio: "16:9",
          videoInputMode: "first_last_frame",
          startFramePath: env.startImg,
          endFramePath: env.endImg,
          quoteSpecFingerprint: "veo-3|8s|1080p|16:9|first_last_frame",
          creditsPerItemUpperBound: 16,
          prompt: "平滑过渡",
        }],
      });
      assert.equal(flfPlan.canDispatch, true);
      const sub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: flfPlan.planId,
        requestKey: "v15_flf_ok",
      });
      await env.worker.awaitJobIdle(sub.job.jobId);
      const detail = env.worker.loadJobDetail(env.project.projectId, sub.job.jobId)!;
      assert.equal(detail.status, "completed");
      assert.equal(detail.flowVideoItems?.[0]?.videoInputMode, "first_last_frame");
      assert.equal(detail.flowVideoItems?.[0]?.specKey, "veo-3|8s|1080p|16:9|first_last_frame");
      assert.equal(detail.flowVideoItems?.[0]?.openable, true);
      assert.equal(detail.flowVideoItems?.[0]?.containerFormat, "mp4");
      assert.ok(detail.flowVideoItems?.[0]?.sha256);

      // Verify CLI args include --input-mode first_last_frame, --start-frame, --end-frame, --provider flow
      const genCmd = env.videoDriver.stats.executedCommands.find((c) => c.action === "video_generate")!;
      assert.equal(getFlag(genCmd.argv, "--provider"), "flow");
      assert.equal(getFlag(genCmd.argv, "--input-mode"), "first_last_frame");
      assert.ok(getFlag(genCmd.argv, "--start-frame"));
      assert.ok(getFlag(genCmd.argv, "--end-frame"));
    } finally {
      env.cleanup();
    }
  });

  it("rejects incompatible inputs, non-image files, unauthorized paths, >3 refs, and unsupported models", async () => {
    const env = setupTestEnv();
    try {
      // Missing end frame in first_last_frame -> INVALID_INPUT
      const missingEnd = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "缺少尾帧",
        steps: [{
          stepId: "s1",
          title: "首尾帧缺尾帧",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3",
          durationSeconds: 5,
          resolution: "720p",
          aspectRatio: "16:9",
          videoInputMode: "first_last_frame",
          startFramePath: env.startImg,
        }],
      });
      assert.equal(missingEnd.canDispatch, false);
      assert.ok(missingEnd.blockers.some((b) => b.code === HUB_ERROR_CODES.INVALID_INPUT));

      // Non-image (.txt) and spoofed image (.png containing text) -> INVALID_INPUT
      for (const badPath of [env.txtFile, env.fakePng]) {
        const res = await env.policyEngine.previewPlan({
          projectId: env.project.projectId,
          goal: "非图片输入",
          steps: [{
            stepId: "s_bad",
            title: "非图片",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            videoInputMode: "image_to_video",
            startFramePath: badPath,
          }],
        });
        assert.equal(res.canDispatch, false);
        assert.ok(res.blockers.some((b) => b.code === HUB_ERROR_CODES.INVALID_INPUT));
      }

      // Unauthorized path outside allowedInputDirs -> PATH_FORBIDDEN
      const outside = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "越权路径",
        steps: [{
          stepId: "s_out",
          title: "越权",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3-fast",
          durationSeconds: 5,
          resolution: "720p",
          aspectRatio: "16:9",
          videoInputMode: "image_to_video",
          startFramePath: env.outsideImg,
        }],
      });
      assert.equal(outside.canDispatch, false);
      assert.ok(outside.blockers.some((b) => b.code === HUB_ERROR_CODES.PATH_FORBIDDEN));

      // reference_assets with veo-3-fast (unsupported) -> INVALID_INPUT
      const unsupportedModel = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "模型不支持参考素材",
        steps: [{
          stepId: "s_unsup",
          title: "不支持参考",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3-fast",
          durationSeconds: 5,
          resolution: "720p",
          aspectRatio: "16:9",
          videoInputMode: "reference_assets",
          referenceAssetPaths: [env.ref1],
        }],
      });
      assert.equal(unsupportedModel.canDispatch, false);
      assert.ok(unsupportedModel.blockers.some((b) => b.code === HUB_ERROR_CODES.INVALID_INPUT));

      // reference_assets with 4 images (>3) -> INVALID_INPUT
      const tooManyRefs = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "超过3张参考图",
        steps: [{
          stepId: "s_4refs",
          title: "4张参考图",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3",
          durationSeconds: 5,
          resolution: "720p",
          aspectRatio: "16:9",
          videoInputMode: "reference_assets",
          referenceAssetPaths: [env.ref1, env.ref2, env.ref3, env.ref4],
        }],
      });
      assert.equal(tooManyRefs.canDispatch, false);
      assert.ok(tooManyRefs.blockers.some((b) => b.code === HUB_ERROR_CODES.INVALID_INPUT));

      // veo-2 with 1080p -> INVALID_INPUT
      const badRes = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "veo-2 1080p",
        steps: [{
          stepId: "s_res",
          title: "分辨率不兼容",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-2",
          durationSeconds: 5,
          resolution: "1080p",
          aspectRatio: "16:9",
          videoInputMode: "text_to_video",
        }],
      });
      assert.equal(badRes.canDispatch, false);
      assert.ok(badRes.blockers.some((b) => b.code === HUB_ERROR_CODES.INVALID_INPUT));

      // CLI allowlist rejects non-Flow provider and accepts 4s
      assert.doesNotThrow(() =>
        assertFlowVideoCommandArgv([
          "video", "t2v", "--provider", "flow", "--duration", "4s", "--resolution", "720p", "--count", "1", "--max-credits", "8",
        ]),
      );
      assert.throws(() =>
        assertFlowVideoCommandArgv([
          "video", "t2v", "--provider", "sora", "--duration", "4s", "--resolution", "720p", "--count", "1", "--max-credits", "8",
        ]),
      );
      assert.equal(env.videoDriver.stats.generateCalls, 0);
    } finally {
      env.cleanup();
    }
  });

  it("blocks reusing image quotes or mismatched video spec quotes, expired quotes, price drift, and account switches", async () => {
    let liveCredits = 8;
    const env = setupTestEnv({
      cliHandler: (req) => {
        const head = `${req.argv[0]} ${req.argv[1]}`;
        const model = getFlag(req.argv, "--model") ?? "veo-3-fast";
        const durNum = Number.parseInt(getFlag(req.argv, "--duration") ?? "4s", 10);
        const res = getFlag(req.argv, "--resolution") ?? "720p";
        const aspect = getFlag(req.argv, "--aspect") ?? "16:9";
        const mode = getFlag(req.argv, "--input-mode") ?? "text_to_video";
        if (head === "video quote") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              media_type: "video",
              quote_scope: "video",
              video_quote_verified: true,
              model,
              duration_seconds: durNum,
              resolution: res,
              aspect_ratio: aspect,
              input_mode: mode,
              spec_key: `${model}|${durNum}s|${res}|${aspect}|${mode}`,
              credit_pool: "daily_flow_credits",
              credits_per_item: liveCredits,
            }),
          };
        }
        return { exitCode: 1, stdout: "", stderr: "must not generate" };
      },
    });
    try {
      // 1. Reusing 4s 720p spec fingerprint on 8s 1080p -> COST_UNKNOWN
      const mismatch = validateFlowVideoStepParams({
        stepId: "s_mis",
        title: "错配规格指纹",
        platform: "flow",
        action: "flow:generate_video",
        modelId: "veo-3-fast",
        durationSeconds: 8,
        resolution: "1080p",
        aspectRatio: "16:9",
        videoInputMode: "text_to_video",
        quoteSpecFingerprint: "veo-3-fast|4s|720p|16:9|text_to_video",
      }, env.clock());
      assert.equal(mismatch.ok, false);
      if (!mismatch.ok) {
        assert.equal(mismatch.code, HUB_ERROR_CODES.COST_UNKNOWN);
      }

      // 2. Reusing image quote fingerprint (nano3 / image) -> COST_UNKNOWN
      const imgFingerprint = validateFlowVideoStepParams({
        stepId: "s_imgfp",
        title: "复用图片报价",
        platform: "flow",
        action: "flow:generate_video",
        modelId: "veo-3-fast",
        durationSeconds: 4,
        resolution: "720p",
        aspectRatio: "16:9",
        videoInputMode: "text_to_video",
        quoteSpecFingerprint: "nano3|0|image",
      }, env.clock());
      assert.equal(imgFingerprint.ok, false);
      if (!imgFingerprint.ok) {
        assert.equal(imgFingerprint.code, HUB_ERROR_CODES.COST_UNKNOWN);
      }

      // 3. Expired quote -> COST_UNKNOWN (0 generate calls)
      const expired = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "过期报价",
        steps: [{
          stepId: "s_exp",
          title: "过期",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3-fast",
          durationSeconds: 4,
          resolution: "720p",
          aspectRatio: "16:9",
          videoInputMode: "text_to_video",
          quoteSpecFingerprint: "veo-3-fast|4s|720p|16:9|text_to_video",
          quoteExpiresAt: new Date(env.clock().getTime() - 1000).toISOString(),
        }],
      });
      assert.equal(expired.canDispatch, false);
      assert.ok(expired.blockers.some((b) => b.code === HUB_ERROR_CODES.COST_UNKNOWN));

      // 4. Price drift between estimate (8) and submit (13) even when budget=200 -> BUDGET_BLOCKED, 0 generate calls!
      const driftPlan = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "变价拦截",
        steps: [{
          stepId: "s_drift",
          title: "变价",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3-fast",
          durationSeconds: 4,
          resolution: "720p",
          aspectRatio: "16:9",
          videoInputMode: "text_to_video",
          creditsPerItemUpperBound: 8,
          quoteSpecFingerprint: "veo-3-fast|4s|720p|16:9|text_to_video",
          quoteExpiresAt: new Date(env.clock().getTime() + 5 * 60 * 1000).toISOString(),
        }],
      });
      assert.equal(driftPlan.canDispatch, true);
      liveCredits = 13;
      const driftSub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: driftPlan.planId,
        requestKey: "v15_price_drift",
      });
      await env.worker.awaitJobIdle(driftSub.job.jobId);
      const driftDetail = env.worker.loadJobDetail(env.project.projectId, driftSub.job.jobId)!;
      assert.equal(driftDetail.status, "blocked");
      assert.equal(driftDetail.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(env.videoDriver.stats.generateCalls, 0);

      // 5. Account switch between preview and submit -> ACCOUNT_MISMATCH, 0 generate calls!
      liveCredits = 8;
      const acctPlan = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "换号拦截",
        steps: [{
          stepId: "s_acct",
          title: "换号",
          platform: "flow",
          action: "flow:generate_video",
          modelId: "veo-3-fast",
          durationSeconds: 4,
          resolution: "720p",
          aspectRatio: "16:9",
          videoInputMode: "text_to_video",
          creditsPerItemUpperBound: 8,
          quoteSpecFingerprint: "veo-3-fast|4s|720p|16:9|text_to_video",
        }],
      });
      assert.equal(acctPlan.canDispatch, true);
      const switchProp = env.policyEngine.handlePolicyRequest(
        {
          action: "propose",
          projectId: env.project.projectId,
          changes: { accountAlias: "v15_other_account" },
        },
        "panel",
      );
      env.policyEngine.confirmPolicyProposal({
        projectId: env.project.projectId,
        proposalId: switchProp.proposal!.proposalId,
        basePolicyVersion: switchProp.proposal!.basePolicyVersion,
        decision: "approve",
        challengeToken: switchProp.proposal!.challengeToken,
      });
      const mismatchSub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: acctPlan.planId,
        requestKey: "v15_acct_mismatch",
      });
      assert.equal(mismatchSub.job.status, "blocked");
      assert.equal(mismatchSub.job.blockedCode, HUB_ERROR_CODES.ACCOUNT_MISMATCH);
      assert.equal(env.videoDriver.stats.generateCalls, 0);

      // 6. Verify WebM container inspection passes cleanly
      const webmCheck = inspectFlowVideoBytes(encodeValidWebm());
      assert.equal(webmCheck.ok, true);
      assert.equal(webmCheck.format, "webm");
      assert.equal(webmCheck.openable, true);
    } finally {
      env.cleanup();
    }
  });
});
