import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ColabFileBrowserService,
  ColabStandaloneRuntimeLedger,
  ProcessColabExecRunner,
  assertControlledColabExecArgs,
  isControlledColabExecArgs,
  parseColabWhoamiOutput,
} from "../../src/adapters/colab/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { HUB_ERROR_CODES, isHubError } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import {
  persistTaskWorkspaceBinding,
  setDefaultSaveDir,
  validateTaskWorkspaceBindingInput,
} from "../../src/workspace/index.js";

const fakeCliPath = path.resolve("tests/fixtures/fake-colab-cli.mjs");

function sha256(content: Buffer | string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function makeTempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeState(stateFile: string, state: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf-8");
}

function readFakeState(stateFile: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(stateFile, "utf-8")) as Record<string, unknown>;
}

async function deriveAliasForEmail(stateFile: string): Promise<string> {
  const probe = new ProcessColabExecRunner({
    locateOptions: { explicitExecutablePath: fakeCliPath },
    env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFile },
  });
  const res = await probe.exec(fakeCliPath, ["whoami"], { timeoutMs: 5000 });
  const parsed = parseColabWhoamiOutput(res.stdout);
  assert.equal(parsed.ok, true);
  const tag = /#([0-9a-f]{4,6})\b/i.exec(parsed.data.maskedAccountAlias);
  return tag ? `Colab主号 #${tag[1]}` : "Colab主号";
}

function setupEnv(options: {
  email?: string;
  remoteFiles?: Record<string, Record<string, string>>;
  remoteSymlinks?: Record<string, Record<string, string>>;
  sessions?: Array<Record<string, unknown>>;
  behaviors?: Record<string, unknown>;
}) {
  const root = makeTempRoot("ai-hub-v11-unit-");
  const dataDir = path.join(root, "data");
  const toolboxDir = path.join(root, "toolbox-out");
  const allowedDir = path.join(root, "authorized-inputs");
  const unauthDir = path.join(root, "unauth-inputs");
  const workspaceDir = path.join(root, "workspace");
  const stateFile = path.join(root, "fake-colab-state.json");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toolboxDir, { recursive: true });
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(unauthDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const sessionName = "aihub-std-v11test-a1";
  const sessions = options.sessions ?? [
    {
      sessionName,
      endpoint: "m-s-hub-0101",
      hardware: "T4",
      machineShape: "Standard",
      variant: "GPU",
      hasLocalRecord: true,
      isUnrelated: false,
      statusText: "IDLE",
    },
    {
      sessionName: "ext-manual-notebook",
      endpoint: "m-s-ext-9999",
      hardware: "CPU",
      machineShape: "Standard",
      variant: "DEFAULT",
      hasLocalRecord: true,
      isUnrelated: true,
      statusText: "IDLE",
    },
  ];

  writeFakeState(stateFile, {
    version: "0.8.1",
    email: options.email ?? "v11.owner@example.test",
    authProvider: "oauth2",
    balanceCu: 50,
    burnRatePerActive: 1.96,
    sessions,
    remoteFiles: options.remoteFiles ?? {},
    remoteSymlinks: options.remoteSymlinks ?? {},
    uploadedFiles: [],
    invocations: [],
    execCountBySession: {},
    behaviors: options.behaviors ?? {},
  });

  const db = new HubDatabase(dataDir);
  const project = db.ensureGlobalToolboxProject();
  const projectId = project.projectId;
  setDefaultSaveDir(db, toolboxDir);

  const policyEngine = new PolicyEngine({ db });
  const runner = new ProcessColabExecRunner({
    locateOptions: { explicitExecutablePath: fakeCliPath },
    env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFile },
  });
  const standaloneLedger = new ColabStandaloneRuntimeLedger(db);
  const browser = new ColabFileBrowserService({
    db,
    policyEngine,
    standaloneLedger,
    runner,
    controlTimeoutMs: 4000,
    transferTimeoutMs: 5000,
  });

  return {
    root,
    dataDir,
    toolboxDir,
    allowedDir,
    unauthDir,
    workspaceDir,
    stateFile,
    sessionName,
    db,
    projectId,
    policyEngine,
    standaloneLedger,
    browser,
    cleanup: () => {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function authorizeProject(
  env: ReturnType<typeof setupEnv>,
  accountAlias: string,
  allowedDir?: string,
) {
  const res = env.policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId: env.projectId,
      reason: "V11 测试授权",
      changes: {
        accountAlias,
        allowedPlatforms: ["colab"],
        allowedActions: ["colab:inspect", "colab:provision_runtime"],
        colab: {
          cu: { accountCycleLimit: 20, projectLimit: 20, taskLimit: 10, safetyMargin: 0.5 },
          durationMinutes: { accountCycleLimit: 120, projectLimit: 120, taskLimit: 60, safetyMargin: 0 },
          maxConcurrentRuntimes: 2,
          allowedHardware: ["cpu", "t4"],
          windowsExecutionVerified: true,
          minReclaimMarginMinutes: 2,
        },
        ...(allowedDir ? { addAllowedInputDirs: [{ path: allowedDir, label: "已授权输入" }] } : {}),
      },
    },
    "agent",
  );
  assert.ok(res.proposal);
  env.policyEngine.confirmPolicyProposal({
    projectId: env.projectId,
    proposalId: res.proposal.proposalId,
    basePolicyVersion: res.policyVersion,
    challengeToken: res.proposal.challengeToken,
    decision: "approve",
  });
}

