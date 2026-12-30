import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import {
  derivePolicyBindableAccountAlias,
  recordControlledVerificationEvidenceForTest,
} from "../../src/adapters/colab/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import {
  HUB_ERROR_CODES,
  detectSensitivePatterns,
  type HubSnapshot,
  type JobDetailView,
  type PlanPreviewResult,
} from "../../src/shared/index.js";
import type { HubControlResult } from "../../src/worker/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const fakeCliScriptPath = path.join(repoRoot, "tests", "fixtures", "fake-colab-cli.mjs");

interface FakeSession {
  sessionName: string;
  endpoint: string;
  hardware: string;
  machineShape: string;
  variant: string;
  hasLocalRecord?: boolean;
  isUnrelated?: boolean;
  statusText?: string;
}

interface FakeLongJobConfig {
  enabled: boolean;
  totalEpochs?: number;
  stepsPerEpoch?: number;
  epochDelayMs?: number;
  checkpointEveryEpochs?: number;
  cuPerEpoch?: number;
  cuDropAtEpoch?: number;
  cuDropToValue?: number;
  ignoreGracefulSaveFlag?: boolean;
  holdMsAfterEpochs?: number;
}

interface FakeColabState {
  version: string;
  email: string;
  authProvider: string;
  balanceCu: number;
  burnRatePerActive?: number;
  execCuDeduction?: number;
  nextEndpointSeq?: number;
  overrideBurnRate?: number | null;
  sessions: FakeSession[];
  remoteFiles: Record<string, Record<string, string>>;
  uploadedFiles?: Array<{ sessionName: string; fileName: string; remotePath: string }>;
  invocations: Array<{ args: string[]; sub: string; at: string }>;
  execCountBySession?: Record<string, number>;
  stoppedSessions?: string[];
  unrelatedSessionsStopped: number;
  downloadAttempts?: number;
  behaviors: {
    stopLeavesRuntimeAlive?: boolean;
    downloadDiskFullAfterN?: number;
    downloadFailAlways?: boolean;
    downloadDelayMs?: number;
    sessionsFailNextN?: number;
    sessionsFailPermanent?: boolean;
    longJob?: FakeLongJobConfig;
  };
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function createFakeState(overrides: Partial<FakeColabState> = {}): FakeColabState {
  return {
    version: "0.8.1",
    email: "stdio.longjob.owner@example.test",
    authProvider: "oauth2",
    balanceCu: 48.0,
    burnRatePerActive: 1.96,
    execCuDeduction: 0.25,
    nextEndpointSeq: 1,
    overrideBurnRate: null,
    sessions: [
      {
        sessionName: "external-research-gpu",
        endpoint: "m-s-long-ext1",
        hardware: "T4",
        machineShape: "Standard",
        variant: "GPU",
        hasLocalRecord: true,
        isUnrelated: true,
        statusText: "IDLE",
      },
      {
        sessionName: "external-notebook-cpu",
        endpoint: "m-s-long-ext2",
        hardware: "CPU",
        machineShape: "Standard",
        variant: "DEFAULT",
        hasLocalRecord: false,
        isUnrelated: true,
        statusText: "IDLE",
      },
    ],
    remoteFiles: {},
    uploadedFiles: [],
    invocations: [],
    execCountBySession: {},
    stoppedSessions: [],
    unrelatedSessionsStopped: 0,
    downloadAttempts: 0,
    behaviors: {
      ...(overrides.behaviors ?? {}),
    },
    ...overrides,
  };
}

function writeFakeState(stateFile: string, state: FakeColabState): void {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf-8");
}

function readFakeState(stateFile: string): FakeColabState {
  return JSON.parse(fs.readFileSync(stateFile, "utf-8")) as FakeColabState;
}

function countLoggedCommands(state: FakeColabState, subcommand: string): number {
  return (state.invocations ?? []).filter((entry) => entry.sub === subcommand).length;
}

function writeValidIpynb(filePath: string, tag: string): void {
  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { kernelspec: { name: "python3", display_name: "Python 3" } },
        cells: [
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: [`print("colab-long-template-${tag}")\n`],
          },
        ],
      },
      null,
      2,
    ),
    "utf-8",
  );
}

function buildIsolatedOfflineEnv(
  isolatedHome: string,
  extraEnv: Record<string, string> = {},
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === "PATH" ||
      upper === "USERPROFILE" ||
      upper === "HOME" ||
      upper === "LOCALAPPDATA" ||
      upper === "APPDATA" ||
      upper.startsWith("AI_HUB_") ||
      upper.startsWith("FAKE_COLAB_")
    ) {
      continue;
    }
    clean[key] = value;
  }
  clean.PATH = path.dirname(process.execPath);
  clean.USERPROFILE = isolatedHome;
  clean.HOME = isolatedHome;
  clean.LOCALAPPDATA = isolatedHome;
  clean.APPDATA = isolatedHome;
  return { ...clean, ...extraEnv };
}

