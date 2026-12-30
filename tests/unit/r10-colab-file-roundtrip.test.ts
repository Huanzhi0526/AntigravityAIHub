import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  COLAB_REAL_LS_HONESTY_NOTE,
  ColabRealFileRoundtripService,
  ColabRoundtripError,
  assertControlledColabExecArgs,
  buildRealColabDownloadArgv,
  buildRealColabLsArgv,
  buildRealColabUploadArgv,
  ensureColabDailyRuntimeSchema,
  isControlledColabExecArgs,
  parseColabWhoamiOutput,
  parseRealColabLsPlainText,
  type ColabCliExecOptions,
  type ColabCliExecResult,
  type ColabCliLocateResult,
  type ColabCliRunner,
} from "../../src/adapters/colab/index.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { HUB_ERROR_CODES, detectSensitivePatterns, isHubError } from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";
import { setDefaultSaveDir } from "../../src/workspace/index.js";

function sha256(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeTempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class Real081FakeColabRunner implements ColabCliRunner {
  readonly remoteStore = new Map<string, Buffer>();
  readonly remoteDirs = new Set<string>(["/content", "/content/outputs"]);
  readonly invocations: string[][] = [];
  sessions: Array<{ sessionName: string; endpoint: string; hardware: string }> = [
    { sessionName: "aihub-daily-r10a1", endpoint: "m-s-hub-r10", hardware: "T4" },
    { sessionName: "ext-manual-nb", endpoint: "m-s-ext-r10", hardware: "CPU" },
  ];
  email = ["r10owner", "example.invalid"].join("@");
  failNextDownload: "interrupt" | "corrupt_bytes" | "truncate" | "enospc" | null = null;

  async locate(): Promise<ColabCliLocateResult> {
    return {
      found: true,
      executablePath: "C:\\fake-bin\\colab.exe",
      locationLabel: "受控模拟 google-colab-cli 0.8.1",
      source: "injected",
    };
  }

  async exec(
    _executablePath: string,
    args: readonly string[],
    _options?: ColabCliExecOptions,
  ): Promise<ColabCliExecResult> {
    this.invocations.push([...args]);
    const sub = (args[0] ?? "").toLowerCase();

    if (sub === "version") {
      return { args: [...args], exitCode: 0, stdout: "Version: 0.8.1\n", stderr: "", timedOut: false, durationMs: 3 };
    }
    if (sub === "whoami") {
      return {
        args: [...args],
        exitCode: 0,
        stdout: `Auth provider: oauth2\nEmail: ${this.email}\nExpires in: 3600s\nScopes:\n- https://www.googleapis.com/auth/colaboratory\n`,
        stderr: "",
        timedOut: false,
        durationMs: 3,
      };
    }
    if (sub === "sessions") {
      if (this.sessions.length === 0) {
        return { args: [...args], exitCode: 0, stdout: "[colab] No active sessions found on server.\n", stderr: "", timedOut: false, durationMs: 3 };
      }
      return {
        args: [...args],
        exitCode: 0,
        stdout: this.sessions
          .map((s) => `[${s.sessionName}] ${s.endpoint} | Hardware: ${s.hardware} | Shape: Standard | Variant: DEFAULT`)
          .join("\n"),
        stderr: "",
        timedOut: false,
        durationMs: 3,
      };
    }
    if (sub === "ls") {
      // Real 0.8.1 format: ls -s <session> <path>
      const dir = args[3] ?? "/content";
      if (!this.remoteDirs.has(dir)) {
        return {
          args: [...args],
          exitCode: 1,
          stdout: `[colab] Error: No such directory: ${dir}\n`,
          stderr: "",
          timedOut: false,
          durationMs: 4,
        };
      }
      const prefix = dir === "/content" ? "/content/" : `${dir}/`;
      const dirNames = new Set<string>();
      const fileNames = new Set<string>();
      for (const d of this.remoteDirs) {
        if (d.startsWith(prefix)) {
          const rest = d.slice(prefix.length);
          const first = rest.split("/")[0];
          if (first) dirNames.add(`${first}/`);
        }
      }
      for (const f of this.remoteStore.keys()) {
        if (f.startsWith(prefix)) {
          const rest = f.slice(prefix.length);
          if (rest && !rest.includes("/")) {
            fileNames.add(rest);
          } else if (rest.includes("/")) {
            dirNames.add(`${rest.split("/")[0]}/`);
          }
        }
      }
      const lines = [...[...dirNames].sort(), ...[...fileNames].sort()];
      return {
        args: [...args],
        exitCode: 0,
        stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "",
        stderr: "",
        timedOut: false,
        durationMs: 4,
      };
    }
    if (sub === "upload") {
      // upload -s <session> <local> <remote>
      const localPath = args[3]!;
      const remotePath = args[4]!;
      const bytes = fs.readFileSync(localPath);
      this.remoteStore.set(remotePath, bytes);
      const parent = path.posix.dirname(remotePath);
      this.remoteDirs.add(parent);
      return {
        args: [...args],
        exitCode: 0,
        stdout: `[colab] Uploaded '${localPath}' to '${remotePath}'\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }
    if (sub === "download") {
      // download -s <session> <remote> <local>
      const remotePath = args[3]!;
      const localDest = args[4]!;
      const mode = this.failNextDownload;
      this.failNextDownload = null;

      if (mode === "interrupt") {
        // Simulate partial write before connection dropped!
        fs.writeFileSync(localDest, Buffer.from("partial-broken-bytes"));
        return {
          args: [...args],
          exitCode: 1,
          stdout: "",
          stderr: "[colab] Download failed: connection reset by peer\n",
          timedOut: false,
          durationMs: 5,
        };
      }
      if (mode === "enospc") {
        fs.writeFileSync(localDest, Buffer.from("partial"));
        return {
          args: [...args],
          exitCode: 1,
          stdout: "",
          stderr: "ENOSPC: no space left on device\n",
          timedOut: false,
          durationMs: 5,
        };
      }
      const data = this.remoteStore.get(remotePath);
      if (!data) {
        return {
          args: [...args],
          exitCode: 1,
          stdout: `[colab] Download failed: missing ${remotePath}\n`,
          stderr: "",
          timedOut: false,
          durationMs: 4,
        };
      }
      if (mode === "corrupt_bytes") {
        const tampered = Buffer.from(data);
        tampered[0] = (tampered[0] ?? 0) ^ 0xff;
        fs.writeFileSync(localDest, tampered);
      } else if (mode === "truncate") {
        fs.writeFileSync(localDest, data.subarray(0, Math.max(1, Math.floor(data.length / 2))));
      } else {
        fs.writeFileSync(localDest, data);
      }
      return {
        args: [...args],
        exitCode: 0,
        stdout: `[colab] Downloaded '${remotePath}' to '${localDest}'\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    return { args: [...args], exitCode: 2, stdout: "", stderr: `unexpected: ${args.join(" ")}`, timedOut: false, durationMs: 2 };
  }
}

async function setupHarness() {
  const root = makeTempRoot("ai-hub-r10-unit-");
  const dataDir = path.join(root, "data");
  const toolboxDir = path.join(root, "toolbox-out");
  const allowedDir = path.join(root, "authorized-in");
  const unauthDir = path.join(root, "unauth-in");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toolboxDir, { recursive: true });
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(unauthDir, { recursive: true });

  const db = new HubDatabase(dataDir);
  const project = db.ensureGlobalToolboxProject();
  const projectId = project.projectId;
  setDefaultSaveDir(db, toolboxDir);
  ensureColabDailyRuntimeSchema(db);

  const policyEngine = new PolicyEngine({ db });
  const runner = new Real081FakeColabRunner();

  const who = await runner.exec("fake", ["whoami"]);
  const parsedWho = parseColabWhoamiOutput(who.stdout);
  assert.equal(parsedWho.ok, true);
  const tag = /#([0-9a-f]{4,6})\b/i.exec(parsedWho.data.maskedAccountAlias);
  const alias = tag ? `Colab主号 #${tag[1]}` : "Colab主号";

  const proposed = policyEngine.handlePolicyRequest(
    {
      action: "propose",
      projectId,
      reason: "R10 离线受控测试策略",
      changes: {
        accountAlias: alias,
        allowedPlatforms: ["colab"],
        addAllowedInputDirs: [{ path: allowedDir, label: "已授权输入" }],
      },
    },
    "agent",
  );
  assert.ok(proposed.proposal);
  policyEngine.confirmPolicyProposal({
    projectId,
    proposalId: proposed.proposal.proposalId,
    basePolicyVersion: proposed.policyVersion,
    challengeToken: proposed.proposal.challengeToken,
    decision: "approve",
  });

  const nowIso = "2026-12-30T03:00:00.000Z";
  const insertDailyRuntime = (opts: {
    runtimeId: string;
    sessionName: string;
    status: string;
    ownership?: string;
  }) => {
    db.getConnection()
      .prepare(
        `INSERT INTO colab_daily_runtimes (
          runtime_id, project_id, request_key, session_name, server_endpoint, account_alias,
          requested_hardware, actual_hardware, requested_memory_tier, effective_memory_tier,
          ownership, status, duration_minutes, reclaim_margin_minutes, cu_rate_upper_bound,
          estimated_cu_upper_bound, pre_launch_baseline_json, started_at, scheduled_stop_at,
          next_action, updated_at
        ) VALUES (?, ?, ?, ?, 'm-s-hub-r10', ?, 't4', 'T4', 'standard', 'standard',
          ?, ?, 30, 2, 1.96, 0.98, '[]', ?, '2026-12-30T03:30:00.000Z', '', ?)`,
      )
      .run(
        opts.runtimeId,
        projectId,
        `req_${opts.runtimeId}`,
        opts.sessionName,
        alias,
        opts.ownership ?? "hub_owned",
        opts.status,
        nowIso,
        nowIso,
      );
  };

  insertDailyRuntime({
    runtimeId: "rt_r10_active",
    sessionName: "aihub-daily-r10a1",
    status: "active",
  });
  insertDailyRuntime({
    runtimeId: "rt_r10_expired",
    sessionName: "aihub-daily-r10old",
    status: "released_verified",
  });

  const service = new ColabRealFileRoundtripService({
    db,
    policyEngine,
    runner,
    clock: () => new Date(nowIso),
  });

  return {
    root,
    db,
    projectId,
    toolboxDir,
    allowedDir,
    unauthDir,
    runner,
    service,
    alias,
    cleanup: () => {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("R10 (#58) Real google-colab-cli 0.8.1 plain-text ls & file roundtrip", () => {
  it("validates real 0.8.1 ls/upload/download argv and parses plain-text ls honestly with unknown metadata", () => {
    assert.deepEqual(buildRealColabLsArgv("aihub-daily-abc1", "/content"), [
      "ls",
      "-s",
      "aihub-daily-abc1",
      "/content",
    ]);
    assert.deepEqual(buildRealColabLsArgv("aihub-daily-abc1", "content"), [
      "ls",
      "-s",
      "aihub-daily-abc1",
      "/content",
    ]);
    assert.deepEqual(
      buildRealColabUploadArgv("aihub-daily-abc1", "D:\\Safe\\a.csv", "/content/a.csv"),
      ["upload", "-s", "aihub-daily-abc1", "D:\\Safe\\a.csv", "/content/a.csv"],
    );
    assert.deepEqual(
      buildRealColabDownloadArgv("aihub-daily-abc1", "/content/a.csv", "D:\\Safe\\a.part"),
      ["download", "-s", "aihub-daily-abc1", "/content/a.csv", "D:\\Safe\\a.part"],
    );

    // Whitelist accepts real 0.8.1 top-level `ls` and rejects unsafe forms
    assert.equal(isControlledColabExecArgs(["ls", "-s", "aihub-daily-abc1", "/content"]), true);
    assert.deepEqual(
      assertControlledColabExecArgs(["ls", "-s", "aihub-daily-abc1", "/content/outputs"]),
      ["ls", "-s", "aihub-daily-abc1", "/content/outputs"],
    );
    for (const bad of [
      ["ls"],
      ["ls", "/content"],
      ["ls", "-s", "ext-manual-nb", "/content"],
      ["ls", "-s", "aihub-daily-abc1", "/etc"],
      ["ls", "-s", "aihub-daily-abc1", "/content/../etc"],
      ["ls", "-s", "aihub-daily-abc1", "/content", "--extra"],
      ["rm", "-s", "aihub-daily-abc1", "/content/a.csv"],
      ["drivemount", "-s", "aihub-daily-abc1"],
    ]) {
      assert.equal(isControlledColabExecArgs(bad), false, `Expected rejected: ${bad.join(" ")}`);
    }

    // Plain-text parsing matching google-colab-cli 0.8.1 `files.py:ls`
    const parsed = parseRealColabLsPlainText(
      "\u001b[34moutputs/\u001b[0m\r\nresult.csv\r\n../escape.txt\r\n.env\r\n",
      "/content",
    );
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0]!.name, "outputs");
    assert.equal(parsed[0]!.isDir, true);
    assert.equal(parsed[0]!.path, "/content/outputs");
    assert.equal(parsed[1]!.name, "result.csv");
    assert.equal(parsed[1]!.isDir, false);
    assert.equal(parsed[2]!.name, ".env");
    assert.equal(parsed[2]!.sensitiveBlocked, true);

    for (const entry of parsed) {
      assert.equal(entry.sizeBytes, null);
      assert.equal(entry.sizeStatus, "unknown");
      assert.equal(entry.sha256, null);
      assert.equal(entry.sha256Status, "unknown");
      assert.equal(entry.isSymlink, null);
      assert.equal(entry.symlinkStatus, "unknown");
      assert.equal(entry.modifiedAt, null);
      assert.equal(entry.mtimeStatus, "unknown");
      assert.equal(entry.metadataHonestyNote, COLAB_REAL_LS_HONESTY_NOTE);
    }

    // Rejects legacy fake JSON marker instead of fabricating structured metadata
    assert.throws(
      () => parseRealColabLsPlainText('AIHUB_FILES_JSON:{"entries":[]}', "/content"),
      (err) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
    );

    // Parses upstream CLI error cleanly
    assert.throws(
      () => parseRealColabLsPlainText("[colab] Error: Directory not found", "/content/nope"),
      (err) => isHubError(err) && err.code === HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
    );
  });

  it("performs verified upload -> download roundtrip with SHA-256 check while Drive auth is denied", async () => {
    const h = await setupHarness();
    try {
      const payload = Buffer.from("AI Hub R10 真实往返校验数据\nline-2-0123456789\n", "utf-8");
      const srcPath = path.join(h.allowedDir, "sample-roundtrip.txt");
      fs.writeFileSync(srcPath, payload);
      const expectedHash = sha256(payload);

      // Default Drive authorization MUST be false
      const driveBefore = h.service.getDriveArchiveAuth(h.projectId);
      assert.equal(driveBefore.authorized, false);

      // Remote listing uses real top-level `ls`
      h.runner.remoteStore.set("/content/existing.dat", Buffer.from("abc"));
      const listing = await h.service.listRemoteFiles({
        projectId: h.projectId,
        runtimeId: "rt_r10_active",
        remoteDir: "/content",
      });
      assert.equal(listing.cliCommand, "ls");
      assert.equal(listing.outputFormat, "plain_text");
      assert.equal(listing.driveArchiveAuthorized, false);
      const existing = listing.entries.find((e) => e.name === "existing.dat");
      assert.ok(existing);
      assert.equal(existing.sizeBytes, null);
      assert.equal(existing.sizeStatus, "unknown");
      assert.equal(existing.sha256Status, "unknown");
      assert.equal(existing.symlinkStatus, "unknown");

      // Roundtrip succeeds 100% WITHOUT Google Drive authorization!
      const rt = await h.service.verifyRoundtrip({
        projectId: h.projectId,
        runtimeId: "rt_r10_active",
        localFilePath: srcPath,
        remotePath: "/content/outputs/sample-roundtrip.txt",
        targetKind: "toolbox_default",
        actor: "panel",
      });
      assert.equal(rt.roundtripVerified, true);
      assert.equal(rt.driveArchiveAuthorized, false);
      assert.equal(rt.sha256, expectedHash);
      assert.equal(rt.sizeBytes, payload.byteLength);
      assert.equal(rt.downloadRecord.integrityBasis, "local_roundtrip_sha256");
      assert.equal(rt.downloadRecord.digestMatched, true);
      assert.equal(sha256(fs.readFileSync(rt.localFilePath)), expectedHash);

      // Zero sensitive leakage
      assert.equal(detectSensitivePatterns(JSON.stringify(rt)).length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("blocks traversal, unauthorized dir, symlink escape, sensitive file, and silent overwrite", async () => {
    const h = await setupHarness();
    try {
      const okFile = path.join(h.allowedDir, "ok.txt");
      fs.writeFileSync(okFile, "safe");
      const unauthFile = path.join(h.unauthDir, "outside-note.txt");
      fs.writeFileSync(unauthFile, "outside");
      const envFile = path.join(h.allowedDir, ".env");
      fs.writeFileSync(envFile, "FAKE_KEY=placeholder");

      // 1. Traversal blocked
      await assert.rejects(
        () =>
          h.service.uploadFile({
            projectId: h.projectId,
            runtimeId: "rt_r10_active",
            localFilePath: path.join(h.allowedDir, "..", "unauth-in", "outside-note.txt"),
            remotePath: "/content/x.txt",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );
      await assert.rejects(
        () =>
          h.service.listRemoteFiles({
            projectId: h.projectId,
            runtimeId: "rt_r10_active",
            remoteDir: "/content/../etc",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.INVALID_INPUT,
      );

      // 2. Unauthorized directory blocked
      await assert.rejects(
        () =>
          h.service.uploadFile({
            projectId: h.projectId,
            runtimeId: "rt_r10_active",
            localFilePath: unauthFile,
            remotePath: "/content/outside.txt",
          }),
        (err) => err instanceof ColabRoundtripError && err.roundtripErrorCode === "UNAUTHORIZED_DIR",
      );

      // 3. Sensitive filename blocked
      await assert.rejects(
        () =>
          h.service.uploadFile({
            projectId: h.projectId,
            runtimeId: "rt_r10_active",
            localFilePath: envFile,
            remotePath: "/content/.env",
          }),
        (err) => isHubError(err) && err.code === HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      );

      // 4. Symlink escape blocked (attempt real symlink; skip only if OS forbids symlink creation)
      const linkPath = path.join(h.allowedDir, "escape-link.txt");
      let symlinkCreated = false;
      try {
        fs.symlinkSync(unauthFile, linkPath, "file");
        symlinkCreated = true;
      } catch {
        // Windows non-elevated accounts may disallow file symlinks without Developer Mode
      }
      if (symlinkCreated) {
        await assert.rejects(
          () =>
            h.service.uploadFile({
              projectId: h.projectId,
              runtimeId: "rt_r10_active",
              localFilePath: linkPath,
              remotePath: "/content/escape.txt",
            }),
          (err) =>
            err instanceof ColabRoundtripError && err.roundtripErrorCode === "SYMLINK_ESCAPE_BLOCKED",
        );
      }

      // 5. Same-name silent overwrite hard-blocked (`OVERWRITE_BLOCKED`)
      const targetExisting = path.join(h.toolboxDir, "report.txt");
      fs.writeFileSync(targetExisting, "ORIGINAL_VALUABLE_CONTENT");
      h.runner.remoteStore.set("/content/report.txt", Buffer.from("NEW_REMOTE_CONTENT"));

      await assert.rejects(
        () =>
          h.service.downloadFile({
            projectId: h.projectId,
            runtimeId: "rt_r10_active",
            remotePath: "/content/report.txt",
            targetKind: "toolbox_default",
          }),
        (err) => err instanceof ColabRoundtripError && err.roundtripErrorCode === "OVERWRITE_BLOCKED",
      );
      assert.equal(fs.readFileSync(targetExisting, "utf-8"), "ORIGINAL_VALUABLE_CONTENT");

      // Explicit `rename` saves alongside without overwriting original
      const renamed = await h.service.downloadFile({
        projectId: h.projectId,
        runtimeId: "rt_r10_active",
        remotePath: "/content/report.txt",
        targetKind: "toolbox_default",
        conflictStrategy: "rename",
      });
      assert.equal(renamed.record.renamedOnConflict, true);
      assert.equal(fs.readFileSync(targetExisting, "utf-8"), "ORIGINAL_VALUABLE_CONTENT");
      assert.equal(fs.readFileSync(renamed.localFilePath, "utf-8"), "NEW_REMOTE_CONTENT");
    } finally {
      h.cleanup();
    }
  });

  it("cleans up .part temp file and preserves existing files on interrupted or corrupted downloads", async () => {
    const h = await setupHarness();
    try {
      const remoteBytes = Buffer.from("COMPLETE_VALID_PAYLOAD_BYTES_1234567890");
      const remoteHash = sha256(remoteBytes);
      h.runner.remoteStore.set("/content/artifact.bin", remoteBytes);

      const finalTarget = path.join(h.toolboxDir, "artifact.bin");
      fs.writeFileSync(finalTarget, "PRE_EXISTING_GOOD_FILE");

      // 1. Interrupted download (non-default filename to exercise .part cleanup directly)
      h.runner.failNextDownload = "interrupt";
      await assert.rejects(
        () =>
          h.service.downloadFile({
            projectId: h.projectId,
            runtimeId: "rt_r10_active",
            remotePath: "/content/artifact.bin",
            targetKind: "toolbox_default",
            targetFileName: "fresh-dl.bin",
          }),
        (err) =>
          err instanceof ColabRoundtripError && err.roundtripErrorCode === "TRANSFER_INTERRUPTED",
      );
      assert.equal(fs.existsSync(path.join(h.toolboxDir, "fresh-dl.bin")), false);
      assert.equal(
        fs.readdirSync(h.toolboxDir).filter((f) => f.endsWith(".part")).length,
        0,
        "All .part temp files must be cleaned up after interruption",
      );
      assert.equal(fs.readFileSync(finalTarget, "utf-8"), "PRE_EXISTING_GOOD_FILE");

      // 2. Corrupted bytes detected by SHA-256 mismatch -> .part deleted, no final file written
      h.runner.failNextDownload = "corrupt_bytes";
      await assert.rejects(
        () =>
          h.service.downloadFile({
            projectId: h.projectId,
            runtimeId: "rt_r10_active",
            remotePath: "/content/artifact.bin",
            targetKind: "toolbox_default",
            targetFileName: "corrupt-dl.bin",
            expectedSha256: remoteHash,
            expectedSizeBytes: remoteBytes.byteLength,
          }),
        (err) => err instanceof ColabRoundtripError && err.roundtripErrorCode === "SHA256_MISMATCH",
      );
      assert.equal(fs.existsSync(path.join(h.toolboxDir, "corrupt-dl.bin")), false);
      assert.equal(fs.readdirSync(h.toolboxDir).filter((f) => f.endsWith(".part")).length, 0);

      // 3. Truncated download detected by size mismatch -> .part deleted
      h.runner.failNextDownload = "truncate";
      await assert.rejects(
        () =>
          h.service.downloadFile({
            projectId: h.projectId,
            runtimeId: "rt_r10_active",
            remotePath: "/content/artifact.bin",
            targetKind: "toolbox_default",
            targetFileName: "trunc-dl.bin",
            expectedSizeBytes: remoteBytes.byteLength,
          }),
        (err) => err instanceof ColabRoundtripError && err.roundtripErrorCode === "SIZE_MISMATCH",
      );
      assert.equal(fs.existsSync(path.join(h.toolboxDir, "trunc-dl.bin")), false);
      assert.equal(fs.readdirSync(h.toolboxDir).filter((f) => f.endsWith(".part")).length, 0);

      // 4. Recovery retry succeeds cleanly
      const recovered = await h.service.downloadFile({
        projectId: h.projectId,
        runtimeId: "rt_r10_active",
        remotePath: "/content/artifact.bin",
        targetKind: "toolbox_default",
        targetFileName: "fresh-dl.bin",
        expectedSha256: remoteHash,
        expectedSizeBytes: remoteBytes.byteLength,
      });
      assert.equal(recovered.record.status, "verified");
      assert.equal(sha256(fs.readFileSync(recovered.localFilePath)), remoteHash);
      assert.equal(fs.readFileSync(finalTarget, "utf-8"), "PRE_EXISTING_GOOD_FILE");
    } finally {
      h.cleanup();
    }
  });

  it("enforces independent Drive archive authorization and rejects expired or backend-missing runtimes", async () => {
    const h = await setupHarness();
    try {
      // Agent CANNOT self-authorize Google Drive archive
      assert.throws(
        () =>
          h.service.setDriveArchiveAuthorization({
            projectId: h.projectId,
            authorized: true,
            callerRole: "agent",
          }),
        (err) =>
          err instanceof ColabRoundtripError && err.roundtripErrorCode === "DRIVE_AUTH_PANEL_ONLY",
      );

      // Drive archive denied by default, zero CLI `drivemount` invocation
      const invBefore = h.runner.invocations.length;
      await assert.rejects(
        () =>
          h.service.archiveToDrive({
            projectId: h.projectId,
            runtimeId: "rt_r10_active",
            remotePath: "/content/out.bin",
            actor: "agent",
          }),
        (err) =>
          err instanceof ColabRoundtripError &&
          err.roundtripErrorCode === "DRIVE_ARCHIVE_UNAUTHORIZED",
      );
      assert.equal(h.runner.invocations.length, invBefore);

      // Expired / released runtime rejected with RUNTIME_EXPIRED
      await assert.rejects(
        () =>
          h.service.listRemoteFiles({
            projectId: h.projectId,
            runtimeId: "rt_r10_expired",
          }),
        (err) => err instanceof ColabRoundtripError && err.roundtripErrorCode === "RUNTIME_EXPIRED",
      );

      // Active DB runtime whose backend session disappeared -> RUNTIME_EXPIRED
      h.runner.sessions = h.runner.sessions.filter((s) => s.sessionName !== "aihub-daily-r10a1");
      await assert.rejects(
        () =>
          h.service.listRemoteFiles({
            projectId: h.projectId,
            runtimeId: "rt_r10_active",
          }),
        (err) => err instanceof ColabRoundtripError && err.roundtripErrorCode === "RUNTIME_EXPIRED",
      );

      // Panel can toggle Drive auth independently; honest boundary prevents faking Drive upload
      const authOn = h.service.setDriveArchiveAuthorization({
        projectId: h.projectId,
        authorized: true,
        callerRole: "panel",
      });
      assert.equal(authOn.authorized, true);
      const authOff = h.service.setDriveArchiveAuthorization({
        projectId: h.projectId,
        authorized: false,
        callerRole: "agent",
      });
      assert.equal(authOff.authorized, false);
    } finally {
      h.cleanup();
    }
  });
});
