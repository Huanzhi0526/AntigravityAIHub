import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FlowImageStepDriver,
  encodeValidPng,
  type FlowCommandResult,
  type FlowImageCommandExecutor,
  type FlowImageCommandRequest,
} from "../../src/adapters/index.js";
import {
  ALLOWED_FLOW_ASPECT_RATIOS,
  normalizeFlowImageModelAlias,
} from "../../src/adapters/flow/constants.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { HUB_ERROR_CODES } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { WorkerEngine } from "../../src/worker/index.js";

function setupV13Fixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v13-unit-"));
  const inputsDir = path.join(tmpDir, "authorized-inputs");
  const outsideDir = path.join(tmpDir, "outside-secret");
  fs.mkdirSync(inputsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const refPath = path.join(inputsDir, "style-ref.png");
  const outsideRefPath = path.join(outsideDir, "private.png");
  fs.writeFileSync(refPath, encodeValidPng(64, 64, 11));
  fs.writeFileSync(outsideRefPath, encodeValidPng(64, 64, 22));

  const db = new HubDatabase(path.join(tmpDir, "hub-data"));
  const proj = db.upsertWorkspaceProject({ workspacePath: tmpDir, projectAlias: "v13-test" });
  const policyEngine = new PolicyEngine({ db });

  const proposal = policyEngine.handlePolicyRequest(
    {
      projectId: proj.projectId,
      action: "propose",
      reason: "V13 单元授权测试预算",
      changes: {
        accountAlias: "acct-v13",
        outputDirScope: "AIHub/outputs",
        allowedPlatforms: ["flow"],
        allowedActions: ["flow:generate_image"],
        addAllowedInputDirs: [{ path: inputsDir, label: "授权参考图目录" }],
        flow: {
          flowCredits: {
            accountCycleLimit: 20,
            projectLimit: 20,
            taskLimit: 20,
            safetyMargin: 0,
          },
          imageCount: {
            accountCycleLimit: 10,
            projectLimit: 10,
            taskLimit: 8,
            safetyMargin: 0,
          },
          allowedCreditPools: ["daily_flow_credits", "monthly_flow_credits"],
        },
      },
    },
    "agent",
  );
  const confirm = policyEngine.confirmPolicyProposal({
    projectId: proj.projectId,
    proposalId: proposal.proposal!.proposalId,
    basePolicyVersion: proposal.proposal!.basePolicyVersion,
    challengeToken: proposal.proposal!.challengeToken!,
    decision: "approve",
  });
  assert.equal(confirm.policyVersion, 1);

  const cleanup = () => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { tmpDir, db, proj, policyEngine, refPath, outsideRefPath, cleanup };
}

function getFlag(argv: readonly string[], flag: string): string | null {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1]! : null;
}

