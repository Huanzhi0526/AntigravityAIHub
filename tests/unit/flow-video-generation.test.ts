import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FlowCombinedStepDriver,
  FlowImageStepDriver,
  FlowReadOnlyAdapter,
  FlowVideoStepDriver,
  encodeValidMp4,
  encodeValidPng,
  encodeValidWebm,
  inspectFlowImageBytes,
  inspectFlowVideoBytes,
  type FlowImageCommandExecutor,
  type FlowVideoCommandExecutor,
  type FlowVideoCommandRequest,
} from "../../src/adapters/index.js";
import {
  assertFlowVideoCommandArgv,
  buildFlowVideoDownloadArgv,
  buildFlowVideoGenerateArgv,
  buildFlowVideoQuoteArgv,
  buildFlowVideoStatusArgv,
  validateFlowVideoStepParams,
} from "../../src/adapters/flow/video-driver.js";
import { PolicyEngine } from "../../src/policy/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { CompositeStepDriver, SimulatedStepDriver, WorkerEngine } from "../../src/worker/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getFlag(argv: readonly string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1]! : null;
}

function approveProjectPolicy(
  policyEngine: PolicyEngine,
  projectId: string,
  changes: Record<string, unknown>,
  reason: string,
): number {
  const prop = policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId,
      reason,
      changes: changes as never,
    },
    "agent",
  );
  if (prop.applied || !prop.proposal) {
    return prop.policyVersion;
  }
  const confirmed = policyEngine.confirmPolicyProposal({
    projectId,
    proposalId: prop.proposal.proposalId,
    basePolicyVersion: prop.proposal.basePolicyVersion,
    challengeToken: prop.proposal.challengeToken,
    decision: "approve",
  });
  return confirmed.policyVersion;
}

