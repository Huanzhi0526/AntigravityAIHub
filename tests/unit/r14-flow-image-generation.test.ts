import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FlowImageQuotaManager,
  FlowImageStepDriver,
  assertFlowArgsMatchRealContract,
  buildRealFlowImageArgv,
  computeRolling24hResetAt,
  encodeValidPng,
  getFlowImageModelQuotaRule,
  isFlowImageModelZeroCreditVerified,
  verifySavedFlowImage,
  type FlowImageCommandRequest,
} from "../../src/adapters/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { HUB_ERROR_CODES } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function encodeMinimalJpeg(width: number, height: number): Uint8Array {
  // Valid SOI + APP0 + SOF0 (width x height) + SOS + scan data + EOI
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
  ]);
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x12, 0x34, 0x56, 0x78,
    0xff, 0xd9,
  ]);
  return new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xd8]), sof0, sos]));
}

function encodeMinimalWebpVp8x(width: number, height: number): Uint8Array {
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  const vp8xPayload = Buffer.alloc(10);
  vp8xPayload[4] = wMinus1 & 0xff;
  vp8xPayload[5] = (wMinus1 >> 8) & 0xff;
  vp8xPayload[6] = (wMinus1 >> 16) & 0xff;
  vp8xPayload[7] = hMinus1 & 0xff;
  vp8xPayload[8] = (hMinus1 >> 8) & 0xff;
  vp8xPayload[9] = (hMinus1 >> 16) & 0xff;
  const totalSize = 4 + 8 + vp8xPayload.length;
  const header = Buffer.alloc(12 + 8);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(totalSize, 4);
  header.write("WEBP", 8, "ascii");
  header.write("VP8X", 12, "ascii");
  header.writeUInt32LE(vp8xPayload.length, 16);
  return new Uint8Array(Buffer.concat([header, vp8xPayload]));
}

function setupTestDbAndPolicy(nowRef: { current: Date }) {
  const db = new HubDatabase(":memory:");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-r14-unit-"));
  const wsDir = path.join(tempRoot, "ws");
  const allowedDir = path.join(tempRoot, "refs");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(allowedDir, { recursive: true });
  const project = db.upsertWorkspaceProject({ workspacePath: wsDir, projectAlias: "R14 测试项目" });
  const policyEngine = new PolicyEngine({ db, clock: () => nowRef.current });
  return { db, project, policyEngine, tempRoot, allowedDir };
}

function seedJobRow(db: HubDatabase, projectId: string, jobId: string, nowIso: string): void {
  const conn = db.getConnection();
  const planId = `plan_${jobId}`;
  conn
    .prepare(
      `INSERT OR IGNORE INTO task_plans (
        plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, created_at
      ) VALUES (?, ?, 2, 'r14 test', 'AIHub/outputs', 1, '{}', ?)`,
    )
    .run(planId, projectId, nowIso);
  conn
    .prepare(
      `INSERT OR IGNORE INTO jobs (
        job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
        submitted_policy_version, effective_policy_version, goal, output_dir, status, total_steps,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'test-acct', 2, 2, 'r14 test', 'AIHub/outputs', 'running', 3, ?, ?)`,
    )
    .run(jobId, projectId, planId, `rk_${jobId}`, `fp_${jobId}`, nowIso, nowIso);
}

const IMAGE_COUNT_COST = [
  { platform: "flow" as const, unitKey: "image_count", unitLabel: "张", scale: 1, minorUnits: 1, displayValue: "1 张" },
];

