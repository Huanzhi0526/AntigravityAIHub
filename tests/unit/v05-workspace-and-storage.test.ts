import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { AdapterRegistry, type PlatformAdapter } from "../../src/adapters/index.js";
import { HubService } from "../../src/server/snapshot.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  deriveAliasProjectId,
  detectSensitivePatterns,
  normalizeAndValidateWorkspacePath,
  CAPABILITY_LEVEL_LABELS,
  CONNECTION_STATUS_LABELS,
  type HostDiagnostics,
  type JobArtifactView,
  type PlatformId,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import {
  attachBindingToJob,
  copyArtifactToTarget,
  getTaskWorkspaceBinding,
  getToolboxStorageConfig,
  listArtifactCopyRecords,
  persistTaskWorkspaceBinding,
  revokeTaskWorkspaceBinding,
  setDefaultSaveDir,
  validateInputAgainstTaskBinding,
  validateStepInputAgainstDraft,
  validateTaskWorkspaceBindingInput,
} from "../../src/workspace/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Of(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function createOfflineAdapters(): AdapterRegistry {
  const mk = (id: PlatformId, displayName: string): PlatformAdapter => ({
    id,
    displayName,
    officialUrl: "https://example.invalid",
    getStatus: async () => ({
      id,
      displayName,
      connectionStatus: "unconfigured",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.unconfigured,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "未配置（离线测试）",
      sampledAt: null,
      dataSourceLabel: "离线控制桩",
      metrics: [],
      missingPreconditions: [],
      nextStep: "离线测试桩",
      officialUrl: "https://example.invalid",
    }),
  });
  return new AdapterRegistry([
    mk("colab", "Google Colab"),
    mk("flow", "Google Flow"),
    mk("aistudio", "Google AI Studio"),
  ]);
}

const HOST_AUX: HostDiagnostics = {
  clientName: "v05-unit-host",
  clientVersion: "0.2.0",
  protocolVersion: "2025-11-25",
  supportsMcpUi: true,
  supportsAntigravityAuxPane: true,
  uiRenderMode: "aux_pane_capable",
  uiRenderNote: "aux pane unit test",
};

