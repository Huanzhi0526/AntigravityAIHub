import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  CompositePlatformStepDriver,
  FlowImageLedger,
  FlowImageStepDriver,
  encodeValidPng,
  flowAdapter,
  inspectFlowImageBytes,
  type FlowImageCommandExecutor,
  type FlowImageCommandRequest,
} from "../../src/adapters/index.js";
import { PolicyEngine, type PolicyChangesInput } from "../../src/policy/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  isHubError,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { SimulatedStepDriver, WorkerEngine } from "../../src/worker/index.js";

const {
  FLOW_OFFICIAL_URL,
  GFLOW_EXIT_CODE_CREDIT_CAP,
  assertFlowImageCommandArgv,
  assertNoBatchRerunAllowed,
  buildFlowImageGenerateArgv,
  buildFlowImageQuoteArgv,
  buildFlowMediaDownloadArgv,
  buildFlowMediaStatusArgv,
} = flowAdapter;

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function approvePolicy(
  policyEngine: PolicyEngine,
  projectId: string,
  changes: PolicyChangesInput,
  reason: string,
): number {
  const res = policyEngine.handlePolicyRequest(
    { action: "propose", projectId, reason, changes },
    "agent",
  );
  if (res.applied || !res.proposal) {
    return res.policyVersion;
  }
  const confirmed = policyEngine.confirmPolicyProposal({
    projectId,
    proposalId: res.proposal.proposalId,
    basePolicyVersion: res.proposal.basePolicyVersion,
    challengeToken: res.proposal.challengeToken,
    decision: "approve",
  });
  return confirmed.policyVersion;
}

function buildMinimalValidJpeg(width: number, height: number): Buffer {
  // Minimal structurally valid JPEG: SOI + SOF0 (width, height) + SOS + 2 bytes entropy + EOI
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0; // SOF0
  sof0.writeUInt16BE(11, 2); // segment length
  sof0[4] = 8; // precision
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 1; // components
  sof0[10] = 1;
  sof0[11] = 0x11;
  sof0[12] = 0;

  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0x00]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof0, sos, Buffer.from([0xff, 0xd9])]);
}

function buildMinimalValidWebpVp8x(width: number, height: number): Buffer {
  // RIFF + size + WEBP + VP8X (10-byte payload)
  const vp8xPayload = Buffer.alloc(10);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  vp8xPayload[4] = wMinus1 & 0xff;
  vp8xPayload[5] = (wMinus1 >> 8) & 0xff;
  vp8xPayload[6] = (wMinus1 >> 16) & 0xff;
  vp8xPayload[7] = hMinus1 & 0xff;
  vp8xPayload[8] = (hMinus1 >> 8) & 0xff;
  vp8xPayload[9] = (hMinus1 >> 16) & 0xff;

  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write("VP8X", 0, "ascii");
  chunkHeader.writeUInt32LE(10, 4);

  const riffHeader = Buffer.alloc(12);
  riffHeader.write("RIFF", 0, "ascii");
  riffHeader.writeUInt32LE(4 + 8 + 10, 4);
  riffHeader.write("WEBP", 8, "ascii");

  return Buffer.concat([riffHeader, chunkHeader, vp8xPayload]);
}

function getArgValue(argv: readonly string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1]! : null;
}