describe("R14 (#62) Flow 真实 0.124.0 图片生成、零积分限次与断线保护", () => {
  it("buildRealFlowImageArgv 构造符合 R03 实测 0.124.0 契约的 t2i 与 i2i 命令且零虚构参数", () => {
    const outDir = path.join(os.tmpdir(), "aihub-r14-out");
    const refPath = path.join(os.tmpdir(), "aihub-r14-ref.png");

    const t2iArgv = buildRealFlowImageArgv({
      mode: "t2i",
      prompt: "极简蓝色科技海报",
      modelId: "Nano Banana",
      aspectRatio: "16:9",
      outDir,
      resolution: "1k",
    });
    assert.equal(t2iArgv[0], "image");
    assert.equal(t2iArgv[1], "t2i");
    assert.equal(t2iArgv[2], "极简蓝色科技海报"); // positional prompt!
    assert.ok(t2iArgv.includes("--provider"));
    assert.equal(t2iArgv[t2iArgv.indexOf("--provider") + 1], "flow");
    assert.equal(t2iArgv[t2iArgv.indexOf("--model") + 1], "nano2");
    assert.equal(t2iArgv[t2iArgv.indexOf("--count") + 1], "1");
    assert.equal(t2iArgv[t2iArgv.indexOf("--out") + 1], outDir);
    assert.ok(t2iArgv.includes("--json"));
    for (const forbidden of [
      "--prompt",
      "--max-credits",
      "--pool",
      "--item-index",
      "--idempotency-key",
      "-o",
      "--output",
      "quote",
    ]) {
      assert.equal(t2iArgv.includes(forbidden), false, `不应包含虚构参数 ${forbidden}`);
    }
    assert.doesNotThrow(() => assertFlowArgsMatchRealContract(t2iArgv));

    const i2iArgv = buildRealFlowImageArgv({
      mode: "i2i",
      prompt: "保留构图切换为夜景",
      modelId: "nano-banana-pro",
      aspectRatio: "3:4",
      outDir,
      referencePaths: [refPath],
    });
    assert.equal(i2iArgv[0], "image");
    assert.equal(i2iArgv[1], "i2i");
    assert.equal(i2iArgv[2], "保留构图切换为夜景");
    assert.equal(i2iArgv[i2iArgv.indexOf("--ref") + 1], refPath);
    assert.equal(i2iArgv[i2iArgv.indexOf("--model") + 1], "nano3");
    assert.doesNotThrow(() => assertFlowArgsMatchRealContract(i2iArgv));

    // imagen-4 未在 0.124.0 帮助枚举内，严禁私自替换成 nano2/nano3 或 Gemini API
    assert.throws(
      () =>
        buildRealFlowImageArgv({
          mode: "t2i",
          prompt: "测试未列出模型",
          modelId: "imagen-4",
          aspectRatio: "1:1",
          outDir,
        }),
      /不在真实 gflow-cli/,
    );
    assert.equal(isFlowImageModelZeroCreditVerified("imagen-4"), false);
    assert.equal(isFlowImageModelZeroCreditVerified("nano-banana"), true);
    assert.equal(isFlowImageModelZeroCreditVerified("nano-banana-pro"), true);
  });

  it("零积分已核实图片路径在 PolicyEngine 中无需视频报价或积分池，但仍严守张数上限与禁止 ai_credits / 视频复用", async () => {
    const nowRef = { current: new Date("2026-12-30T10:00:00.000Z") };
    const { db, project, policyEngine, tempRoot } = setupTestDbAndPolicy(nowRef);
    try {
      // 仅配置 imageCount=3，故意不配置 flowCredits 也不授权 allowedCreditPools！
      const propose = policyEngine.handlePolicyRequest(
        {
          projectId: project.projectId,
          action: "propose",
          reason: "R14 零积分配置",
          changes: {
            accountAlias: "test-acct",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image", "flow:generate_video"],
            flow: {
              imageCount: { accountCycleLimit: 3, projectLimit: 3, taskLimit: 3 },
            },
          },
        },
        "agent",
      );
      assert.equal(propose.applied, false);
      assert.ok(propose.proposal);
      policyEngine.confirmPolicyProposal({
        projectId: project.projectId,
        proposalId: propose.proposal!.proposalId,
        basePolicyVersion: propose.proposal!.basePolicyVersion,
        challengeToken: propose.proposal!.challengeToken,
        decision: "approve",
      });

      const okPlan = await policyEngine.previewPlan({
        projectId: project.projectId,
        goal: "零积分海报测试",
        steps: [
          {
            stepId: "img1",
            title: "零积分文生图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "nano-banana",
            aspectRatio: "16:9",
            count: 2,
            zeroCreditVerified: true,
          },
        ],
      });
      assert.equal(okPlan.canDispatch, true, `预期放行，实际阻塞: ${JSON.stringify(okPlan.blockers)}`);
      const creditEntry = okPlan.steps[0]!.estimatedCosts.find((c) => c.unitKey === "flow_credits");
      assert.equal(creditEntry?.minorUnits, 0);
      assert.match(creditEntry?.displayValue ?? "", /0 积分/);

      // 超出 image_count 上限仍必须拦截
      const overCountPlan = await policyEngine.previewPlan({
        projectId: project.projectId,
        goal: "超出张数测试",
        steps: [
          {
            stepId: "img_over",
            title: "4张超限",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "nano-banana",
            count: 4,
            zeroCreditVerified: true,
          },
        ],
      });
      assert.equal(overCountPlan.canDispatch, false);
      assert.ok(overCountPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.BUDGET_BLOCKED));

      // 显式要求 ai_credits 仍必须硬拦截
      const aiCreditsPlan = await policyEngine.previewPlan({
        projectId: project.projectId,
        goal: "禁止 ai_credits",
        steps: [
          {
            stepId: "img_ai",
            title: "非法 ai_credits",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "nano-banana",
            count: 1,
            creditPool: "ai_credits",
            zeroCreditVerified: true,
          },
        ],
      });
      assert.equal(aiCreditsPlan.canDispatch, false);
      assert.ok(aiCreditsPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.BUDGET_BLOCKED));

      // 视频绝不允许借用 zeroCreditVerified 跳过独立视频核价
      const videoPlan = await policyEngine.previewPlan({
        projectId: project.projectId,
        goal: "视频不得复用零积分",
        steps: [
          {
            stepId: "vid1",
            title: "视频仍需独立报价",
            platform: "flow",
            action: "flow:generate_video",
            modelId: "veo-3-fast",
            durationSeconds: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            count: 1,
            zeroCreditVerified: true,
          },
        ],
      });
      assert.equal(videoPlan.canDispatch, false);
      assert.ok(videoPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.COST_UNKNOWN));
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      db.close();
    }
  });

  it("共享池首次使用后满 24 小时滚动重置（跨本地午夜不归零），且绝不虚构跨设备服务端余量", () => {
    const firstUse = "2026-12-30T23:30:00.000Z";
    const afterMidnight = "2026-12-31T00:05:00.000Z";
    const after24h = "2026-12-31T23:30:01.000Z";
    const nowRef = { current: new Date(firstUse) };
    const { db, tempRoot } = setupTestDbAndPolicy(nowRef);
    try {
      const quota = new FlowImageQuotaManager({
        db,
        now: () => nowRef.current,
        capOverrides: { "nano-banana": 50 },
      });

      assert.equal(computeRolling24hResetAt(firstUse), "2026-12-31T23:30:00.000Z");

      // nano-banana 与 nano2-lite 共享池
      const s1 = quota.recordImageUsage({ modelId: "nano-banana", count: 2, usedAt: firstUse });
      assert.equal(s1.poolMembership, "shared");
      assert.equal(s1.local24hRecordedCount, 2);
      assert.equal(s1.serverRemainingStatus, "unknown_unreported");
      assert.equal(s1.serverConfirmedRemaining, null); // 绝不伪造 50 - 2 = 48!

      // 跨午夜（仅过去 35 分钟），必须继续累计且不重置
      nowRef.current = new Date(afterMidnight);
      const liteSnapBefore = quota.getModelSnapshot("nano2-lite", nowRef.current);
      assert.equal(liteSnapBefore.local24hRecordedCount, 2);
      assert.equal(liteSnapBefore.windowResetsAt, "2026-12-31T23:30:00.000Z");

      const liteAfterUse = quota.recordImageUsage({
        modelId: "nano2-lite",
        count: 1,
        usedAt: afterMidnight,
      });
      assert.equal(liteAfterUse.local24hRecordedCount, 3);
      assert.equal(liteAfterUse.windowResetsAt, "2026-12-31T23:30:00.000Z");

      // 独立池不受标准共享池影响
      const proSnap = quota.getModelSnapshot("nano-banana-pro", nowRef.current);
      assert.equal(proSnap.poolMembership, "standalone");
      assert.equal(proSnap.local24hRecordedCount, 0);

      // 耗尽指引：保留队列、不私自换模型、不切 Gemini API、仅推荐独立且已授权模型
      quota.markModelExhausted({ modelId: "nano-banana", at: afterMidnight });
      const guidance = quota.buildExhaustionGuidance({
        exhaustedModelId: "nano-banana",
        authorizedModels: ["nano-banana", "nano2-lite", "nano-banana-pro"],
        nowDate: nowRef.current,
      });
      assert.equal(guidance.exhaustedAction, "retain_queue_offer_independent_models");
      assert.equal(guidance.autoSwitchModel, false);
      assert.equal(guidance.autoFallbackGeminiApi, false);
      assert.equal(guidance.extraPurchasePathAvailable, false);
      const altIds = guidance.independentAlternativeModels.map((m) => m.modelId);
      assert.deepEqual(altIds, ["nano-banana-pro"]); // 排除同共享池的 nano2-lite 与未授权的 nano2.1

      // 满 24 小时后滚动重置
      nowRef.current = new Date(after24h);
      const resetSnap = quota.getModelSnapshot("nano-banana", nowRef.current);
      assert.equal(resetSnap.local24hRecordedCount, 0);
      assert.equal(resetSnap.exhausted, false);
      assert.equal(resetSnap.windowActive, false);
      assert.equal(getFlowImageModelQuotaRule("nano2")?.sharedPoolId, "nano_banana_standard_pool");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      db.close();
    }
  });

  it("verifySavedFlowImage 核验 PNG、JPEG 与 WebP 魔数、尺寸与 SHA-256", () => {
    const png = verifySavedFlowImage(encodeValidPng(64, 64, 7), { expectedAspectRatio: "1:1" });
    assert.equal(png.ok, true);
    assert.equal(png.format, "png");
    assert.equal(png.width, 64);
    assert.equal(png.height, 64);
    assert.equal(png.sha256.length, 64);

    const jpg = verifySavedFlowImage(encodeMinimalJpeg(128, 96), { expectedAspectRatio: "4:3" });
    assert.equal(jpg.ok, true);
    assert.equal(jpg.format, "jpeg");
    assert.equal(jpg.width, 128);
    assert.equal(jpg.height, 96);
    assert.equal(jpg.sha256.length, 64);

    const webp = verifySavedFlowImage(encodeMinimalWebpVp8x(160, 90), {
      expectedAspectRatio: "16:9",
    });
    assert.equal(webp.ok, true);
    assert.equal(webp.format, "webp");
    assert.equal(webp.width, 160);
    assert.equal(webp.height, 90);
    assert.equal(webp.sha256.length, 64);
  });

  it("FlowImageStepDriver (gflow_0_124_0) 零 quote 调用、支持 t2i/i2i、中途失联保留已存图片且拒绝盲目重投", async () => {
    const nowRef = { current: new Date("2026-12-30T10:00:00.000Z") };
    const { db, project, policyEngine, tempRoot, allowedDir } = setupTestDbAndPolicy(nowRef);
    try {
      const refFile = path.join(allowedDir, "style-ref.png");
      fs.writeFileSync(refFile, encodeValidPng(64, 64, 1));

      const propose = policyEngine.handlePolicyRequest(
        {
          projectId: project.projectId,
          action: "propose",
          reason: "R14 图片驱动测试配置",
          changes: {
            accountAlias: "test-acct",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            addAllowedInputDirs: [{ path: allowedDir, label: "授权参考图" }],
            flow: {
              imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10 },
            },
          },
        },
        "agent",
      );
      policyEngine.confirmPolicyProposal({
        projectId: project.projectId,
        proposalId: propose.proposal!.proposalId,
        basePolicyVersion: propose.proposal!.basePolicyVersion,
        challengeToken: propose.proposal!.challengeToken,
        decision: "approve",
      });

      const recordedArgvs: string[][] = [];
      let callCount = 0;
      const driver = new FlowImageStepDriver({
        db,
        policyEngine,
        contractMode: "gflow_0_124_0",
        now: () => nowRef.current,
        executor: {
          async run(req: FlowImageCommandRequest) {
            assertFlowArgsMatchRealContract(req.argv);
            recordedArgvs.push([...req.argv]);
            callCount += 1;
            const outIdx = req.argv.indexOf("--out");
            const outDir = outIdx >= 0 ? req.argv[outIdx + 1]! : "";
            if (callCount === 1) {
              fs.writeFileSync(path.join(outDir, "img1.png"), encodeValidPng(64, 64, 101));
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  remote_id: "rm_r14_1",
                  provider: "flow",
                }),
                stderr: "",
                timedOut: false,
              };
            }
            if (callCount === 2) {
              // 模拟中途失联
              return {
                exitCode: 1,
                stdout: JSON.stringify({
                  status: "disconnected",
                  remote_id: "rm_r14_2",
                }),
                stderr: "connection lost after submit",
                timedOut: false,
              };
            }
            return { exitCode: 1, stdout: "", stderr: "unexpected call", timedOut: false };
          },
        },
      });

      seedJobRow(db, project.projectId, "job_r14_batch", nowRef.current.toISOString());
      // 1) t2i quote — MUST NOT call image quote CLI!
      const q1 = await driver.quoteStep({
        jobId: "job_r14_batch",
        projectId: project.projectId,
        stepId: "s1",
        stepOrder: 1,
        policyVersion: 1,
        accountAlias: "test-acct",
        step: {
          stepId: "s1",
          title: "海报 1",
          platform: "flow",
          action: "flow:generate_image",
          modelId: "nano-banana",
          aspectRatio: "1:1",
          prompt: "蓝海日出",
          flowImageIndex: 1,
          flowImageTotal: 3,
        },
      });
      assert.equal(q1.known, true);
      assert.equal(q1.flowCreditsPerItem, 0);
      assert.equal(q1.zeroCreditVerified, true);
      assert.equal(recordedArgvs.length, 0, "gflow_0_124_0 不得调用不存在的 image quote 命令");

      // 2) Execute item 1 (t2i) -> saved
      const r1 = await driver.executeStep({
        jobId: "job_r14_batch",
        projectId: project.projectId,
        stepId: "s1",
        attemptId: "att_1",
        attemptNo: 1,
        accountAlias: "test-acct",
        outputDir: "AIHub/outputs",
        idempotencyToken: "idem_r14_1",
        expectedRemoteRef: "rm_r14_1",
        reservedCosts: IMAGE_COUNT_COST,
        step: {
          stepId: "s1",
          title: "海报 1",
          platform: "flow",
          action: "flow:generate_image",
          modelId: "nano-banana",
          aspectRatio: "1:1",
          prompt: "蓝海日出",
          flowImageIndex: 1,
          flowImageTotal: 3,
        },
      });
      assert.equal(r1.outcome, "succeeded");
      assert.equal(driver.submissionGuard.getStepLifecycle("job_r14_batch", "s1")?.submissionPhase, "saved");
      assert.equal(recordedArgvs[0]?.[1], "t2i");
      assert.equal(recordedArgvs[0]?.[2], "蓝海日出");

      // 3) Execute item 2 (i2i) -> disconnects mid-batch -> outcome_unknown
      const r2 = await driver.executeStep({
        jobId: "job_r14_batch",
        projectId: project.projectId,
        stepId: "s2",
        attemptId: "att_2",
        attemptNo: 1,
        accountAlias: "test-acct",
        outputDir: "AIHub/outputs",
        idempotencyToken: "idem_r14_2",
        expectedRemoteRef: "rm_r14_2",
        reservedCosts: IMAGE_COUNT_COST,
        step: {
          stepId: "s2",
          title: "海报 2",
          platform: "flow",
          action: "flow:generate_image",
          modelId: "nano-banana",
          aspectRatio: "1:1",
          prompt: "夜景改编",
          inputs: [refFile],
          flowImageIndex: 2,
          flowImageTotal: 3,
        },
      });
      assert.equal(r2.outcome, "unknown_submission");
      assert.equal(recordedArgvs[1]?.[1], "i2i");
      assert.equal(
        driver.submissionGuard.getStepLifecycle("job_r14_batch", "s2")?.submissionPhase,
        "outcome_unknown",
      );

      // Pause remaining item #3 without rerunning item #1 or item #2!
      driver.quotaManager.pauseRemainingBatchItems({
        batchId: "job_r14_batch",
        pauseStatus: "paused_disconnected",
        remainingSteps: [
          {
            stepId: "s3",
            itemIndex: 3,
            totalItems: 3,
            modelId: "nano-banana",
            aspectRatio: "1:1",
            mode: "t2i",
            promptSummary: "海报 3",
          },
        ],
      });

      // Blind resubmit of item #2 MUST be blocked by R06 SubmissionGuard!
      const resubmitAttempt = await driver.executeStep({
        jobId: "job_r14_batch",
        projectId: project.projectId,
        stepId: "s2",
        attemptId: "att_2_retry",
        attemptNo: 2,
        accountAlias: "test-acct",
        outputDir: "AIHub/outputs",
        idempotencyToken: "idem_r14_2",
        expectedRemoteRef: "rm_r14_2",
        reservedCosts: IMAGE_COUNT_COST,
        step: {
          stepId: "s2",
          title: "海报 2",
          platform: "flow",
          action: "flow:generate_image",
          modelId: "nano-banana",
          aspectRatio: "1:1",
          prompt: "夜景改编",
          inputs: [refFile],
          flowImageIndex: 2,
          flowImageTotal: 3,
        },
      });
      assert.equal(resubmitAttempt.outcome, "unknown_submission");
      assert.equal(recordedArgvs.length, 2, "R06 防重投拦截后绝不能再次调用 CLI");

      const batchItems = driver.quotaManager.listBatchItems("job_r14_batch");
      assert.equal(batchItems.find((i) => i.stepId === "s1")?.status, "saved");
      assert.equal(batchItems.find((i) => i.stepId === "s2")?.status, "pending_reconcile");
      assert.equal(batchItems.find((i) => i.stepId === "s3")?.status, "paused_disconnected");

      // Quota summary honestly shows local count=1, unknown server remaining, retained=2
      const summary = driver.getQuotaSummary();
      const nb = summary.models.find((m) => m.modelId === "nano-banana")!;
      assert.equal(nb.local24hRecordedCount, 1);
      assert.equal(nb.serverRemainingStatus, "unknown_unreported");
      assert.equal(nb.serverConfirmedRemaining, null);
      assert.equal(summary.retainedQueueCount, 2);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      db.close();
    }
  });
});
