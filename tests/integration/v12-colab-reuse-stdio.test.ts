import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ProcessColabExecRunner } from "../../src/adapters/colab/exec-runner.js";
import { parseColabWhoamiOutput } from "../../src/adapters/colab/parser.js";
import { recordControlledVerificationEvidenceForTest } from "../../src/adapters/colab/start-eligibility.js";
import type { HubSnapshot } from "../../src/shared/index.js";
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

describe("V12 (#32) Manual Colab runtime reuse over bundled stdio MCP server", () => {
  it("reuses a manually started runtime across hub_plan/hub_submit and hub_handoff with 0 extra colab new calls and honest control capability feedback", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "bundled ai-hub-server.mjs must exist");

    const tmpRoot = createTempDir("ai-hub-v12-stdio-");
    const dataDir = path.join(tmpRoot, "data");
    const stateFile = path.join(tmpRoot, "fake-colab-state.json");
    const pyScript = path.join(tmpRoot, "smoke.py");
    const nbScript = path.join(tmpRoot, "exp.ipynb");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(pyScript, "print('v12 stdio py')\n", "utf-8");
    fs.writeFileSync(
      nbScript,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [{ cell_type: "code", source: ["print('v12 stdio ipynb')"], metadata: {} }],
      }),
      "utf-8",
    );

    fs.writeFileSync(
      stateFile,
      JSON.stringify(
        {
          version: "0.8.1",
          email: "v12.stdio@example.test",
          authProvider: "oauth2",
          balanceCu: 90,
          burnRatePerActive: 1.96,
          execCuDeduction: 0.1,
          sessions: [],
          invocations: [],
          behaviors: {},
        },
        null,
        2,
      ),
      "utf-8",
    );

    const probeRunner = new ProcessColabExecRunner({
      locateOptions: { explicitExecutablePath: fakeCliScriptPath },
      env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFile },
    });
    const probeWhoami = await probeRunner.exec(fakeCliScriptPath, ["whoami"], { timeoutMs: 5000 });
    const parsedWhoami = parseColabWhoamiOutput(probeWhoami.stdout);
    assert.ok(parsedWhoami.ok);
    const tag = /#([0-9a-f]{4,6})/i.exec(parsedWhoami.data.maskedAccountAlias)?.[1] ?? "0000";
    const boundAlias = `Colab主号 #${tag}`;

    const env = buildIsolatedEnv(tmpRoot, {
      FAKE_COLAB_STATE_FILE: stateFile,
      AI_HUB_COLAB_CLI_PATH: fakeCliScriptPath,
      AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
      AI_HUB_COLAB_EXEC_DRIVER: "cli",
      AI_HUB_COLAB_TARGET_PLATFORM: "win32",
    });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "V12StdioTest", version: "1.0.0" }, { capabilities: {} });

    try {
      await client.connect(transport);

      // 1) Open global toolbox
      const openRes = await client.callTool({ name: "hub_open", arguments: { tab: "colab" } });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const projectId = openSnap.activeProject!.projectId;
      {
        const seedDb = new HubDatabase(dataDir);
        recordControlledVerificationEvidenceForTest(seedDb, {
          projectId,
          accountAlias: boundAlias,
          executablePath: fakeCliScriptPath,
          cliVersion: "0.8.1",
          verificationMode: "controlled_fake_cli",
        });
        seedDb.close();
      }

      // 2) Approve policy with both .py and .ipynb scripts
      const propRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "V12 stdio approval",
          changes: {
            accountAlias: boundAlias,
            allowedPlatforms: ["colab"],
            allowedActions: ["colab:inspect", "colab:provision_runtime", "colab:run_script"],
            addApprovedScripts: [
              { path: pyScript, label: "smoke.py", platform: "colab" },
              { path: nbScript, label: "exp.ipynb", platform: "colab" },
            ],
            colab: {
              cu: { accountCycleLimit: 50, projectLimit: 50, taskLimit: 20, safetyMargin: 0.5 },
              durationMinutes: {
                accountCycleLimit: 240,
                projectLimit: 240,
                taskLimit: 60,
                safetyMargin: 0,
              },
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
          policyVersion: number;
          proposal?: { proposalId: string; challengeToken?: string };
        };
        snapshot: HubSnapshot;
      };
      const pendingProposal = propSc.snapshot.policy.pendingProposals[0];
      assert.ok(pendingProposal?.proposalId, "pending proposal must exist");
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
          decision: "approve",
          challengeToken: appProposal.challengeToken,
        },
      });
      assert.equal(confirmRes.isError, false);

      const polRead = await client.callTool({
        name: "hub_policy",
        arguments: { action: "get", projectId },
      });
      const polSc = polRead.structuredContent as {
        result?: {
          policy: { approvedScripts: Array<{ scriptId: string; label: string }> };
        };
        snapshot: HubSnapshot;
      };
      const scripts =
        polSc.result?.policy.approvedScripts ?? polSc.snapshot.policy.approvedScripts;
      const pyId = scripts.find((s) => s.label === "smoke.py")!.scriptId;
      const nbId = scripts.find((s) => s.label === "exp.ipynb")!.scriptId;

      // 3) Launch 1 standalone manual T4 runtime
      const launchPlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "手动启动 T4 运行时",
          steps: [
            {
              stepId: "s_launch",
              title: "独立开机 T4",
              platform: "colab",
              action: "colab:provision_runtime",
              hardware: "t4",
              maxDurationMinutes: 20,
              reclaimMarginMinutes: 2,
              cuRateUpperBound: 1.96,
            },
          ],
        },
      });
      const launchPlan = (launchPlanRes.structuredContent as { plan: { planId: string; policyVersion: number; canDispatch: boolean } }).plan;
      assert.equal(launchPlan.canDispatch, true);

      const launchSubRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: launchPlan.planId,
          policyVersion: launchPlan.policyVersion,
          requestKey: "v12-stdio-launch-1",
          dispatchMode: "sync",
        },
      });
      assert.equal(launchSubRes.isError, false);

      const afterLaunchSnap = (launchSubRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
      const colabPlat = afterLaunchSnap.platforms.find((p) => p.id === "colab")!;
      const activeRt = colabPlat.colabStandaloneRuntimes!.find((r) => r.status === "active")!;
      assert.ok(activeRt);
      const originalStopAt = activeRt.scheduledStopAt;

      // 4) Agent reuses manual runtime via hub_plan + hub_submit (`keep_for_user`)
      const reusePlanRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "复用手动实例运行 .py",
          steps: [
            {
              stepId: "s_reuse_py",
              title: "运行 smoke.py",
              platform: "colab",
              action: "colab:run_script",
              scriptId: pyId,
              reuseRuntimeId: activeRt.runtimeId,
              postRunPolicy: "keep_for_user",
              hardware: "t4",
              maxDurationMinutes: 10,
              reclaimMarginMinutes: 2,
              cuRateUpperBound: 1.96,
            },
          ],
        },
      });
      const reusePlan = (reusePlanRes.structuredContent as { plan: { planId: string; policyVersion: number; canDispatch: boolean } }).plan;
      assert.equal(reusePlan.canDispatch, true);

      const reuseSubRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: reusePlan.planId,
          policyVersion: reusePlan.policyVersion,
          requestKey: "v12-stdio-reuse-py-1",
          dispatchMode: "sync",
        },
      });
      assert.equal(reuseSubRes.isError, false);
      const afterPySnap = (reuseSubRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
      const afterPyRt = afterPySnap.platforms
        .find((p) => p.id === "colab")!
        .colabStandaloneRuntimes!.find((r) => r.runtimeId === activeRt.runtimeId)!;
      assert.equal(afterPyRt.status, "active");
      assert.equal(afterPyRt.scheduledStopAt, originalStopAt);

      // 5) Honest unsupported feedback for interrupt_job & restart_kernel via hub_control
      const intrRes = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "interrupt_job",
          projectId,
          runtimeId: activeRt.runtimeId,
          reason: "尝试中断作业",
        },
      });
      assert.equal(intrRes.isError, false);
      const intrSc = intrRes.structuredContent as {
        result: { supported: boolean; applied: boolean; runtimePreserved: boolean; fallbackSuggestion: string | null };
      };
      assert.equal(intrSc.result.supported, false);
      assert.equal(intrSc.result.applied, false);
      assert.equal(intrSc.result.runtimePreserved, true);
      assert.ok(intrSc.result.fallbackSuggestion);

      const rstRes = await client.callTool({
        name: "hub_control",
        arguments: {
          action: "restart_kernel",
          projectId,
          runtimeId: activeRt.runtimeId,
          reason: "尝试重启内核",
        },
      });
      assert.equal(rstRes.isError, false);
      const rstSc = rstRes.structuredContent as {
        result: { supported: boolean; applied: boolean; runtimePreserved: boolean };
      };
      assert.equal(rstSc.result.supported, false);
      assert.equal(rstSc.result.applied, false);
      assert.equal(rstSc.result.runtimePreserved, true);

      // 6) Reuse via hub_handoff with .ipynb + release_after_run -> verifies release!
      const hofRes = await client.callTool({
        name: "hub_handoff",
        arguments: {
          platform: "colab",
          action: "colab_reuse_runtime",
          projectId,
          reuseRuntimeId: activeRt.runtimeId,
          scriptId: nbId,
          postRunPolicy: "release_after_run",
          dispatchMode: "sync",
          requestKey: "v12-stdio-handoff-nb-1",
        },
      });
      assert.equal(hofRes.isError, false);
      const hofSc = hofRes.structuredContent as {
        colabHandoff?: { releaseStatus: string; templateKind: string };
        snapshot: HubSnapshot;
      };
      assert.equal(hofSc.colabHandoff?.templateKind, "notebook_ipynb");
      assert.equal(hofSc.colabHandoff?.releaseStatus, "released_verified");

      // Verify fake CLI saw EXACTLY 1 `colab new` invocation across the entire flow!
      const fakeState = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
        invocations: Array<{ sub: string }>;
        sessions: unknown[];
      };
      const newCount = fakeState.invocations.filter((i) => i.sub === "new").length;
      assert.equal(newCount, 1, `expected exactly 1 colab new call total, got ${newCount}`);
      assert.equal(fakeState.sessions.length, 0, "runtime must be released after release_after_run");
    } finally {
      await client.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