function setupVideoTestEnv(options: {
  videoExecutor: FlowVideoCommandExecutor;
  imageExecutor?: FlowImageCommandExecutor;
  videoDisabled?: boolean;
  pollIntervalMs?: number;
  maxPolls?: number;
  flowCreditsLimit?: number;
  videoCountLimit?: number;
  imageCountLimit?: number;
}) {
  const tmpRoot = createTempDir("ai-hub-t12-unit-");
  const dataDir = path.join(tmpRoot, "data");
  const ws = path.join(tmpRoot, "workspace");
  const refDir = path.join(ws, "refs");
  const outsideDir = path.join(tmpRoot, "outside");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(refDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const refImg = path.join(refDir, "first-frame.png");
  const outsideImg = path.join(outsideDir, "secret-ref.png");
  fs.writeFileSync(refImg, encodeValidPng(64, 64, 11));
  fs.writeFileSync(outsideImg, encodeValidPng(64, 64, 99));

  const db = new HubDatabase(dataDir);
  const project = db.upsertWorkspaceProject({
    workspacePath: ws,
    projectAlias: "Flow视频测试项目",
  });
  const policyEngine = new PolicyEngine({ db });

  const policyVersion = approveProjectPolicy(
    policyEngine,
    project.projectId,
    {
      accountAlias: "Flow视频测试主号",
      allowedPlatforms: ["flow"],
      allowedActions: ["flow:generate_image", "flow:generate_video"],
      addAllowedInputDirs: [{ path: refDir, label: "首帧参考目录" }],
      flow: {
        flowCredits: {
          accountCycleLimit: options.flowCreditsLimit ?? 30,
          projectLimit: options.flowCreditsLimit ?? 30,
          taskLimit: options.flowCreditsLimit ?? 30,
          safetyMargin: 0,
        },
        imageCount: {
          accountCycleLimit: options.imageCountLimit ?? 10,
          projectLimit: options.imageCountLimit ?? 10,
          taskLimit: options.imageCountLimit ?? 10,
          safetyMargin: 0,
        },
        videoCount: {
          accountCycleLimit: options.videoCountLimit ?? 3,
          projectLimit: options.videoCountLimit ?? 3,
          taskLimit: options.videoCountLimit ?? 3,
          safetyMargin: 0,
        },
        allowedCreditPools: ["daily_flow_credits"],
      },
    },
    "T12 Flow 视频与图片测试预算",
  );

  const imageDriver = new FlowImageStepDriver({
    db,
    policyEngine,
    executor: options.imageExecutor,
    contractMode: "legacy_0_2",
    mode: "simulated",
  });

  const videoDriver = new FlowVideoStepDriver({
    db,
    policyEngine,
    executor: options.videoExecutor,
    contractMode: "legacy_0_2",
    disabled: options.videoDisabled,
    pollIntervalMs: options.pollIntervalMs ?? 15,
    maxPolls: options.maxPolls ?? 4,
    mode: "simulated",
  });

  const flowCombined = new FlowCombinedStepDriver({
    imageDriver,
    videoDriver,
    fallbackDriver: new SimulatedStepDriver(),
  });

  const driver = new CompositeStepDriver({
    fallback: new SimulatedStepDriver(),
    drivers: { flow: flowCombined },
    shouldRoute: ({ platform, step }) => {
      if (platform !== "flow") return false;
      if (step?.action === "flow:generate_video") {
        return videoDriver.isConfigured() || videoDriver.isDisabled();
      }
      return imageDriver.isConfigured() || imageDriver.isDisabled();
    },
  });

  const worker = new WorkerEngine({
    db,
    policyEngine,
    driver,
  });

  return {
    tmpRoot,
    dataDir,
    ws,
    refDir,
    refImg,
    outsideImg,
    db,
    project,
    policyEngine,
    policyVersion,
    imageDriver,
    videoDriver,
    flowCombined,
    driver,
    worker,
    cleanup() {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

describe("T12 Flow Video Generation: Container Inspector, Allowlist, Independent 4D Quote, Non-Refund-Assuming Recovery, and Image Isolation", () => {
  it("verifies genuine MP4 (32/64-bit ISO BMFF boxes) & WebM (EBML) containers and rejects truncated, empty, missing-moov, empty-mdat, HTML/JSON masquerades", () => {
    const validMp4 = encodeValidMp4({ seed: 7, durationSeconds: 5, width: 1280, height: 720, payloadBytes: 256 });
    const mp4Sha = crypto.createHash("sha256").update(validMp4).digest("hex");
    const mp4Res = inspectFlowVideoBytes(validMp4, {
      expectedSizeBytes: validMp4.byteLength,
      expectedSha256: mp4Sha,
    });
    assert.equal(mp4Res.ok, true, mp4Res.summary);
    assert.equal(mp4Res.format, "mp4");
    assert.equal(mp4Res.mimeType, "video/mp4");
    assert.equal(mp4Res.openable, true);
    assert.equal(mp4Res.lengthOk, true);
    assert.equal(mp4Res.digestOk, true);
    assert.equal(mp4Res.majorBrand, "isom");
    assert.deepEqual(mp4Res.boxes, ["ftyp", "moov", "mdat"]);
    assert.equal(mp4Res.mdatPayloadBytes, 256);

    // 64-bit extended size mdat MP4
    const mp4_64 = encodeValidMp4({ seed: 12, durationSeconds: 8, payloadBytes: 320, use64BitMdat: true });
    const mp4_64Res = inspectFlowVideoBytes(mp4_64);
    assert.equal(mp4_64Res.ok, true, mp4_64Res.summary);
    assert.equal(mp4_64Res.format, "mp4");
    assert.equal(mp4_64Res.mdatPayloadBytes, 320);

    // Genuine WebM (EBML)
    const validWebm = encodeValidWebm({ seed: 5, payloadBytes: 192 });
    const webmRes = inspectFlowVideoBytes(validWebm);
    assert.equal(webmRes.ok, true, webmRes.summary);
    assert.equal(webmRes.format, "webm");
    assert.equal(webmRes.mimeType, "video/webm");
    assert.equal(webmRes.openable, true);
    assert.equal(webmRes.majorBrand, "webm");

    // 0-byte empty file
    const emptyRes = inspectFlowVideoBytes(new Uint8Array(0));
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.openable, false);

    // Truncated MP4 (even 1 byte missing breaks exact ISO BMFF box boundary!)
    const truncMp4 = validMp4.subarray(0, validMp4.byteLength - 1);
    const truncRes = inspectFlowVideoBytes(truncMp4);
    assert.equal(truncRes.ok, false);
    assert.equal(truncRes.openable, false);
    assert.ok(truncRes.summary.includes("截断"));

    // Truncated WebM
    const truncWebm = validWebm.subarray(0, validWebm.byteLength - 10);
    const truncWebmRes = inspectFlowVideoBytes(truncWebm);
    assert.equal(truncWebmRes.ok, false);
    assert.equal(truncWebmRes.openable, false);

    // HTML error page masquerading as .mp4
    const htmlFake = Buffer.from("<!DOCTYPE html><html><body>502 Bad Gateway</body></html>", "utf-8");
    const htmlRes = inspectFlowVideoBytes(htmlFake);
    assert.equal(htmlRes.ok, false);
    assert.equal(htmlRes.openable, false);
    assert.ok(htmlRes.summary.includes("HTML"));

    // JSON error page masquerading as .mp4
    const jsonFake = Buffer.from(JSON.stringify({ error: "quota exceeded" }), "utf-8");
    const jsonRes = inspectFlowVideoBytes(jsonFake);
    assert.equal(jsonRes.ok, false);
    assert.equal(jsonRes.openable, false);

    // MP4 missing moov box (ftyp + mdat only)
    const ftypOnly = validMp4.subarray(0, 28);
    const fakeMdat = Buffer.alloc(40);
    fakeMdat.writeUInt32BE(40, 0);
    fakeMdat.write("mdat", 4, "ascii");
    const noMoovRes = inspectFlowVideoBytes(Buffer.concat([ftypOnly, fakeMdat]));
    assert.equal(noMoovRes.ok, false);
    assert.ok(noMoovRes.summary.includes("moov"));

    // MP4 with empty 0-byte mdat payload
    const ftypAndMoov = validMp4.subarray(0, validMp4.byteLength - (8 + 256));
    const emptyMdat = Buffer.alloc(8);
    emptyMdat.writeUInt32BE(8, 0);
    emptyMdat.write("mdat", 4, "ascii");
    const emptyMdatRes = inspectFlowVideoBytes(Buffer.concat([ftypAndMoov, emptyMdat]));
    assert.equal(emptyMdatRes.ok, false);
    assert.ok(emptyMdatRes.summary.includes("mdat"));

    // Wrong SHA-256 & wrong byte length
    const badShaRes = inspectFlowVideoBytes(validMp4, { expectedSha256: "0".repeat(64) });
    assert.equal(badShaRes.ok, false);
    assert.equal(badShaRes.digestOk, false);
    const badLenRes = inspectFlowVideoBytes(validMp4, { expectedSizeBytes: validMp4.byteLength + 10 });
    assert.equal(badLenRes.ok, false);
    assert.equal(badLenRes.lengthOk, false);
  });

  it("enforces strict Flow video CLI allowlist, parameter whitelists, anti-image-model/quote reuse, and keeps SQLite schemaVersion === 4", () => {
    const validQuote = buildFlowVideoQuoteArgv({
      modelId: "veo-3-fast",
      durationSeconds: 5,
      resolution: "720p",
      aspectRatio: "16:9",
      count: 1,
      creditPool: "daily_flow_credits",
    });
    assert.doesNotThrow(() => assertFlowVideoCommandArgv(validQuote));

    const validGen = buildFlowVideoGenerateArgv({
      modelId: "veo-3",
      durationSeconds: 8,
      resolution: "1080p",
      aspectRatio: "16:9",
      creditCap: 20,
      idempotencyToken: "idem_vid_1",
      outputPath: "out.part",
    });
    assert.doesNotThrow(() => assertFlowVideoCommandArgv(validGen));
    assert.doesNotThrow(() =>
      assertFlowVideoCommandArgv(buildFlowVideoStatusArgv({ remoteId: "vid_1", idempotencyToken: "k1" })),
    );
    assert.doesNotThrow(() =>
      assertFlowVideoCommandArgv(buildFlowVideoDownloadArgv({ remoteArtifactRef: "vid_1#mp4", outputPath: "v.part" })),
    );

    // Reject missing --provider flow, paid providers, batch reruns, cap bypass, shell metachars, URLs, --count 2
    assert.throws(() => assertFlowVideoCommandArgv(["video", "t2v", "--provider", "gemini-api", "--duration", "5s", "--resolution", "720p", "--count", "1", "--max-credits", "10"]));
    assert.throws(() => assertFlowVideoCommandArgv(["video", "t2v", "--provider", "flow", "--model", "sora", "--duration", "5s", "--resolution", "720p", "--count", "1", "--max-credits", "10"]));
    assert.throws(() => assertFlowVideoCommandArgv(["video", "t2v", "--provider", "flow", "--duration", "5s", "--resolution", "720p", "--count", "2", "--max-credits", "10"]));
    assert.throws(() => assertFlowVideoCommandArgv(["video", "t2v", "--provider", "flow", "--duration", "5s", "--resolution", "720p", "--count", "1", "--no-max-credits"]));
    assert.throws(() => assertFlowVideoCommandArgv(["run", "--provider", "flow", "--resume-batch", "x"]));
    assert.throws(() => assertFlowVideoCommandArgv(["video", "quote", "--provider", "flow", "--duration", "12s", "--resolution", "720p"]));
    assert.throws(() => assertFlowVideoCommandArgv(["video", "quote", "--provider", "flow", "--duration", "5s", "--resolution", "4k"]));
    assert.throws(() => assertFlowVideoCommandArgv(["video", "quote", "--provider", "flow", "--duration", "5s", "--resolution", "720p", "--prompt", "hi; rm -rf /"]));
    assert.throws(() => assertFlowVideoCommandArgv(["video", "quote", "--provider", "flow", "--duration", "5s", "--resolution", "720p", "--ref", "https://evil.example/a.png"]));

    // Reject image model & override injection in step params
    const imgModelCheck = validateFlowVideoStepParams({
      stepId: "v1",
      title: "非法复用图片模型",
      platform: "flow",
      action: "flow:generate_video",
      modelId: "nano3",
    });
    assert.equal(imgModelCheck.ok, false);
    assert.equal(imgModelCheck.code, HUB_ERROR_CODES.POLICY_CONFLICT);

    const paidModelCheck = validateFlowVideoStepParams({
      stepId: "v2",
      title: "付费模型",
      platform: "flow",
      action: "flow:generate_video",
      modelId: "sora-2",
    });
    assert.equal(paidModelCheck.ok, false);
    assert.equal(paidModelCheck.code, HUB_ERROR_CODES.BILLING_RISK_BLOCKED);

    const reuseKeyCheck = validateFlowVideoStepParams({
      stepId: "v3",
      title: "非法复用图片报价字段",
      platform: "flow",
      action: "flow:generate_video",
      modelId: "veo-3-fast",
      reuseImageQuote: true,
    } as never);
    assert.equal(reuseKeyCheck.ok, false);
    assert.equal(reuseKeyCheck.code, HUB_ERROR_CODES.POLICY_CONFLICT);

    // Schema version is now v5 (Global Toolbox migration)
    const db = new HubDatabase(":memory:");
    try {
      assert.equal(db.schemaVersion, 5);
    } finally {
      db.close();
    }
  });

  it("AC1: enforces independent 4D video quoting, blocks image-quote reuse (incl. 0-credit observation), enforces dual video_count + flow_credits limits, and rejects COST_UNKNOWN with 0 generate calls", async () => {
    let quoteBehavior:
      | "normal"
      | "reuse_image_quote"
      | "unverified_zero"
      | "cost_unknown"
      | "ai_credits_pool"
      | "param_mismatch" = "normal";

    const executor: FlowVideoCommandExecutor = {
      async run(req: FlowVideoCommandRequest) {
        if (req.action === "video_quote") {
          const model = getFlag(req.argv, "--model") ?? "veo-3-fast";
          const durStr = getFlag(req.argv, "--duration") ?? "5s";
          const dur = Number.parseInt(durStr, 10) || 5;
          const res = getFlag(req.argv, "--resolution") ?? "720p";

          if (quoteBehavior === "reuse_image_quote") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                media_type: "image",
                reused_image_quote: true,
                credit_pool: "daily_flow_credits",
                credit_pool_verified: true,
                credits_per_item: 2,
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (quoteBehavior === "unverified_zero") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                credit_pool: "daily_flow_credits",
                credit_pool_verified: true,
                credits_per_item: 0,
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (quoteBehavior === "cost_unknown") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                credit_pool: "daily_flow_credits",
                credit_pool_verified: true,
                cost_unknown: true,
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (quoteBehavior === "ai_credits_pool") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                credit_pool: "other_ai_credits",
                uses_ai_credits: true,
                credits_per_item: 10,
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (quoteBehavior === "param_mismatch") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                media_type: "video",
                model,
                duration_seconds: 5,
                resolution: "720p", // Mismatch when 1080p was requested!
                credit_pool: "daily_flow_credits",
                credit_pool_verified: true,
                credits_per_item: 10,
              }),
              stderr: "",
              timedOut: false,
            };
          }

          // Pricing varies genuinely with (model, duration, resolution)
          const base = model.includes("quality") ? 18 : model === "veo-3" ? 14 : 10;
          const durExtra = dur === 8 ? 6 : 0;
          const resExtra = res === "1080p" ? 5 : 0;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              media_type: "video",
              video_quote_verified: true,
              model,
              duration_seconds: dur,
              resolution: res,
              credit_pool: "daily_flow_credits",
              credit_pool_verified: true,
              credits_per_item: base + durExtra + resExtra,
              available_credits: 100,
            }),
            stderr: "",
            timedOut: false,
          };
        }

        if (req.action === "video_generate") {
          const outPath = getFlag(req.argv, "--output")!;
          const mp4 = encodeValidMp4({ seed: 101, durationSeconds: 5, payloadBytes: 256 });
          fs.writeFileSync(outPath, mp4);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              state: "ready",
              remote_id: "vid_ac1_001",
              remote_artifact_ref: "vid_ac1_001#mp4",
              credit_pool: "daily_flow_credits",
              actual_credits: 10,
              settlement_source: "platform_verified",
              expected_size_bytes: mp4.byteLength,
              expected_sha256: crypto.createHash("sha256").update(mp4).digest("hex"),
            }),
            stderr: "",
            timedOut: false,
          };
        }

        return { exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
      },
    };

    const env = setupVideoTestEnv({
      videoExecutor: executor,
      flowCreditsLimit: 25,
      videoCountLimit: 1,
    });

    try {
      // 1a. Preflight rejects reusing 0-credit image observation for video!
      const zeroPlan = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "禁止拿图片 0 积分跑视频",
        steps: [
          {
            stepId: "v_zero",
            title: "零积分视频尝试",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 0,
          },
        ],
      });
      assert.equal(zeroPlan.canDispatch, false);
      assert.ok(zeroPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.COST_UNKNOWN));

      // 1b. Preflight rejects unauthorized reference image outside allowedInputDirs
      const badRefPlan = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "越界参考图视频",
        steps: [
          {
            stepId: "v_badref",
            title: "越界首帧图",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            count: 1,
            inputs: [env.outsideImg],
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 10,
          },
        ],
      });
      assert.equal(badRefPlan.canDispatch, false);
      assert.ok(badRefPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.PATH_FORBIDDEN));

      // 1c. Preflight rejects exceeding video_count = 1 even when flow_credits (25) could afford 2!
      const overCountPlan = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "超视频条数上限",
        steps: [
          {
            stepId: "v_cnt2",
            title: "两条视频",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            count: 2,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 10,
          },
        ],
      });
      assert.equal(overCountPlan.canDispatch, false);
      assert.ok(overCountPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.BUDGET_BLOCKED));

      // 1d. Live quote rejects reused image quote / unverified zero / cost_unknown / ai_credits / param mismatch -> ALL 0 generate calls!
      const goodPlan = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "受控单条视频核价拦截集",
        steps: [
          {
            stepId: "v_ok",
            title: "受控单条视频",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "1080p",
            aspectRatio: "16:9",
            count: 1,
            inputs: [env.refImg],
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 15,
          },
        ],
      });
      assert.equal(goodPlan.canDispatch, true);

      for (const [mode, expectedCode] of [
        ["reuse_image_quote", HUB_ERROR_CODES.POLICY_CONFLICT],
        ["unverified_zero", HUB_ERROR_CODES.COST_UNKNOWN],
        ["cost_unknown", HUB_ERROR_CODES.COST_UNKNOWN],
        ["ai_credits_pool", HUB_ERROR_CODES.BUDGET_BLOCKED],
        ["param_mismatch", HUB_ERROR_CODES.COST_UNKNOWN],
      ] as const) {
        quoteBehavior = mode;
        const blockedSub = await env.worker.submitPlan({
          projectId: env.project.projectId,
          planId: goodPlan.planId,
          policyVersion: env.policyVersion,
          requestKey: `ac1-block-${mode}`,
        });
        assert.equal(blockedSub.job.status, "blocked", `Expected blocked for ${mode}`);
        assert.equal(blockedSub.job.blockedCode, expectedCode, `Wrong code for ${mode}`);
        assert.equal(env.videoDriver.stats.generateCalls, 0, `Generate calls MUST be 0 for ${mode}`);
      }

      // 1e. Normal 5s 720p video with ref image succeeds (10 credits, 1 video) -> then 2nd video blocked by video_count=1!
      quoteBehavior = "normal";
      const plan720 = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "720p 首帧参考视频",
        steps: [
          {
            stepId: "v_720",
            title: "720p 5s 首帧视频",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            count: 1,
            inputs: [env.refImg],
            prompt: "Gentle camera dolly in",
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 10,
          },
        ],
      });
      assert.equal(plan720.canDispatch, true);

      const subOk = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: plan720.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac1-720-ok",
      });
      assert.equal(subOk.job.status, "completed");
      assert.equal(env.videoDriver.stats.generateCalls, 1);
      assert.equal(env.videoDriver.stats.creditCapsPassed[0]?.creditCap, 10);
      assert.equal(subOk.job.flowVideoItems?.length, 1);
      assert.equal(subOk.job.flowVideoItems![0]!.openable, true);
      assert.equal(subOk.job.flowVideoItems![0]!.containerFormat, "mp4");
      assert.equal(subOk.job.flowVideoItems![0]!.actualCredits, 10);
      assert.equal(subOk.job.flowVideoItems![0]!.videoCountCharged, 1);

      const genCmd = env.videoDriver.stats.executedCommands.find((c) => c.action === "video_generate")!;
      assert.equal(genCmd.argv[0], "video");
      assert.equal(genCmd.argv[1], "i2v");
      assert.equal(genCmd.argv[genCmd.argv.indexOf("--max-credits") + 1], "10");
      assert.equal(genCmd.envCreditCap, "10");
      assert.ok(genCmd.argv.includes("--ref"));

      // Second video attempt blocked by video_count = 1 (still 15 credits remaining, proving dual constraint!)
      const subSecond = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: plan720.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac1-second-blocked-by-video-count",
      });
      assert.equal(subSecond.job.status, "blocked");
      assert.equal(subSecond.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(env.videoDriver.stats.generateCalls, 1, "Second video MUST NOT invoke generate!");
    } finally {
      env.cleanup();
    }
  });

  it("AC2 & AC4: tracks async queued->rendering->ready delayed receipt polling, freezes reserve on timeout, and enforces non-refund-assuming cancel across all 3 remote branches", async () => {
    const validMp4 = encodeValidMp4({ seed: 202, durationSeconds: 5, payloadBytes: 256 });
    const mp4Sha = crypto.createHash("sha256").update(validMp4).digest("hex");

    let scenario:
      | "async_poll_succeeds"
      | "delayed_timeout_then_reconcile"
      | "cancel_remote_still_rendering"
      | "cancel_remote_already_ready"
      | "cancel_remote_not_charged" = "async_poll_succeeds";
    let statusCallsForCurrent = 0;
    let reconcileReadyFlag = false;

    const executor: FlowVideoCommandExecutor = {
      async run(req: FlowVideoCommandRequest) {
        if (req.action === "video_quote") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              media_type: "video",
              video_quote_verified: true,
              model: getFlag(req.argv, "--model"),
              duration_seconds: 5,
              resolution: "720p",
              credit_pool: "daily_flow_credits",
              credit_pool_verified: true,
              credits_per_item: 10,
              available_credits: 100,
            }),
            stderr: "",
            timedOut: false,
          };
        }

        if (req.action === "video_generate") {
          statusCallsForCurrent = 0;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              state: "queued",
              remote_id: `vid_${scenario}`,
              progress_percent: 10,
              credit_pool: "daily_flow_credits",
            }),
            stderr: "",
            timedOut: false,
          };
        }

        if (req.action === "video_status") {
          statusCallsForCurrent += 1;
          const remoteId = getFlag(req.argv, "--id") ?? `vid_${scenario}`;
          const isCancelProbe = (getFlag(req.argv, "--idempotency-key") ?? "").startsWith("cancel_");

          if (scenario === "async_poll_succeeds") {
            if (statusCallsForCurrent === 1) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  provider: "flow",
                  state: "rendering",
                  remote_id: remoteId,
                  progress_percent: 65,
                }),
                stderr: "",
                timedOut: false,
              };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                state: "ready",
                remote_id: remoteId,
                remote_artifact_ref: `${remoteId}#mp4`,
                credit_pool: "daily_flow_credits",
                actual_credits: 10,
                settlement_source: "platform_verified",
              }),
              stderr: "",
              timedOut: false,
            };
          }

          if (scenario === "delayed_timeout_then_reconcile") {
            if (!reconcileReadyFlag) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  provider: "flow",
                  state: "rendering",
                  remote_id: remoteId,
                  progress_percent: 40,
                }),
                stderr: "",
                timedOut: false,
              };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                state: "ready",
                remote_id: remoteId,
                remote_artifact_ref: `${remoteId}#mp4`,
                credit_pool: "daily_flow_credits",
                actual_credits: 10,
                settlement_source: "platform_verified",
              }),
              stderr: "",
              timedOut: false,
            };
          }

          if (scenario === "cancel_remote_still_rendering") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                state: "rendering",
                remote_id: remoteId,
                progress_percent: 55,
              }),
              stderr: "",
              timedOut: false,
            };
          }

          if (scenario === "cancel_remote_already_ready") {
            if (isCancelProbe) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  provider: "flow",
                  state: "ready",
                  remote_id: remoteId,
                  remote_artifact_ref: `${remoteId}#mp4`,
                  credit_pool: "daily_flow_credits",
                  actual_credits: 10,
                  settlement_source: "platform_verified",
                }),
                stderr: "",
                timedOut: false,
              };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                state: "queued",
                remote_id: remoteId,
                progress_percent: 15,
              }),
              stderr: "",
              timedOut: false,
            };
          }

          if (scenario === "cancel_remote_not_charged") {
            if (isCancelProbe) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  provider: "flow",
                  state: "cancelled",
                  charge_status: "not_charged",
                  charged: false,
                  remote_id: remoteId,
                }),
                stderr: "",
                timedOut: false,
              };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                state: "queued",
                remote_id: remoteId,
                progress_percent: 5,
              }),
              stderr: "",
              timedOut: false,
            };
          }
        }

        if (req.action === "media_download") {
          const outPath = getFlag(req.argv, "--output")!;
          fs.writeFileSync(outPath, validMp4);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              remote_artifact_ref: getFlag(req.argv, "--id"),
              expected_size_bytes: validMp4.byteLength,
              expected_sha256: mp4Sha,
            }),
            stderr: "",
            timedOut: false,
          };
        }

        return { exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
      },
    };

    const env = setupVideoTestEnv({
      videoExecutor: executor,
      flowCreditsLimit: 80,
      videoCountLimit: 8,
      pollIntervalMs: 25,
      maxPolls: 2,
    });

    try {
      const plan1 = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "单条异步视频",
        steps: [
          {
            stepId: "vid_step",
            title: "单条异步视频",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            count: 1,
            prompt: "Sunset mountain timelapse",
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 10,
          },
        ],
      });
      assert.equal(plan1.canDispatch, true);

      // 2A. Async queued -> rendering -> ready polling completes smoothly
      scenario = "async_poll_succeeds";
      const asyncSub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: plan1.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac2-async-poll-ok",
      });
      assert.equal(asyncSub.job.status, "completed");
      assert.equal(asyncSub.job.flowVideoItems![0]!.remoteId, "vid_async_poll_succeeds");
      assert.ok(asyncSub.job.flowVideoItems![0]!.pollCount >= 2);
      assert.equal(asyncSub.job.flowVideoItems![0]!.openable, true);
      assert.equal(env.videoDriver.stats.generateCalls, 1);

      // 2B. Delayed receipt timeout -> reconciling with frozen reserve -> later reconcile fetches original (0 resubmits!)
      scenario = "delayed_timeout_then_reconcile";
      reconcileReadyFlag = false;
      const delaySub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: plan1.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac2-delayed-timeout",
      });
      assert.equal(delaySub.job.status, "reconciling");
      assert.equal(delaySub.job.flowVideoItems![0]!.remoteId, "vid_delayed_timeout_then_reconcile");
      assert.equal(delaySub.job.flowVideoItems![0]!.remoteStage, "rendering");
      assert.ok(delaySub.job.flowVideoItems![0]!.inFlightRiskNote.includes("绝不假定已自动退款"));

      const creditsMid = env.policyEngine
        .getOverview(env.project.projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      assert.equal(creditsMid.accountUsedMinor, 10);
      assert.equal(creditsMid.accountReservedMinor, 10, "Delayed video reservation MUST stay frozen!");

      reconcileReadyFlag = true;
      const gensBeforeRec = env.videoDriver.stats.generateCalls;
      const recRes = await env.worker.handleControl(
        {
          action: "reconcile",
          projectId: env.project.projectId,
          jobId: delaySub.job.jobId,
        },
        "panel",
      );
      assert.equal(recRes.resubmitCount, 0);
      assert.equal(recRes.regenerateCount, 0);
      assert.equal(env.videoDriver.stats.generateCalls, gensBeforeRec, "Reconcile MUST NOT regenerate!");
      assert.equal(recRes.job!.status, "completed");
      assert.equal(recRes.job!.flowVideoItems![0]!.openable, true);

      const waitForRemoteId = async (jobId: string): Promise<void> => {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          const detail = env.worker.loadJobDetail(env.project.projectId, jobId);
          if (detail?.flowVideoItems?.some((item) => Boolean(item.remoteId))) {
            return;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        throw new Error(`Timed out waiting for remoteId on job ${jobId}`);
      };

      // 2C-1. Cancel while remote is STILL rendering -> MUST NOT assume refund -> stays reconciling & reserve frozen!
      scenario = "cancel_remote_still_rendering";
      const c1Sub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: plan1.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac2-cancel-unverified",
        dispatchMode: "async",
      });
      await waitForRemoteId(c1Sub.job.jobId);
      const c1Before = env.worker.loadJobDetail(env.project.projectId, c1Sub.job.jobId)!;
      const c1Cancel = await env.worker.handleControl(
        {
          action: "cancel_job",
          projectId: env.project.projectId,
          jobId: c1Sub.job.jobId,
          expectedVersion: c1Before.controlVersion,
          reason: "测试取消时远端仍在渲染绝不假设退款",
        },
        "panel",
      );
      await env.worker.awaitJobIdle(c1Sub.job.jobId);
      const c1After = env.worker.loadJobDetail(env.project.projectId, c1Sub.job.jobId)!;
      assert.equal(c1Cancel.possibleCharge, true);
      assert.equal(c1After.status, "reconciling", "Unverified cancel MUST stay reconciling, NOT refund!");
      const creditsAfterUnverifiedCancel = env.policyEngine
        .getOverview(env.project.projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      assert.equal(
        creditsAfterUnverifiedCancel.accountReservedMinor,
        10,
        "Unverified cancel MUST keep 10-credit reservation FROZEN!",
      );

      // 2C-2. Cancel 2-video job when #1 ALREADY finished & charged remotely -> archives #1 MP4, settles once, cancels #2!
      const plan2 = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "两条视频取消时已扣费第一条保留归档",
        expandPerVideo: true,
        steps: [
          {
            stepId: "v2batch",
            title: "双视频",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            count: 2,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 10,
          },
        ],
      });
      scenario = "cancel_remote_already_ready";
      const gensBeforeC2 = env.videoDriver.stats.generateCalls;
      const c2Sub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: plan2.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac2-cancel-already-ready",
        dispatchMode: "async",
      });
      await waitForRemoteId(c2Sub.job.jobId);
      const c2Before = env.worker.loadJobDetail(env.project.projectId, c2Sub.job.jobId)!;
      await env.worker.handleControl(
        {
          action: "cancel_job",
          projectId: env.project.projectId,
          jobId: c2Sub.job.jobId,
          expectedVersion: c2Before.controlVersion,
          reason: "取消时第 1 条已扣费完成应归档",
        },
        "panel",
      );
      await env.worker.awaitJobIdle(c2Sub.job.jobId);
      const c2After = env.worker.loadJobDetail(env.project.projectId, c2Sub.job.jobId)!;
      assert.equal(c2After.steps[0]!.status, "completed", "Already-charged video #1 MUST be archived as completed!");
      assert.equal(c2After.steps[1]!.status, "cancelled", "Video #2 MUST be cancelled with 0 dispatches!");
      assert.equal(c2After.artifacts.length, 1);
      assert.equal(c2After.artifacts[0]!.downloadStatus, "verified");
      assert.equal(c2After.artifacts[0]!.containerFormat, "mp4");
      assert.equal(env.videoDriver.stats.generateCalls, gensBeforeC2 + 1, "Video #2 MUST have 0 generate calls!");

      // 2C-3. Cancel when remote EXPLICITLY confirms `not_charged` -> safely releases reservation!
      scenario = "cancel_remote_not_charged";
      const creditsBeforeC3 = env.policyEngine
        .getOverview(env.project.projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      const c3Sub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: plan1.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac2-cancel-not-charged",
        dispatchMode: "async",
      });
      await waitForRemoteId(c3Sub.job.jobId);
      const c3Before = env.worker.loadJobDetail(env.project.projectId, c3Sub.job.jobId)!;
      const c3Cancel = await env.worker.handleControl(
        {
          action: "cancel_job",
          projectId: env.project.projectId,
          jobId: c3Sub.job.jobId,
          expectedVersion: c3Before.controlVersion,
          reason: "取消时远端证实未扣费可释放预留",
        },
        "panel",
      );
      await env.worker.awaitJobIdle(c3Sub.job.jobId);
      const c3After = env.worker.loadJobDetail(env.project.projectId, c3Sub.job.jobId)!;
      assert.equal(c3Cancel.possibleCharge, false);
      assert.equal(c3After.status, "cancelled");
      assert.equal(c3After.flowVideoItems![0]!.status, "cancelled_not_charged");
      const creditsAfterC3 = env.policyEngine
        .getOverview(env.project.projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      assert.equal(creditsAfterC3.accountUsedMinor, creditsBeforeC3.accountUsedMinor);
      assert.equal(
        creditsAfterC3.accountReservedMinor,
        creditsBeforeC3.accountReservedMinor,
        "Confirmed not_charged MUST release reservation cleanly!",
      );
    } finally {
      env.cleanup();
    }
  });

  it("AC3: blocks corrupted/truncated MP4 & HTML masquerades, recovers via redownload_artifact with 0 regenerations, and isolates video disable/degradation from Flow images & read-only", async () => {
    const goodMp4 = encodeValidMp4({ seed: 303, durationSeconds: 5, payloadBytes: 300 });
    const goodMp4Sha = crypto.createHash("sha256").update(goodMp4).digest("hex");
    const goodPng = encodeValidPng(96, 128, 88);
    let downloadAttempt = 0;

    const videoExecutor: FlowVideoCommandExecutor = {
      async run(req) {
        if (req.action === "video_quote") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              media_type: "video",
              video_quote_verified: true,
              model: "veo-3-fast",
              duration_seconds: 5,
              resolution: "720p",
              credit_pool: "daily_flow_credits",
              credit_pool_verified: true,
              credits_per_item: 10,
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.action === "video_generate") {
          // Simulate truncated MP4 on initial download!
          const outPath = getFlag(req.argv, "--output")!;
          fs.writeFileSync(outPath, goodMp4.subarray(0, goodMp4.byteLength - 40));
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              state: "ready",
              remote_id: "vid_corrupt_01",
              remote_artifact_ref: "vid_corrupt_01#mp4",
              credit_pool: "daily_flow_credits",
              actual_credits: 10,
              settlement_source: "platform_verified",
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.action === "media_download") {
          downloadAttempt += 1;
          const outPath = getFlag(req.argv, "--output")!;
          if (downloadAttempt === 1) {
            // First redownload returns HTML 502 error page!
            fs.writeFileSync(outPath, "<html><body>502 Proxy Error</body></html>", "utf-8");
            return {
              exitCode: 0,
              stdout: JSON.stringify({ provider: "flow", remote_artifact_ref: getFlag(req.argv, "--id") }),
              stderr: "",
              timedOut: false,
            };
          }
          // Second redownload returns valid ISO BMFF MP4!
          fs.writeFileSync(outPath, goodMp4);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              remote_artifact_ref: getFlag(req.argv, "--id"),
              expected_size_bytes: goodMp4.byteLength,
              expected_sha256: goodMp4Sha,
            }),
            stderr: "",
            timedOut: false,
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
      },
    };

    const imageExecutor: FlowImageCommandExecutor = {
      async run(req) {
        if (req.action === "image_quote") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              credit_pool: "daily_flow_credits",
              credit_pool_verified: true,
              credits_per_item: 2,
              available_credits: 50,
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.action === "image_generate") {
          const outPath = getFlag(req.argv, "--output")!;
          fs.writeFileSync(outPath, goodPng);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              remote_id: "img_still_works_01",
              remote_artifact_ref: "img_still_works_01#png",
              credit_pool: "daily_flow_credits",
              actual_credits: 2,
              settlement_source: "platform_verified",
            }),
            stderr: "",
            timedOut: false,
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
      },
    };

    const env = setupVideoTestEnv({
      videoExecutor,
      imageExecutor,
      flowCreditsLimit: 40,
      videoCountLimit: 3,
      imageCountLimit: 5,
    });

    try {
      const vidPlan = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "损坏 MP4 仅补下载验证",
        steps: [
          {
            stepId: "v_dl",
            title: "单条补下载视频",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 10,
          },
        ],
      });

      const sub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: vidPlan.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac3-corrupt-mp4",
      });
      assert.equal(sub.job.status, "reconciling");
      assert.equal(sub.job.flowVideoItems![0]!.status, "redownload_needed");
      assert.equal(sub.job.flowVideoItems![0]!.openable, false);
      const targetDiskPath = path.join(env.ws, ...sub.job.flowVideoItems![0]!.relativePath!.split("/"));
      assert.equal(fs.existsSync(targetDiskPath), false, "Corrupted MP4 MUST NOT be written to final path!");

      // Redownload #1 gets HTML error page -> rejected, still redownload_needed, 0 regenerations!
      const redl1 = await env.worker.handleControl(
        {
          action: "redownload_artifact",
          projectId: env.project.projectId,
          jobId: sub.job.jobId,
          stepId: "v_dl",
        },
        "panel",
      );
      assert.equal(redl1.regenerateCount, 0);
      assert.equal(env.videoDriver.stats.generateCalls, 1);
      assert.equal(redl1.job!.flowVideoItems![0]!.status, "redownload_needed");
      assert.equal(fs.existsSync(targetDiskPath), false);

      // Redownload #2 gets valid MP4 -> atomic .part -> rename succeeds, 0 regenerations!
      const redl2 = await env.worker.handleControl(
        {
          action: "redownload_artifact",
          projectId: env.project.projectId,
          jobId: sub.job.jobId,
          stepId: "v_dl",
        },
        "panel",
      );
      assert.equal(redl2.regenerateCount, 0);
      assert.equal(env.videoDriver.stats.generateCalls, 1, "Redownload MUST NEVER re-invoke video generate!");
      assert.equal(redl2.job!.status, "completed");
      assert.equal(redl2.job!.flowVideoItems![0]!.status, "completed");
      assert.equal(redl2.job!.flowVideoItems![0]!.openable, true);
      assert.equal(redl2.job!.flowVideoItems![0]!.redownloadCount, 1);
      assert.equal(fs.existsSync(targetDiskPath), true);
      const diskCheck = inspectFlowVideoBytes(fs.readFileSync(targetDiskPath), {
        expectedSizeBytes: goodMp4.byteLength,
        expectedSha256: goodMp4Sha,
      });
      assert.equal(diskCheck.ok, true);

      // Independent video disable/degradation -> video blocked, Flow images (T11) & read-only (T03) STILL WORK 100%!
      env.videoDriver.setVideoDisabled(true, "测试单独停用视频功能");
      const disabledVidSub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: vidPlan.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac3-video-disabled",
      });
      assert.equal(disabledVidSub.job.status, "blocked");
      assert.equal(disabledVidSub.job.blockedCode, HUB_ERROR_CODES.ADAPTER_UNAVAILABLE);
      assert.equal(env.videoDriver.stats.generateCalls, 1);

      // Meanwhile Flow image generation (T11) succeeds completely!
      const imgPlan = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "视频停用时图片照常工作",
        steps: [
          {
            stepId: "img_ok",
            title: "单张正常图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "nano3",
            aspectRatio: "3:4",
            outputWidth: 96,
            outputHeight: 128,
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      const imgSub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: imgPlan.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac3-img-unaffected",
      });
      assert.equal(imgSub.job.status, "completed");
      assert.equal(imgSub.job.flowImageItems![0]!.status, "completed");
      const imgDisk = path.join(env.ws, ...imgSub.job.flowImageItems![0]!.relativePath!.split("/"));
      assert.equal(inspectFlowImageBytes(fs.readFileSync(imgDisk)).ok, true);

      // And FlowReadOnlyAdapter with AI_HUB_FLOW_VIDEO_DISABLED=true stays enabled!
      const roAdapter = new FlowReadOnlyAdapter({
        env: { AI_HUB_FLOW_VIDEO_DISABLED: "true" },
        locator: {
          locate: () => ({
            found: true,
            disabled: false,
            executablePath: "fake-gflow",
            source: "option_bin",
            locationLabel: "test-isolated",
          }),
        },
        executor: {
          async run(req) {
            if (req.action === "version") return { exitCode: 0, stdout: "gflow 0.124.0", stderr: "", timedOut: false };
            if (req.action === "auth_status") return { exitCode: 0, stdout: JSON.stringify({ authenticated: true, account_alias: "TestAlias" }), stderr: "", timedOut: false };
            return {
              exitCode: 0,
              stdout: JSON.stringify({ daily_flow_credits: 30, monthly_flow_credits: 100 }),
              stderr: "",
              timedOut: false,
            };
          },
        },
      });
      const roStatus = await roAdapter.getStatus({ projectId: env.project.projectId, refresh: true });
      assert.equal(roStatus.disabled, false);
      assert.notEqual(roStatus.connectionStatus, "unconfigured");
    } finally {
      env.cleanup();
    }
  });

  it("AC4: covers pre-dispatch quote spike (10 -> 18) and remote render failure across all 3 charge states (not_charged, verified charged, unknown frozen)", async () => {
    let mode: "spike" | "fail_not_charged" | "fail_charged" | "fail_unknown_charge" = "spike";

    const executor: FlowVideoCommandExecutor = {
      async run(req) {
        if (req.action === "video_quote") {
          const credits = mode === "spike" ? 18 : 10;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              media_type: "video",
              video_quote_verified: true,
              model: "veo-3-fast",
              duration_seconds: 5,
              resolution: "720p",
              credit_pool: "daily_flow_credits",
              credit_pool_verified: true,
              credits_per_item: credits,
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.action === "video_generate") {
          if (mode === "fail_not_charged") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                state: "failed",
                remote_id: "vid_fail_nc",
                charge_status: "not_charged",
                charged: false,
                error: "Safety filter rejected prompt before billing",
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (mode === "fail_charged") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                state: "failed",
                remote_id: "vid_fail_ch",
                actual_credits: 6,
                error: "Render pipeline error after partial compute",
              }),
              stderr: "",
              timedOut: false,
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              state: "failed",
              remote_id: "vid_fail_unk",
              error: "Upstream renderer crashed without billing receipt",
            }),
            stderr: "",
            timedOut: false,
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected", timedOut: false };
      },
    };

    const env = setupVideoTestEnv({
      videoExecutor: executor,
      flowCreditsLimit: 50,
      videoCountLimit: 5,
    });

    try {
      const plan = await env.policyEngine.previewPlan({
        projectId: env.project.projectId,
        goal: "报价变化与渲染失败测试",
        steps: [
          {
            stepId: "v_ac4",
            title: "5s 720p 视频",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 10,
          },
        ],
      });
      assert.equal(plan.canDispatch, true);

      // 1. Pre-dispatch quote spike (10 -> 18) -> BUDGET_BLOCKED, 0 generate calls!
      mode = "spike";
      const spikeSub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: plan.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac4-spike",
      });
      assert.equal(spikeSub.job.status, "blocked");
      assert.equal(spikeSub.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(env.videoDriver.stats.generateCalls, 0);

      // 2. Render failure with explicit not_charged -> step failed, 0 credits used, 0 reserved!
      mode = "fail_not_charged";
      const ncSub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: plan.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac4-fail-not-charged",
      });
      assert.equal(ncSub.job.status, "failed");
      assert.equal(ncSub.job.flowVideoItems![0]!.chargeBasis, "not_charged");
      const bAfterNc = env.policyEngine
        .getOverview(env.project.projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      assert.equal(bAfterNc.accountUsedMinor, 0);
      assert.equal(bAfterNc.accountReservedMinor, 0);

      // 3. Render failure with verified actual_credits=6 -> settles 6 once, returns excess 4!
      mode = "fail_charged";
      const chSub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: plan.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac4-fail-charged",
      });
      assert.equal(chSub.job.status, "failed");
      assert.equal(chSub.job.flowVideoItems![0]!.actualCredits, 6);
      const bAfterCh = env.policyEngine
        .getOverview(env.project.projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      assert.equal(bAfterCh.accountUsedMinor, 6);
      assert.equal(bAfterCh.accountReservedMinor, 0);

      // 4. Render failure with unknown charge/refund status -> NEVER assume refund -> reconciling + reserve frozen!
      mode = "fail_unknown_charge";
      const unkSub = await env.worker.submitPlan({
        projectId: env.project.projectId,
        planId: plan.planId,
        policyVersion: env.policyVersion,
        requestKey: "ac4-fail-unknown-charge",
      });
      assert.equal(unkSub.job.status, "reconciling");
      const bAfterUnk = env.policyEngine
        .getOverview(env.project.projectId)
        .budgets.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      assert.equal(bAfterUnk.accountUsedMinor, 6);
      assert.equal(bAfterUnk.accountReservedMinor, 10, "Unknown render failure charge MUST stay frozen!");

      // Zero sensitive leakage across all serialized outputs
      assert.deepEqual(detectSensitivePatterns(JSON.stringify(unkSub)), []);
    } finally {
      env.cleanup();
    }
  });
});