function seedArtifactFile(
  dataDir: string,
  projectId: string,
  relativePath: string,
  content: Buffer,
  jobId = "job_v05_001",
  artifactId = "art_v05_001",
): JobArtifactView {
  const fullPath = path.join(dataDir, "artifacts", projectId, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
  return {
    artifactId,
    jobId,
    stepId: "step_1",
    projectId,
    platform: "flow",
    kind: "image",
    title: "测试参考图",
    relativePath,
    mimeType: "image/png",
    sizeBytes: content.byteLength,
    sha256: sha256Of(content),
    verificationStatus: "simulated_verified",
    verificationNote: "单元模拟校验通过",
    remoteRef: null,
    isSimulated: true,
    createdAt: "2026-12-29T08:00:00.000Z",
  };
}

function createDirSymlinkOrJunction(targetDir: string, linkPath: string): void {
  const type = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(targetDir, linkPath, type);
}

describe("V05 (#25) Global storage, safe copy/save-as & per-task workspace binding (unit)", () => {
  it("configures global default save dir with no workspace and rejects unsafe paths", () => {
    const dataDir = createTempDir("ai-hub-v05-data-");
    const customDir = createTempDir("ai-hub-v05-custom-");
    const linkTarget = createTempDir("ai-hub-v05-linktarget-");
    const symlinkPath = path.join(dataDir, "sym-dir");
    const db = new HubDatabase(dataDir);

    try {
      const initial = getToolboxStorageConfig(db);
      assert.equal(initial.configuredCustomDir, false);
      assert.equal(initial.defaultSaveDirLabel, "<toolbox-default>/toolbox-outputs");

      // Configure custom dir with NO workspace bound
      const updated = setDefaultSaveDir(db, customDir);
      assert.equal(updated.configuredCustomDir, true);
      assert.ok(updated.defaultSaveDirLabel.includes("<custom-dir>/"));
      assert.equal(detectSensitivePatterns(JSON.stringify(updated)).length, 0);

      // Traversal, URL, UNC, control char, sensitive path, and symlink MUST be rejected
      assert.throws(() => setDefaultSaveDir(db, `${customDir}\\..\\escape`), /PATH_FORBIDDEN|穿越/);
      assert.throws(() => setDefaultSaveDir(db, "https://example.com/dir"), /URL|协议/);
      assert.throws(() => setDefaultSaveDir(db, "\\\\server\\share\\dir"), /UNC|共享/);
      assert.throws(() => setDefaultSaveDir(db, `${customDir}\u0000bad`), /控制字符/);
      assert.throws(() => setDefaultSaveDir(db, path.join(customDir, ".ssh")), /敏感/);

      createDirSymlinkOrJunction(linkTarget, symlinkPath);
      assert.throws(() => setDefaultSaveDir(db, symlinkPath), /软链接|联接/);
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(customDir, { recursive: true, force: true });
      fs.rmSync(linkTarget, { recursive: true, force: true });
    }
  });

  it("performs atomic copy_to_workspace and save_as preserving original, keeping global default unchanged, handling collisions and non-writable targets", () => {
    const dataDir = createTempDir("ai-hub-v05-copy-data-");
    const customDefault = createTempDir("ai-hub-v05-default-");
    const wsDir = createTempDir("ai-hub-v05-ws-");
    const saveAsDir = createTempDir("ai-hub-v05-saveas-");
    const db = new HubDatabase(dataDir);

    try {
      const cfg = setDefaultSaveDir(db, customDefault);
      const originalBytes = Buffer.from("AI-HUB-V05-ARTIFACT-PAYLOAD-001", "utf8");
      const artifact = seedArtifactFile(
        dataDir,
        GLOBAL_TOOLBOX_PROJECT_ID,
        "AIHub/outputs/job_v05_001/hero.png",
        originalBytes,
      );
      const originalPath = path.join(
        dataDir,
        "artifacts",
        GLOBAL_TOOLBOX_PROJECT_ID,
        "AIHub",
        "outputs",
        "job_v05_001",
        "hero.png",
      );

      // 1. One-time copy to workspace
      const wsCopiesDir = path.join(wsDir, "AIHub", "copies");
      const copyRes = copyArtifactToTarget({
        db,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        artifact,
        copyKind: "copy_to_workspace",
        targetDir: wsCopiesDir,
        workspaceBoundaryRealPath: wsDir,
      });

      assert.equal(copyRes.originalPreserved, true);
      assert.equal(copyRes.globalDefaultDirUnchanged, true);
      assert.equal(copyRes.copyRecord.renamedOnConflict, false);
      assert.equal(copyRes.copyRecord.sha256, sha256Of(originalBytes));
      assert.equal(getToolboxStorageConfig(db).defaultDirFingerprint, cfg.defaultDirFingerprint);
      assert.deepEqual(fs.readFileSync(originalPath), originalBytes);
      assert.deepEqual(fs.readFileSync(path.join(wsCopiesDir, "hero.png")), originalBytes);
      assert.equal(detectSensitivePatterns(JSON.stringify(copyRes)).length, 0);

      // 2. Collision auto-rename (NEVER overwrite existing file or original!)
      const existingContent = Buffer.from("EXISTING-USER-FILE-KEEP-ME", "utf8");
      fs.writeFileSync(path.join(saveAsDir, "hero.png"), existingContent);

      const saveAsRes = copyArtifactToTarget({
        db,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        artifact,
        copyKind: "save_as",
        targetDir: saveAsDir,
      });
      assert.equal(saveAsRes.copyRecord.renamedOnConflict, true);
      assert.equal(saveAsRes.copyRecord.targetFileName, "hero (1).png");
      assert.deepEqual(fs.readFileSync(path.join(saveAsDir, "hero.png")), existingContent);
      assert.deepEqual(fs.readFileSync(path.join(saveAsDir, "hero (1).png")), originalBytes);
      assert.deepEqual(fs.readFileSync(originalPath), originalBytes);
      assert.equal(getToolboxStorageConfig(db).defaultDirFingerprint, cfg.defaultDirFingerprint);

      // 3. Collision with conflictStrategy='fail' fails safely without overwriting
      assert.throws(() => {
        copyArtifactToTarget({
          db,
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          artifact,
          copyKind: "save_as",
          targetDir: saveAsDir,
          conflictStrategy: "fail",
        });
      }, /同名文件/);
      assert.deepEqual(fs.readFileSync(path.join(saveAsDir, "hero.png")), existingContent);
      assert.deepEqual(fs.readFileSync(originalPath), originalBytes);

      // 4. Non-writable / invalid target (an existing regular file passed as target directory)
      const fileAsDir = path.join(saveAsDir, "not-a-dir.txt");
      fs.writeFileSync(fileAsDir, "block", "utf8");
      assert.throws(() => {
        copyArtifactToTarget({
          db,
          projectId: GLOBAL_TOOLBOX_PROJECT_ID,
          artifact,
          copyKind: "save_as",
          targetDir: fileAsDir,
        });
      }, /必须是目录/);

      // Ensure zero leftover .part files and original artifact intact
      const leftOverParts = fs
        .readdirSync(saveAsDir)
        .filter((name) => name.endsWith(".part"));
      assert.equal(leftOverParts.length, 0);
      assert.deepEqual(fs.readFileSync(originalPath), originalBytes);

      // Copy history persisted
      const history = listArtifactCopyRecords(db, GLOBAL_TOOLBOX_PROJECT_ID, artifact.artifactId);
      assert.equal(history.length, 2);
      assert.ok(history.some((r) => r.copyKind === "copy_to_workspace"));
      assert.ok(history.some((r) => r.copyKind === "save_as" && r.renamedOnConflict));
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(customDefault, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
      fs.rmSync(saveAsDir, { recursive: true, force: true });
    }
  });

  it("enforces per-task workspace binding scope, blocks symlink escape, traversal, sensitive files, and unauthorized exfiltration", () => {
    const dataDir = createTempDir("ai-hub-v05-bind-data-");
    const wsDir = createTempDir("ai-hub-v05-bind-ws-");
    const outsideDir = createTempDir("ai-hub-v05-outside-");
    const db = new HubDatabase(dataDir);

    try {
      const allowedDir = path.join(wsDir, "inputs");
      const unauthDir = path.join(wsDir, "private-notes");
      fs.mkdirSync(allowedDir, { recursive: true });
      fs.mkdirSync(unauthDir, { recursive: true });

      const allowedFile = path.join(allowedDir, "brief.txt");
      const unauthFile = path.join(unauthDir, "internal.txt");
      const envFile = path.join(allowedDir, ".env");
      const outsideSecret = path.join(outsideDir, "outside-data.txt");
      fs.writeFileSync(allowedFile, "public brief", "utf8");
      fs.writeFileSync(unauthFile, "private note", "utf8");
      fs.writeFileSync(envFile, "API_KEY=not-real", "utf8");
      fs.writeFileSync(outsideSecret, "outside data", "utf8");

      const junctionEscape = path.join(wsDir, "escape-link");
      createDirSymlinkOrJunction(outsideDir, junctionEscape);

      // Valid binding
      const draft = validateTaskWorkspaceBindingInput({
        input: {
          workspacePath: wsDir,
          allowedInputPaths: [allowedFile],
          outputSubdir: "AIHub/outputs/task_a",
        },
        targetAccountAlias: "会员测试号",
        targetPlatform: "aistudio",
      });

      const binding = persistTaskWorkspaceBinding({
        db,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        planId: "plan_bind_1",
        draft,
      });

      assert.ok(binding.scopeSummary.includes(draft.workspaceAlias));
      assert.ok(binding.scopeSummary.includes("会员测试号"));
      assert.ok(binding.scopeSummary.includes("aistudio"));
      assert.equal(binding.outputSubdir, "AIHub/outputs/task_a/");
      assert.equal(binding.allowedInputs.length, 1);
      assert.equal(detectSensitivePatterns(JSON.stringify(binding)).length, 0);

      // Allowed file passes
      assert.equal(validateStepInputAgainstDraft(draft, allowedFile).allowed, true);

      // Unauthorized file inside workspace MUST be blocked
      const unauthCheck = validateStepInputAgainstDraft(draft, unauthFile);
      assert.equal(unauthCheck.allowed, false);
      assert.equal(unauthCheck.code, HUB_ERROR_CODES.PATH_FORBIDDEN);

      // Sensitive file MUST be blocked
      const envCheck = validateStepInputAgainstDraft(draft, envFile);
      assert.equal(envCheck.allowed, false);
      assert.equal(envCheck.code, HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED);

      // Traversal MUST be blocked
      const travCheck = validateStepInputAgainstDraft(draft, path.join(allowedDir, "..", "private-notes", "internal.txt"));
      assert.equal(travCheck.allowed, false);
      assert.equal(travCheck.code, HUB_ERROR_CODES.PATH_FORBIDDEN);

      // Symlink/junction escape MUST be blocked both at binding time and step check time
      assert.throws(
        () =>
          validateTaskWorkspaceBindingInput({
            input: { workspacePath: wsDir, allowedInputPaths: [junctionEscape] },
          }),
        /软链接|联接|逃逸/,
      );
      const escapeCheck = validateStepInputAgainstDraft(draft, path.join(junctionEscape, "outside-data.txt"));
      assert.equal(escapeCheck.allowed, false);
      assert.equal(escapeCheck.code, HUB_ERROR_CODES.PATH_FORBIDDEN);

      // Revoking binding blocks future operations while keeping original job binding metadata intact
      attachBindingToJob(db, GLOBAL_TOOLBOX_PROJECT_ID, "plan_bind_1", "job_bind_1");
      const revoked = revokeTaskWorkspaceBinding(db, GLOBAL_TOOLBOX_PROJECT_ID, binding.bindingId);
      assert.equal(revoked?.status, "revoked");
      const afterRevoke = validateInputAgainstTaskBinding(
        db,
        GLOBAL_TOOLBOX_PROJECT_ID,
        binding.bindingId,
        allowedFile,
      );
      assert.equal(afterRevoke.allowed, false);
      assert.equal(afterRevoke.code, HUB_ERROR_CODES.AUTH_REQUIRED);

      // Original job binding still points to its original output subdir & workspace fingerprint
      const fetched = getTaskWorkspaceBinding(db, GLOBAL_TOOLBOX_PROJECT_ID, { jobId: "job_bind_1" });
      assert.equal(fetched?.workspaceFingerprint, binding.workspaceFingerprint);
      assert.equal(fetched?.outputSubdir, "AIHub/outputs/task_a/");
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("isolates workspace switching, failed workspace detection, and same-name legacy alias vs workspace projects", async () => {
    const dataDir = createTempDir("ai-hub-v05-iso-data-");
    const wsA = createTempDir("ai-hub-v05-wsA-");
    const wsB = createTempDir("ai-hub-v05-wsB-");
    const db = new HubDatabase(dataDir);
    const service = new HubService({
      db,
      adapters: createOfflineAdapters(),
      // Simulate failed workspace detection env
      trustedWorkspaceEnv: "not-a-valid-workspace-path",
    });

    try {
      // 1. Failed workspace detection STILL allows Global Toolbox operations
      const opened = await service.openHub({}, HOST_AUX);
      assert.equal(opened.isError, false);
      assert.equal(opened.snapshot.scopeMode, "global");
      assert.equal(opened.snapshot.detectedWorkspace, null);
      assert.equal(opened.snapshot.workspaceStorage?.configuredCustomDir, false);

      // 2. Bind task A to wsA in Global Toolbox mode
      const bindA = await service.handleArtifacts(
        {
          action: "bind_task_workspace",
          planId: "plan_iso_a",
          jobId: "job_iso_a",
          workspacePath: wsA,
          outputSubdir: "AIHub/outputs/taskA",
          targetPlatform: "colab",
        },
        HOST_AUX,
      );
      assert.equal(bindA.isError, false);
      const bindingAId = bindA.binding?.bindingId;
      assert.ok(bindingAId);

      // 3. Register same-name legacy alias project and workspace project — NEVER merged!
      const aliasProj = db.upsertAliasProject({ projectAlias: "Demo" });
      const wsSameNameDir = path.join(wsB, "Demo");
      fs.mkdirSync(wsSameNameDir, { recursive: true });
      const wsProj = db.upsertWorkspaceProject({ workspacePath: wsSameNameDir });
      assert.notEqual(aliasProj.projectId, wsProj.projectId);
      assert.equal(aliasProj.projectId, deriveAliasProjectId("Demo"));
      assert.equal(wsProj.projectId, normalizeAndValidateWorkspacePath(wsSameNameDir).projectId);

      // 4. Switching active session project to wsProj does NOT migrate or expose task A binding
      const switched = await service.selectProject(
        { projectId: wsProj.projectId, sessionId: "session_primary" },
        HOST_AUX,
      );
      assert.equal(switched.isError, false);
      assert.equal(switched.snapshot.activeProject?.projectId, wsProj.projectId);

      const lookupInOtherProj = await service.handleArtifacts(
        { action: "get_task_binding", projectId: wsProj.projectId, jobId: "job_iso_a" },
        HOST_AUX,
      );
      assert.equal(lookupInOtherProj.isError, false);
      assert.equal(lookupInOtherProj.binding, null);

      // Task A binding in Global Toolbox retains original workspace & output subdir
      const lookupOriginal = await service.handleArtifacts(
        { action: "get_task_binding", projectId: GLOBAL_TOOLBOX_PROJECT_ID, jobId: "job_iso_a" },
        HOST_AUX,
      );
      assert.equal(lookupOriginal.binding?.workspaceFingerprint, bindA.binding?.workspaceFingerprint);
      assert.equal(lookupOriginal.binding?.outputSubdir, "AIHub/outputs/taskA/");
    } finally {
      service.close();
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(wsA, { recursive: true, force: true });
      fs.rmSync(wsB, { recursive: true, force: true });
    }
  });
});
