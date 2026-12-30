import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { parseColabWhoamiOutput } from "../../src/adapters/colab/parser.js";
import { ProcessColabExecRunner } from "../../src/adapters/colab/exec-runner.js";
import { recordControlledVerificationEvidenceForTest } from "../../src/adapters/colab/start-eligibility.js";
import { HUB_ERROR_CODES, type HubSnapshot } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const fakeCliScriptPath = path.join(repoRoot, "tests", "fixtures", "fake-colab-cli.mjs");

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildIsolatedEnv(root: string, extra: Record<string, string>): Record<string, string> {
  const home = path.join(root, "home");
  const emptyBin = path.join(root, "empty-bin");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(emptyBin, { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k.toLowerCase() !== "path") env[k] = v;
  }
  env.USERPROFILE = home;
  env.HOME = home;
  env.LOCALAPPDATA = home;
  env.APPDATA = home;
  env.PATH = emptyBin;
  return { ...env, ...extra };
}

async function connectServer(env: Record<string, string>, dataDir: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntryPath, `--data-dir=${dataDir}`],
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "V10StdioTest", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}

describe("V10 (#30) Standalone Colab runtime stdio MCP lifecycle & cold restart", () => {
  it("runs zero-spend preview, script-less T4+highMem launch, early-stop confirmation, RELEASE_PENDING persistence across restart, verify_release, and external session protection", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "bundled ai-hub-server.mjs must exist");

    const tmpRoot = createTempDir("ai-hub-v10-stdio-");
    const dataDir = path.join(tmpRoot, "data");
    const stateFile = path.join(tmpRoot, "fake-colab-state.json");
    const clockOffsetFile = path.join(tmpRoot, "clock-offset.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(clockOffsetFile, JSON.stringify({ offsetMs: 0 }), "utf-8");

    fs.writeFileSync(
      stateFile,
      JSON.stringify(
        {
          version: "0.8.1",
          email: "v10.stdio@example.test",
          authProvider: "oauth2",
          balanceCu: 80,
          burnRatePerActive: 2.1,
          sessions: [
            {
              sessionName: "ext-unrelated-session",
              endpoint: "m-s-ext-1111",
              hardware: "CPU",
              machineShape: "Standard",
              variant: "DEFAULT",
              hasLocalRecord: true,
              isUnrelated: true,
              statusText: "IDLE",
            },
          ],
          invocations: [],
          behaviors: {},
        },
        null,
        2,
      ),
      "utf-8",
    );

    // Derive exact masked alias tag matching fake-colab-cli output
    const probeRunner = new ProcessColabExecRunner({
      locateOptions: { explicitExecutablePath: fakeCliScriptPath },
      env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFile },
    });
    const whoRes = await probeRunner.exec(fakeCliScriptPath, ["whoami"], { timeoutMs: 5000 });
    const parsedWho = parseColabWhoamiOutput(whoRes.stdout);
    assert.equal(parsedWho.ok, true);
    const tagMatch = /#([0-9a-f]{4,6})\b/i.exec(parsedWho.data.maskedAccountAlias);
    const policyAlias = tagMatch ? `Colab主号 #${tagMatch[1]}` : "Colab主号";

    const serverEnv = buildIsolatedEnv(tmpRoot, {
      AI_HUB_COLAB_CLI_PATH: fakeCliScriptPath,
      AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
      AI_HUB_COLAB_EXEC_DRIVER: "cli",
      AI_HUB_COLAB_TARGET_PLATFORM: "win32",
      FAKE_COLAB_STATE_FILE: stateFile,
      AI_HUB_COLAB_CONTROL_TIMEOUT_MS: "4000",
      AI_HUB_COLAB_PROVISION_TIMEOUT_MS: "2000",
      AI_HUB_COLAB_STOP_TIMEOUT_MS: "4000",
      AI_HUB_TEST_CLOCK_ISO: "2026-12-29T08:00:00.000Z",
      AI_HUB_TEST_CLOCK_OFFSET_FILE: clockOffsetFile,
    });

    // Session 1: authorize, zero-spend plan, launch, leave RELEASE_PENDING
    let runtimeId = "";
    let jobId = "";
    let projectId = "";
    {
      const { client, transport } = await connectServer(serverEnv, dataDir);
      try {
        const openRes = await client.callTool({ name: "hub_open", arguments: { refresh: true } });
        const openSnap = openRes.structuredContent as unknown as HubSnapshot;
        projectId = openSnap.activeProject!.projectId;
        {
          const seedDb = new HubDatabase(dataDir);
          recordControlledVerificationEvidenceForTest(seedDb, {
            projectId,
            accountAlias: policyAlias,
            executablePath: fakeCliScriptPath,
            cliVersion: "0.8.1",
            verificationMode: "controlled_fake_cli",
          });
          seedDb.close();
        }

        const propRes = await client.callTool({
          name: "hub_policy",
          arguments: {
            action: "propose",
            projectId,
            reason: "V10 stdio test",
            changes: {
              accountAlias: policyAlias,
              allowedPlatforms: ["colab"],
              allowedActions: ["colab:inspect", "colab:provision_runtime"],
              colab: {
                cu: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 10, safetyMargin: 0.5 },
                durationMinutes: { accountCycleLimit: 120, projectLimit: 120, taskLimit: 60 },
                maxConcurrentRuntimes: 2,
                allowedHardware: ["cpu", "t4"],
                windowsExecutionVerified: true,
                minReclaimMarginMinutes: 2,
              },
            },
          },
        });
        const propSc = propRes.structuredContent as {
          result?: {
            proposal?: { proposalId: string; challengeToken?: string };
            policyVersion: number;
          };
          snapshot: HubSnapshot;
        };
        const pendingProposal = propSc.snapshot.policy.pendingProposals[0];
        assert.ok(pendingProposal);
        const pollRes = await client.callTool({
          name: "hub_app_poll",
          arguments: { refresh: false },
        });
        const pollSc = pollRes.structuredContent as { snapshot?: HubSnapshot };
        const pollSnap = pollSc.snapshot ?? (pollRes.structuredContent as unknown as HubSnapshot);
        const appProposal = pollSnap.policy.pendingProposals.find(
          (p) => p.proposalId === pendingProposal.proposalId,
        );
        assert.ok(appProposal?.challengeToken, "App-only poll must provide challengeToken");
        const confirmRes = await client.callTool({
          name: "hub_app_confirm_policy",
          arguments: {
            projectId,
            proposalId: pendingProposal.proposalId,
            basePolicyVersion: pendingProposal.basePolicyVersion,
            challengeToken: appProposal.challengeToken,
            decision: "approve",
          },
        });
        assert.equal(confirmRes.isError, false);

        // Zero-spend preview (no scriptId!)
        const planRes = await client.callTool({
          name: "hub_plan",
          arguments: {
            projectId,
            goal: "独立启动 T4 高内存",
            steps: [
              {
                stepId: "s_std",
                title: "T4 高内存独立运行时",
                platform: "colab",
                action: "colab:provision_runtime",
                hardware: "t4",
                highMem: true,
                maxDurationMinutes: 10,
                reclaimMarginMinutes: 2,
                cuRateUpperBound: 2.6,
              },
            ],
          },
        });
        const planSc = planRes.structuredContent as {
          plan: { planId: string; policyVersion: number; canDispatch: boolean };
        };
        assert.equal(planSc.plan.canDispatch, true);
        const stateAfterPlan = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
          invocations: Array<{ sub: string }>;
        };
        assert.equal(stateAfterPlan.invocations.filter((i) => i.sub === "new").length, 0);

        // Launch standalone runtime!
        const submitRes = await client.callTool({
          name: "hub_submit",
          arguments: {
            projectId,
            planId: planSc.plan.planId,
            policyVersion: planSc.plan.policyVersion,
            requestKey: "v10-stdio-launch-1",
            dispatchMode: "sync",
          },
        });
        assert.equal(submitRes.isError, false);
        const submitSc = submitRes.structuredContent as {
          job: { jobId: string; status: string };
          snapshot: HubSnapshot;
        };
        jobId = submitSc.job.jobId;
        assert.equal(submitSc.job.status, "completed");
        const colabPlat = submitSc.snapshot.platforms.find((p) => p.id === "colab")!;
        assert.ok(colabPlat.colabStandaloneRuntimes && colabPlat.colabStandaloneRuntimes.length === 1);
        const rt = colabPlat.colabStandaloneRuntimes[0]!;
        runtimeId = rt.runtimeId;
        assert.equal(rt.highMem, true);
        assert.equal(rt.status, "active");

        // Early stop without risk confirm MUST return CONFIRMATION_REQUIRED
        const unconfirmedRes = await client.callTool({
          name: "hub_control",
          arguments: {
            action: "early_stop_runtime",
            projectId,
            jobId,
            runtimeId,
            expectedVersion: rt.controlVersion,
            confirmUnsavedDataLoss: false,
          },
        });
        assert.equal(unconfirmedRes.isError, true);
        const unconfErr = (unconfirmedRes.structuredContent as { error: { code: string } }).error;
        assert.equal(unconfErr.code, HUB_ERROR_CODES.CONFIRMATION_REQUIRED);

        // Simulate backend stop leaving runtime alive -> RELEASE_PENDING!
        const st = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as Record<string, unknown>;
        st.behaviors = { stopLeavesRuntimeAlive: true };
        fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), "utf-8");

        const stopPendingRes = await client.callTool({
          name: "hub_control",
          arguments: {
            action: "early_stop_runtime",
            projectId,
            jobId,
            runtimeId,
            expectedVersion: rt.controlVersion,
            confirmedTargetRuntimeId: runtimeId,
            confirmUnsavedDataLoss: true,
          },
        });
        const pendingSnap = (stopPendingRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
        const pendingColab = pendingSnap.platforms.find((p) => p.id === "colab")!;
        assert.ok(pendingColab.colabReleasePendingAlerts?.length === 1);
        assert.equal(pendingColab.colabStandaloneRuntimes?.[0]?.status, "release_pending");
      } finally {
        await client.close();
        await transport.close();
      }
    }

    // Session 2: COLD RESTART — verify RELEASE_PENDING persists while backend still alive!
    {
      const { client, transport } = await connectServer(serverEnv, dataDir);
      try {
        const openRes = await client.callTool({
          name: "hub_open",
          arguments: { projectId, refresh: true },
        });
        const snap = openRes.structuredContent as unknown as HubSnapshot;
        const colabPlat = snap.platforms.find((p) => p.id === "colab")!;
        assert.equal(colabPlat.colabReleasePendingAlerts?.length, 1);
        assert.equal(colabPlat.colabStandaloneRuntimes?.[0]?.status, "release_pending");

        // Now allow stop to succeed and call verify_release
        const st = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as Record<string, unknown>;
        st.behaviors = {};
        fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), "utf-8");

        const verifyRes = await client.callTool({
          name: "hub_control",
          arguments: {
            action: "verify_release",
            projectId,
            runtimeId,
          },
        });
        assert.equal(verifyRes.isError, false);
        const verifySnap = (verifyRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
        const verifyColab = verifySnap.platforms.find((p) => p.id === "colab")!;
        assert.equal(verifyColab.colabReleasePendingAlerts?.length ?? 0, 0);
        assert.equal(verifyColab.colabStandaloneRuntimes?.[0]?.status, "released_verified");

        // Verify external unrelated session stayed untouched!
        const finalState = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
          sessions: Array<{ sessionName: string }>;
          unrelatedSessionsStopped?: number;
        };
        assert.equal(finalState.sessions.length, 1);
        assert.equal(finalState.sessions[0]?.sessionName, "ext-unrelated-session");
        assert.equal(finalState.unrelatedSessionsStopped ?? 0, 0);
      } finally {
        await client.close();
        await transport.close();
      }
    }

    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows lock on cleanup
    }
  });
});