describe("T11 Flow image inspector (real binary PNG/JPEG/WebP, dimensions, SHA-256, duplicate check)", () => {
  it("validates genuine PNG, JPEG, and WebP binaries while rejecting truncated, bit-flipped, HTML error pages, wrong dimensions, and exact SHA-256 duplicates", () => {
    const png1 = encodeValidPng(96, 128, 1);
    const res1 = inspectFlowImageBytes(png1, {
      expectedWidth: 96,
      expectedHeight: 128,
      expectedAspectRatio: "3:4",
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.format, "png");
    assert.equal(res1.decodable, true);
    assert.equal(res1.dimensionsOk, true);
    assert.equal(res1.digestOk, true);
    assert.equal(res1.duplicateDetected, false);
    assert.equal(res1.width, 96);
    assert.equal(res1.height, 128);
    assert.equal(res1.sha256, crypto.createHash("sha256").update(png1).digest("hex"));

    // Valid JPEG & WebP
    const jpeg = buildMinimalValidJpeg(160, 120);
    const jpegRes = inspectFlowImageBytes(jpeg, { expectedAspectRatio: "4:3" });
    assert.equal(jpegRes.ok, true);
    assert.equal(jpegRes.format, "jpeg");
    assert.equal(jpegRes.width, 160);
    assert.equal(jpegRes.height, 120);

    const webp = buildMinimalValidWebpVp8x(160, 90);
    const webpRes = inspectFlowImageBytes(webp, { expectedAspectRatio: "16:9" });
    assert.equal(webpRes.ok, true);
    assert.equal(webpRes.format, "webp");
    assert.equal(webpRes.width, 160);
    assert.equal(webpRes.height, 90);

    // Truncated PNG (missing IEND) -> REJECTED
    const truncatedPng = png1.subarray(0, png1.length - 16);
    const truncRes = inspectFlowImageBytes(truncatedPng);
    assert.equal(truncRes.ok, false);
    assert.equal(truncRes.decodable, false);

    // 1-byte bit flip in PNG payload -> CRC-32 failure -> REJECTED
    const flippedPng = Buffer.from(png1);
    const flipIdx = Math.floor(flippedPng.length / 2);
    flippedPng[flipIdx] = (flippedPng[flipIdx]! ^ 0x55) & 0xff;
    const flipRes = inspectFlowImageBytes(flippedPng);
    assert.equal(flipRes.ok, false);
    assert.equal(flipRes.decodable, false);

    // Truncated JPEG (missing EOI) -> REJECTED
    const truncJpeg = inspectFlowImageBytes(jpeg.subarray(0, jpeg.length - 2));
    assert.equal(truncJpeg.ok, false);
    assert.equal(truncJpeg.decodable, false);

    // Disguised HTML error page -> REJECTED
    const htmlErr = Buffer.from("<!DOCTYPE html><html><body>502 Bad Gateway</body></html>", "utf-8");
    const htmlRes = inspectFlowImageBytes(htmlErr);
    assert.equal(htmlRes.ok, false);
    assert.equal(htmlRes.decodable, false);
    assert.ok(htmlRes.summary.includes("错误页"));

    // Wrong dimensions / aspect ratio -> REJECTED
    const wrongDimRes = inspectFlowImageBytes(png1, {
      expectedWidth: 128,
      expectedHeight: 128,
      expectedAspectRatio: "1:1",
    });
    assert.equal(wrongDimRes.ok, false);
    assert.equal(wrongDimRes.decodable, true);
    assert.equal(wrongDimRes.dimensionsOk, false);

    // Exact duplicate SHA-256 against archived image #1 -> REJECTED with duplicate alert!
    const existing = new Map([[res1.sha256, { stepId: "img_1", itemIndex: 1, relativePath: "a.png" }]]);
    const dupRes = inspectFlowImageBytes(Buffer.from(png1), {
      expectedWidth: 96,
      expectedHeight: 128,
      existingHashes: existing,
    });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.decodable, true);
    assert.equal(dupRes.duplicateDetected, true);
    assert.equal(dupRes.duplicateOfStepId, "img_1");
    assert.equal(dupRes.duplicateOfItemIndex, 1);
    assert.ok(dupRes.summary.includes("完全重复"));

    // Distinct seed produces distinct SHA-256 -> PASSES!
    const png2 = encodeValidPng(96, 128, 2);
    const res2 = inspectFlowImageBytes(png2, {
      expectedWidth: 96,
      expectedHeight: 128,
      existingHashes: existing,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.duplicateDetected, false);
    assert.notEqual(res2.sha256, res1.sha256);
  });

  it("enforces Flow single-item CLI allowlist, Flow provider lock, Hub credit cap, and forbids whole-batch reruns", () => {
    // Valid commands pass
    assert.doesNotThrow(() =>
      assertFlowImageCommandArgv(
        buildFlowImageQuoteArgv({ modelId: "nano3", aspectRatio: "3:4", creditPool: "daily_flow_credits" }),
      ),
    );
    assert.doesNotThrow(() =>
      assertFlowImageCommandArgv(
        buildFlowImageGenerateArgv({
          modelId: "nano3",
          aspectRatio: "3:4",
          creditCap: 2,
          idempotencyToken: "idem_1",
          outputPath: "D:\\temp\\out.part",
          referencePaths: ["D:\\temp\\ref.png"],
        }),
      ),
    );
    assert.doesNotThrow(() =>
      assertFlowImageCommandArgv(
        buildFlowMediaStatusArgv({ remoteId: "rm_1", idempotencyToken: "idem_1" }),
      ),
    );
    assert.doesNotThrow(() =>
      assertFlowImageCommandArgv(
        buildFlowMediaDownloadArgv({ remoteArtifactRef: "rm_1#img", outputPath: "D:\\temp\\dl.part" }),
      ),
    );

    // Forbidden: paid Gemini provider
    assert.throws(
      () =>
        assertFlowImageCommandArgv([
          "image",
          "t2i",
          "--provider",
          "gemini",
          "--count",
          "1",
          "--max-credits",
          "2",
          "--json",
        ]),
      (err) => isHubError(err) && err.code === HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
    );

    // Forbidden: batch / whole-batch rerun (`cli_run` / `run` / `--resume-batch`)
    for (const badArgv of [
      ["run", "--provider", "flow", "--resume-batch", "--json"],
      ["image", "t2i", "--provider", "flow", "--batch", "--count", "1", "--max-credits", "2"],
      ["image", "t2i", "--provider", "flow", "--count", "4", "--max-credits", "8", "--json"],
    ]) {
      assert.throws(
        () => assertFlowImageCommandArgv(badArgv),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );
    }

    // Forbidden: bypassing Hub creditCap (`--no-max-credits`) or omitting `--max-credits`
    assert.throws(
      () =>
        assertFlowImageCommandArgv([
          "image",
          "t2i",
          "--provider",
          "flow",
          "--count",
          "1",
          "--no-max-credits",
          "--json",
        ]),
      (err) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
    );
    assert.throws(
      () => assertNoBatchRerunAllowed("cli_run.py --resume"),
      (err) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
    );
  });
});

describe("T11 FlowImageStepDriver & WorkerEngine end-to-end AC1–AC4 unit verification", () => {
  it("AC1: enforces authorized reference images, Flow-only channel, per-image expansion with Hub-computed creditCap, and 0-credit image_count charging", async () => {
    const tmpRoot = createTempDir("ai-hub-t11-ac1-");
    const ws = path.join(tmpRoot, "ws-ac1");
    const allowedDir = path.join(ws, "refs");
    const outsideDir = path.join(tmpRoot, "outside");
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const validRef = path.join(allowedDir, "hero.png");
    fs.writeFileSync(validRef, encodeValidPng(64, 64, 99));
    const outsideRef = path.join(outsideDir, "secret.png");
    fs.writeFileSync(outsideRef, encodeValidPng(64, 64, 88));

    const db = new HubDatabase(path.join(tmpRoot, "hub-data"));
    const policyEngine = new PolicyEngine({ db });
    const ledger = new FlowImageLedger(db);
    let seedCounter = 1;

    const executor: FlowImageCommandExecutor = {
      async run(req: FlowImageCommandRequest) {
        if (req.action === "image_quote") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              credit_pool: "daily_flow_credits",
              credit_pool_verified: true,
              credits_per_item: 0, // 0-credit image model!
              available_credits: 50,
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.action === "image_generate") {
          const outPath = getArgValue(req.argv, "--output")!;
          const png = encodeValidPng(96, 128, seedCounter);
          seedCounter += 1;
          fs.writeFileSync(outPath, png);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              remote_id: `flow_zero_img_${seedCounter - 1}`,
              remote_artifact_ref: `flow_zero_img_${seedCounter - 1}#png`,
              credit_pool: "daily_flow_credits",
              actual_credits: 0,
              settlement_source: "platform_verified",
              expected_sha256: crypto.createHash("sha256").update(png).digest("hex"),
            }),
            stderr: "",
            timedOut: false,
          };
        }
        throw new Error(`Unexpected action: ${req.action}`);
      },
    };

    const flowDriver = new FlowImageStepDriver({ db, policyEngine, ledger, executor, contractMode: "legacy_0_2" });
    const composite = new CompositePlatformStepDriver({
      flowImageDriver: flowDriver,
      fallbackDriver: new SimulatedStepDriver(),
    });
    const worker = new WorkerEngine({ db, policyEngine, driver: composite });

    try {
      const proj = db.upsertWorkspaceProject({ workspacePath: ws, projectAlias: "Flow零积分计次项目" });
      // Allow Flow with flowCredits=0 (or 10) and STRICT imageCount=2 to prove 0-credit images STILL count against image_count!
      const v1 = approvePolicy(
        policyEngine,
        proj.projectId,
        {
          accountAlias: "Flow测试主号",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          addAllowedInputDirs: [{ path: allowedDir, label: "授权参考图目录" }],
          flow: {
            flowCredits: { accountCycleLimit: 0, projectLimit: 0, taskLimit: 0, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 2, projectLimit: 2, taskLimit: 2, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
        "设定 0 积分图片张数上限为 2",
      );

      // 1. Unauthorized reference image outside allowed dir -> blocked in preflight
      const badRefPlan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "越界参考图必须被拦截",
        steps: [
          {
            stepId: "bad_ref",
            title: "越界参考图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "nano3",
            aspectRatio: "3:4",
            count: 1,
            inputs: [outsideRef],
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 0,
          },
        ],
      });
      assert.equal(badRefPlan.canDispatch, false);
      assert.ok(badRefPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.PATH_FORBIDDEN));

      // 2. Non-Flow provider / paid Gemini model -> hard blocked with BILLING_RISK_BLOCKED
      const paidProviderPlan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "拒绝切换到 Gemini API",
        steps: [
          {
            stepId: "bad_provider",
            title: "试图切换 Gemini API",
            platform: "flow",
            action: "flow:generate_image",
            provider: "gemini-api",
            modelId: "gemini-2.5-flash-image",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 0,
          },
        ],
      });
      assert.equal(paidProviderPlan.canDispatch, false);
      assert.ok(paidProviderPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.BILLING_RISK_BLOCKED));

      // 3. Valid 2-image request (single step count=2 -> auto-expanded into 2 per-image steps!) with 0-credit model
      const okPlan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "0 积分模型按张生成 2 张参考图",
        steps: [
          {
            stepId: "refs_zero",
            title: "生成角色参考图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "nano3",
            aspectRatio: "3:4",
            outputWidth: 96,
            outputHeight: 128,
            count: 2,
            inputs: [validRef],
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 0,
          },
        ],
      });
      assert.equal(okPlan.canDispatch, true, JSON.stringify(okPlan.blockers));

      const sub1 = await worker.submitPlan({
        projectId: proj.projectId,
        planId: okPlan.planId,
        policyVersion: v1,
        requestKey: "ac1-zero-credit-2-imgs",
      });
      assert.equal(sub1.job.status, "completed");
      assert.equal(sub1.job.totalSteps, 2, "count=2 MUST expand into 2 independent per-image steps");
      assert.equal(sub1.job.completedSteps, 2);
      assert.equal(flowDriver.stats.generateCalls, 2);
      assert.equal(flowDriver.stats.quoteCalls, 2);

      // Verify CLI args locked to Flow, single-item, reference image passed, and Hub creditCap=0 enforced
      const genCmds = flowDriver.stats.executedCommands.filter((c) => c.action === "image_generate");
      assert.equal(genCmds.length, 2);
      for (const cmd of genCmds) {
        assert.equal(cmd.argv[0], "image");
        assert.equal(cmd.argv[1], "i2i");
        assert.equal(getArgValue(cmd.argv, "--provider"), "flow");
        assert.equal(getArgValue(cmd.argv, "--count"), "1");
        assert.equal(getArgValue(cmd.argv, "--max-credits"), "0");
        assert.equal(cmd.envCreditCap, "0");
        assert.ok(cmd.argv.includes("--ref"));
      }

      // Verify flowImageItems recorded zero_credit_counted & imageCountCharged = 1 each
      assert.equal(sub1.job.flowImageItems?.length, 2);
      for (const item of sub1.job.flowImageItems!) {
        assert.equal(item.status, "completed");
        assert.equal(item.actualCredits, 0);
        assert.equal(item.imageCountCharged, 1);
        assert.equal(item.chargeBasis, "zero_credit_counted");
        assert.equal(item.width, 96);
        assert.equal(item.height, 128);
        assert.equal(item.decodable, true);
        assert.equal(item.duplicateDetected, false);
      }

      // Verify budget ledger accurately deducted image_count = 2 while flow_credits = 0!
      const imgBudget = sub1.budgetSummary.find((b) => b.platform === "flow" && b.unitKey === "image_count")!;
      const creditBudget = sub1.budgetSummary.find((b) => b.platform === "flow" && b.unitKey === "flow_credits")!;
      assert.equal(imgBudget.accountUsedMinor, 2);
      assert.equal(imgBudget.allocatableMinor, 0);
      assert.equal(creditBudget.accountUsedMinor, 0);

      // 4. Attempting a 3rd 0-credit image MUST be blocked by image_count budget cap!
      const thirdPlan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "超出图片张数上限的第 3 张 0 积分图",
        steps: [
          {
            stepId: "img_3",
            title: "第 3 张图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "nano3",
            aspectRatio: "3:4",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 0,
          },
        ],
      });
      assert.equal(thirdPlan.canDispatch, false);
      assert.ok(thirdPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.BUDGET_BLOCKED));
      assert.equal(flowDriver.stats.paidApiFallbacks, 0);
      assert.equal(flowDriver.stats.unauthorizedPoolCharges, 0);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("AC2: blocks on unverified/unauthorized credit pool, unknown/excess price (incl. exit 45), paid API switch, and CAPTCHA challenge while keeping prior outputs and forbidding batch reruns", async () => {
    const tmpRoot = createTempDir("ai-hub-t11-ac2-");
    const ws = path.join(tmpRoot, "ws-ac2");
    fs.mkdirSync(ws, { recursive: true });
    const db = new HubDatabase(path.join(tmpRoot, "hub-data"));
    const policyEngine = new PolicyEngine({ db });
    const ledger = new FlowImageLedger(db);

    let mode:
      | "unverified_pool"
      | "ai_credits_pool"
      | "cost_unknown"
      | "price_spike"
      | "exit_45"
      | "paid_api_response"
      | "captcha_on_2" = "unverified_pool";
    let genCountForCaptcha = 0;

    const executor: FlowImageCommandExecutor = {
      async run(req) {
        if (req.action === "image_quote") {
          if (mode === "unverified_pool") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                credit_pool: "unknown",
                credit_pool_verified: false,
                credits_per_item: 2,
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (mode === "ai_credits_pool") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                credit_pool: "other_ai_credits",
                uses_ai_credits: true,
                credits_per_item: 2,
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (mode === "cost_unknown") {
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
          if (mode === "price_spike") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                credit_pool: "daily_flow_credits",
                credit_pool_verified: true,
                credits_per_item: 5,
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (mode === "paid_api_response") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "gemini-api",
                requires_paid_api: true,
                credits_per_item: 2,
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (mode === "captcha_on_2" && genCountForCaptcha >= 1) {
            return {
              exitCode: 1,
              stdout: JSON.stringify({ challenge_required: true, error: "CAPTCHA verification required" }),
              stderr: "verify you are human",
              timedOut: false,
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              credit_pool: "daily_flow_credits",
              credit_pool_verified: true,
              credits_per_item: 2,
            }),
            stderr: "",
            timedOut: false,
          };
        }

        if (req.action === "image_generate") {
          if (mode === "exit_45") {
            return {
              exitCode: GFLOW_EXIT_CODE_CREDIT_CAP,
              stdout: JSON.stringify({ error: "Quote exceeds --max-credits" }),
              stderr: "",
              timedOut: false,
            };
          }
          genCountForCaptcha += 1;
          const outPath = getArgValue(req.argv, "--output")!;
          const png = encodeValidPng(128, 128, genCountForCaptcha + 10);
          fs.writeFileSync(outPath, png);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              remote_id: `flow_ac2_img_${genCountForCaptcha}`,
              remote_artifact_ref: `flow_ac2_img_${genCountForCaptcha}#png`,
              credit_pool: "daily_flow_credits",
              actual_credits: 2,
              settlement_source: "platform_verified",
            }),
            stderr: "",
            timedOut: false,
          };
        }
        throw new Error(`Unexpected action ${req.action}`);
      },
    };

    const flowDriver = new FlowImageStepDriver({ db, policyEngine, ledger, executor, contractMode: "legacy_0_2" });
    const worker = new WorkerEngine({
      db,
      policyEngine,
      driver: new CompositePlatformStepDriver({
        flowImageDriver: flowDriver,
        fallbackDriver: new SimulatedStepDriver(),
      }),
    });

    try {
      const proj = db.upsertWorkspaceProject({ workspacePath: ws, projectAlias: "Flow风险拦截项目" });
      const v1 = approvePolicy(
        policyEngine,
        proj.projectId,
        {
          accountAlias: "Flow风控主号",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
        "设定风险拦截测试预算",
      );

      const singlePlan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "单张风控拦截校验",
        steps: [
          {
            stepId: "s1",
            title: "单张图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "nano3",
            aspectRatio: "1:1",
            count: 1,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      assert.equal(singlePlan.canDispatch, true);

      // 1a. Unverified credit pool source -> BUDGET_BLOCKED, 0 generate calls
      mode = "unverified_pool";
      const r1a = await worker.submitPlan({
        projectId: proj.projectId,
        planId: singlePlan.planId,
        policyVersion: v1,
        requestKey: "ac2-unverified-pool",
      });
      assert.equal(r1a.job.status, "blocked");
      assert.equal(r1a.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(flowDriver.stats.generateCalls, 0);

      // 1b. Unauthorized other_ai_credits pool -> BUDGET_BLOCKED, 0 generate calls
      mode = "ai_credits_pool";
      const r1b = await worker.submitPlan({
        projectId: proj.projectId,
        planId: singlePlan.planId,
        policyVersion: v1,
        requestKey: "ac2-ai-credits",
      });
      assert.equal(r1b.job.status, "blocked");
      assert.equal(r1b.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(flowDriver.stats.generateCalls, 0);

      // 2a. Unknown price -> COST_UNKNOWN, 0 generate calls
      mode = "cost_unknown";
      const r2a = await worker.submitPlan({
        projectId: proj.projectId,
        planId: singlePlan.planId,
        policyVersion: v1,
        requestKey: "ac2-cost-unknown",
      });
      assert.equal(r2a.job.status, "blocked");
      assert.equal(r2a.job.blockedCode, HUB_ERROR_CODES.COST_UNKNOWN);
      assert.equal(flowDriver.stats.generateCalls, 0);

      // 2b. Price spike (2 -> 5) -> BUDGET_BLOCKED, 0 generate calls
      mode = "price_spike";
      const r2b = await worker.submitPlan({
        projectId: proj.projectId,
        planId: singlePlan.planId,
        policyVersion: v1,
        requestKey: "ac2-price-spike",
      });
      assert.equal(r2b.job.status, "blocked");
      assert.equal(r2b.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      assert.equal(flowDriver.stats.generateCalls, 0);

      // 2c. Pre-submit exit code 45 credit_cap refusal -> reservation released, 0 settled
      mode = "exit_45";
      const r2c = await worker.submitPlan({
        projectId: proj.projectId,
        planId: singlePlan.planId,
        policyVersion: v1,
        requestKey: "ac2-exit-45",
      });
      assert.equal(r2c.job.status, "blocked");
      assert.equal(r2c.job.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);
      const creditsAfter45 = r2c.budgetSummary.find((b) => b.unitKey === "flow_credits")!;
      assert.equal(creditsAfter45.accountUsedMinor, 0);
      assert.equal(creditsAfter45.accountReservedMinor, 0);

      // 3. Upstream requires paid Gemini API -> BILLING_RISK_BLOCKED, paidApiFallbacks === 0
      mode = "paid_api_response";
      const genCallsBeforePaid = flowDriver.stats.generateCalls;
      const r3 = await worker.submitPlan({
        projectId: proj.projectId,
        planId: singlePlan.planId,
        policyVersion: v1,
        requestKey: "ac2-paid-api",
      });
      assert.equal(r3.job.status, "blocked");
      assert.equal(r3.job.blockedCode, HUB_ERROR_CODES.BILLING_RISK_BLOCKED);
      assert.equal(flowDriver.stats.generateCalls, genCallsBeforePaid);
      assert.equal(flowDriver.stats.paidApiFallbacks, 0);

      // 4. CAPTCHA challenge on image #2 of a 3-image job -> #1 preserved, #2 blocked with VERIFICATION_REQUIRED + official URL, #3 gets ZERO calls!
      mode = "captcha_on_2";
      genCountForCaptcha = 0;
      const threePlan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "3 张图中第 2 张触发人机验证",
        expandPerImage: true,
        steps: [
          {
            stepId: "batch3",
            title: "角色图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "nano3",
            aspectRatio: "1:1",
            count: 3,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      assert.equal(threePlan.canDispatch, true);
      assert.equal(threePlan.topologicalOrder.length, 3);

      const r4 = await worker.submitPlan({
        projectId: proj.projectId,
        planId: threePlan.planId,
        policyVersion: v1,
        requestKey: "ac2-captcha-on-2",
      });
      assert.equal(r4.job.status, "blocked");
      assert.equal(r4.job.blockedCode, HUB_ERROR_CODES.VERIFICATION_REQUIRED);
      assert.equal(r4.job.completedSteps, 1, "Image #1 must be 100% preserved!");
      assert.ok(r4.job.nextAction?.includes(FLOW_OFFICIAL_URL));
      assert.equal(flowDriver.isChallengeLocked(), true);

      // Verify calling submit again while challenge locked triggers 0 new CLI calls
      const quoteCallsBeforeLocked = flowDriver.stats.executedCommands.length;
      const r4Locked = await worker.submitPlan({
        projectId: proj.projectId,
        planId: singlePlan.planId,
        policyVersion: v1,
        requestKey: "ac2-while-locked",
      });
      assert.equal(r4Locked.job.blockedCode, HUB_ERROR_CODES.VERIFICATION_REQUIRED);
      assert.equal(
        flowDriver.stats.executedCommands.length,
        quoteCallsBeforeLocked,
        "Challenge lockout MUST stop all further CLI attempts",
      );

      // Whole-batch rerun is explicitly hard-blocked
      assert.throws(
        () => flowDriver.rejectWholeBatchRerun(r4.job.jobId, "batch3__img_2", "cli_run.py"),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.POLICY_CONFLICT,
      );
      assert.equal(flowDriver.stats.batchRerunBlockedCount, 1);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("AC3: binds remoteId & charge evidence, catches truncated corrupted PNG & recovers via redownload_artifact (0 regenerations), and detects exact SHA-256 duplicate", async () => {
    const tmpRoot = createTempDir("ai-hub-t11-ac3-");
    const ws = path.join(tmpRoot, "ws-ac3");
    fs.mkdirSync(ws, { recursive: true });
    const db = new HubDatabase(path.join(tmpRoot, "hub-data"));
    const policyEngine = new PolicyEngine({ db });
    const ledger = new FlowImageLedger(db);

    const png1 = encodeValidPng(128, 128, 101);
    const png2Good = encodeValidPng(128, 128, 102);
    const png2Corrupt = png2Good.subarray(0, png2Good.length - 20); // truncated PNG!
    const png3Good = encodeValidPng(128, 128, 103);

    const generateCallsByIndex = new Map<number, number>();
    let downloadCalls = 0;

    const executor: FlowImageCommandExecutor = {
      async run(req) {
        if (req.action === "image_quote") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              credit_pool: "daily_flow_credits",
              credit_pool_verified: true,
              credits_per_item: 2,
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.action === "image_generate") {
          const idx = Number(getArgValue(req.argv, "--item-index") ?? "1");
          generateCallsByIndex.set(idx, (generateCallsByIndex.get(idx) ?? 0) + 1);
          const outPath = getArgValue(req.argv, "--output")!;
          // #1 -> valid PNG 1; #2 -> truncated/corrupted PNG; #3 -> exact DUPLICATE of PNG 1!
          const bytes = idx === 1 ? png1 : idx === 2 ? png2Corrupt : Buffer.from(png1);
          fs.writeFileSync(outPath, bytes);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              remote_id: `flow_ac3_remote_${idx}`,
              remote_artifact_ref: `flow_ac3_remote_${idx}#original`,
              credit_pool: "daily_flow_credits",
              actual_credits: 2,
              settlement_source: "platform_verified",
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.action === "media_download") {
          downloadCalls += 1;
          const ref = getArgValue(req.argv, "--id")!;
          const outPath = getArgValue(req.argv, "--output")!;
          const bytes = ref.includes("_2") ? png2Good : png3Good;
          fs.writeFileSync(outPath, bytes);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              remote_artifact_ref: ref,
              expected_sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
            }),
            stderr: "",
            timedOut: false,
          };
        }
        throw new Error(`Unexpected action: ${req.action}`);
      },
    };

    const flowDriver = new FlowImageStepDriver({ db, policyEngine, ledger, executor, contractMode: "legacy_0_2" });
    const worker = new WorkerEngine({
      db,
      policyEngine,
      driver: new CompositePlatformStepDriver({
        flowImageDriver: flowDriver,
        fallbackDriver: new SimulatedStepDriver(),
      }),
    });

    try {
      const proj = db.upsertWorkspaceProject({ workspacePath: ws, projectAlias: "Flow完整性与去重项目" });
      const v1 = approvePolicy(
        policyEngine,
        proj.projectId,
        {
          accountAlias: "Flow核验主号",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 10, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
        "设定核验与补下载测试预算",
      );

      const plan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "测试损坏仅补下载与完全重复拦截",
        expandPerImage: true,
        steps: [
          {
            stepId: "imgs",
            title: "角色图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "nano3",
            aspectRatio: "1:1",
            outputWidth: 128,
            outputHeight: 128,
            count: 3,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });

      // Run: #1 succeeds, #2 returns truncated PNG -> reconciling (needsArtifactRedownload), #3 waiting (0 calls!)
      const sub = await worker.submitPlan({
        projectId: proj.projectId,
        planId: plan.planId,
        policyVersion: v1,
        requestKey: "ac3-corrupt-and-dup",
      });
      assert.equal(sub.job.status, "reconciling");
      assert.equal(sub.job.completedSteps, 1);
      assert.equal(generateCallsByIndex.get(1), 1);
      assert.equal(generateCallsByIndex.get(2), 1);
      assert.equal(generateCallsByIndex.get(3) ?? 0, 0, "Step #3 must wait while #2 is corrupted");

      const item1 = sub.job.flowImageItems!.find((i) => i.itemIndex === 1)!;
      const item2 = sub.job.flowImageItems!.find((i) => i.itemIndex === 2)!;
      assert.equal(item1.status, "completed");
      assert.equal(item1.remoteId, "flow_ac3_remote_1");
      assert.equal(item1.width, 128);
      assert.equal(item1.height, 128);
      assert.equal(item2.status, "redownload_needed");
      assert.equal(item2.decodable, false);
      assert.equal(item2.remoteId, "flow_ac3_remote_2");
      assert.equal(item2.remoteArtifactRef, "flow_ac3_remote_2#original");
      // Corrupted file must NOT exist on disk!
      const badFilePath = path.join(ws, ...item2.relativePath!.split("/"));
      assert.equal(fs.existsSync(badFilePath), false);

      // Redownload ONLY #2 -> ZERO re-generations on #2! Advances to #3 which returns DUPLICATE of #1 -> caught!
      const redl2 = await worker.controlJob({
        action: "redownload_artifact",
        projectId: proj.projectId,
        jobId: sub.job.jobId,
        stepId: item2.stepId,
      });
      assert.equal(redl2.regenerateCount, 0);
      assert.equal(redl2.resubmitCount, 0);
      assert.equal(generateCallsByIndex.get(2), 1, "Image #2 MUST NOT be regenerated on redownload!");
      assert.equal(downloadCalls, 1);
      assert.equal(fs.existsSync(badFilePath), true, "Repaired #2 PNG must exist on disk");
      assert.equal(inspectFlowImageBytes(fs.readFileSync(badFilePath)).ok, true);

      // Now #3 ran and returned exact duplicate bytes of #1 -> MUST be flagged as duplicate_alert!
      const jobAfterRedl2 = redl2.job!;
      assert.equal(jobAfterRedl2.status, "reconciling");
      assert.equal(jobAfterRedl2.completedSteps, 2);
      const item3Dup = jobAfterRedl2.flowImageItems!.find((i) => i.itemIndex === 3)!;
      assert.equal(item3Dup.status, "duplicate_alert");
      assert.equal(item3Dup.duplicateDetected, true);
      assert.equal(item3Dup.duplicateOfStepId, item1.stepId);
      assert.ok(item3Dup.inspectionSummary?.includes("完全重复"));

      // Redownload #3 original distinct PNG -> passes 4 checks with 0 regenerations and completes job!
      const redl3 = await worker.controlJob({
        action: "redownload_artifact",
        projectId: proj.projectId,
        jobId: sub.job.jobId,
        stepId: item3Dup.stepId,
      });
      assert.equal(redl3.regenerateCount, 0);
      assert.equal(generateCallsByIndex.get(3), 1, "Image #3 MUST NOT be regenerated!");
      assert.equal(redl3.job!.status, "completed");
      assert.equal(redl3.job!.completedSteps, 3);
      const finalHashes = new Set(redl3.job!.flowImageItems!.map((i) => i.sha256));
      assert.equal(finalHashes.size, 3, "All 3 archived images must have distinct SHA-256 digests");
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("AC4: 4 images where #3 disconnects -> preserves #1 & #2, holds #3 reconciling with frozen reserve, #4 gets 0 dispatches -> reconcile recovers #3 and completes #4", async () => {
    const tmpRoot = createTempDir("ai-hub-t11-ac4-");
    const ws = path.join(tmpRoot, "ws-ac4");
    fs.mkdirSync(ws, { recursive: true });
    const db = new HubDatabase(path.join(tmpRoot, "hub-data"));
    const policyEngine = new PolicyEngine({ db });
    const ledger = new FlowImageLedger(db);

    const pngs: Record<number, Buffer> = {
      1: encodeValidPng(96, 128, 201),
      2: encodeValidPng(96, 128, 202),
      3: encodeValidPng(96, 128, 203),
      4: encodeValidPng(96, 128, 204),
    };
    const quoteByStep = new Map<string, number>();
    const generateByStep = new Map<string, number>();
    let lookupCalls = 0;
    let downloadCalls = 0;

    const executor: FlowImageCommandExecutor = {
      async run(req) {
        if (req.action === "image_quote") {
          const stepKey = String(flowDriver.stats.executedCommands.at(-1)?.stepId ?? "");
          quoteByStep.set(stepKey, (quoteByStep.get(stepKey) ?? 0) + 1);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              credit_pool: "daily_flow_credits",
              credit_pool_verified: true,
              credits_per_item: 2,
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.action === "image_generate") {
          const stepKey = String(flowDriver.stats.executedCommands.at(-1)?.stepId ?? "");
          generateByStep.set(stepKey, (generateByStep.get(stepKey) ?? 0) + 1);
          const idx = Number(getArgValue(req.argv, "--item-index") ?? "1");

          // Flagship scenario: Image #3 disconnects AFTER submission!
          if (idx === 3) {
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                status: "disconnected",
                remote_id: "flow_remote_img3_recovered",
                receipt_lost: true,
              }),
              stderr: "ECONNRESET after submit",
              timedOut: true,
            };
          }

          const outPath = getArgValue(req.argv, "--output")!;
          fs.writeFileSync(outPath, pngs[idx]!);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              remote_id: `flow_remote_img_${idx}`,
              remote_artifact_ref: `flow_remote_img_${idx}#png`,
              credit_pool: "daily_flow_credits",
              actual_credits: 2,
              settlement_source: "platform_verified",
              expected_sha256: crypto.createHash("sha256").update(pngs[idx]!).digest("hex"),
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.action === "media_status") {
          lookupCalls += 1;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              state: "succeeded",
              remote_id: "flow_remote_img3_recovered",
              remote_artifact_ref: "flow_remote_img3_recovered#png",
              credit_pool: "daily_flow_credits",
              actual_credits: 2,
              settlement_source: "platform_verified",
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (req.action === "media_download") {
          downloadCalls += 1;
          const outPath = getArgValue(req.argv, "--output")!;
          fs.writeFileSync(outPath, pngs[3]!);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              provider: "flow",
              remote_artifact_ref: "flow_remote_img3_recovered#png",
              expected_sha256: crypto.createHash("sha256").update(pngs[3]!).digest("hex"),
            }),
            stderr: "",
            timedOut: false,
          };
        }
        throw new Error(`Unexpected action ${req.action}`);
      },
    };

    const flowDriver = new FlowImageStepDriver({ db, policyEngine, ledger, executor, contractMode: "legacy_0_2" });
    const worker = new WorkerEngine({
      db,
      policyEngine,
      driver: new CompositePlatformStepDriver({
        flowImageDriver: flowDriver,
        fallbackDriver: new SimulatedStepDriver(),
      }),
    });

    try {
      const proj = db.upsertWorkspaceProject({ workspacePath: ws, projectAlias: "Flow四张断线恢复项目" });
      const v1 = approvePolicy(
        policyEngine,
        proj.projectId,
        {
          accountAlias: "Flow四张主号",
          allowedPlatforms: ["flow"],
          allowedActions: ["flow:generate_image"],
          flow: {
            flowCredits: { accountCycleLimit: 8, projectLimit: 8, taskLimit: 8, safetyMargin: 0 },
            imageCount: { accountCycleLimit: 4, projectLimit: 4, taskLimit: 4, safetyMargin: 0 },
            allowedCreditPools: ["daily_flow_credits"],
          },
        },
        "设定 4 张参考图预算（8 积分 / 4 张）",
      );

      // Single 4-image request expanded automatically into 4 independent per-image steps!
      const plan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "Flow 逐张生成 4 张参考图并在第 3 张失联时精准恢复",
        expandPerImage: true,
        steps: [
          {
            stepId: "char_refs",
            title: "角色参考图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "nano3",
            aspectRatio: "3:4",
            outputWidth: 96,
            outputHeight: 128,
            count: 4,
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      assert.equal(plan.canDispatch, true);
      assert.deepEqual(plan.topologicalOrder, [
        "char_refs__img_1",
        "char_refs__img_2",
        "char_refs__img_3",
        "char_refs__img_4",
      ]);

      // Phase 1: Submit -> #1 & #2 complete, #3 disconnects -> reconciling, #4 waits with ZERO dispatches!
      const sub = await worker.submitPlan({
        projectId: proj.projectId,
        planId: plan.planId,
        policyVersion: v1,
        requestKey: "ac4-4img-3rd-disconnect",
      });
      assert.equal(sub.job.status, "reconciling");
      assert.equal(sub.job.completedSteps, 2);
      assert.equal(generateByStep.get("char_refs__img_1"), 1);
      assert.equal(generateByStep.get("char_refs__img_2"), 1);
      assert.equal(generateByStep.get("char_refs__img_3"), 1);
      assert.equal(quoteByStep.get("char_refs__img_4") ?? 0, 0, "Image #4 quote calls MUST be 0");
      assert.equal(generateByStep.get("char_refs__img_4") ?? 0, 0, "Image #4 generate calls MUST be 0");

      const itemsMid = sub.job.flowImageItems!;
      assert.equal(itemsMid.length, 4);
      assert.equal(itemsMid[0]!.status, "completed");
      assert.equal(itemsMid[1]!.status, "completed");
      assert.equal(itemsMid[2]!.status, "reconciling");
      assert.equal(itemsMid[3]!.status, "waiting_upstream");

      // Check files #1 & #2 exist on disk and pass binary check
      for (const idx of [0, 1]) {
        const diskPath = path.join(ws, ...itemsMid[idx]!.relativePath!.split("/"));
        assert.equal(fs.existsSync(diskPath), true);
        assert.equal(inspectFlowImageBytes(fs.readFileSync(diskPath)).ok, true);
      }

      // Check reservation for #3 is FROZEN (used=4, reserved=2 for credits; used=2, reserved=1 for image_count)
      const midCredits = sub.budgetSummary.find((b) => b.unitKey === "flow_credits")!;
      const midImages = sub.budgetSummary.find((b) => b.unitKey === "image_count")!;
      assert.equal(midCredits.accountUsedMinor, 4);
      assert.equal(midCredits.accountReservedMinor, 2);
      assert.equal(midImages.accountUsedMinor, 2);
      assert.equal(midImages.accountReservedMinor, 1);

      // Phase 2: Reconcile -> finds #3 remote result & downloads ONLY (0 re-generations!), then advances #4 to completion!
      const rec = await worker.controlJob({
        action: "reconcile",
        projectId: proj.projectId,
        jobId: sub.job.jobId,
      });
      assert.equal(lookupCalls, 1);
      assert.equal(downloadCalls, 1);
      assert.equal(rec.resubmitCount, 0);
      assert.equal(rec.regenerateCount, 0);
      assert.equal(generateByStep.get("char_refs__img_1"), 1, "#1 never regenerated");
      assert.equal(generateByStep.get("char_refs__img_2"), 1, "#2 never regenerated");
      assert.equal(generateByStep.get("char_refs__img_3"), 1, "#3 never resubmitted");
      assert.equal(generateByStep.get("char_refs__img_4"), 1, "#4 generated exactly once after #3 reconciled");

      const finalJob = rec.job!;
      assert.equal(finalJob.status, "completed");
      assert.equal(finalJob.completedSteps, 4);
      assert.equal(finalJob.flowImageItems!.length, 4);
      const uniqueHashes = new Set<string>();
      for (const item of finalJob.flowImageItems!) {
        assert.equal(item.status, "completed");
        assert.equal(item.width, 96);
        assert.equal(item.height, 128);
        assert.equal(item.decodable, true);
        assert.equal(item.duplicateDetected, false);
        assert.ok(item.remoteId);
        const diskPath = path.join(ws, ...item.relativePath!.split("/"));
        assert.equal(fs.existsSync(diskPath), true);
        const diskCheck = inspectFlowImageBytes(fs.readFileSync(diskPath));
        assert.equal(diskCheck.ok, true);
        assert.equal(diskCheck.sha256, item.sha256);
        uniqueHashes.add(item.sha256!);
      }
      assert.equal(uniqueHashes.size, 4, "All 4 recovered images must have distinct SHA-256 digests");

      const finalCredits = rec.budgetSummary.find((b) => b.unitKey === "flow_credits")!;
      const finalImages = rec.budgetSummary.find((b) => b.unitKey === "image_count")!;
      assert.equal(finalCredits.accountUsedMinor, 8);
      assert.equal(finalCredits.accountReservedMinor, 0);
      assert.equal(finalImages.accountUsedMinor, 4);
      assert.equal(finalImages.accountReservedMinor, 0);
      assert.equal(detectSensitivePatterns(JSON.stringify(finalJob)).length, 0);
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
