import assert from "node:assert/strict";
import crypto from "node:crypto";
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
import { HUB_ERROR_CODES, type ColabFileTransferView, type HubSnapshot } from "../../src/shared/index.js";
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
  const client = new Client({ name: "V11StdioTest", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}

describe("V11 (#31) Colab runtime file browser & verified transfer stdio MCP", () => {
  it("shares identical verified remote listings, authorized uploads, atomic SHA-256 downloads, and Drive boundary across Agent & Sidebar", async () => {
    assert.ok(fs.existsSync(serverEntryPath), "bundled ai-hub-server.mjs must exist");

    const tmpRoot = createTempDir("ai-hub-v11-stdio-");
    const dataDir = path.join(tmpRoot, "data");
    const toolboxDir = path.join(tmpRoot, "toolbox-out");
    const workspaceDir = path.join(tmpRoot, "workspace");
    const unauthDir = path.join(tmpRoot, "unauth");
    const stateFile = path.join(tmpRoot, "fake-colab-state.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(toolboxDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(unauthDir, { recursive: true });

    const authInputFile = path.join(workspaceDir, "input.csv");
    fs.writeFileSync(authInputFile, "x,y\n1,2\n", "utf-8");
    const unauthFile = path.join(unauthDir, "nope.txt");
    fs.writeFileSync(unauthFile, "blocked", "utf-8");
    const expectedInputSha = crypto
      .createHash("sha256")
      .update(fs.readFileSync(authInputFile))
      .digest("hex");

    fs.writeFileSync(
      stateFile,
      JSON.stringify(
        {
          version: "0.8.1",
          email: "v11.stdio@example.test",
          authProvider: "oauth2",
          balanceCu: 80,
          burnRatePerActive: 2.0,
          sessions: [],
          remoteFiles: {},
          uploadedFiles: [],
          invocations: [],
          execCountBySession: {},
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
      AI_HUB_COLAB_PROVISION_TIMEOUT_MS: "4000",
      AI_HUB_COLAB_TRANSFER_TIMEOUT_MS: "5000",
      AI_HUB_COLAB_STOP_TIMEOUT_MS: "4000",
    });

    const { client, transport } = await connectServer(serverEnv, dataDir);
    try {
      // Open toolbox
      const openRes = await client.callTool({ name: "hub_open", arguments: { refresh: true } });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      const projectId = openSnap.activeProject?.projectId ?? "global_toolbox";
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

      // Authorize Colab execution
      const propRes = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "V11 stdio 测试授权",
          changes: {
            accountAlias: policyAlias,
            allowedPlatforms: ["colab"],
            allowedActions: ["colab:inspect", "colab:provision_runtime"],
            colab: {
              cu: { accountCycleLimit: 30, projectLimit: 30, taskLimit: 15, safetyMargin: 0.5 },
              durationMinutes: { accountCycleLimit: 120, projectLimit: 120, taskLimit: 60 },
              maxConcurrentRuntimes: 2,
              allowedHardware: ["cpu", "t4"],
              windowsExecutionVerified: true,
              minReclaimMarginMinutes: 2,
            },
          },
        },
      });
      const propSc = propRes.structuredContent as { snapshot: HubSnapshot };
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
      assert.ok(appProposal?.challengeToken, "app poll returns challengeToken for confirmation");

      const confirmRes = await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          proposalId: pendingProposal.proposalId,
          challengeToken: appProposal.challengeToken,
          basePolicyVersion: pendingProposal.basePolicyVersion,
          decision: "approve",
        },
      });
      assert.equal(confirmRes.isError, false);

      // Configure toolbox default save dir via panel-only hub_app_artifacts
      const setDirRes = await client.callTool({
        name: "hub_app_artifacts",
        arguments: { action: "set_default_dir", projectId, defaultDir: toolboxDir },
      });
      assert.equal(setDirRes.isError, false);

      // Launch standalone active runtime
      const planRes = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "V11 stdio 文件传输测试开机",
          steps: [
            {
              stepId: "s1",
              platform: "colab",
              action: "colab:provision_runtime",
              title: "启动 T4",
              executionChannel: "colab_cli",
              hardware: "t4",
              maxDurationMinutes: 15,
              reclaimMarginMinutes: 2,
              cuRateUpperBound: 1.96,
            },
          ],
        },
      });
      const plan = (planRes.structuredContent as { plan: { planId: string; policyVersion: number } })
        .plan;
      const submitRes = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: plan.planId,
          policyVersion: plan.policyVersion,
          requestKey: "v11-stdio-launch-1",
          dispatchMode: "sync",
        },
      });
      assert.equal(submitRes.isError, false);
      const afterLaunchSnap = (submitRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
      const colabPlat = afterLaunchSnap.platforms.find((p) => p.id === "colab");
      const activeRt = colabPlat?.colabStandaloneRuntimes?.find((r) => r.status === "active");
      assert.ok(activeRt, "active hub_owned standalone runtime must exist");

      // Bind workspace explicitly authorizing ONLY input.csv via panel-only hub_app_artifacts
      const bindRes = await client.callTool({
        name: "hub_app_artifacts",
        arguments: {
          action: "bind_task_workspace",
          projectId,
          workspacePath: workspaceDir,
          allowedInputPaths: [authInputFile],
          outputSubdir: "AIHub/outputs",
          targetAccountAlias: policyAlias,
          targetPlatform: "colab",
        },
      });
      assert.equal(bindRes.isError, false);

      // Reject unauthorized upload via Agent tool
      const badUpRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "colab_upload_file",
          projectId,
          runtimeId: activeRt.runtimeId,
          localFilePath: unauthFile,
          remotePath: "/content/nope.txt",
          actor: "agent",
        },
      });
      assert.equal(badUpRes.isError, true);
      assert.equal(
        (badUpRes.structuredContent as { error: { code: string } }).error.code,
        HUB_ERROR_CODES.PATH_FORBIDDEN,
      );

      // Upload authorized file via Agent tool
      const upRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "colab_upload_file",
          projectId,
          runtimeId: activeRt.runtimeId,
          localFilePath: authInputFile,
          remotePath: "/content/input.csv",
          actor: "agent",
        },
      });
      assert.equal(upRes.isError, false);
      const upSc = upRes.structuredContent as {
        colabTransfer: ColabFileTransferView;
        driveArchiveAuthorized: boolean;
      };
      assert.equal(upSc.driveArchiveAuthorized, false);
      assert.equal(upSc.colabTransfer.actualSha256, expectedInputSha);

      // List remote dir via Panel actor
      const lsRes = await client.callTool({
        name: "hub_app_artifacts",
        arguments: {
          action: "colab_list_files",
          projectId,
          runtimeId: activeRt.runtimeId,
          remoteDir: "/content",
          actor: "panel",
        },
      });
      assert.equal(lsRes.isError, false);
      const lsSc = lsRes.structuredContent as {
        colabListing: { entries: Array<{ name: string; sha256: string | null }> };
        driveArchiveAuthorized: boolean;
      };
      assert.equal(lsSc.driveArchiveAuthorized, false);
      const remoteEntry = lsSc.colabListing.entries.find((e) => e.name === "input.csv");
      assert.equal(remoteEntry?.sha256, expectedInputSha);

      // Download to toolbox default via Agent actor
      const dlRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "colab_download_file",
          projectId,
          runtimeId: activeRt.runtimeId,
          remotePath: "/content/input.csv",
          downloadTargetKind: "toolbox_default",
          actor: "agent",
        },
      });
      assert.equal(dlRes.isError, false);
      const dlSc = dlRes.structuredContent as {
        colabTransfer: ColabFileTransferView;
        driveArchiveAuthorized: boolean;
      };
      assert.equal(dlSc.driveArchiveAuthorized, false);
      assert.equal(dlSc.colabTransfer.execCountDelta, 0);
      assert.equal(dlSc.colabTransfer.actualSha256, expectedInputSha);

      // Sidebar & Agent locate the exact same verified transfer ID & SHA-256
      const listRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "colab_list_transfers",
          projectId,
          runtimeId: activeRt.runtimeId,
        },
      });
      const listSc = listRes.structuredContent as {
        colabTransfers: ColabFileTransferView[];
        snapshot: HubSnapshot;
      };
      const snapColab = listSc.snapshot.platforms.find((p) => p.id === "colab");
      assert.equal(snapColab?.colabDriveArchiveAuthorized, false);
      assert.ok(
        snapColab?.colabFileTransfers?.some(
          (t) =>
            t.transferId === dlSc.colabTransfer.transferId &&
            t.actualSha256 === expectedInputSha &&
            t.driveArchiveAuthorized === false,
        ),
      );
      assert.ok(
        listSc.colabTransfers.some((t) => t.transferId === dlSc.colabTransfer.transferId),
      );

      // Verify zero remote execs ran
      const finalState = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
        execCountBySession?: Record<string, number>;
      };
      assert.equal(finalState.execCountBySession?.[activeRt.sessionName] ?? 0, 0);
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