async function connectServer(
  dataDir: string,
  cwd: string,
  clientName: string,
  extraEnv: Record<string, string>,
) {
  const client = new Client(
    { name: clientName, version: "2.43.1" },
    {
      capabilities: {
        extensions: {
          "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] },
          "com.google.antigravity/ui": { entrypoints: ["aux_pane"] },
        },
      } as Record<string, unknown>,
    },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntryPath, `--data-dir=${dataDir}`],
    cwd,
    env: buildIsolatedOfflineEnv(cwd, extraEnv),
    stderr: "pipe",
  });
  await client.connect(transport);
  return { client, transport };
}

function getTextContent(result: { content?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const textBlock = blocks.find(
    (b): b is { type: "text"; text: string } =>
      typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
  );
  return textBlock?.text ?? "";
}

async function proposeAndConfirmPolicy(
  client: Client,
  params: {
    projectId: string;
    sessionId: string;
    reason: string;
    changes: Record<string, unknown>;
  },
): Promise<{ policyVersion: number; snapshot: HubSnapshot }> {
  const propRes = await client.callTool({
    name: "hub_policy",
    arguments: {
      action: "propose",
      projectId: params.projectId,
      sessionId: params.sessionId,
      reason: params.reason,
      changes: params.changes,
    },
  });
  assert.equal(propRes.isError, false, `Policy propose failed: ${getTextContent(propRes)}`);
  const propStructured = propRes.structuredContent as {
    result: {
      applied: boolean;
      policyVersion: number;
      proposal?: { proposalId: string; basePolicyVersion: number };
    };
    snapshot: HubSnapshot;
  };
  if (propStructured.result.applied) {
    return { policyVersion: propStructured.result.policyVersion, snapshot: propStructured.snapshot };
  }
  const proposal = propStructured.result.proposal!;
  const pollRes = await client.callTool({
    name: "hub_app_poll",
    arguments: { sessionId: params.sessionId, refresh: true },
  });
  const pollSnap = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
  const matched = pollSnap.policy.pendingProposals.find(
    (p) => p.proposalId === proposal.proposalId,
  );
  assert.ok(matched?.challengeToken, "App-only poll must provide challengeToken");

  const confirmRes = await client.callTool({
    name: "hub_app_confirm_policy",
    arguments: {
      projectId: params.projectId,
      sessionId: params.sessionId,
      proposalId: proposal.proposalId,
      basePolicyVersion: proposal.basePolicyVersion,
      challengeToken: matched.challengeToken,
      decision: "approve",
    },
  });
  assert.equal(confirmRes.isError, false, `Policy confirm failed: ${getTextContent(confirmRes)}`);
  const confirmStructured = confirmRes.structuredContent as {
    result: { policyVersion: number };
    snapshot: HubSnapshot;
  };
  return {
    policyVersion: confirmStructured.result.policyVersion,
    snapshot: confirmStructured.snapshot,
  };
}

async function waitForJobCondition(
  client: Client,
  projectId: string,
  jobId: string,
  predicate: (job: JobDetailView) => boolean,
  timeoutMs = 10_000,
): Promise<JobDetailView> {
  const deadline = Date.now() + timeoutMs;
  let lastJob: JobDetailView | undefined;
  while (Date.now() < deadline) {
    const res = await client.callTool({
      name: "hub_jobs",
      arguments: { projectId, jobId },
    });
    lastJob = (res.structuredContent as { job: JobDetailView }).job;
    if (lastJob && predicate(lastJob)) {
      return lastJob;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(
    `Timed out waiting for job ${jobId} condition. Last status=${lastJob?.status}, state=${lastJob?.steps[0]?.colabLongJob?.supervisionState}`,
  );
}

describe("T10 Bundled Stdio Integration: Colab Long-Job Supervision, Notebook Template Gate, Pause Continuity, Sleep Clock-Jump, Disk-Full Bounded Teardown & Cold Restart", () => {
  it("blocks tampered .ipynb templates with 0 new calls, then executes .ipynb smoke trial verifying disk SHA-256, anti-overclaim report, backend release, and zero leaks", async () => {
    const rootDir = createTempDir("ai-hub-t10-stdio-nb-");
    const dataDir = path.join(rootDir, "data");
    const cwd = path.join(rootDir, "home");
    const workspace = path.join(rootDir, "ws-long-nb");
    const inputsDir = path.join(workspace, "dataset");
    const templatesDir = path.join(workspace, "templates");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(templatesDir, { recursive: true });

    const assets = [0, 1, 2].map((i) => {
      const p = path.join(inputsDir, `sample_${i}.csv`);
      fs.writeFileSync(p, `idx,val\n${i},row_${i}\n`, "utf-8");
      return p;
    });
    const nbPath = path.join(templatesDir, "smoke_trial.ipynb");
    writeValidIpynb(nbPath, "v1");

    const stateFile = path.join(rootDir, "fake-colab-state.json");
    writeFakeState(
      stateFile,
      createFakeState({
        behaviors: {
          longJob: {
            enabled: true,
            totalEpochs: 2,
            stepsPerEpoch: 15,
            epochDelayMs: 90,
            checkpointEveryEpochs: 1,
            cuPerEpoch: 0.12,
          },
        },
      }),
    );

    const { client, transport } = await connectServer(dataDir, cwd, "antigravity-t10-nb", {
      AI_HUB_COLAB_CLI_PATH: fakeCliScriptPath,
      AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
      AI_HUB_COLAB_TARGET_PLATFORM: "win32",
      AI_HUB_COLAB_HEARTBEAT_MS: "60",
      FAKE_COLAB_STATE_FILE: stateFile,
    });

    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: {
          workspacePath: workspace,
          projectAlias: "Colab长任务Notebook验收",
          sessionId: "sess-t10-nb",
        },
      });
      assert.equal(openRes.isError, false);
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;
      const bindableAlias = derivePolicyBindableAccountAlias(
        openSnap.platforms.find((p) => p.id === "colab")!.accountAlias,
        "Colab长任务主号",
      );

      const { policyVersion: v1, snapshot: snapV1 } = await proposeAndConfirmPolicy(client, {
        projectId,
        sessionId: "sess-t10-nb",
        reason: "核准 Colab Notebook 试跑模板与数据集",
        changes: {
          accountAlias: bindableAlias,
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:inspect", "colab:run_script"],
          addAllowedInputDirs: [{ path: inputsDir, label: "试跑数据集" }],
          addApprovedScripts: [{ path: nbPath, label: "smoke_trial.ipynb", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0.5 },
            durationMinutes: { accountCycleLimit: 120, projectLimit: 120, taskLimit: 30, safetyMargin: 0 },
            maxConcurrentRuntimes: 1,
            allowedHardware: ["cpu", "t4"],
            windowsExecutionVerified: true,
            minReclaimMarginMinutes: 2,
          },
        },
      });
      {
        const seedDb = new HubDatabase(dataDir);
        recordControlledVerificationEvidenceForTest(seedDb, {
          projectId,
          accountAlias: bindableAlias,
          executablePath: fakeCliScriptPath,
          cliVersion: "0.8.1",
          verificationMode: "controlled_fake_cli",
        });
        seedDb.close();
      }
      const nbScriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      // 1. Tamper with approved `.ipynb` AFTER approval -> MUST block with SCRIPT_CHANGED & 0 `new` calls!
      writeValidIpynb(nbPath, "tampered-unapproved");
      const tamperedPlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "被篡改 Notebook 模板拦截测试",
          steps: [
            {
              stepId: "s_tampered_nb",
              title: "篡改模板拦截",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_smoke_trial",
              templateKind: "notebook_ipynb",
              scriptId: nbScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              inputs: assets,
              requiredInputsCount: 3,
            },
          ],
        },
      });
      const tamperedPlan = (tamperedPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;
      assert.equal(tamperedPlan.canDispatch, false);
      assert.ok(tamperedPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.SCRIPT_CHANGED));
      assert.equal(countLoggedCommands(readFakeState(stateFile), "new"), 0);

      // 2. Restore original `.ipynb` content -> run full smoke trial!
      writeValidIpynb(nbPath, "v1");
      const validPlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "执行受控 Notebook 训练试跑并核验检查点与释放",
          steps: [
            {
              stepId: "s_nb_smoke",
              title: "Notebook 受控训练试跑",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              colabJobMode: "long_smoke_trial",
              templateKind: "notebook_ipynb",
              scriptId: nbScriptId,
              hardware: "t4",
              maxDurationMinutes: 15,
              cuRateUpperBound: 2.0,
              provisionMarginMinutes: 1,
              downloadMarginMinutes: 1,
              reclaimMarginMinutes: 2,
              expectedTotalEpochs: 2,
              heartbeatIntervalMs: 60,
              inputs: assets,
              requiredInputsCount: 3,
            },
          ],
        },
      });
      const validPlan = (validPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;
      assert.equal(validPlan.canDispatch, true, `Expected valid plan: ${getTextContent(validPlanRes)}`);
      assert.equal(countLoggedCommands(readFakeState(stateFile), "new"), 0);

      const submitRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: validPlan.planId,
          policyVersion: v1,
          requestKey: "t10-stdio-nb-smoke-1",
        },
      });
      assert.equal(submitRes.isError, false, `Submit failed: ${getTextContent(submitRes)}`);
      const submitText = getTextContent(submitRes);
      assert.deepEqual(detectSensitivePatterns(submitText), []);
      assert.equal(submitText.includes("stdio.longjob.owner@example.test"), false);
      assert.ok(submitText.includes("训练试跑通过"));

      const payload = submitRes.structuredContent as {
        result: { job: JobDetailView };
        snapshot: HubSnapshot;
      };
      const job = payload.result.job;
      assert.equal(job.status, "completed");
      const mon = job.steps[0]?.colabLongJob;
      assert.ok(mon, "Expected colabLongJob monitor on step");
      assert.equal(mon.templateKind, "notebook_ipynb");
      assert.equal(mon.trainingReportKind, "smoke_trial_passed");
      assert.equal(mon.trainingReportKindLabel, "训练试跑通过");
      assert.ok(
        mon.trainingReportDisclaimer?.includes("绝不据此推断完整训练收敛效果或最终成品质量"),
      );
      assert.equal(mon.releaseEvidence?.verified, true);
      assert.equal(mon.releaseEvidence?.unrelatedSessionsPreservedCount, 2);
      assert.equal(mon.checkpoints.length, 2);
      assert.ok(mon.checkpoints.every((c) => c.digestMatched && c.remoteSha256 === c.localSha256));

      // Verify every checkpoint + delivery report file on disk
      for (const ckpt of mon.checkpoints) {
        assert.ok(ckpt.relativePath);
        const diskPath = path.join(workspace, ...ckpt.relativePath.split("/"));
        assert.equal(fs.existsSync(diskPath), true);
        assert.equal(sha256File(diskPath), ckpt.localSha256);
        assert.equal(sha256File(diskPath), ckpt.remoteSha256);
      }

      const reportArt = job.artifacts.find((a) => a.kind === "training_report")!;
      const reportDisk = path.join(workspace, ...reportArt.relativePath.split("/"));
      assert.equal(sha256File(reportDisk), reportArt.sha256);
      const reportJson = JSON.parse(fs.readFileSync(reportDisk, "utf-8"));
      assert.equal(reportJson.trainingReportKind, "smoke_trial_passed");
      assert.equal(reportJson.trainingReportKindLabel, "训练试跑通过");
      assert.equal(reportJson.checkpointDigestSummary.digestMatchedCount, 2);
      assert.equal(reportJson.releaseEvidence.verified, true);

      const finalState = readFakeState(stateFile);
      assert.equal(countLoggedCommands(finalState, "new"), 1);
      assert.equal(countLoggedCommands(finalState, "stop"), 1);
      assert.equal(finalState.sessions.length, 2);
      assert.equal(finalState.unrelatedSessionsStopped, 0);

      // Snapshot desensitization check
      const snapStr = JSON.stringify(payload.snapshot);
      assert.deepEqual(detectSensitivePatterns(snapStr), []);
      assert.equal(snapStr.includes("stdio.longjob.owner@example.test"), false);
    } finally {
      await transport.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("keeps running long-job supervision active across pause_project AND recovers from sleep/clock-jump via AI_HUB_TEST_CLOCK_OFFSET_FILE without double-provisioning", async () => {
    const rootDir = createTempDir("ai-hub-t10-stdio-pause-sleep-");
    const dataDir = path.join(rootDir, "data");
    const cwd = path.join(rootDir, "home");
    const workspace = path.join(rootDir, "ws-pause-sleep");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    const trainPy = path.join(scriptsDir, "train_long.py");
    fs.writeFileSync(trainPy, "print('long-train-script')\n", "utf-8");

    const stateFile = path.join(rootDir, "fake-colab-state.json");
    const clockOffsetFile = path.join(rootDir, "clock-offset.json");
    fs.writeFileSync(clockOffsetFile, JSON.stringify({ offsetMs: 0 }), "utf-8");

    writeFakeState(
      stateFile,
      createFakeState({
        behaviors: {
          longJob: {
            enabled: true,
            totalEpochs: 3,
            stepsPerEpoch: 10,
            epochDelayMs: 240,
            checkpointEveryEpochs: 1,
            cuPerEpoch: 0.05,
          },
        },
      }),
    );

    const { client, transport } = await connectServer(dataDir, cwd, "antigravity-t10-pause-sleep", {
      AI_HUB_COLAB_CLI_PATH: fakeCliScriptPath,
      AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
      AI_HUB_COLAB_TARGET_PLATFORM: "win32",
      AI_HUB_COLAB_HEARTBEAT_MS: "50",
      AI_HUB_COLAB_GRACEFUL_SAVE_MS: "600",
      AI_HUB_COLAB_SLEEP_JUMP_THRESHOLD_MS: "30000",
      AI_HUB_TEST_CLOCK_OFFSET_FILE: clockOffsetFile,
      FAKE_COLAB_STATE_FILE: stateFile,
    });

    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: {
          workspacePath: workspace,
          projectAlias: "暂停与休眠跳变验收项目",
          sessionId: "sess-t10-ps",
        },
      });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;
      const bindableAlias = derivePolicyBindableAccountAlias(
        openSnap.platforms.find((p) => p.id === "colab")!.accountAlias,
        "Colab休眠验收主号",
      );

      const { policyVersion, snapshot: snapV1 } = await proposeAndConfirmPolicy(client, {
        projectId,
        sessionId: "sess-t10-ps",
        reason: "核准长任务暂停与休眠验收策略",
        changes: {
          accountAlias: bindableAlias,
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:run_script"],
          addApprovedScripts: [{ path: trainPy, label: "train_long.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 25, projectLimit: 25, taskLimit: 12, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 180, projectLimit: 180, taskLimit: 30, safetyMargin: 0 },
            maxConcurrentRuntimes: 1,
            allowedHardware: ["cpu", "t4"],
            windowsExecutionVerified: true,
          },
        },
      });
      {
        const seedDb = new HubDatabase(dataDir);
        recordControlledVerificationEvidenceForTest(seedDb, {
          projectId,
          accountAlias: bindableAlias,
          executablePath: fakeCliScriptPath,
          cliVersion: "0.8.1",
          verificationMode: "controlled_fake_cli",
        });
        seedDb.close();
      }
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      // --- Part A: pause_project MUST NOT interrupt running Colab long job; downstream step stays paused! ---
      const pausePlan = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "暂停不中断在途长任务监管测试",
              steps: [
                {
                  stepId: "s_running_long",
                  title: "在途长任务",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  colabJobMode: "long_smoke_trial",
                  scriptId,
                  hardware: "t4",
                  maxDurationMinutes: 12,
                  cuRateUpperBound: 2.0,
                  expectedTotalEpochs: 3,
                  heartbeatIntervalMs: 50,
                },
                {
                  stepId: "s_downstream_blocked",
                  title: "后续待暂停步骤",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  scriptId,
                  hardware: "cpu",
                  maxDurationMinutes: 5,
                  cuRateUpperBound: 1.0,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;
      assert.equal(pausePlan.canDispatch, true);

      const subPause = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: pausePlan.planId,
          policyVersion,
          requestKey: "t10-stdio-pause-1",
          dispatchMode: "async",
        },
      });
      const pauseJobId = (subPause.structuredContent as { result: { job: JobDetailView } }).result.job.jobId;

      await waitForJobCondition(
        client,
        projectId,
        pauseJobId,
        (j) =>
          j.steps[0]?.colabLongJob?.supervisionState === "running" &&
          (j.steps[0]?.colabLongJob?.currentEpoch ?? 0) >= 1,
      );

      const statusNow = (await client.callTool({ name: "hub_status", arguments: { projectId } }))
        .structuredContent as unknown as HubSnapshot;

      const pauseRes = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "pause_project",
          projectId,
          expectedVersion: statusNow.tasks.projectControl.controlVersion,
          reason: "暂停后续派发但保留在途长任务监管",
        },
      });
      assert.equal(pauseRes.isError, false);

      const pausedDone = await waitForJobCondition(
        client,
        projectId,
        pauseJobId,
        (j) => j.status === "paused" && j.steps[0]?.status === "completed",
      );
      assert.equal(pausedDone.steps[0]?.colabLongJob?.trainingReportKind, "smoke_trial_passed");
      assert.equal(pausedDone.steps[0]?.colabLongJob?.releaseEvidence?.verified, true);
      assert.ok(
        pausedDone.steps[0]?.colabLongJob?.pausePreservesSupervisionNote?.includes("继续保持心跳监控"),
      );
      assert.equal(pausedDone.steps[1]?.status, "paused");
      assert.equal(pausedDone.steps[1]?.attemptCount, 0);

      // Resume project for Part B
      const statusPaused = (await client.callTool({ name: "hub_status", arguments: { projectId } }))
        .structuredContent as unknown as HubSnapshot;
      await client.callTool({
        name: "hub_control",
        arguments: {
          action: "resume_project",
          projectId,
          expectedVersion: statusPaused.tasks.projectControl.controlVersion,
          reason: "恢复派发进行休眠跳变验收",
        },
      });

      // --- Part B: Real Sleep / Wall-Clock Jump via AI_HUB_TEST_CLOCK_OFFSET_FILE ---
      writeFakeState(
        stateFile,
        createFakeState({
          behaviors: {
            longJob: {
              enabled: true,
              totalEpochs: 6,
              stepsPerEpoch: 20,
              epochDelayMs: 220,
              checkpointEveryEpochs: 1,
              cuPerEpoch: 0.01,
              holdMsAfterEpochs: 3000,
            },
          },
        }),
      );

      const sleepPlan = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "休眠时钟跳变唤醒优先核查 sessions 测试",
              steps: [
                {
                  stepId: "s_sleep_jump",
                  title: "休眠跳变长任务",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  colabJobMode: "long_full_training",
                  scriptId,
                  hardware: "t4",
                  maxDurationMinutes: 10,
                  cuRateUpperBound: 2.0,
                  provisionMarginMinutes: 1,
                  downloadMarginMinutes: 1,
                  reclaimMarginMinutes: 2,
                  expectedTotalEpochs: 6,
                  heartbeatIntervalMs: 50,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;

      const subSleep = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: sleepPlan.planId,
          policyVersion,
          requestKey: "t10-stdio-sleep-jump",
          dispatchMode: "async",
        },
      });
      const sleepJobId = (subSleep.structuredContent as { result: { job: JobDetailView } }).result.job.jobId;

      await waitForJobCondition(
        client,
        projectId,
        sleepJobId,
        (j) => Boolean(j.steps[0]?.colabLongJob?.latestCheckpoint),
      );

      // Inject +8m 30s sleep/clock jump (crosses proactiveStopAt = 7m & sleepJumpThreshold = 30s!)
      fs.writeFileSync(
        clockOffsetFile,
        JSON.stringify({ offsetMs: 8 * 60_000 + 30_000 }),
        "utf-8",
      );

      const sleepFinished = await waitForJobCondition(
        client,
        projectId,
        sleepJobId,
        (j) => j.status === "completed",
      );
      const sleepMon = sleepFinished.steps[0]!.colabLongJob!;
      assert.equal(sleepMon.clockJumpDetected, true);
      assert.equal(sleepMon.stopTriggerReason, "sleep_clock_jump");
      assert.equal(sleepMon.trainingReportKind, "interrupted_checkpoint_recovered");
      assert.equal(sleepMon.releaseEvidence?.verified, true);
      assert.ok(sleepMon.latestCheckpoint?.digestMatched);

      const stateAfterSleep = readFakeState(stateFile);
      assert.equal(countLoggedCommands(stateAfterSleep, "new"), 1, "MUST NOT double-provision after sleep wake");
      assert.equal(countLoggedCommands(stateAfterSleep, "stop"), 1);
      assert.equal(stateAfterSleep.sessions.length, 2);
      assert.equal(stateAfterSleep.unrelatedSessionsStopped, 0);
    } finally {
      await transport.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("enforces bounded teardown on ENOSPC disk_full AND survives real MCP server restart with backend sessions check first & persistent RELEASE_PENDING alert", async () => {
    const rootDir = createTempDir("ai-hub-t10-stdio-disk-restart-");
    const dataDir = path.join(rootDir, "data");
    const cwd = path.join(rootDir, "home");
    const workspace = path.join(rootDir, "ws-disk-restart");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    const trainPy = path.join(scriptsDir, "train_faults.py");
    fs.writeFileSync(trainPy, "print('fault-recovery-train')\n", "utf-8");

    const stateFile = path.join(rootDir, "fake-colab-state.json");
    writeFakeState(
      stateFile,
      createFakeState({
        behaviors: {
          downloadDiskFullAfterN: 1, // ckpt 1 succeeds, ckpt 2 hits ENOSPC!
          longJob: {
            enabled: true,
            totalEpochs: 4,
            stepsPerEpoch: 10,
            epochDelayMs: 120,
            checkpointEveryEpochs: 1,
            cuPerEpoch: 0.1,
          },
        },
      }),
    );

    const sharedEnv = {
      AI_HUB_COLAB_CLI_PATH: fakeCliScriptPath,
      AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
      AI_HUB_COLAB_TARGET_PLATFORM: "win32",
      AI_HUB_COLAB_HEARTBEAT_MS: "50",
      AI_HUB_COLAB_BOUNDED_DOWNLOAD_MS: "900",
      FAKE_COLAB_STATE_FILE: stateFile,
    };

    let projectId = "";
    let policyVersion = 0;
    let scriptId = "";
    let stickyJobId = "";

    // --- Server Instance #1: Disk-full bounded teardown + RELEASE_PENDING creation ---
    const srv1 = await connectServer(dataDir, cwd, "antigravity-t10-srv1", sharedEnv);
    try {
      const openRes = await srv1.client.callTool({
        name: "hub_open",
        arguments: {
          workspacePath: workspace,
          projectAlias: "磁盘不足与进程重启验收",
          sessionId: "sess-t10-dr",
        },
      });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      projectId = openSnap.activeProject!.projectId;
      const bindableAlias = derivePolicyBindableAccountAlias(
        openSnap.platforms.find((p) => p.id === "colab")!.accountAlias,
        "Colab重启验收主号",
      );

      const pol = await proposeAndConfirmPolicy(srv1.client, {
        projectId,
        sessionId: "sess-t10-dr",
        reason: "核准磁盘不足与重启对账验收策略",
        changes: {
          accountAlias: bindableAlias,
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:run_script"],
          addApprovedScripts: [{ path: trainPy, label: "train_faults.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 25, projectLimit: 25, taskLimit: 10, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 180, projectLimit: 180, taskLimit: 30, safetyMargin: 0 },
            maxConcurrentRuntimes: 1,
            allowedHardware: ["cpu", "t4"],
            windowsExecutionVerified: true,
          },
        },
      });
      {
        const seedDb = new HubDatabase(dataDir);
        recordControlledVerificationEvidenceForTest(seedDb, {
          projectId,
          accountAlias: bindableAlias,
          executablePath: fakeCliScriptPath,
          cliVersion: "0.8.1",
          verificationMode: "controlled_fake_cli",
        });
        seedDb.close();
      }
      policyVersion = pol.policyVersion;
      scriptId = pol.snapshot.policy.approvedScripts[0]!.scriptId;

      // Case A: ENOSPC disk_full on 2nd checkpoint -> MUST stop & verify runtime within bounded window!
      const diskPlan = (
        (
          await srv1.client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "磁盘不足绝不无限占用算力测试",
              steps: [
                {
                  stepId: "s_disk_full",
                  title: "磁盘不足受限回收",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  colabJobMode: "long_full_training",
                  scriptId,
                  hardware: "t4",
                  maxDurationMinutes: 12,
                  cuRateUpperBound: 2.0,
                  expectedTotalEpochs: 4,
                  heartbeatIntervalMs: 50,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;

      const t0 = Date.now();
      const diskSub = await srv1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: diskPlan.planId,
          policyVersion,
          requestKey: "t10-stdio-disk-full",
        },
      });
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 8_000, `Disk-full bounded teardown took too long: ${elapsedMs}ms`);

      const diskJob = (diskSub.structuredContent as { result: { job: JobDetailView } }).result.job;
      const diskMon = diskJob.steps[0]!.colabLongJob!;
      assert.equal(diskMon.downloadFailureBoundedTeardown, true);
      assert.equal(diskMon.releaseEvidence?.verified, true, "VM MUST be stopped & verified despite ENOSPC!");
      assert.equal(diskMon.trainingReportKind, "interrupted_checkpoint_recovered");
      const savedOk = diskMon.checkpoints.filter((c) => c.archiveStatus === "archived_verified");
      const failedDisk = diskMon.checkpoints.filter((c) => c.archiveStatus === "disk_full");
      assert.ok(savedOk.length >= 1, "Prior valid checkpoint MUST remain intact");
      assert.ok(failedDisk.length >= 1, "disk_full failure MUST be recorded");

      const stateAfterDisk = readFakeState(stateFile);
      assert.equal(countLoggedCommands(stateAfterDisk, "stop"), 1);
      assert.equal(stateAfterDisk.sessions.length, 2);
      assert.equal(stateAfterDisk.unrelatedSessionsStopped, 0);

      // Case B: Create a RELEASE_PENDING long job, then simulate MCP server exit/crash!
      writeFakeState(
        stateFile,
        createFakeState({
          sessions: [],
          overrideBurnRate: 0,
          behaviors: {
            stopLeavesRuntimeAlive: true,
            longJob: {
              enabled: true,
              totalEpochs: 2,
              stepsPerEpoch: 10,
              epochDelayMs: 90,
              checkpointEveryEpochs: 1,
              cuPerEpoch: 0.1,
            },
          },
        }),
      );

      const stickyPlan = (
        (
          await srv1.client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "MCP 进程重启后核实原长任务实例与持续告警测试",
              steps: [
                {
                  stepId: "s_restart_sticky",
                  title: "重启待释放长任务",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  colabJobMode: "long_smoke_trial",
                  scriptId,
                  hardware: "t4",
                  maxDurationMinutes: 12,
                  cuRateUpperBound: 2.0,
                  expectedTotalEpochs: 2,
                  heartbeatIntervalMs: 50,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;

      const stickySub = await srv1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: stickyPlan.planId,
          policyVersion,
          requestKey: "t10-stdio-restart-sticky",
        },
      });
      const stickyJob = (stickySub.structuredContent as { result: { job: JobDetailView } }).result.job;
      stickyJobId = stickyJob.jobId;
      assert.equal(stickyJob.status, "reconciling");
      assert.equal(stickyJob.blockedCode, HUB_ERROR_CODES.RELEASE_PENDING);
      assert.equal(stickyJob.steps[0]!.colabLongJob?.supervisionState, "release_pending");
    } finally {
      await srv1.transport.close();
    }

    // Record CLI command counts before Server Instance #2 boots!
    const beforeBootState = readFakeState(stateFile);
    const newBeforeBoot = countLoggedCommands(beforeBootState, "new");
    const execBeforeBoot = countLoggedCommands(beforeBootState, "exec");
    const sessionsBeforeBoot = countLoggedCommands(beforeBootState, "sessions");

    // --- Server Instance #2 (Cold Restart against SAME dataDir!) ---
    const srv2 = await connectServer(dataDir, cwd, "antigravity-t10-srv2", sharedEnv);
    try {
      const open2 = await srv2.client.callTool({
        name: "hub_open",
        arguments: {
          workspacePath: workspace,
          projectAlias: "磁盘不足与进程重启验收",
          sessionId: "sess-t10-dr-2",
        },
      });
      const snap2 = open2.structuredContent as unknown as HubSnapshot;

      // Backend sessions MUST have been queried FIRST on startup, with 0 new VM creations and 0 re-execs!
      const afterBootState = readFakeState(stateFile);
      assert.ok(
        countLoggedCommands(afterBootState, "sessions") > sessionsBeforeBoot,
        "Cold restart MUST query backend sessions FIRST!",
      );
      assert.equal(
        countLoggedCommands(afterBootState, "new"),
        newBeforeBoot,
        "Cold restart MUST NEVER create a second VM!",
      );
      assert.equal(
        countLoggedCommands(afterBootState, "exec"),
        execBeforeBoot,
        "Cold restart MUST NEVER re-run script!",
      );

      // RELEASE_PENDING alert MUST persist across process restart and NOT camouflage zero burn rate!
      const colabCard = snap2.platforms.find((p) => p.id === "colab")!;
      assert.ok(
        colabCard.colabReleasePendingAlerts && colabCard.colabReleasePendingAlerts.length >= 1,
        "RELEASE_PENDING alert MUST persist across MCP server restart!",
      );
      const burnMetric = colabCard.metrics.find((m) => m.key === "burn_rate")!;
      assert.notEqual(burnMetric.value, 0, "Restarted server MUST NOT camouflage burn rate as 0!");
      assert.ok(
        burnMetric.displayValue.includes("待释放核实"),
        `Burn rate MUST NOT camouflage as 0 during RELEASE_PENDING; got: ${burnMetric.displayValue}`,
      );

      // Now simulate user manually stopping the VM in official Colab UI -> run reconcile!
      const cleared = readFakeState(stateFile);
      cleared.sessions = [];
      cleared.behaviors.stopLeavesRuntimeAlive = false;
      writeFakeState(stateFile, cleared);

      const recRes = await srv2.client.callTool({
        name: "hub_control",
        arguments: {
          action: "reconcile",
          projectId,
          jobId: stickyJobId,
          reason: "已在 Colab 官方页面手动停机，重启后复核后端 sessions 释放状态",
        },
      });
      assert.equal(recRes.isError, false, `Reconcile failed: ${getTextContent(recRes)}`);
      const recPayload = recRes.structuredContent as {
        result: HubControlResult;
        snapshot: HubSnapshot;
      };
      assert.equal(recPayload.result.job?.status, "completed");
      assert.equal(recPayload.result.regenerateCount, 0);
      assert.equal(recPayload.result.job?.steps[0]?.colabLongJob?.releaseEvidence?.verified, true);
      assert.equal(
        (recPayload.snapshot.platforms.find((p) => p.id === "colab")?.colabReleasePendingAlerts ?? [])
          .length,
        0,
        "RELEASE_PENDING alert should clear ONLY once backend sessions confirms release",
      );

      const finalState = readFakeState(stateFile);
      assert.equal(countLoggedCommands(finalState, "new"), newBeforeBoot);
      assert.equal(countLoggedCommands(finalState, "exec"), execBeforeBoot);
    } finally {
      await srv2.transport.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