describe("V13 (#33) Flow image workflow: model aliases, zero-spend preview, per-image anti-fallback", () => {
  it("normalizes model aliases, validates aspect ratios & realpath refs, and blocks unknown quote / ai_credits with zero spend", async () => {
    const { db, proj, policyEngine, refPath, outsideRefPath, cleanup } = setupV13Fixture();
    try {
      assert.equal(normalizeFlowImageModelAlias("Nano Banana"), "nano-banana");
      assert.equal(normalizeFlowImageModelAlias("Nano Banana Pro"), "nano-banana-pro");
      assert.equal(normalizeFlowImageModelAlias("imagen-4"), "imagen-4");
      for (const ratio of ["16:9", "1:1", "9:16", "4:3", "3:4"]) {
        assert.ok(ALLOWED_FLOW_ASPECT_RATIOS.includes(ratio as (typeof ALLOWED_FLOW_ASPECT_RATIOS)[number]));
      }

      // 1. Unknown quote -> COST_UNKNOWN, zero spend, canDispatch=false
      const unknownQuotePlan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "未知报价拦截测试",
        expandPerImage: true,
        steps: [
          {
            stepId: "img_unknown",
            title: "未知报价生图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "Nano Banana",
            aspectRatio: "4:3",
            count: 2,
            inputs: [refPath],
            creditPool: "daily_flow_credits",
          },
        ],
      });
      assert.equal(unknownQuotePlan.canDispatch, false);
      assert.ok(unknownQuotePlan.blockers.some((b) => b.code === HUB_ERROR_CODES.COST_UNKNOWN));
      assert.equal(unknownQuotePlan.zeroSpendAudit.externalUploadCalls, 0);
      assert.equal(unknownQuotePlan.zeroSpendAudit.reservedDelta, 0);
      assert.equal(unknownQuotePlan.zeroSpendAudit.externalGenerateCalls, 0);
      assert.equal(unknownQuotePlan.topologicalOrder.length, 2);

      // 2. Unauthorized ai_credits pool -> BUDGET_BLOCKED
      const aiCreditsPlan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "未授权 ai_credits 池拦截",
        expandPerImage: true,
        steps: [
          {
            stepId: "img_bad_pool",
            title: "试图使用其他 AI 积分",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "Nano Banana Pro",
            aspectRatio: "16:9",
            count: 1,
            creditPool: "ai_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      assert.equal(aiCreditsPlan.canDispatch, false);
      assert.ok(aiCreditsPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.BUDGET_BLOCKED));

      // 3. Unauthorized reference image outside allowed dir -> PATH_FORBIDDEN
      const badRefPlan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "越界参考图拦截",
        steps: [
          {
            stepId: "img_bad_ref",
            title: "越界参考图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "imagen-4",
            aspectRatio: "3:4",
            count: 1,
            inputs: [outsideRefPath],
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      assert.equal(badRefPlan.canDispatch, false);
      assert.ok(badRefPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.PATH_FORBIDDEN));
      const jobRow = db
        .getConnection()
        .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE project_id = ?")
        .get(proj.projectId) as { cnt: number };
      assert.equal(Number(jobRow.cnt), 0);
    } finally {
      cleanup();
    }
  });

  it("executes per-image with independent quote/reservation/remoteRef and preserves images 1–2 on image 3 insufficient-credits/swap refusal", async () => {
    const { tmpDir, db, proj, policyEngine, refPath, cleanup } = setupV13Fixture();
    try {
      let generateCalls = 0;
      const fakeExecutor: FlowImageCommandExecutor = {
        async run(req: FlowImageCommandRequest): Promise<FlowCommandResult> {
          const head = `${req.argv[0]} ${req.argv[1]}`;
          if (head === "image quote") {
            assert.equal(getFlag(req.argv, "--provider"), "flow");
            assert.equal(getFlag(req.argv, "--model"), "nano-banana-pro");
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                credit_pool: "daily_flow_credits",
                credit_pool_verified: true,
                credits_per_item: 2,
                available_credits: 20,
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (head === "image i2i" || head === "image t2i") {
            generateCalls += 1;
            const itemIdx = Number(getFlag(req.argv, "--item-index") ?? "1");
            assert.equal(getFlag(req.argv, "--count"), "1");
            assert.equal(getFlag(req.argv, "--provider"), "flow");
            assert.equal(getFlag(req.argv, "--max-credits"), "2");

            // Simulate image 3 hitting insufficient credits & attempting unauthorized swap to ai_credits / aistudio
            if (itemIdx === 3) {
              return {
                exitCode: 1,
                stdout: JSON.stringify({
                  provider: "flow",
                  insufficient_credits: true,
                  fallback_to_ai_credits: true,
                  fallback_platform: "aistudio",
                  credit_pool: "ai_credits",
                }),
                stderr: "daily pool exhausted",
                timedOut: false,
              };
            }

            const outPath = getFlag(req.argv, "--output")!;
            fs.writeFileSync(outPath, encodeValidPng(128, 96, 100 + itemIdx));
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                provider: "flow",
                remote_id: `v13_remote_${itemIdx}`,
                remote_artifact_ref: `v13_remote_${itemIdx}#png`,
                credit_pool: "daily_flow_credits",
                actual_credits: 2,
                settlement_source: "platform_verified",
              }),
              stderr: "",
              timedOut: false,
            };
          }
          return { exitCode: 2, stdout: "", stderr: "unexpected", timedOut: false };
        },
      };

      const driver = new FlowImageStepDriver({
        db,
        policyEngine,
        executor: fakeExecutor,
        contractMode: "legacy_0_2",
        mode: "simulated",
      });
      const worker = new WorkerEngine({
        db,
        policyEngine,
        driver,
      });

      const plan = await policyEngine.previewPlan({
        projectId: proj.projectId,
        goal: "4 张逐张生图部分失败保留测试",
        expandPerImage: true,
        steps: [
          {
            stepId: "batch",
            title: "角色设定图",
            platform: "flow",
            action: "flow:generate_image",
            modelId: "Nano Banana Pro",
            aspectRatio: "4:3",
            outputWidth: 128,
            outputHeight: 96,
            count: 4,
            inputs: [refPath],
            creditPool: "daily_flow_credits",
            creditsPerItemUpperBound: 2,
          },
        ],
      });
      assert.equal(plan.canDispatch, true, JSON.stringify(plan.blockers));
      assert.equal(plan.topologicalOrder.length, 4);

      const submit = await worker.submitPlan({
        projectId: proj.projectId,
        planId: plan.planId,
        policyVersion: 1,
        requestKey: "v13-partial-4-imgs",
      });

      // Partial failure: images 1–2 succeed & verified, image 3 blocked, image 4 never dispatched
      assert.equal(generateCalls, 3, "image 4 must NOT be dispatched after image 3 blocks");
      assert.equal(driver.stats.paidApiFallbacks, 0);
      assert.equal(driver.stats.unauthorizedPoolCharges, 0);
      assert.equal(driver.stats.autoTopups, 0);

      const items = driver.ledger.listByJob(submit.job.jobId, submit.job.steps);
      assert.equal(items.length, 4);
      assert.equal(items[0]!.status, "completed");
      assert.equal(items[0]!.decodable, true);
      assert.equal(items[0]!.width, 128);
      assert.equal(items[0]!.height, 96);
      assert.equal(items[0]!.remoteId, "v13_remote_1");
      assert.ok(items[0]!.sha256 && items[0]!.sha256.length === 64);
      assert.ok(items[0]!.relativePath && items[0]!.relativePath.endsWith(".png"));

      assert.equal(items[1]!.status, "completed");
      assert.equal(items[1]!.decodable, true);
      assert.equal(items[1]!.remoteId, "v13_remote_2");

      assert.equal(items[2]!.status, "blocked");
      assert.equal(items[2]!.blockedCode, HUB_ERROR_CODES.BUDGET_BLOCKED);

      assert.notEqual(items[3]!.status, "completed");
      assert.equal(items[3]!.remoteId, null);

      const verifiedArtifacts = submit.job.artifacts.filter(
        (a) => a.verificationStatus === "verified" || a.verificationStatus === "simulated_verified",
      );
      assert.equal(verifiedArtifacts.length, 2, "images 1–2 must stay intact in artifacts");
    } finally {
      cleanup();
    }
  });
});
