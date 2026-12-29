import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { unzipSync, zipSync } from "fflate";
import { registerRemoteResourceOwnership } from "../../src/diagnostics/schema.js";
import {
  COLAB_OFFICIAL_MANAGE_URL,
  computeFileSha256,
  executeIsolatedUninstall,
  installPluginIsolated,
  prepareUpgrade,
  rollbackAfterFailedUpgrade,
  runUpgrade,
  verifyBackupIntegrity,
} from "../../src/lifecycle/index.js";
import {
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  type HubSnapshot,
  type JobDetailView,
  type LifecyclePreflightResult,
  type PlanPreviewResult,
} from "../../src/shared/index.js";
import { HubDatabase, type Migration } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const distZipPath = path.join(repoRoot, "dist", "ai-hub-0.2.0.zip");
const lifecycleCliPath = path.join(repoRoot, "scripts", "lifecycle-cli.mjs");

function buildOfflineServerEnv(sandboxDir: string): Record<string, string> {
  const emptyHome = path.join(sandboxDir, "isolated-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  return {
    SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
    WINDIR: process.env.WINDIR ?? "C:\\Windows",
    ComSpec: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
    PATH: path.dirname(process.execPath),
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    USERPROFILE: emptyHome,
    HOME: emptyHome,
    LOCALAPPDATA: path.join(emptyHome, "AppData", "Local"),
    APPDATA: path.join(emptyHome, "AppData", "Roaming"),
    AI_HUB_TEST_CLOCK_ISO: "2026-12-29T08:00:00.000Z",
  };
}

async function connectIsolatedServer(params: {
  serverEntryPath: string;
  dataDir: string;
  sandboxDir: string;
}): Promise<{ client: Client; close: () => Promise<void> }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [params.serverEntryPath, `--data-dir=${params.dataDir}`],
    cwd: params.sandboxDir,
    env: buildOfflineServerEnv(params.sandboxDir),
    stderr: "pipe",
  });
  const client = new Client(
    { name: "T18LifecycleStdioTestClient", version: "1.0.0" },
    { capabilities: {} },
  );
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}

function buildSyntheticV030Zip(baseZipPath: string, outZipPath: string): string {
  const entries = unzipSync(new Uint8Array(fs.readFileSync(baseZipPath)));
  const manifest = JSON.parse(Buffer.from(entries["plugin.json"]!).toString("utf-8")) as Record<
    string,
    unknown
  >;
  manifest.version = "0.3.0";
  entries["plugin.json"] = new Uint8Array(
    Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf-8"),
  );
  const bytes = zipSync(entries, { level: 6, mtime: new Date("2026-01-01T00:00:00.000Z") });
  fs.writeFileSync(outZipPath, bytes);
  return outZipPath;
}

