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
    newTimeoutAfterCreate?: boolean;
    newTimeoutWithoutCreate?: boolean;
    execDelayMs?: number;
    execFailExitCode?: number;
    downloadFailFirstN?: number;
    stopFailExitCode?: number;
    stopLeavesRuntimeAlive?: boolean;
  };
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeState(overrides: Partial<FakeColabState> = {}): FakeColabState {
  return {
    version: "0.8.1",
    email: "stdio.colab.user@example.test",
    authProvider: "oauth2",
    balanceCu: 48.0,
    burnRatePerActive: 1.96,
    execCuDeduction: 0.25,
    nextEndpointSeq: 1,
    overrideBurnRate: null,
    sessions: [
      {
        sessionName: "external-research-nb",
        endpoint: "m-s-stdio-ext1",
        hardware: "T4",
        machineShape: "Standard",
        variant: "GPU",
        hasLocalRecord: true,
        isUnrelated: true,
        statusText: "IDLE",
      },
      {
        sessionName: "external-cpu-scratch",
        endpoint: "m-s-stdio-ext2",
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

describe("T09 Bundled Stdio Integration: Controlled Colab Short-Job Execution, Dedup, Redownload, Forced Release & Restart Persistence", () => {
  it("enforces Windows unverified gate then executes full 5-step short job via isolated fake CLI subprocesses, verifies disk output SHA-256, and preserves unrelated sessions with zero leaks", async () => {
    const rootDir = createTempDir("ai-hub-t09-stdio-e2e-");
    const dataDir = path.join(rootDir, "data");
    const cwd = path.join(rootDir, "home");
    const workspace = path.join(rootDir, "ws-colab-e2e");
    const inputsDir = path.join(workspace, "inputs");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    const inputCsv = path.join(inputsDir, "batch.csv");
    const shortScript = path.join(scriptsDir, "short_probe.py");
    fs.writeFileSync(inputCsv, "id,val\n1,alpha\n2,beta\n", "utf-8");
    fs.writeFileSync(shortScript, "print('colab-short-probe')\n", "utf-8");

    const stateFile = path.join(rootDir, "fake-colab-state.json");
    writeFakeState(stateFile, createFakeState());

    const { client, transport } = await connectServer(dataDir, cwd, "antigravity-t09-e2e", {
      AI_HUB_COLAB_CLI_PATH: fakeCliScriptPath,
      AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
      AI_HUB_COLAB_TARGET_PLATFORM: "win32",
      FAKE_COLAB_STATE_FILE: stateFile,
    });

    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: {
          workspacePath: workspace,
          projectAlias: "Colab受控短任务集成项目",
          sessionId: "sess-t09-e2e",
        },
      });
      assert.equal(openRes.isError, false);
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;
      const colabCardInitial = openSnap.platforms.find((p) => p.id === "colab")!;
      assert.equal(colabCardInitial.capabilityLevel, "readonly");
      assert.equal(colabCardInitial.colabCalibration?.windowsExecutionVerified, false);

      const bindableAlias = derivePolicyBindableAccountAlias(
        colabCardInitial.accountAlias,
        "Colab集成主号",
      );

      // Step 1: Authorize policy WITHOUT windowsExecutionVerified
      const { snapshot: snapV1 } = await proposeAndConfirmPolicy(client, {
        projectId,
        sessionId: "sess-t09-e2e",
        reason: "配置预算、素材与脚本但暂不放行 Windows 执行",
        changes: {
          accountAlias: bindableAlias,
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:inspect", "colab:run_script"],
          addAllowedInputDirs: [{ path: inputsDir, label: "测试输入目录" }],
          addApprovedScripts: [{ path: shortScript, label: "short_probe.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 12, projectLimit: 12, taskLimit: 6, safetyMargin: 0.5 },
            durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
            maxConcurrentRuntimes: 1,
            allowedHardware: ["cpu", "t4"],
            windowsExecutionVerified: false,
            minReclaimMarginMinutes: 2,
          },
        },
      });
      const scriptId = snapV1.policy.approvedScripts[0]!.scriptId;

      // Windows unverified gate MUST block plan with READ_ONLY_BLOCKED and zero `new` CLI calls
      const blockedPlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "未核验 Windows 执行前的受控尝试",
          steps: [
            {
              stepId: "s_win_blocked",
              title: "受拦短脚本",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "t4",
              maxDurationMinutes: 8,
              reclaimMarginMinutes: 2,
              cuRateUpperBound: 2.0,
              inputs: [inputCsv],
            },
          ],
        },
      });
      const blockedPlan = (blockedPlanRes.structuredContent as { plan: PlanPreviewResult }).plan;
      assert.equal(blockedPlan.canDispatch, false);
      assert.ok(blockedPlan.blockers.some((b) => b.code === HUB_ERROR_CODES.READ_ONLY_BLOCKED));
      assert.equal(countLoggedCommands(readFakeState(stateFile), "new"), 0);

      // Step 2: Human confirms windowsExecutionVerified=true via trusted app confirmation
      const { policyVersion: v2 } = await proposeAndConfirmPolicy(client, {
        projectId,
        sessionId: "sess-t09-e2e",
        reason: "本人完成受监督最小校准，核准 Windows 受控短任务执行",
        changes: {
          colab: {
            windowsExecutionVerified: true,
          },
        },
      });
      // Issue #81 Stage 02: Seed authentic controlled_fake_cli R08 evidence (manual boolean alone never unlocks!)
      const seedDb = new HubDatabase(dataDir);
      recordControlledVerificationEvidenceForTest(seedDb, {
        projectId,
        accountAlias: bindableAlias,
        executablePath: fakeCliScriptPath,
        cliVersion: "0.8.1",
        verificationMode: "controlled_fake_cli",
      });
      seedDb.close();
      const pollAfterEvidence = await client.callTool({
        name: "hub_app_poll",
        arguments: { sessionId: "sess-t09-e2e", refresh: true },
      });
      const snapV2 = (pollAfterEvidence.structuredContent as { snapshot?: HubSnapshot }).snapshot
        ?? (pollAfterEvidence.structuredContent as unknown as HubSnapshot);
      const colabAfterEv = snapV2.platforms.find((p) => p.id === "colab");
      assert.equal(
        colabAfterEv?.capabilityLevel,
        "supervised_exec",
        `Expected supervised_exec, got ${colabAfterEv?.capabilityLevel} (conn=${colabAfterEv?.connectionStatus}, elig=${JSON.stringify(colabAfterEv?.colabStartEligibility)})`,
      );

      // Step 3: Plan & submit full 5-step Colab short job
      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "执行一次受控 Colab T4 短任务并核验后端释放",
          steps: [
            {
              stepId: "s_short_run",
              title: "Colab 短任务标准五步",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "t4",
              maxDurationMinutes: 10,
              reclaimMarginMinutes: 2,
              cuRateUpperBound: 2.0,
              inputs: [inputCsv],
            },
          ],
        },
      });
      const plan = (planRes.structuredContent as { plan: PlanPreviewResult }).plan;
      assert.equal(plan.canDispatch, true, `Plan blocked unexpectedly: ${getTextContent(planRes)}`);
      assert.equal(countLoggedCommands(readFakeState(stateFile), "new"), 0, "hub_plan MUST have 0 side effects");

      const submitRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: plan.planId,
          policyVersion: v2,
          requestKey: "t09-stdio-e2e-run-1",
        },
      });
      assert.equal(submitRes.isError, false, `hub_submit failed: ${getTextContent(submitRes)}`);
      const submitText = getTextContent(submitRes);
      assert.equal(
        detectSensitivePatterns(submitText).length,
        0,
        `Sensitive leak in submit text: ${submitText}`,
      );
      assert.equal(
        submitText.includes("stdio.colab.user@example.test"),
        false,
        "Raw email must NEVER appear in MCP response",
      );

      const submitPayload = submitRes.structuredContent as {
        result: { job: JobDetailView };
        snapshot: HubSnapshot;
      };
      const job = submitPayload.result.job;
      assert.equal(job.status, "completed");
      assert.equal(job.safetyAudit.executionMode, "real");
      assert.ok(job.safetyAudit.externalRealCalls >= 1);

      const shortJob = job.steps[0]?.colabShortJob;
      assert.ok(shortJob, "Expected colabShortJob summary on step");
      assert.equal(shortJob.status, "released_verified");
      assert.equal(shortJob.execCount, 1);
      assert.match(shortJob.sessionName, /^aihub-/);
      assert.equal(shortJob.releaseEvidence?.verified, true);
      assert.equal(shortJob.releaseEvidence?.unrelatedSessionsPreservedCount, 2);
      assert.deepEqual(
        shortJob.phases.map((p) => p.phase),
        ["prepare", "provision", "upload", "exec", "download", "release_verify"],
      );
      assert.ok(shortJob.phases.every((p) => p.status === "completed"));

      // Verify artifact on workspace disk is readable & SHA-256 exact match
      const artifact = job.artifacts[0];
      assert.ok(artifact?.relativePath, "Expected downloaded artifact");
      const diskPath = path.join(workspace, artifact.relativePath);
      assert.equal(fs.existsSync(diskPath), true);
      const bytes = fs.readFileSync(diskPath);
      const actualSha = crypto.createHash("sha256").update(bytes).digest("hex");
      assert.equal(actualSha, artifact.sha256);
      const parsedOutput = JSON.parse(bytes.toString("utf-8")) as {
        ok: boolean;
        uploadedInputs: Array<{ fileName: string }>;
      };
      assert.equal(parsedOutput.ok, true);
      assert.equal(parsedOutput.uploadedInputs.length, 1);

      // Verify fake backend command sequence & unrelated session protection
      const finalFakeState = readFakeState(stateFile);
      assert.equal(countLoggedCommands(finalFakeState, "new"), 1);
      assert.equal(countLoggedCommands(finalFakeState, "upload"), 1);
      assert.equal(countLoggedCommands(finalFakeState, "exec"), 1);
      assert.equal(countLoggedCommands(finalFakeState, "download"), 1);
      assert.equal(countLoggedCommands(finalFakeState, "stop"), 1);
      assert.equal(finalFakeState.sessions.length, 2, "Both unrelated sessions MUST stay intact");
      assert.equal(finalFakeState.unrelatedSessionsStopped, 0);

      // Verify synchronized snapshot also contains zero sensitive leaks
      const snapJson = JSON.stringify(submitPayload.snapshot);
      assert.equal(detectSensitivePatterns(snapJson).length, 0);
      assert.equal(snapJson.includes("stdio.colab.user@example.test"), false);
    } finally {
      await transport.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("handles creation timeout dedup, download-only redownload without re-exec, and forced teardown across script failure, exec timeout, and mid-run cancel", async () => {
    const rootDir = createTempDir("ai-hub-t09-stdio-faults-");
    const dataDir = path.join(rootDir, "data");
    const cwd = path.join(rootDir, "home");
    const workspace = path.join(rootDir, "ws-colab-faults");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    const shortScript = path.join(scriptsDir, "short_faults.py");
    fs.writeFileSync(shortScript, "print('fault-tolerance-check')\n", "utf-8");

    const stateFile = path.join(rootDir, "fake-colab-state.json");
    writeFakeState(
      stateFile,
      createFakeState({
        behaviors: {
          newTimeoutAfterCreate: true,
          downloadFailFirstN: 1,
        },
      }),
    );

    const { client, transport } = await connectServer(dataDir, cwd, "antigravity-t09-faults", {
      AI_HUB_COLAB_CLI_PATH: fakeCliScriptPath,
      AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
      AI_HUB_COLAB_TARGET_PLATFORM: "win32",
      AI_HUB_COLAB_PROVISION_TIMEOUT_MS: "900",
      AI_HUB_COLAB_EXEC_TIMEOUT_MS: "5000",
      FAKE_COLAB_STATE_FILE: stateFile,
    });

    try {
      const openRes = await client.callTool({
        name: "hub_open",
        arguments: {
          workspacePath: workspace,
          projectAlias: "Colab容错与回收测试",
          sessionId: "sess-t09-faults",
        },
      });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;
      const bindableAlias = derivePolicyBindableAccountAlias(
        openSnap.platforms.find((p) => p.id === "colab")!.accountAlias,
        "Colab容错主号",
      );

      const { policyVersion: v1, snapshot: snapV1 } = await proposeAndConfirmPolicy(client, {
        projectId,
        sessionId: "sess-t09-faults",
        reason: "授权 Colab 容错与异常回收测试策略",
        changes: {
          accountAlias: bindableAlias,
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:run_script"],
          addApprovedScripts: [{ path: shortScript, label: "short_faults.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 6, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 120, projectLimit: 120, taskLimit: 20, safetyMargin: 0 },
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

      // Case 1: Creation timeout dedup + transient download retry + workspace disk_full -> redownload_artifact without re-exec
      const planDedupRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "创建超时查重与落盘失败只补下载不重跑",
          steps: [
            {
              stepId: "s_dedup_redl",
              title: "查重与补下载",
              platform: "colab",
              action: "colab:run_script",
              executionChannel: "colab_cli",
              scriptId,
              hardware: "cpu",
              maxDurationMinutes: 8,
              cuRateUpperBound: 1.0,
            },
          ],
        },
      });
      const planDedup = (planDedupRes.structuredContent as { plan: PlanPreviewResult }).plan;
      assert.equal(planDedup.canDispatch, true);

      const subDedupRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: planDedup.planId,
          policyVersion: v1,
          requestKey: "t09-stdio-dedup-diskfull",
          simulation: {
            stepOverrides: {
              s_dedup_redl: {
                artifactWriteFailure: "disk_full",
              },
            },
          },
        },
      });
      const dedupJob = (subDedupRes.structuredContent as { result: { job: JobDetailView } }).result.job;
      assert.equal(dedupJob.status, "reconciling");
      assert.equal(dedupJob.blockedCode, HUB_ERROR_CODES.ADAPTER_UNAVAILABLE);
      assert.equal(dedupJob.artifacts[0]?.downloadStatus, "failed");
      assert.equal(dedupJob.steps[0]?.colabShortJob?.releaseEvidence?.verified, true);

      const stateAfterDedup = readFakeState(stateFile);
      assert.equal(countLoggedCommands(stateAfterDedup, "new"), 1, "Timeout dedup MUST NOT double-provision!");
      assert.equal(countLoggedCommands(stateAfterDedup, "exec"), 1, "Script exec MUST run strictly once!");
      assert.equal(countLoggedCommands(stateAfterDedup, "download"), 2, "Download retry ran without re-exec");
      assert.equal(countLoggedCommands(stateAfterDedup, "stop"), 1);
      assert.equal(stateAfterDedup.sessions.length, 2);
      assert.equal(stateAfterDedup.unrelatedSessionsStopped, 0);

      // Redownload original output -> MUST NOT re-execute `exec`!
      const artId = dedupJob.artifacts[0]!.artifactId;
      const redlRes = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "redownload_artifact",
          projectId,
          jobId: dedupJob.jobId,
          artifactId: artId,
          reason: "清理磁盘后仅补下载原输出",
        },
      });
      assert.equal(redlRes.isError, false, `redownload_artifact failed: ${getTextContent(redlRes)}`);
      const redlCtrl = (redlRes.structuredContent as { result: HubControlResult }).result;
      assert.equal(redlCtrl.job?.status, "completed");
      assert.equal(redlCtrl.regenerateCount, 0);

      const stateAfterRedl = readFakeState(stateFile);
      assert.equal(countLoggedCommands(stateAfterRedl, "exec"), 1, "redownload_artifact MUST NEVER re-run exec!");
      const restoredPath = path.join(workspace, redlCtrl.job!.artifacts[0]!.relativePath);
      assert.equal(fs.existsSync(restoredPath), true);
      const restoredSha = crypto.createHash("sha256").update(fs.readFileSync(restoredPath)).digest("hex");
      assert.equal(restoredSha, redlCtrl.job!.artifacts[0]!.sha256);

      // Case 2: Script failure -> MUST stop + verify sessions without touching unrelated sessions
      const stFail = createFakeState({
        behaviors: { execFailExitCode: 2 },
      });
      writeFakeState(stateFile, stFail);

      const planFail = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "脚本报错强制回收测试",
              steps: [
                {
                  stepId: "s_script_fail",
                  title: "报错脚本",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  scriptId,
                  hardware: "t4",
                  maxDurationMinutes: 8,
                  cuRateUpperBound: 2.0,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;

      const subFail = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: planFail.planId,
          policyVersion: v1,
          requestKey: "t09-stdio-script-fail",
        },
      });
      const failJob = (subFail.structuredContent as { result: { job: JobDetailView } }).result.job;
      assert.equal(failJob.status, "failed");
      assert.equal(failJob.steps[0]?.colabShortJob?.releaseEvidence?.verified, true);
      const afterFail = readFakeState(stateFile);
      assert.equal(countLoggedCommands(afterFail, "stop"), 1);
      assert.equal(afterFail.sessions.length, 2);
      assert.equal(afterFail.unrelatedSessionsStopped, 0);

      // Case 3: Mid-run cancel_job -> MUST stop + verify sessions without touching unrelated sessions
      writeFakeState(
        stateFile,
        createFakeState({
          behaviors: { execDelayMs: 4000 },
        }),
      );

      const planCancel = (
        (
          await client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "运行中取消强制回收测试",
              steps: [
                {
                  stepId: "s_mid_cancel",
                  title: "运行中可取消脚本",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  scriptId,
                  hardware: "t4",
                  maxDurationMinutes: 8,
                  cuRateUpperBound: 2.0,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;

      const subCancel = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: planCancel.planId,
          policyVersion: v1,
          requestKey: "t09-stdio-mid-cancel",
          dispatchMode: "async",
        },
      });
      const cancelJobId = (subCancel.structuredContent as { result: { job: JobDetailView } }).result.job.jobId;

      // Wait until fake CLI receives `exec`
      const waitDeadline = Date.now() + 5000;
      while (Date.now() < waitDeadline) {
        const st = readFakeState(stateFile);
        if (countLoggedCommands(st, "exec") >= 1) {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(countLoggedCommands(readFakeState(stateFile), "exec") >= 1, "Expected exec to start");

      const liveJobRes = await client.callTool({
        name: "hub_jobs",
        arguments: { projectId, jobId: cancelJobId },
      });
      const liveJob = (liveJobRes.structuredContent as { job: JobDetailView }).job;

      const cancelRes = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "cancel_job",
          projectId,
          jobId: cancelJobId,
          expectedVersion: liveJob.controlVersion,
          reason: "集成测试中途取消强制回收",
        },
      });
      assert.equal(cancelRes.isError, false, `cancel_job failed: ${getTextContent(cancelRes)}`);

      // Wait until job reaches cancelled terminal state with verified release
      const finishDeadline = Date.now() + 6000;
      let cancelledJob: JobDetailView | undefined;
      while (Date.now() < finishDeadline) {
        const pollJob = await client.callTool({
          name: "hub_jobs",
          arguments: { projectId, jobId: cancelJobId },
        });
        cancelledJob = (pollJob.structuredContent as { job: JobDetailView }).job;
        if (cancelledJob.status === "cancelled") {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(cancelledJob?.status, "cancelled");
      assert.equal(cancelledJob?.steps[0]?.colabShortJob?.releaseEvidence?.verified, true);
      const afterCancel = readFakeState(stateFile);
      assert.equal(countLoggedCommands(afterCancel, "stop"), 1);
      assert.equal(afterCancel.sessions.length, 2);
      assert.equal(afterCancel.unrelatedSessionsStopped, 0);
    } finally {
      await transport.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("persists RELEASE_PENDING alert across real MCP server restart without camouflaging completion or zero burn rate, and clears only after backend sessions confirms release", async () => {
    const rootDir = createTempDir("ai-hub-t09-stdio-restart-");
    const dataDir = path.join(rootDir, "data");
    const cwd = path.join(rootDir, "home");
    const workspace = path.join(rootDir, "ws-colab-restart");
    const scriptsDir = path.join(workspace, "scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(scriptsDir, { recursive: true });

    const shortScript = path.join(scriptsDir, "short_sticky.py");
    fs.writeFileSync(shortScript, "print('sticky-release-check')\n", "utf-8");

    const stateFile = path.join(rootDir, "fake-colab-state.json");
    writeFakeState(
      stateFile,
      createFakeState({
        sessions: [], // zero unrelated sessions so burn rate would look like 0 if camouflaged
        behaviors: {
          stopLeavesRuntimeAlive: true,
        },
      }),
    );

    const sharedEnv = {
      AI_HUB_COLAB_CLI_PATH: fakeCliScriptPath,
      AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
      AI_HUB_COLAB_TARGET_PLATFORM: "win32",
      FAKE_COLAB_STATE_FILE: stateFile,
    };

    let projectId = "";
    let jobId = "";

    // Process 1: trigger RELEASE_PENDING
    const proc1 = await connectServer(dataDir, cwd, "antigravity-t09-proc1", sharedEnv);
    try {
      const openRes = await proc1.client.callTool({
        name: "hub_open",
        arguments: {
          workspacePath: workspace,
          projectAlias: "Colab跨重启待释放告警项目",
          sessionId: "sess-t09-restart",
        },
      });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      projectId = openSnap.activeProject!.projectId;
      const bindableAlias = derivePolicyBindableAccountAlias(
        openSnap.platforms.find((p) => p.id === "colab")!.accountAlias,
        "Colab重启主号",
      );

      const { policyVersion: v1, snapshot: snapV1 } = await proposeAndConfirmPolicy(proc1.client, {
        projectId,
        sessionId: "sess-t09-restart",
        reason: "授权跨重启 RELEASE_PENDING 核验策略",
        changes: {
          accountAlias: bindableAlias,
          allowedPlatforms: ["colab"],
          allowedActions: ["colab:run_script"],
          addApprovedScripts: [{ path: shortScript, label: "short_sticky.py", platform: "colab" }],
          colab: {
            cu: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 5, safetyMargin: 0 },
            durationMinutes: { accountCycleLimit: 60, projectLimit: 60, taskLimit: 20, safetyMargin: 0 },
            maxConcurrentRuntimes: 1,
            allowedHardware: ["t4"],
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

      const plan = (
        (
          await proc1.client.callTool({
            name: "hub_plan",
            arguments: {
              projectId,
              goal: "停机未证实持续告警跨进程重启测试",
              steps: [
                {
                  stepId: "s_sticky_restart",
                  title: "停机未证实任务",
                  platform: "colab",
                  action: "colab:run_script",
                  executionChannel: "colab_cli",
                  scriptId,
                  hardware: "t4",
                  maxDurationMinutes: 8,
                  cuRateUpperBound: 2.0,
                },
              ],
            },
          })
        ).structuredContent as { plan: PlanPreviewResult }
      ).plan;

      const subRes = await proc1.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: plan.planId,
          policyVersion: v1,
          requestKey: "t09-stdio-sticky-1",
        },
      });
      const job = (subRes.structuredContent as { result: { job: JobDetailView } }).result.job;
      jobId = job.jobId;
      assert.notEqual(job.status, "completed");
      assert.equal(job.status, "reconciling");
      assert.equal(job.blockedCode, HUB_ERROR_CODES.RELEASE_PENDING);
      assert.equal(job.steps[0]?.colabShortJob?.releaseEvidence?.verified, false);
    } finally {
      await proc1.transport.close();
    }

    // Even if usage momentarily reports 0.00/hr across restart, Process 2 MUST NOT camouflage burn rate as 0!
    const stBeforeRestart = readFakeState(stateFile);
    stBeforeRestart.overrideBurnRate = 0;
    writeFakeState(stateFile, stBeforeRestart);

    // Process 2: cold restart on same dataDir
    const proc2 = await connectServer(dataDir, cwd, "antigravity-t09-proc2", sharedEnv);
    try {
      const statusRes = await proc2.client.callTool({
        name: "hub_status",
        arguments: { projectId, refresh: true },
      });
      assert.equal(statusRes.isError, false);
      const snap2 = statusRes.structuredContent as unknown as HubSnapshot;
      const colab2 = snap2.platforms.find((p) => p.id === "colab")!;
      assert.equal(colab2.connectionStatus, "degraded");
      assert.equal(colab2.colabReleasePendingAlerts?.length, 1);
      assert.equal(
        colab2.colabReleasePendingAlerts?.[0]?.officialManageUrl,
        "https://colab.research.google.com/",
      );
      const burn2 = colab2.metrics.find((m) => m.key === "burn_rate")!;
      assert.notEqual(burn2.value, 0, "Restarted server MUST NOT report burn rate 0 while RELEASE_PENDING!");
      assert.ok(burn2.displayValue.includes("待释放核实"));
      assert.ok(snap2.warnings.some((w) => w.includes("RELEASE_PENDING")));

      // Verify persisted job detail after restart is STILL reconciling / RELEASE_PENDING
      const jobRes2 = await proc2.client.callTool({
        name: "hub_jobs",
        arguments: { projectId, jobId },
      });
      const job2 = (jobRes2.structuredContent as { job: JobDetailView }).job;
      assert.equal(job2.status, "reconciling");
      assert.equal(job2.blockedCode, HUB_ERROR_CODES.RELEASE_PENDING);

      // Now clear the runtime from backend sessions (simulating manual stop on Colab web UI) & reconcile
      const cleared = readFakeState(stateFile);
      cleared.sessions = [];
      cleared.behaviors.stopLeavesRuntimeAlive = false;
      writeFakeState(stateFile, cleared);

      const recRes = await proc2.client.callTool({
        name: "hub_control",
        arguments: {
          action: "reconcile",
          projectId,
          jobId,
          reason: "已在官方 Colab 管理页手动终止实例，请求后端复核释放",
        },
      });
      assert.equal(recRes.isError, false, `reconcile failed: ${getTextContent(recRes)}`);
      const recPayload = recRes.structuredContent as {
        result: HubControlResult;
        snapshot: HubSnapshot;
      };
      assert.equal(recPayload.result.job?.status, "completed");
      assert.equal(recPayload.result.job?.steps[0]?.colabShortJob?.releaseEvidence?.verified, true);
      assert.equal(
        recPayload.snapshot.platforms.find((p) => p.id === "colab")?.colabReleasePendingAlerts,
        undefined,
      );
      // Confirm script was NEVER re-executed across restart or reconcile!
      assert.equal(countLoggedCommands(readFakeState(stateFile), "exec"), 1);
    } finally {
      await proc2.transport.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