function seedRuntime(
  env: ReturnType<typeof setupEnv>,
  runtimeId: string,
  accountAlias: string,
  overrides: Partial<{
    sessionName: string;
    status: "active" | "released_verified" | "release_pending";
    projectId: string;
  }> = {},
) {
  const nowIso = new Date().toISOString();
  const stopIso = new Date(Date.now() + 20 * 60_000).toISOString();
  env.standaloneLedger.recordPreProvision({
    runtimeId,
    sessionName: overrides.sessionName ?? env.sessionName,
    projectId: overrides.projectId ?? env.projectId,
    jobId: "job_v11_test",
    stepId: "s1",
    attemptId: "att_v11_test",
    accountAlias,
    hardware: "t4",
    highMem: false,
    maxDurationMinutes: 20,
    reclaimMarginMinutes: 2,
    cuRateUpperBound: 1.96,
    reservedCuMinor: 66,
    startedAt: nowIso,
    scheduledStopAt: stopIso,
  });
  env.standaloneLedger.updateStatus({
    runtimeId,
    status: overrides.status ?? "active",
    endpoint: "m-s-hub-0101",
    nowIso,
  });
}

describe("V11 (#31) Colab runtime file browser & verified transfer", () => {
  it("enforces strict session-bound exec-whitelist rules for files ls", () => {
    assert.equal(
      isControlledColabExecArgs(["files", "ls", "-s", "aihub-std-abc1", "/content"]),
      true,
    );
    assert.equal(
      isControlledColabExecArgs(["files", "ls", "-s", "aihub-std-abc1", "/content/outputs"]),
      true,
    );
    assert.deepEqual(
      assertControlledColabExecArgs(["files", "ls", "-s", "aihub-std-abc1", "/content/data"]),
      ["files", "ls", "-s", "aihub-std-abc1", "/content/data"],
    );

    // R10 (#58) corrected the 0.2 bug: google-colab-cli 0.8.1 uses top-level `ls -s <session> <path>`.
    assert.deepEqual(
      assertControlledColabExecArgs(["ls", "-s", "aihub-std-abc1", "/content"]),
      ["ls", "-s", "aihub-std-abc1", "/content"],
    );

    const rejected = [
      ["ls", "/content"],
      ["ls", "-s", "manual-ext-notebook", "/content"],
      ["ls", "-s", "aihub-std-abc1", "/etc"],
      ["ls", "-s", "aihub-std-abc1", "/content/../etc"],
      ["files", "rm", "-s", "aihub-std-abc1", "/content/a.txt"],
      ["files", "ls", "-s", "manual-ext-notebook", "/content"],
      ["files", "ls", "-s", "aihub-std-abc1", "/etc"],
      ["files", "ls", "-s", "aihub-std-abc1", "/content/../etc"],
      ["files", "ls", "/content"],
    ];
    for (const cmd of rejected) {
      assert.equal(isControlledColabExecArgs(cmd), false, `Expected rejected: ${cmd.join(" ")}`);
    }
  });

  it("blocks unknown, external, released runtimes, unverifiable identity, and account mismatch", async () => {
    const env = setupEnv({});
    try {
      const alias = await deriveAliasForEmail(env.stateFile);
      authorizeProject(env, alias, env.allowedDir);
      seedRuntime(env, "rt_active", alias, { status: "active" });
      seedRuntime(env, "rt_released", alias, {
        sessionName: "aihub-std-old-a1",
        status: "released_verified",
      });

      // Seed an external runtime in job_runtimes (disable FK momentarily for synthetic fixture row)
      env.db.getConnection().exec(`
        PRAGMA foreign_keys = OFF;
        INSERT INTO job_runtimes (
          runtime_id, project_id, job_id, step_id, attempt_id, platform, session_name,
          ownership, ownership_reason, status, created_at, updated_at, control_version
        ) VALUES (
          'rt_external', '${env.projectId}', 'job_ext', 's1', 'att_ext', 'colab', 'ext-manual-notebook',
          'external_unverified', 'External session not created by Hub', 'running', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z', 1
        );
        PRAGMA foreign_keys = ON;
      `);

      // Unknown runtime
      await assert.rejects(
        () => env.browser.listRemoteFiles({ projectId: env.projectId, runtimeId: "rt_missing" }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
      );

      // External non-hub_owned runtime
      await assert.rejects(
        () => env.browser.listRemoteFiles({ projectId: env.projectId, runtimeId: "rt_external" }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN,
      );

      // Released / stale runtime
      await assert.rejects(
        () => env.browser.listRemoteFiles({ projectId: env.projectId, runtimeId: "rt_released" }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.RUNTIME_NOT_FOUND,
      );

      // Unverifiable account (whoami auth error) -> prompts manual check, refuses transfer
      const st = readFakeState(env.stateFile);
      st.authError = "To authorize colab-cli, please visit...";
      writeFakeState(env.stateFile, st);
      await assert.rejects(
        () => env.browser.listRemoteFiles({ projectId: env.projectId, runtimeId: "rt_active" }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.AUTH_REQUIRED,
      );

      // Account mismatch -> ACCOUNT_MISMATCH
      st.authError = null;
      st.email = "other.person@example.test";
      writeFakeState(env.stateFile, st);
      await assert.rejects(
        () => env.browser.listRemoteFiles({ projectId: env.projectId, runtimeId: "rt_active" }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.ACCOUNT_MISMATCH,
      );

      // Ensure 0 uploads/downloads occurred
      const after = readFakeState(env.stateFile);
      assert.equal((after.uploadedFiles as unknown[]).length, 0);
    } finally {
      env.cleanup();
    }
  });

  it("validates upload source boundaries (authorized dir vs bound workspace selected file vs blocked sibling/symlink/sensitive)", async () => {
    const env = setupEnv({});
    try {
      const alias = await deriveAliasForEmail(env.stateFile);
      authorizeProject(env, alias, env.allowedDir);
      seedRuntime(env, "rt_active", alias);

      const authFile = path.join(env.allowedDir, "dataset.csv");
      fs.writeFileSync(authFile, "id,val\n1,42\n", "utf-8");

      const unauthFile = path.join(env.unauthDir, "outside.csv");
      fs.writeFileSync(unauthFile, "nope\n", "utf-8");

      const envFile = path.join(env.allowedDir, ".env");
      fs.writeFileSync(envFile, "FAKE_KEY=1\n", "utf-8");

      // Bound workspace authorizing ONLY `selected.txt`, NOT `sibling.txt`
      const wsSelected = path.join(env.workspaceDir, "selected.txt");
      const wsSibling = path.join(env.workspaceDir, "sibling.txt");
      fs.writeFileSync(wsSelected, "authorized-by-task-binding\n", "utf-8");
      fs.writeFileSync(wsSibling, "unselected-sibling\n", "utf-8");
      const bindingDraft = validateTaskWorkspaceBindingInput({
        input: {
          workspacePath: env.workspaceDir,
          allowedInputPaths: [wsSelected],
          outputSubdir: "AIHub/outputs",
        },
        taskRef: "job_v11_test",
        targetAccountAlias: alias,
        targetPlatform: "colab",
      });
      persistTaskWorkspaceBinding({
        db: env.db,
        projectId: env.projectId,
        planId: null,
        jobId: "job_v11_test",
        draft: bindingDraft,
      });

      // Block unauthorized dir
      await assert.rejects(
        () =>
          env.browser.uploadFileToRuntime({
            projectId: env.projectId,
            runtimeId: "rt_active",
            localFilePath: unauthFile,
            remotePath: "/content/outside.csv",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );

      // Block sensitive .env even inside authorized dir
      await assert.rejects(
        () =>
          env.browser.uploadFileToRuntime({
            projectId: env.projectId,
            runtimeId: "rt_active",
            localFilePath: envFile,
            remotePath: "/content/.env",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      );

      // Block traversal
      await assert.rejects(
        () =>
          env.browser.uploadFileToRuntime({
            projectId: env.projectId,
            runtimeId: "rt_active",
            localFilePath: `${env.allowedDir}/../unauth-inputs/outside.csv`,
            remotePath: "/content/x.csv",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );

      // Block unselected sibling file in bound workspace
      await assert.rejects(
        () =>
          env.browser.uploadFileToRuntime({
            projectId: env.projectId,
            runtimeId: "rt_active",
            localFilePath: wsSibling,
            remotePath: "/content/sibling.txt",
            jobId: "job_v11_test",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );

      // Optional symlink escape test (skip only if OS denies unprivileged symlink creation)
      const linkPath = path.join(env.allowedDir, "escape-link.csv");
      let symlinkCreated = false;
      try {
        fs.symlinkSync(unauthFile, linkPath, "file");
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        await assert.rejects(
          () =>
            env.browser.uploadFileToRuntime({
              projectId: env.projectId,
              runtimeId: "rt_active",
              localFilePath: linkPath,
              remotePath: "/content/escape-link.csv",
            }),
          (err) => isHubError(err) && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
        );
      }

      // Allow authorized dir upload
      const up1 = await env.browser.uploadFileToRuntime({
        projectId: env.projectId,
        runtimeId: "rt_active",
        localFilePath: authFile,
        remotePath: "/content/dataset.csv",
        actor: "panel",
      });
      assert.equal(up1.transfer.status, "verified");
      assert.equal(up1.transfer.digestMatched, true);
      assert.equal(up1.driveArchiveAuthorized, false);
      assert.equal(up1.transfer.driveArchiveAuthorized, false);

      // Allow explicitly bound workspace input file upload
      const up2 = await env.browser.uploadFileToRuntime({
        projectId: env.projectId,
        runtimeId: "rt_active",
        localFilePath: wsSelected,
        remotePath: "/content/selected.txt",
        jobId: "job_v11_test",
        actor: "agent",
      });
      assert.equal(up2.transfer.status, "verified");
      assert.equal(up2.driveArchiveAuthorized, false);

      // Both uploaded files appear in remote listing
      const listing = await env.browser.listRemoteFiles({
        projectId: env.projectId,
        runtimeId: "rt_active",
        remoteDir: "/content",
      });
      assert.equal(listing.driveArchiveAuthorized, false);
      assert.ok(listing.entries.some((e) => e.name === "dataset.csv" && !e.sensitiveBlocked));
      assert.ok(listing.entries.some((e) => e.name === "selected.txt" && !e.sensitiveBlocked));
    } finally {
      env.cleanup();
    }
  });

  it("downloads atomically with .part + SHA-256, protects existing files on collision/disconnect/ENOSPC/corruption, retries with 0 exec, and blocks Drive auto-auth", async () => {
    const reportBytes = Buffer.from(JSON.stringify({ ok: true, score: 0.99 }, null, 2), "utf-8");
    const reportSha = sha256(reportBytes);

    const env = setupEnv({
      remoteFiles: {
        "aihub-std-v11test-a1": {
          "/content/report.json": reportBytes.toString("base64"),
          "/content/.env": Buffer.from("SECRET=1", "utf-8").toString("base64"),
        },
      },
      remoteSymlinks: {
        "aihub-std-v11test-a1": {
          "/content/passwd_link": "/etc/passwd",
        },
      },
    });
    try {
      const alias = await deriveAliasForEmail(env.stateFile);
      authorizeProject(env, alias, env.allowedDir);
      seedRuntime(env, "rt_active", alias);

      // Bind local workspace (MUST NOT auto-authorize Google Drive!)
      const bindingDraft = validateTaskWorkspaceBindingInput({
        input: {
          workspacePath: env.workspaceDir,
          outputSubdir: "AIHub/outputs",
        },
        taskRef: "job_v11_test",
        targetAccountAlias: alias,
        targetPlatform: "colab",
      });
      persistTaskWorkspaceBinding({
        db: env.db,
        projectId: env.projectId,
        planId: null,
        jobId: "job_v11_test",
        draft: bindingDraft,
      });

      // Remote listing flags sensitive file & escaping symlink
      const listing = await env.browser.listRemoteFiles({
        projectId: env.projectId,
        runtimeId: "rt_active",
        remoteDir: "/content",
      });
      assert.equal(listing.driveArchiveAuthorized, false);
      const envEntry = listing.entries.find((e) => e.name === ".env");
      const linkEntry = listing.entries.find((e) => e.name === "passwd_link");
      assert.equal(envEntry?.sensitiveBlocked, true);
      assert.equal(linkEntry?.sensitiveBlocked, true);

      // Block downloading escaping symlink & sensitive file
      await assert.rejects(
        () =>
          env.browser.downloadFileFromRuntime({
            projectId: env.projectId,
            runtimeId: "rt_active",
            remotePath: "/content/passwd_link",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );
      await assert.rejects(
        () =>
          env.browser.downloadFileFromRuntime({
            projectId: env.projectId,
            runtimeId: "rt_active",
            remotePath: "/content/.env",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      );

      // Pre-create an existing file at toolbox destination to verify collision preservation!
      const existingPath = path.join(env.toolboxDir, "report.json");
      const existingContent = "ORIGINAL_MUST_SURVIVE";
      fs.writeFileSync(existingPath, existingContent, "utf-8");

      // 1. Fail strategy refuses overwrite
      await assert.rejects(
        () =>
          env.browser.downloadFileFromRuntime({
            projectId: env.projectId,
            runtimeId: "rt_active",
            remotePath: "/content/report.json",
            conflictStrategy: "fail",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
      );
      assert.equal(fs.readFileSync(existingPath, "utf-8"), existingContent);

      // 2. ENOSPC disk full leaves existing file intact and cleans up `.part`
      const st = readFakeState(env.stateFile);
      st.behaviors = { downloadDiskFull: true };
      writeFakeState(env.stateFile, st);
      await assert.rejects(
        () =>
          env.browser.downloadFileFromRuntime({
            projectId: env.projectId,
            runtimeId: "rt_active",
            remotePath: "/content/report.json",
            conflictStrategy: "rename",
          }),
        (err) => isHubError(err) && err.message.includes("ENOSPC"),
      );
      assert.equal(fs.readFileSync(existingPath, "utf-8"), existingContent);
      assert.equal(
        fs.readdirSync(env.toolboxDir).some((f) => f.endsWith(".part")),
        false,
      );

      // 3. Corrupted digest rejects, cleans `.part`, preserves existing file
      st.behaviors = { downloadFailFirstN: 1, downloadCorruptFirst: true };
      st.downloadAttempts = 0;
      writeFakeState(env.stateFile, st);
      await assert.rejects(
        () =>
          env.browser.downloadFileFromRuntime({
            projectId: env.projectId,
            runtimeId: "rt_active",
            remotePath: "/content/report.json",
            conflictStrategy: "rename",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      );
      assert.equal(fs.readFileSync(existingPath, "utf-8"), existingContent);
      assert.equal(
        fs.readdirSync(env.toolboxDir).some((f) => f.endsWith(".part")),
        false,
      );

      // 4. Retry succeeds via auto-rename `report (1).json` with 0 compute re-exec!
      const dlToolbox = await env.browser.downloadFileFromRuntime({
        projectId: env.projectId,
        runtimeId: "rt_active",
        remotePath: "/content/report.json",
        targetKind: "toolbox_default",
        conflictStrategy: "rename",
        actor: "panel",
      });
      assert.equal(dlToolbox.transfer.status, "verified");
      assert.equal(dlToolbox.transfer.renamedOnConflict, true);
      assert.equal(dlToolbox.transfer.fileName, "report (1).json");
      assert.equal(dlToolbox.transfer.actualSha256, reportSha);
      assert.equal(dlToolbox.transfer.execCountDelta, 0);
      assert.equal(dlToolbox.driveArchiveAuthorized, false);
      assert.equal(fs.readFileSync(existingPath, "utf-8"), existingContent);
      assert.equal(sha256(fs.readFileSync(dlToolbox.localFilePath)), reportSha);

      // 5. Download to bound workspace (Drive still NOT auto-enabled!)
      const dlWs = await env.browser.downloadFileFromRuntime({
        projectId: env.projectId,
        runtimeId: "rt_active",
        remotePath: "/content/report.json",
        targetKind: "workspace_bound",
        jobId: "job_v11_test",
        actor: "agent",
      });
      assert.equal(dlWs.transfer.status, "verified");
      assert.equal(dlWs.transfer.actualSha256, reportSha);
      assert.equal(dlWs.driveArchiveAuthorized, false);
      assert.equal(dlWs.transfer.driveArchiveAuthorized, false);
      assert.equal(sha256(fs.readFileSync(dlWs.localFilePath)), reportSha);

      // Verify ZERO `exec` compute calls happened throughout all retries
      const finalState = readFakeState(env.stateFile);
      const execCounts = (finalState.execCountBySession ?? {}) as Record<string, number>;
      assert.equal(execCounts[env.sessionName] ?? 0, 0);

      // Both actors locate identical persisted records
      const transfers = env.browser.listTransfers(env.projectId);
      assert.ok(transfers.some((t) => t.transferId === dlToolbox.transfer.transferId && t.actualSha256 === reportSha));
      assert.ok(transfers.some((t) => t.transferId === dlWs.transfer.transferId && t.actualSha256 === reportSha));
    } finally {
      env.cleanup();
    }
  });
});