describe("T18 Full Isolated Lifecycle E2E (install zip -> run -> upgrade fail lockdown -> non-replaying rollback -> guarded uninstall)", () => {
  it("executes the complete isolated lifecycle against the real packaged dist/ai-hub-0.2.0.zip and standalone MCP server subprocess", async () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-t18-e2e-"));
    const pluginsDir = path.join(sandbox, "isolated-plugins");
    const dataDir = path.join(sandbox, "isolated-data");
    const backupRootDir = path.join(sandbox, "isolated-backups");
    const workspaceDir = path.join(sandbox, "isolated-project");
    const fakeExternalToolsDir = path.join(sandbox, "fake-external-tools");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(fakeExternalToolsDir, { recursive: true });

    let activeSession: { client: Client; close: () => Promise<void> } | null = null;
    try {
      // ------------------------------------------------------------------
      // STAGE 1: Isolated install from dist/ai-hub-0.2.0.zip & agy strict validate
      // ------------------------------------------------------------------
      const installResult = installPluginIsolated({
        zipPath: distZipPath,
        pluginsDir,
      });
      assert.equal(installResult.pluginName, "ai-hub");
      assert.equal(installResult.pluginVersion, "0.2.0");
      assert.ok(fs.existsSync(installResult.serverEntryPath));

      const agyStdout = execFileSync(
        "agy",
        ["plugin", "validate", installResult.installedDir, "--strict", "--json"],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const agyReport = JSON.parse(agyStdout) as { findings: unknown[]; name: string };
      assert.equal(agyReport.name, "ai-hub");
      assert.equal(
        agyReport.findings.length,
        0,
        "Installed isolated directory must pass agy plugin validate --strict --json with 0 findings",
      );

      // ------------------------------------------------------------------
      // STAGE 2: Start installed MCP Server, produce completed artifact + reconciling job + unreleased runtime
      // ------------------------------------------------------------------
      let session = await connectIsolatedServer({
        serverEntryPath: installResult.serverEntryPath,
        dataDir,
        sandboxDir: sandbox,
      });
      activeSession = session;

      const openRes = await session.client.callTool({
        name: "hub_open",
        arguments: { workspacePath: workspaceDir, projectAlias: "隔离生命周期项目" },
      });
      const openSnap = openRes.structuredContent as unknown as HubSnapshot;
      assert.equal(openSnap.projectResolution, "resolved");
      const projectId = openSnap.activeProject!.projectId;

      // Propose & confirm Flow budget via app-only confirmation tool
      const propRes = await session.client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "隔离端到端生命周期演练授权",
          changes: {
            accountAlias: "e2e-member",
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image"],
            flow: {
              flowCredits: { accountCycleLimit: 12, projectLimit: 12, taskLimit: 8, safetyMargin: 0 },
              imageCount: { accountCycleLimit: 10, projectLimit: 10, taskLimit: 8, safetyMargin: 0 },
              allowedCreditPools: ["daily_flow_credits"],
            },
          },
        },
      });
      assert.equal(propRes.isError, false);
      const pollRes = await session.client.callTool({
        name: "hub_app_poll",
        arguments: { sinceVersion: 0 },
      });
      const pollSnap = (pollRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
      const pendingProposal = pollSnap.policy.pendingProposals[0]!;
      const confirmRes = await session.client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          proposalId: pendingProposal.proposalId,
          basePolicyVersion: pendingProposal.basePolicyVersion,
          challengeToken: pendingProposal.challengeToken,
          decision: "approve",
        },
      });
      assert.equal(confirmRes.isError, false);
      const policyVersion = (confirmRes.structuredContent as { snapshot: HubSnapshot }).snapshot.policy
        .policyVersion;

      // Completed job #1 (creates persisted user artifact under workspace/AIHub/outputs/...)
      const plan1Res = await session.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "生成需永久保留的用户素材",
          steps: [
            {
              stepId: "s1_keep",
              title: "生成已完结参考图",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 2,
            },
          ],
        },
      });
      const plan1 = (plan1Res.structuredContent as { plan: PlanPreviewResult }).plan;
      const sub1Res = await session.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: plan1.planId,
          policyVersion,
          requestKey: "e2e-completed-job-1",
        },
      });
      assert.equal(sub1Res.isError, false);
      const job1 = (sub1Res.structuredContent as { job: JobDetailView }).job;
      assert.equal(job1.status, "completed");
      assert.equal(job1.artifacts.length, 1);
      const preservedArtifactPath = path.resolve(
        workspaceDir,
        ...job1.artifacts[0]!.relativePath.split("/"),
      );
      assert.ok(fs.existsSync(preservedArtifactPath), "User artifact must exist on disk");
      const artifactShaBeforeLifecycle = computeFileSha256(preservedArtifactPath).sha256;

      // Pending/reconciling job #2 (unknown_submission holding unsettled reservation & expected remote ref)
      const plan2Res = await session.client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "失联待对账任务（升级失败回退后必须找回原任务且零重跑）",
          steps: [
            {
              stepId: "s2_disconnect",
              title: "生成失联图",
              platform: "flow",
              action: "flow:generate_image",
              count: 1,
              creditPool: "daily_flow_credits",
              creditsPerItemUpperBound: 3,
            },
          ],
        },
      });
      const plan2 = (plan2Res.structuredContent as { plan: PlanPreviewResult }).plan;
      const sub2Res = await session.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: plan2.planId,
          policyVersion,
          requestKey: "e2e-reconciling-job-2",
          simulation: {
            stepOverrides: {
              s2_disconnect: {
                outcome: "unknown_submission",
                remoteStateAfterDisconnect: "running_then_succeeded",
                actualCostMultiplier: 1,
              },
            },
          },
        },
      });
      assert.equal(sub2Res.isError, false);
      const job2 = (sub2Res.structuredContent as { job: JobDetailView }).job;
      assert.equal(job2.status, "reconciling");
      assert.equal(job2.steps[0]!.attemptCount, 1);
      await session.close();
      activeSession = null;

      // Register an unreleased hub-owned Colab instance for uninstall guard verification
      const seedDb = new HubDatabase(dataDir);
      registerRemoteResourceOwnership(seedDb, {
        resourceId: "res_e2e_colab_pending",
        projectId,
        jobId: job2.jobId,
        platform: "colab",
        resourceType: "colab_runtime",
        remoteRef: "colab-runtime-e2e-t4",
        sessionName: "aihub-e2e-t4-session",
        hardware: "t4",
        ownership: "hub_owned",
        releaseState: "release_pending",
        officialVerifyUrl: COLAB_OFFICIAL_MANAGE_URL,
        note: "模拟未证实释放的 Colab 自建实例（卸载前必须拦截）",
      });
      seedDb.close();

      // ------------------------------------------------------------------
      // STAGE 3: Upgrade preparation (pause dispatch + SQLite backup + compatible zip archive)
      // ------------------------------------------------------------------
      const prep = await prepareUpgrade({
        pluginsDir,
        dataDir,
        backupRootDir,
        compatibleZipPath: distZipPath,
      });
      assert.ok(prep.pausedProjectIds.includes(projectId));
      assert.equal(prep.pendingJobs.some((j) => j.jobId === job2.jobId), true);
      assert.equal(prep.unreleasedResources.length, 1);
      assert.equal(verifyBackupIntegrity(prep.backupDir).valid, true);

      // ------------------------------------------------------------------
      // STAGE 4: Simulated v0.3.0 upgrade with failing v6 migration -> MIGRATION_LOCKDOWN
      // ------------------------------------------------------------------
      const v030Zip = buildSyntheticV030Zip(distZipPath, path.join(sandbox, "ai-hub-0.3.0.zip"));
      const failingV6: Migration = {
        version: 6,
        name: "006_e2e_failed_schema_upgrade",
        sql: "CREATE TABLE v6_temp_e2e (x INT); SELECT * FROM table_that_does_not_exist_v6;",
      };
      const upgRes = runUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prep.backupDir,
        targetZipPath: v030Zip,
        targetVersionLabel: "0.3.0",
        extraMigrations: [failingV6],
      });
      assert.equal(upgRes.ok, false);
      assert.equal(upgRes.errorCode, HUB_ERROR_CODES.MIGRATION_LOCKDOWN);
      assert.equal(upgRes.schemaVersionAfter, 5);

      // Start MCP Server while in MIGRATION_LOCKDOWN: new hub_submit MUST be rejected,
      // while hub_diagnostics(lifecycle_preflight) & read-only queries still succeed!
      session = await connectIsolatedServer({
        serverEntryPath: installResult.serverEntryPath,
        dataDir,
        sandboxDir: sandbox,
      });
      activeSession = session;
      const blockedSubmitRes = await session.client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: plan1.planId,
          policyVersion,
          requestKey: "e2e-must-reject-under-lockdown",
        },
      });
      assert.equal(blockedSubmitRes.isError, true);
      const blockedErr = (blockedSubmitRes.structuredContent as { error?: { code?: string } }).error;
      assert.equal(blockedErr?.code, HUB_ERROR_CODES.MIGRATION_LOCKDOWN);

      const preflightDiagRes = await session.client.callTool({
        name: "hub_diagnostics",
        arguments: { action: "lifecycle_preflight", projectId },
      });
      assert.equal(preflightDiagRes.isError, false);
      const lcPayload = (
        preflightDiagRes.structuredContent as { result: LifecyclePreflightResult }
      ).result;
      assert.equal(lcPayload.lifecycle.migrationLockdown?.active, true);
      assert.equal(lcPayload.lifecycle.uninstallReadiness.blockingCode, "RELEASE_PENDING");
      assert.equal(lcPayload.lifecycle.packageInfo.realDesktopHostLoadStatus, "NOT_RUN");
      assert.equal(
        detectSensitivePatterns(JSON.stringify(lcPayload)).length,
        0,
        "lifecycle_preflight output must be fully sanitized",
      );
      await session.close();
      activeSession = null;

      // ------------------------------------------------------------------
      // STAGE 5: Safe rollback to compatible v0.2.0 (zero blind overwrite) + startup reconcile
      // ------------------------------------------------------------------
      const rbRes = rollbackAfterFailedUpgrade({
        pluginsDir,
        dataDir,
        backupDir: prep.backupDir,
      });
      assert.equal(rbRes.ok, true);
      assert.equal(rbRes.restoredVersion, "0.2.0");
      assert.equal(rbRes.blindOverwriteAvoided, true);
      assert.ok(rbRes.preservedPendingJobIds.includes(job2.jobId));

      // Restart compatible 0.2.0 server: startup hook MUST reconcile original remote job first with 0 re-runs!
      session = await connectIsolatedServer({
        serverEntryPath: installResult.serverEntryPath,
        dataDir,
        sandboxDir: sandbox,
      });
      activeSession = session;
      const jobsAfterRes = await session.client.callTool({
        name: "hub_jobs",
        arguments: { projectId, jobId: job2.jobId },
      });
      assert.equal(jobsAfterRes.isError, false);
      const recoveredJob2 = (jobsAfterRes.structuredContent as { job: JobDetailView }).job;
      assert.equal(recoveredJob2.status, "completed", "Startup reconcile must recover original job");
      assert.equal(
        recoveredJob2.steps[0]!.attemptCount,
        1,
        "Rollback recovery must NOT re-execute (attemptCount remains 1)",
      );
      assert.equal(
        recoveredJob2.reconcileSummary?.resubmitCount ?? 0,
        0,
        "resubmitCount must be strictly 0",
      );
      assert.equal(recoveredJob2.safetyAudit.externalRealCalls, 0);

      // Verify budget settled strictly once (2 for job1 + 3 for job2 = 5, reserved = 0)
      const statusAfterRes = await session.client.callTool({
        name: "hub_status",
        arguments: { projectId },
      });
      const snapAfter = statusAfterRes.structuredContent as unknown as HubSnapshot;
      const flowBudget = snapAfter.policy.budgets.find(
        (b) => b.platform === "flow" && b.unitKey === "flow_credits",
      );
      assert.equal(flowBudget?.accountUsedMinor, 5);
      assert.equal(flowBudget?.accountReservedMinor, 0);
      assert.equal(snapAfter.lifecycle?.migrationLockdown, null);
      assert.equal(snapAfter.lifecycle?.postRollbackReconcile?.pending, false);
      await session.close();
      activeSession = null;

      // ------------------------------------------------------------------
      // STAGE 6: Guarded Uninstall (CLI preflight + RELEASE_PENDING block + handback + zero asset/credential deletion)
      // ------------------------------------------------------------------
      const fakeColabCred = path.join(fakeExternalToolsDir, "colab-auth.json");
      const fakeGflowCred = path.join(fakeExternalToolsDir, "gflow-auth.json");
      const fakeBrowserCookie = path.join(fakeExternalToolsDir, "browser-cookies.dat");
      fs.writeFileSync(fakeColabCred, '{"fake":"colab-oauth"}\n', "utf-8");
      fs.writeFileSync(fakeGflowCred, '{"fake":"gflow-session"}\n', "utf-8");
      fs.writeFileSync(fakeBrowserCookie, "fake-browser-cookie-bytes\n", "utf-8");
      const shaColabBefore = computeFileSha256(fakeColabCred).sha256;
      const shaGflowBefore = computeFileSha256(fakeGflowCred).sha256;
      const shaCookieBefore = computeFileSha256(fakeBrowserCookie).sha256;

      // Verify reproducible lifecycle-cli.mjs preflight-uninstall output
      const cliPreflightRaw = execFileSync(
        process.execPath,
        [lifecycleCliPath, "preflight-uninstall", `--plugins-dir=${pluginsDir}`, `--data-dir=${dataDir}`],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const cliPreflight = JSON.parse(cliPreflightRaw) as {
        canUninstallDirectly: boolean;
        blockingCode: string | null;
        unreleasedResources: Array<{ resourceId: string }>;
      };
      assert.equal(cliPreflight.canUninstallDirectly, false);
      assert.equal(cliPreflight.blockingCode, "RELEASE_PENDING");
      assert.equal(cliPreflight.unreleasedResources[0]?.resourceId, "res_e2e_colab_pending");

      // Silent uninstall blocked
      assert.throws(
        () =>
          executeIsolatedUninstall({
            pluginsDir,
            dataDir,
            projectWorkspacePaths: [workspaceDir],
            externalToolDirs: [fakeExternalToolsDir],
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.RELEASE_PENDING,
      );
      assert.ok(fs.existsSync(installResult.serverEntryPath), "Blocked uninstall must keep plugin dir intact");

      // Explicit handback confirmation allows isolated uninstall
      const uninstallResult = executeIsolatedUninstall({
        pluginsDir,
        dataDir,
        projectWorkspacePaths: [workspaceDir],
        externalToolDirs: [fakeExternalToolsDir],
        handbackConfirmation: {
          confirmedByUser: true,
          acknowledgedResourceIds: ["res_e2e_colab_pending"],
          acknowledgedManualReleaseResponsibility: true,
          acknowledgedOfficialUrls: [COLAB_OFFICIAL_MANAGE_URL],
        },
      });
      assert.equal(uninstallResult.uninstalled, true);
      assert.equal(uninstallResult.externalCredentialsUntouched, true);
      assert.equal(fs.existsSync(installResult.installedDir), false);

      // Verify 100% preservation of user workspace artifact AND fake external tool credentials
      assert.ok(fs.existsSync(preservedArtifactPath), "User artifact must NEVER be deleted on uninstall");
      assert.equal(computeFileSha256(preservedArtifactPath).sha256, artifactShaBeforeLifecycle);
      assert.equal(computeFileSha256(fakeColabCred).sha256, shaColabBefore);
      assert.equal(computeFileSha256(fakeGflowCred).sha256, shaGflowBefore);
      assert.equal(computeFileSha256(fakeBrowserCookie).sha256, shaCookieBefore);
    } finally {
      if (activeSession) {
        try {
          await activeSession.close();
        } catch {
          // Ignore close error
        }
      }
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
