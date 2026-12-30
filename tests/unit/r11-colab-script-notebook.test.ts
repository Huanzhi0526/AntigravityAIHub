import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ColabScriptNotebookRunner,
  type ColabCliExecOptions,
  type ColabCliExecResult,
  type ColabCliLocateResult,
  type ColabCliRunner,
  type TargetRuntimeDescriptorR11,
} from "../../src/adapters/index.js";
import {
  COLAB_SCRIPT_R11_ERROR_CODES,
  detectSensitivePatterns,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function makeNotebookContent(cells: Array<{ cell_type: string; source: string[] }>): string {
  return JSON.stringify(
    {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells,
    },
    null,
    2,
  );
}

interface FakeSession {
  name: string;
  endpoint: string;
  hardware: string;
}

class ControlledR11FakeRunner implements ColabCliRunner {
  calls: string[][] = [];
  uploadCalls = 0;
  execCalls = 0;
  downloadCalls = 0;
  stopCalls = 0;
  sessions: FakeSession[] = [];
  remoteFiles = new Map<string, Buffer>();
  leaveSessionAliveOnStop = false;
  failStop = false;
  failSessions = false;
  onExec?: (
    args: readonly string[],
    options?: ColabCliExecOptions,
  ) => Promise<ColabCliExecResult>;
  onDownload?: (
    args: readonly string[],
    remotePath: string,
    localPartPath: string,
  ) => Promise<ColabCliExecResult>;

  async locate(): Promise<ColabCliLocateResult> {
    return {
      found: true,
      executablePath: "C:\\fake-bin\\colab.exe",
      locationLabel: "受控模拟 CLI",
      source: "injected",
    };
  }

  async exec(
    _executablePath: string,
    args: readonly string[],
    options?: ColabCliExecOptions,
  ): Promise<ColabCliExecResult> {
    this.calls.push([...args]);
    const sub = (args[0] ?? "").toLowerCase();

    if (sub === "upload") {
      this.uploadCalls += 1;
      const localPath = args[3]!;
      const remotePath = args[4]!;
      this.remoteFiles.set(remotePath, fs.readFileSync(localPath));
      return {
        args: [...args],
        exitCode: 0,
        stdout: `Uploaded ${remotePath}\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "exec") {
      this.execCalls += 1;
      if (this.onExec) {
        return this.onExec(args, options);
      }
      return {
        args: [...args],
        exitCode: 0,
        stdout: "ok\n",
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "download") {
      this.downloadCalls += 1;
      const remotePath = args[3]!;
      const localPartPath = args[4]!;
      if (this.onDownload) {
        return this.onDownload(args, remotePath, localPartPath);
      }
      const data = this.remoteFiles.get(remotePath);
      if (!data) {
        return {
          args: [...args],
          exitCode: 1,
          stdout: "",
          stderr: "File not found",
          timedOut: false,
          durationMs: 5,
        };
      }
      fs.mkdirSync(path.dirname(localPartPath), { recursive: true });
      fs.writeFileSync(localPartPath, data);
      return {
        args: [...args],
        exitCode: 0,
        stdout: `Downloaded ${remotePath}\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "stop") {
      this.stopCalls += 1;
      if (this.failStop) {
        return {
          args: [...args],
          exitCode: 1,
          stdout: "",
          stderr: "stop failed",
          timedOut: false,
          durationMs: 5,
        };
      }
      const sessionName = args[2]!;
      if (!this.leaveSessionAliveOnStop) {
        this.sessions = this.sessions.filter((s) => s.name !== sessionName);
      }
      return {
        args: [...args],
        exitCode: 0,
        stdout: `Stopped ${sessionName}\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    if (sub === "sessions") {
      if (this.failSessions) {
        return {
          args: [...args],
          exitCode: 1,
          stdout: "",
          stderr: "network error",
          timedOut: false,
          durationMs: 5,
        };
      }
      if (this.sessions.length === 0) {
        return {
          args: [...args],
          exitCode: 0,
          stdout: "[colab] No active sessions found on server.\n",
          stderr: "",
          timedOut: false,
          durationMs: 5,
        };
      }
      const out = this.sessions
        .map(
          (s) =>
            `[${s.name}] ${s.endpoint} | Hardware: ${s.hardware} | Shape: Standard | Variant: DEFAULT`,
        )
        .join("\n");
      return {
        args: [...args],
        exitCode: 0,
        stdout: `${out}\n`,
        stderr: "",
        timedOut: false,
        durationMs: 5,
      };
    }

    return {
      args: [...args],
      exitCode: 2,
      stdout: "",
      stderr: `unexpected command: ${args.join(" ")}`,
      timedOut: false,
      durationMs: 5,
    };
  }
}

function makeHubRuntime(overrides: Partial<TargetRuntimeDescriptorR11> = {}): TargetRuntimeDescriptorR11 {
  return {
    runtimeId: "rt_r11_demo1",
    sessionName: "aihub-daily-r11demo1",
    endpoint: "m-s-r11demo1",
    hardware: "t4",
    ownership: "hub_owned",
    status: "active",
    remainingSeconds: 1800,
    reclaimMarginSeconds: 120,
    externalBaselineSessionNames: ["user-external-session"],
    sourceTable: "explicit",
    ...overrides,
  };
}

describe("R11 (#59) ColabScriptNotebookRunner", () => {
  it("runs approved .py script with sanitized live logs, verified SHA-256 artifact, and release_after_run protecting external sessions", async () => {
    const tmp = createTempDir("ai-hub-r11-py-");
    const db = new HubDatabase(path.join(tmp, "hub.sqlite"));
    const runner = new ControlledR11FakeRunner();
    const projectId = "proj_r11_py";
    const scriptsDir = path.join(tmp, "scripts");
    const inputsDir = path.join(tmp, "inputs");
    const outDir = path.join(tmp, "outputs");
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(inputsDir, { recursive: true });

    const pyPath = path.join(scriptsDir, "train_demo.py");
    fs.writeFileSync(pyPath, "print('hello r11')\n", "utf-8");
    const inputFile = path.join(inputsDir, "data.csv");
    fs.writeFileSync(inputFile, "id,value\n1,42\n", "utf-8");

    const artifactBytes = Buffer.from(JSON.stringify({ ok: true, rows: 1 }), "utf-8");
    const artifactSha = sha256(artifactBytes);
    runner.remoteFiles.set("/content/out/report.json", artifactBytes);
    runner.sessions = [
      { name: "aihub-daily-r11demo1", endpoint: "m-s-r11demo1", hardware: "T4" },
      { name: "user-external-session", endpoint: "m-s-ext99", hardware: "A100" },
    ];

    const fakeUserPath = ["C:", "Users", "alice", "secret.txt"].join("\\");
    const fakeEmail = ["alice", "example.invalid"].join("@");
    const fakeKey = "AIza" + "SyDummyFakeKey1234567890";
    const fakeTok = "ya29." + "a0FakeOauthToken987654";

    runner.onExec = async (args, opts) => {
      const lines = [
        `AIHUB_STEP_JSON:${JSON.stringify({ step: "读取数据", progress: 40 })}`,
        `user path leaked: ${fakeUserPath} email=${fakeEmail} key=${fakeKey} tok=${fakeTok}`,
        `AIHUB_OUTPUT_JSON:${JSON.stringify({ outputs: [{ remotePath: "/content/out/report.json", localFileName: "report.json", sha256: artifactSha, sizeBytes: artifactBytes.byteLength }] })}`,
      ];
      for (const l of lines) opts?.onStdoutLine?.(l);
      return {
        args: [...args],
        exitCode: 0,
        stdout: `${lines.join("\n")}\n`,
        stderr: "",
        timedOut: false,
        durationMs: 12,
      };
    };

    const liveLogs: string[] = [];
    const manager = new ColabScriptNotebookRunner({ db, runner });
    const approved = manager.approveScript({
      projectId,
      label: "演示训练脚本",
      filePath: pyPath,
      allowedScriptDirs: [scriptsDir],
    });
    assert.equal(approved.ok, true);
    assert.equal(approved.entry?.kind, "python_script");

    const res = await manager.runScriptOrNotebook({
      projectId,
      scriptId: approved.entry!.scriptId,
      runtimeRef: makeHubRuntime(),
      authorizedInputDirs: [inputsDir],
      inputPaths: [inputFile],
      outputDir: outDir,
      estimatedRunSeconds: 60,
      expectedHardware: "t4",
      disposition: "release_after_run",
      onLogLine: (l) => liveLogs.push(l.text),
    });

    assert.equal(res.ok, true);
    assert.equal(res.run?.status, "succeeded");
    assert.equal(res.run?.dispositionStatus, "released_verified");
    assert.equal(res.run?.releaseVerified, true);
    assert.equal(res.run?.uploadedInputCount, 1);
    assert.equal(runner.uploadCalls, 1);
    assert.equal(runner.stopCalls, 1);
    assert.equal(res.run?.outputs.length, 1);
    assert.equal(res.run?.outputs[0]?.sha256, artifactSha);
    assert.equal(res.run?.outputs[0]?.formatVerified, true);
    assert.ok(liveLogs.length >= 2);

    // External session untouched!
    assert.equal(runner.sessions.length, 1);
    assert.equal(runner.sessions[0]?.name, "user-external-session");

    // Zero sensitive leaks in logs or persisted view!
    const serialized = JSON.stringify({ res, liveLogs });
    assert.deepEqual(detectSensitivePatterns(serialized), []);

    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("runs approved .ipynb notebook, reports cell progress, verifies output SHA-256, and honors keep_for_user", async () => {
    const tmp = createTempDir("ai-hub-r11-ipynb-");
    const db = new HubDatabase(path.join(tmp, "hub.sqlite"));
    const runner = new ControlledR11FakeRunner();
    const projectId = "proj_r11_nb";
    const scriptsDir = path.join(tmp, "notebooks");
    const outDir = path.join(tmp, "outputs");
    fs.mkdirSync(scriptsDir, { recursive: true });

    const nbPath = path.join(scriptsDir, "pipeline.ipynb");
    fs.writeFileSync(
      nbPath,
      makeNotebookContent([
        { cell_type: "markdown", source: ["# Demo"] },
        { cell_type: "code", source: ["x = 1\n"] },
        { cell_type: "code", source: ["print(x)\n"] },
      ]),
      "utf-8",
    );

    const outBytes = Buffer.from("step,score\n1,0.98\n", "utf-8");
    const outSha = sha256(outBytes);
    runner.remoteFiles.set("/content/metrics.csv", outBytes);
    runner.sessions = [
      { name: "aihub-daily-r11demo1", endpoint: "m-s-r11demo1", hardware: "T4" },
    ];
    runner.onExec = async (args, opts) => {
      const lines = [
        `AIHUB_CELL_JSON:${JSON.stringify({ cellIndex: 1, totalCells: 3, step: "加载模型" })}`,
        `AIHUB_CELL_JSON:${JSON.stringify({ cellIndex: 2, totalCells: 3, step: "导出指标" })}`,
        `AIHUB_OUTPUT_JSON:${JSON.stringify({ outputs: [{ remotePath: "/content/metrics.csv", localFileName: "metrics.csv", sha256: outSha, sizeBytes: outBytes.byteLength }] })}`,
      ];
      for (const l of lines) opts?.onStdoutLine?.(l);
      return {
        args: [...args],
        exitCode: 0,
        stdout: `${lines.join("\n")}\n`,
        stderr: "",
        timedOut: false,
        durationMs: 10,
      };
    };

    const manager = new ColabScriptNotebookRunner({ db, runner });
    const approved = manager.approveScript({
      projectId,
      label: "演示 Notebook",
      filePath: nbPath,
    });
    assert.equal(approved.ok, true);
    assert.equal(approved.entry?.kind, "notebook_ipynb");
    assert.equal(approved.entry?.cellCount, 3);

    const res = await manager.runScriptOrNotebook({
      projectId,
      scriptId: approved.entry!.scriptId,
      runtimeRef: makeHubRuntime(),
      outputDir: outDir,
      disposition: "keep_for_user",
    });

    assert.equal(res.ok, true);
    assert.equal(res.run?.status, "succeeded");
    assert.equal(res.run?.dispositionStatus, "kept_for_user");
    assert.equal(res.run?.stopCommandCount, 0);
    assert.equal(runner.stopCalls, 0);
    assert.equal(runner.sessions.length, 1);
    assert.equal(res.run?.outputs[0]?.sha256, outSha);
    assert.deepEqual(detectSensitivePatterns(JSON.stringify(res)), []);

    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("blocks unapproved scripts, tampered SHA-256 drift, invalid notebooks, unauthorized dirs, and invalid runtime states with 0 uploads/execs/stops", async () => {
    const tmp = createTempDir("ai-hub-r11-guards-");
    const db = new HubDatabase(path.join(tmp, "hub.sqlite"));
    const runner = new ControlledR11FakeRunner();
    const projectId = "proj_r11_guard";
    const scriptsDir = path.join(tmp, "scripts");
    const authDir = path.join(tmp, "auth_inputs");
    const unauthDir = path.join(tmp, "unauth_inputs");
    const outDir = path.join(tmp, "outputs");
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(authDir, { recursive: true });
    fs.mkdirSync(unauthDir, { recursive: true });

    const manager = new ColabScriptNotebookRunner({ db, runner });

    // 1. Unapproved script
    const unapprovedRes = await manager.runScriptOrNotebook({
      projectId,
      scriptId: "scr_not_exist",
      runtimeRef: makeHubRuntime(),
      outputDir: outDir,
      disposition: "release_after_run",
    });
    assert.equal(unapprovedRes.ok, false);
    assert.equal(unapprovedRes.errorCode, COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_NOT_APPROVED);

    // 2. Invalid notebook (no code cells)
    const badNbPath = path.join(scriptsDir, "bad.ipynb");
    fs.writeFileSync(badNbPath, makeNotebookContent([{ cell_type: "markdown", source: ["# only text"] }]), "utf-8");
    const badNbApprove = manager.approveScript({ projectId, label: "坏笔记本", filePath: badNbPath });
    assert.equal(badNbApprove.ok, false);
    assert.equal(badNbApprove.errorCode, COLAB_SCRIPT_R11_ERROR_CODES.INVALID_NOTEBOOK);

    // 3. Tampered script SHA-256 mismatch
    const pyPath = path.join(scriptsDir, "good.py");
    fs.writeFileSync(pyPath, "print('v1')\n", "utf-8");
    const app = manager.approveScript({ projectId, label: "受审脚本", filePath: pyPath });
    assert.equal(app.ok, true);
    fs.writeFileSync(pyPath, "print('tampered v2')\n", "utf-8");

    const driftRes = await manager.runScriptOrNotebook({
      projectId,
      scriptId: app.entry!.scriptId,
      runtimeRef: makeHubRuntime(),
      outputDir: outDir,
      disposition: "release_after_run",
    });
    assert.equal(driftRes.ok, false);
    assert.equal(driftRes.errorCode, COLAB_SCRIPT_R11_ERROR_CODES.SCRIPT_HASH_MISMATCH);

    // Restore file content for subsequent guards
    fs.writeFileSync(pyPath, "print('v1')\n", "utf-8");

    // 4. Unauthorized dir extra file upload block
    const unauthFile = path.join(unauthDir, "extra.txt");
    fs.writeFileSync(unauthFile, "secret", "utf-8");
    const unauthRes = await manager.runScriptOrNotebook({
      projectId,
      scriptId: app.entry!.scriptId,
      runtimeRef: makeHubRuntime(),
      authorizedInputDirs: [authDir],
      inputPaths: [unauthFile],
      outputDir: outDir,
      disposition: "release_after_run",
    });
    assert.equal(unauthRes.ok, false);
    assert.equal(unauthRes.errorCode, COLAB_SCRIPT_R11_ERROR_CODES.INPUT_PATH_FORBIDDEN);
    assert.equal(unauthRes.run?.blockedExtraUploadCount, 1);

    // 5. External runtime ownership blocked
    const extRes = await manager.runScriptOrNotebook({
      projectId,
      scriptId: app.entry!.scriptId,
      runtimeRef: makeHubRuntime({ ownership: "external_owned", sessionName: "user-own-vm" }),
      outputDir: outDir,
      disposition: "release_after_run",
    });
    assert.equal(extRes.ok, false);
    assert.equal(extRes.errorCode, COLAB_SCRIPT_R11_ERROR_CODES.RUNTIME_OWNERSHIP_FORBIDDEN);

    // 6. Hardware mismatch blocked
    const hwRes = await manager.runScriptOrNotebook({
      projectId,
      scriptId: app.entry!.scriptId,
      runtimeRef: makeHubRuntime({ hardware: "cpu" }),
      expectedHardware: "t4",
      outputDir: outDir,
      disposition: "release_after_run",
    });
    assert.equal(hwRes.ok, false);
    assert.equal(hwRes.errorCode, COLAB_SCRIPT_R11_ERROR_CODES.RUNTIME_HARDWARE_MISMATCH);

    // 7. Insufficient remaining duration blocked
    const durRes = await manager.runScriptOrNotebook({
      projectId,
      scriptId: app.entry!.scriptId,
      runtimeRef: makeHubRuntime({ remainingSeconds: 90, reclaimMarginSeconds: 120 }),
      estimatedRunSeconds: 60,
      outputDir: outDir,
      disposition: "release_after_run",
    });
    assert.equal(durRes.ok, false);
    assert.equal(durRes.errorCode, COLAB_SCRIPT_R11_ERROR_CODES.RUNTIME_DURATION_INSUFFICIENT);

    // Guarantee ZERO uploads, execs, or stops occurred across all blocked attempts!
    assert.equal(runner.uploadCalls, 0);
    assert.equal(runner.execCalls, 0);
    assert.equal(runner.stopCalls, 0);

    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("localizes Notebook failedCellIndex, handles active stop, handles download failure, and enforces disposition + RELEASE_PENDING on ALL exit paths", async () => {
    const tmp = createTempDir("ai-hub-r11-paths-");
    const db = new HubDatabase(path.join(tmp, "hub.sqlite"));
    const runner = new ControlledR11FakeRunner();
    const projectId = "proj_r11_paths";
    const scriptsDir = path.join(tmp, "scripts");
    const outDir = path.join(tmp, "outputs");
    fs.mkdirSync(scriptsDir, { recursive: true });

    const nbPath = path.join(scriptsDir, "err.ipynb");
    fs.writeFileSync(
      nbPath,
      makeNotebookContent([
        { cell_type: "code", source: ["a = 1\n"] },
        { cell_type: "code", source: ["b = 2\n"] },
        { cell_type: "code", source: ["1 / 0\n"] },
      ]),
      "utf-8",
    );

    const manager = new ColabScriptNotebookRunner({ db, runner });
    const app = manager.approveScript({ projectId, label: "报错 Notebook", filePath: nbPath });
    assert.equal(app.ok, true);

    // Path A: Notebook execution failure -> failedCellIndex=2 + release_after_run verified
    runner.sessions = [
      { name: "aihub-daily-r11demo1", endpoint: "m-s-r11demo1", hardware: "T4" },
      { name: "other-user-vm", endpoint: "m-s-other", hardware: "T4" },
    ];
    runner.onExec = async (args, opts) => {
      opts?.onStdoutLine?.(
        `AIHUB_CELL_JSON:${JSON.stringify({ cellIndex: 2, totalCells: 3, step: "计算比率" })}`,
      );
      opts?.onStderrLine?.(
        `AIHUB_ERROR_JSON:${JSON.stringify({ cellIndex: 2, step: "计算比率", message: "ZeroDivisionError: division by zero" })}`,
      );
      return {
        args: [...args],
        exitCode: 1,
        stdout: "",
        stderr: "ZeroDivisionError: division by zero",
        timedOut: false,
        durationMs: 10,
      };
    };

    const failRes = await manager.runScriptOrNotebook({
      projectId,
      scriptId: app.entry!.scriptId,
      runtimeRef: makeHubRuntime({ externalBaselineSessionNames: ["other-user-vm"] }),
      outputDir: outDir,
      disposition: "release_after_run",
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.run?.status, "failed");
    assert.equal(failRes.run?.failedCellIndex, 2);
    assert.equal(failRes.run?.failedStep, "计算比率");
    assert.equal(failRes.run?.dispositionStatus, "released_verified");
    assert.equal(runner.sessions.length, 1);
    assert.equal(runner.sessions[0]?.name, "other-user-vm");

    // Path B: Active stop during execution -> cancelled + release_after_run verified
    runner.sessions = [
      { name: "aihub-daily-r11demo1", endpoint: "m-s-r11demo1", hardware: "T4" },
    ];
    runner.onExec = (args, opts) =>
      new Promise<ColabCliExecResult>((resolve) => {
        const timer = setTimeout(() => {
          resolve({ args: [...args], exitCode: 0, stdout: "finished", stderr: "", timedOut: false, durationMs: 500 });
        }, 500);
        opts?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve({ args: [...args], exitCode: 130, stdout: "", stderr: "aborted", timedOut: false, durationMs: 15 });
        });
      });

    const runPromise = manager.runScriptOrNotebook({
      projectId,
      runId: "r11run_stop_test",
      scriptId: app.entry!.scriptId,
      runtimeRef: makeHubRuntime(),
      outputDir: outDir,
      disposition: "release_after_run",
    });
    await new Promise((r) => setTimeout(r, 40));
    const stopAck = await manager.stopExecution(projectId, "r11run_stop_test");
    assert.equal(stopAck.ok, true);
    const cancelledRes = await runPromise;
    assert.equal(cancelledRes.ok, false);
    assert.equal(cancelledRes.run?.status, "cancelled");
    assert.equal(cancelledRes.run?.dispositionStatus, "released_verified");

    // Path C: Download failure (corrupt SHA-256) + unconfirmed stop -> download_failed + RELEASE_PENDING -> verifyRelease
    runner.sessions = [
      { name: "aihub-daily-r11demo1", endpoint: "m-s-r11demo1", hardware: "T4" },
    ];
    runner.leaveSessionAliveOnStop = true;
    const goodBytes = Buffer.from(JSON.stringify({ value: 1 }), "utf-8");
    const expectedSha = sha256(goodBytes);
    runner.remoteFiles.set("/content/bad.json", Buffer.from(JSON.stringify({ value: 999 }), "utf-8"));
    runner.onExec = async (args, opts) => {
      const marker = `AIHUB_OUTPUT_JSON:${JSON.stringify({ outputs: [{ remotePath: "/content/bad.json", localFileName: "bad.json", sha256: expectedSha }] })}`;
      opts?.onStdoutLine?.(marker);
      return { args: [...args], exitCode: 0, stdout: `${marker}\n`, stderr: "", timedOut: false, durationMs: 10 };
    };

    const dlFailRes = await manager.runScriptOrNotebook({
      projectId,
      runId: "r11run_dl_pending",
      scriptId: app.entry!.scriptId,
      runtimeRef: makeHubRuntime(),
      outputDir: outDir,
      disposition: "release_after_run",
    });
    assert.equal(dlFailRes.ok, false);
    assert.equal(dlFailRes.run?.status, "download_failed");
    assert.equal(dlFailRes.run?.dispositionStatus, "release_pending");
    assert.equal(dlFailRes.run?.releaseVerified, false);
    assert.equal(manager.listReleasePendingAlertsForProject(projectId).length, 1);

    // Re-check while still alive -> stays RELEASE_PENDING
    const stillAliveCheck = await manager.verifyReleaseForRun(projectId, "r11run_dl_pending");
    assert.equal(stillAliveCheck.ok, false);
    assert.equal(stillAliveCheck.errorCode, COLAB_SCRIPT_R11_ERROR_CODES.RELEASE_PENDING);

    // Session disappears -> transitions cleanly to released_verified
    runner.sessions = [];
    const clearedCheck = await manager.verifyReleaseForRun(projectId, "r11run_dl_pending");
    assert.equal(clearedCheck.ok, true);
    assert.equal(clearedCheck.run?.dispositionStatus, "released_verified");
    assert.equal(manager.listReleasePendingAlertsForProject(projectId).length, 0);

    assert.deepEqual(detectSensitivePatterns(JSON.stringify({ failRes, cancelledRes, dlFailRes, clearedCheck })), []);

    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
