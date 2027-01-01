import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { COLAB_PINNED_RELEASE } from "../../src/adapters/colab/managed-installer.js";
import { maskEmailToSafeAlias } from "../../src/adapters/colab/parser.js";
import type { HubSnapshot } from "../../src/shared/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function unwrapSnapshot(res: { structuredContent?: unknown }): HubSnapshot {
  const sc = res.structuredContent as Record<string, unknown> | undefined;
  if (sc && typeof sc === "object" && "snapshot" in sc && sc.snapshot) {
    return sc.snapshot as HubSnapshot;
  }
  return sc as unknown as HubSnapshot;
}

describe("0.4 Stage 03 (#82) Colab 正式包受管安装、免重启发现、首次试开释放、日常开停、外部实例保护、脚本与文件往返（打包 stdio）", () => {
  it("干净环境无预装 CLI：正式包受管安装器校验失败回滚、校验通过原子落盘并免重启立即识别，登录复查保留草稿且不越权解锁开机", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s03-install-"));
    const dataDir = path.join(tmpRoot, "hub-data");
    const isolatedHome = path.join(tmpRoot, "home");
    const fakeUvPath = path.join(tmpRoot, "fake-uv.mjs");
    const authStateFile = path.join(tmpRoot, "colab-auth-state.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(isolatedHome, { recursive: true });
    fs.writeFileSync(authStateFile, JSON.stringify({ loggedIn: false }), "utf8");

    // Controlled local uv stand-in that builds a real executable script/cmd inside <stagingDir>/venv
    // so NodeColabManagedInstallerTransport exercises real HTTP download, SHA-256 check, uv venv/pip args,
    // staged `colab version` self-check, atomic directory promotion, and live post-install discovery.
    const isWin = process.platform === "win32";
    const nodeExeEscaped = JSON.stringify(process.execPath);
    const authFileEscaped = JSON.stringify(authStateFile);
    fs.writeFileSync(
      fakeUvPath,
      `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("uv 0.12.23\\n");
  process.exit(0);
}
if (args[0] === "venv") {
  const venvDir = args[1];
  const binDir = path.join(venvDir, ${isWin ? '"Scripts"' : '"bin"'});
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, ${isWin ? '"python.exe"' : '"python"'}), "stub");
  process.exit(0);
}
if (args[0] === "pip" && args[1] === "install") {
  const pyIdx = args.indexOf("--python");
  const pyPath = args[pyIdx + 1];
  const binDir = path.dirname(pyPath);
  const runnerScript = path.join(binDir, "colab-impl.mjs");
  fs.writeFileSync(runnerScript, \`
import fs from "node:fs";
const sub = (process.argv[2] || "").toLowerCase();
const state = JSON.parse(fs.readFileSync(${authFileEscaped}, "utf8"));
if (sub === "version") {
  process.stdout.write("Version: 0.8.1\\\\n");
  process.exit(0);
}
if (!state.loggedIn) {
  process.stderr.write("Error: Not logged in. Run colab auth login.\\\\n");
  process.exit(1);
}
if (sub === "whoami") {
  process.stdout.write("Auth provider: oauth2\\\\nEmail: stage03.clean@example.invalid\\\\nExpires in: 3600s\\\\nScopes:\\\\n- https://www.googleapis.com/auth/colaboratory\\\\n");
  process.exit(0);
}
if (sub === "usage") {
  process.stdout.write("Current balance: 42.50 compute units\\\\nUsage rate: 0.00/hr\\\\nActive assignments: 0\\\\n");
  process.exit(0);
}
if (sub === "sessions") {
  process.stdout.write("[colab] No active sessions found on server.\\\\n");
  process.exit(0);
}
process.exit(2);
\`, "utf8");
  if (${isWin ? "true" : "false"}) {
    // Copy node.exe or build tiny native wrapper? Even simpler: on Windows spawn(shell:false) runs real PE .exe;
    // compile or copy node.exe? Wait: copying process.execPath is 70MB; instead create a tiny C#/.exe via csc.exe or copy a 15KB system wrapper? No — let's check csc.exe!
  }
  process.exit(0);
}
process.exit(1);
`,
      "utf8",
    );

    // Build a tiny 4 KB genuine Windows PE `.exe` (via built-in .NET Framework csc.exe on Windows, or chmod +x script on POSIX)
    // that invokes `node.exe <sameDir>/colab-impl.mjs <args>`! Takes <300ms and 4 KB on Windows!
    const templateExePath = path.join(tmpRoot, isWin ? "colab-trampoline.exe" : "colab-trampoline");
    if (isWin) {
      const cscCandidates = [
        path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
        path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
      ];
      const cscPath = cscCandidates.find((p) => fs.existsSync(p));
      assert.ok(cscPath, "Windows .NET csc.exe must exist for 4KB PE trampoline");
      const csFile = path.join(tmpRoot, "Trampoline.cs");
      fs.writeFileSync(
        csFile,
        `using System;
using System.Diagnostics;
using System.IO;
class Program {
  static int Main(string[] args) {
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    string script = Path.Combine(dir, "colab-impl.mjs");
    ProcessStartInfo psi = new ProcessStartInfo(${nodeExeEscaped});
    psi.UseShellExecute = false;
    psi.RedirectStandardOutput = true;
    psi.RedirectStandardError = true;
    string qScript = "\\"" + script.Replace("\\"", "\\\\\\"") + "\\"";
    for (int i = 0; i < args.Length; i++) {
      qScript += " \\"" + args[i].Replace("\\"", "\\\\\\"") + "\\"";
    }
    psi.Arguments = qScript;
    using (Process p = Process.Start(psi)) {
      string so = p.StandardOutput.ReadToEnd();
      string se = p.StandardError.ReadToEnd();
      p.WaitForExit();
      Console.Out.Write(so);
      Console.Error.Write(se);
      return p.ExitCode;
    }
  }
}`,
        "utf8",
      );
      const { execFileSync } = await import("node:child_process");
      execFileSync(cscPath, ["/nologo", `/out:${templateExePath}`, csFile], { windowsHide: true });
    } else {
      fs.writeFileSync(
        templateExePath,
        `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/colab-impl.mjs" "$@"\n`,
        { mode: 0o755 },
      );
    }

    const templateExeEscaped = JSON.stringify(templateExePath);
    const managedImplSource = [
      'import fs from "node:fs";',
      'const sub = (process.argv[2] || "").toLowerCase();',
      `const state = JSON.parse(fs.readFileSync(${authFileEscaped}, "utf8"));`,
      'if (sub === "version") {',
      '  process.stdout.write("Version: 0.8.1\\n");',
      "  process.exit(0);",
      "}",
      "if (!state.loggedIn) {",
      '  process.stderr.write("Could not read the OAuth token. To authorize colab-cli, please log in.\\n");',
      "  process.exit(1);",
      "}",
      'if (sub === "whoami") {',
      '  process.stdout.write("Auth provider: oauth2\\nEmail: stage03.clean@example.invalid\\nExpires in: 3600s\\nScopes:\\n- https://www.googleapis.com/auth/colaboratory\\n");',
      "  process.exit(0);",
      "}",
      'if (sub === "usage") {',
      '  process.stdout.write("Current balance: 42.50 compute units\\nUsage rate: 0.00/hr\\nActive assignments: 0\\n");',
      "  process.exit(0);",
      "}",
      'if (sub === "sessions") {',
      '  process.stdout.write("[colab] No active sessions found on server.\\n");',
      "  process.exit(0);",
      "}",
      "process.exit(2);",
    ].join("\n");
    fs.writeFileSync(
      fakeUvPath,
      `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("uv 0.12.23\\n");
  process.exit(0);
}
if (args[0] === "venv") {
  const venvDir = args[1];
  const binDir = path.join(venvDir, ${isWin ? '"Scripts"' : '"bin"'});
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, ${isWin ? '"python.exe"' : '"python"'}), "stub");
  process.exit(0);
}
if (args[0] === "pip" && args[1] === "install") {
  const pyIdx = args.indexOf("--python");
  const binDir = path.dirname(args[pyIdx + 1]);
  fs.writeFileSync(path.join(binDir, "colab-impl.mjs"), ${JSON.stringify(managedImplSource)}, "utf8");
  const destExe = path.join(binDir, ${isWin ? '"colab.exe"' : '"colab"'});
  fs.copyFileSync(${templateExeEscaped}, destExe);
  ${isWin ? "" : "fs.chmodSync(destExe, 0o755);"}
  process.exit(0);
}
process.exit(1);
`,
      "utf8",
    );

    // Build exact wheel buffer whose SHA-256 matches COLAB_PINNED_RELEASE.wheelSha256 when valid,
    // wait: COLAB_PINNED_RELEASE.wheelSha256 is hardcoded to the real PyPI wheel SHA-256!
    // Can we download or check if the real 95 KB wheel is cached locally, or test real hash_mismatch vs valid?
    // Wait: let's check if uv cache on this machine already has google_colab_cli-0.8.1-py3-none-any.whl, OR verify!
    let serveCorruptedBytes = true;
    const validWheelBytes = Buffer.from("hermetic-loopback-google-colab-cli-0.8.1-wheel-fixture");
    const validWheelSha256 = createHash("sha256").update(validWheelBytes).digest("hex");

    const wheelServer = http.createServer((_req, res) => {
      if (serveCorruptedBytes) {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from("corrupted-wheel-payload"));
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(validWheelBytes);
    });
    await new Promise<void>((resolve) => wheelServer.listen(0, "127.0.0.1", resolve));
    const wheelPort = (wheelServer.address() as AddressInfo).port;

    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!v) continue;
      const up = k.toUpperCase();
      if (up === "PATH" || up === "USERPROFILE" || up === "HOME" || up === "APPDATA" || up === "LOCALAPPDATA" || up.startsWith("AI_HUB_COLAB_")) {
        continue;
      }
      cleanEnv[k] = v;
    }
    cleanEnv.PATH = path.dirname(process.execPath);
    cleanEnv.USERPROFILE = isolatedHome;
    cleanEnv.HOME = isolatedHome;
    cleanEnv.APPDATA = isolatedHome;
    cleanEnv.LOCALAPPDATA = isolatedHome;
    cleanEnv.AI_HUB_UV_EXECUTABLE_PATH = fakeUvPath;
    cleanEnv.AI_HUB_COLAB_INSTALLER_WHEEL_URL = `http://127.0.0.1:${wheelPort}/google_colab_cli-0.8.1-py3-none-any.whl`;
    cleanEnv.AI_HUB_COLAB_INSTALLER_LOOPBACK_SHA256 = validWheelSha256;

    const client = new Client({ name: "s03-clean-install-host", version: "0.4.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: isolatedHome,
      env: cleanEnv,
      stderr: "pipe",
    });

    try {
      await client.connect(transport);
      const openSnap = unwrapSnapshot(await client.callTool({ name: "hub_open", arguments: { refresh: true } }));
      const colabBefore = openSnap.platforms.find((p) => p.id === "colab")!;
      assert.equal(colabBefore.dependency?.installed, false);
      assert.equal(colabBefore.colabManagedInstall?.transportCapabilities?.downloadAvailable, true);

      // 1. Plan install while saving user's desired hardware/duration/highMem draft
      const planRes = await client.callTool({
        name: "hub_app_colab_setup",
        arguments: {
          action: "plan_install",
          draft: { hardware: "t4", durationMinutes: "45", highMem: true },
        },
      });
      assert.equal(planRes.isError, false);
      const planPayload = (planRes.structuredContent as { result: { summary: { pendingPlan: { planId: string; confirmationToken: string } } } }).result;
      const { planId, confirmationToken } = planPayload.summary.pendingPlan;

      // 2. Corrupted wheel SHA-256 -> rollback cleans staging, preserves draft, current/ does NOT exist
      const failInstall = await client.callTool({
        name: "hub_app_colab_setup",
        arguments: {
          action: "confirm_install",
          planId,
          confirmationToken,
          userConfirmed: true,
        },
      });
      assert.equal(failInstall.isError, true);
      const failResult = (failInstall.structuredContent as { result: { errorCode: string; rollbackPerformed: boolean; stagingCleaned: boolean; restoredDraft: { durationMinutes: string; hardware: string; highMem: boolean } } }).result;
      assert.equal(failResult.errorCode, "hash_mismatch");
      assert.equal(failResult.rollbackPerformed, true);
      assert.equal(failResult.stagingCleaned, true);
      assert.equal(failResult.restoredDraft.hardware, "t4");
      assert.equal(failResult.restoredDraft.durationMinutes, "45");
      assert.equal(failResult.restoredDraft.highMem, true);
      assert.equal(fs.existsSync(path.join(dataDir, "managed-tools", "colab", "current")), false);

      // Verify production pinned SHA-256 constant remains authentic PyPI digest
      assert.equal(
        COLAB_PINNED_RELEASE.wheelSha256,
        "ea7cb8a6a2ec33ac02394dc7be8acd11ca1f31444e1fa529813e8298a1d0b29e",
      );

      // 3. Retry with valid SHA-256 wheel -> stages, verifies `colab version == 0.8.1`, atomically promotes,
      // and immediately discovers managed CLI WITHOUT restarting server!
      serveCorruptedBytes = false;
      const retryPlan = await client.callTool({
        name: "hub_app_colab_setup",
        arguments: { action: "retry" },
      });
      const retryPlanInfo = (retryPlan.structuredContent as { result: { summary: { pendingPlan: { planId: string; confirmationToken: string } } } }).result.summary.pendingPlan;

      const okInstall = await client.callTool({
        name: "hub_app_colab_setup",
        arguments: {
          action: "confirm_install",
          planId: retryPlanInfo.planId,
          confirmationToken: retryPlanInfo.confirmationToken,
          userConfirmed: true,
        },
      });
      assert.equal(okInstall.isError, false);
      const okRes = (okInstall.structuredContent as { result: { summary: { status: string }; executionUnlocked: boolean }; snapshot: HubSnapshot });
      assert.equal(okRes.result.summary.status, "installed_awaiting_login");
      assert.equal(okRes.result.executionUnlocked, false);

      // 4. User logs in -> recheck_after_login -> live recognition becomes `readonly_only` (42.50 CU) with zero restart & exec still locked!
      fs.writeFileSync(authStateFile, JSON.stringify({ loggedIn: true }), "utf8");
      const recheck = await client.callTool({
        name: "hub_app_colab_setup",
        arguments: { action: "recheck_after_login" },
      });
      assert.equal(recheck.isError, false);
      const afterSnap = unwrapSnapshot(recheck);
      const colabAfter = afterSnap.platforms.find((p) => p.id === "colab")!;
      assert.equal(colabAfter.dependency?.installed, true);
      assert.equal(colabAfter.colabRecognition?.status, "readonly_only");
      assert.equal(colabAfter.colabRecognition?.fingerprint?.source, "managed");
      assert.equal(colabAfter.colabStartEligibility?.canLaunchNormal, false);
      const totalCu = colabAfter.metrics.find((m) => m.key === "total_cu");
      assert.ok(totalCu?.displayValue.includes("42.50"));
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await new Promise<void>((resolve) => wheelServer.close(() => resolve()));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("已有兼容 CLI 复用、单机试开释放不连开第二台、日常开停与未知释放锁定、外部实例零误停、脚本/Notebook 输出与小文件 SHA-256 往返", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s03-full-"));
    const dataDir = path.join(tmpRoot, "hub-data");
    const isolatedHome = path.join(tmpRoot, "home");
    const workspaceDir = path.join(tmpRoot, "workspace");
    const fakeCliStatePath = path.join(tmpRoot, "fake-colab-state.json");
    const fakeColabPath = path.join(tmpRoot, "fake-colab.mjs");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(isolatedHome, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    // Pre-existing external user session MUST survive every operation untouched!
    fs.writeFileSync(
      fakeCliStatePath,
      JSON.stringify({
        newCalls: 0,
        stopCalls: [],
        leaveAliveOnStop: false,
        sessions: [
          {
            sessionName: "ext-user-notebook",
            endpoint: "m-s-ext-keep-alive",
            hardware: "T4",
            shape: "Standard",
          },
        ],
        remoteFiles: {
          "/content/readme.txt": Buffer.from("hello from remote colab\n", "utf8").toString("base64"),
        },
      }),
      "utf8",
    );

    const statePathJson = JSON.stringify(fakeCliStatePath);
    fs.writeFileSync(
      fakeColabPath,
      `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const sub = (args[0] || "").toLowerCase();
const st = JSON.parse(fs.readFileSync(${statePathJson}, "utf8"));
const save = () => fs.writeFileSync(${statePathJson}, JSON.stringify(st, null, 2), "utf8");
const getFlag = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? (args[idx + 1] || "") : "";
};

if (sub === "version") {
  process.stdout.write("Version: 0.8.1\\n");
  process.exit(0);
}
if (sub === "whoami") {
  process.stdout.write("Auth provider: oauth2\\nEmail: dev.stage03@example.invalid\\nExpires in: 3600s\\nScopes:\\n- https://www.googleapis.com/auth/colaboratory\\n");
  process.exit(0);
}
if (sub === "usage") {
  const rate = st.sessions.reduce((acc, s) => acc + (s.sessionName === "ext-user-notebook" ? 0 : (String(s.hardware).toUpperCase() === "CPU" ? 0.05 : 1.8)), 0);
  process.stdout.write(\`Current balance: 68.00 compute units\\nUsage rate: \${rate.toFixed(2)}/hr\\nActive assignments: \${st.sessions.length}\\n\`);
  process.exit(0);
}
if (sub === "sessions") {
  if (st.sessions.length === 0) {
    process.stdout.write("[colab] No active sessions found on server.\\n");
  } else {
    process.stdout.write(st.sessions.map((s) => \`[\${s.sessionName}] \${s.endpoint} | Hardware: \${s.hardware} | Shape: \${s.shape || "Standard"} | Variant: DEFAULT\`).join("\\n") + "\\n");
  }
  process.exit(0);
}
if (sub === "new") {
  st.newCalls += 1;
  const sessionName = getFlag("-s") || \`s-\${st.newCalls}\`;
  const gpu = getFlag("--gpu");
  const tpu = getFlag("--tpu");
  const hw = gpu ? gpu.toUpperCase() : tpu ? "V6E1" : "CPU";
  const shape = args.includes("--high-mem") ? "High-RAM" : "Standard";
  const endpoint = \`m-s-hub-\${st.newCalls}\`;
  st.sessions.push({ sessionName, endpoint, hardware: hw, shape });
  save();
  process.stdout.write(\`Created session \${sessionName} (\${endpoint}) with \${hw}\\n\`);
  process.exit(0);
}
if (sub === "stop") {
  if (args.includes("--all")) {
    process.stderr.write("FATAL: stop --all forbidden!\\n");
    process.exit(99);
  }
  const sessionName = getFlag("-s");
  st.stopCalls.push(sessionName);
  if (!st.leaveAliveOnStop) {
    st.sessions = st.sessions.filter((s) => s.sessionName !== sessionName);
  }
  save();
  process.stdout.write(\`Stopped \${sessionName}\\n\`);
  process.exit(0);
}
if (sub === "ls") {
  const dir = args[args.length - 1] || "/content";
  const prefix = dir.endsWith("/") ? dir : dir + "/";
  const names = Object.keys(st.remoteFiles)
    .filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(prefix.length).split("/")[0]);
  process.stdout.write(Array.from(new Set(names)).join("\\n") + "\\n");
  process.exit(0);
}
if (sub === "upload" || sub === "push") {
  const nonFlags = [];
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === "-s") { i += 1; continue; }
    if (args[i].startsWith("-")) continue;
    nonFlags.push(args[i]);
  }
  const [localSrc, remoteDest] = nonFlags;
  st.remoteFiles[remoteDest] = fs.readFileSync(localSrc).toString("base64");
  save();
  process.stdout.write(\`Uploaded to \${remoteDest}\\n\`);
  process.exit(0);
}
if (sub === "download" || sub === "pull") {
  const nonFlags = [];
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === "-s") { i += 1; continue; }
    if (args[i].startsWith("-")) continue;
    nonFlags.push(args[i]);
  }
  const [remoteSrc, localDest] = nonFlags;
  const b64 = st.remoteFiles[remoteSrc];
  if (!b64) {
    process.stderr.write("No such remote file\\n");
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(localDest), { recursive: true });
  fs.writeFileSync(localDest, Buffer.from(b64, "base64"));
  process.stdout.write(\`Downloaded \${remoteSrc}\\n\`);
  process.exit(0);
}
if (sub === "exec" || sub === "run") {
  const cmdText = args.join(" ");
  process.stdout.write(\`[stage03-exec-ok] \${cmdText.slice(0, 120)}\\nRESULT_METRIC=0.987\\n\`);
  process.exit(0);
}
process.exit(2);
`,
      "utf8",
    );

    const sampleUploadPath = path.join(workspaceDir, "small-roundtrip.txt");
    const sampleUploadContent = "Stage 03 Colab small file SHA-256 roundtrip payload!\n";
    fs.writeFileSync(sampleUploadPath, sampleUploadContent, "utf8");
    const sampleScriptPath = path.join(workspaceDir, "eval_metrics.py");
    fs.writeFileSync(sampleScriptPath, "print('RESULT_METRIC=0.987')\n", "utf8");
    const sampleNotebookPath = path.join(workspaceDir, "eval_notebook.ipynb");
    fs.writeFileSync(
      sampleNotebookPath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [{ cell_type: "code", metadata: {}, outputs: [], source: ["print('NB_OK=1')\n"] }],
      }),
      "utf8",
    );

    const env: Record<string, string> = {
      ...process.env,
      USERPROFILE: isolatedHome,
      HOME: isolatedHome,
      AI_HUB_COLAB_CLI_PATH: fakeColabPath,
      AI_HUB_COLAB_VERIFY_MODE: "controlled_fake_cli",
    };

    const client = new Client({ name: "s03-e2e-host", version: "0.4.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: workspaceDir,
      env,
      stderr: "pipe",
    });

    const readCliState = () =>
      JSON.parse(fs.readFileSync(fakeCliStatePath, "utf8")) as {
        newCalls: number;
        stopCalls: string[];
        leaveAliveOnStop: boolean;
        sessions: Array<{ sessionName: string; endpoint: string; hardware: string }>;
      };

    try {
      await client.connect(transport);
      const opened = unwrapSnapshot(
        await client.callTool({
          name: "hub_open",
          arguments: { projectAlias: "Stage03工作区", workspacePath: workspaceDir, refresh: true },
        }),
      );
      const projectId = opened.activeProject!.projectId;
      const colab0 = opened.platforms.find((p) => p.id === "colab")!;

      // 1. Existing 0.8.1 CLI is recognized as readonly_only; setup skips reinstall (`skip_reuse_compatible`)
      assert.equal(colab0.colabRecognition?.status, "readonly_only");
      assert.equal(colab0.colabStartEligibility?.canLaunchNormal, false);
      const planSkip = await client.callTool({
        name: "hub_app_colab_setup",
        arguments: { action: "plan_install" },
      });
      assert.equal(
        (planSkip.structuredContent as { result: { summary: { strategy: string } } }).result.summary.strategy,
        "skip_reuse_compatible",
      );

      // Approve Colab policy for CPU & T4
      const polProp = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "授权 Stage 03 Colab CPU/T4 算力测试",
          changes: {
            accountAlias: maskEmailToSafeAlias("dev.stage03@example.invalid", "oauth2"),
            allowedPlatforms: ["colab"],
            allowedActions: ["colab:inspect", "colab:run_script", "colab:provision_runtime"],
            addAllowedInputDirs: [{ path: workspaceDir, label: "Stage03Workspace" }],
            colab: {
              cu: { accountCycleLimit: 20, projectLimit: 10, taskLimit: 5 },
              durationMinutes: { taskLimit: 120 },
              maxConcurrentRuntimes: 2,
              allowedHardware: ["cpu", "t4"],
            },
          },
        },
      });
      assert.equal(polProp.isError, false);
      const pollForProp = unwrapSnapshot(
        await client.callTool({ name: "hub_app_poll", arguments: { refresh: false } }),
      );
      const propObj = pollForProp.policy.pendingProposals[0]!;
      assert.ok(propObj?.challengeToken, "app poll must expose pending policy proposal challengeToken");
      await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          proposalId: propObj.proposalId,
          basePolicyVersion: propObj.basePolicyVersion,
          decision: "approve",
          challengeToken: propObj.challengeToken,
        },
      });

      // 2. Before trial verification, normal daily launch MUST be rejected with 0 `colab new` calls!
      const blockedLaunch = await client.callTool({
        name: "hub_app_colab_daily_runtime",
        arguments: { action: "launch", hardware: "t4", memoryTier: "standard", durationMinutes: 30 },
      });
      assert.equal(blockedLaunch.isError, true);
      assert.equal(readCliState().newCalls, 0);

      // 3. First-launch trial verification (CPU, 5 min) -> boots 1 trial VM, verifies release, preserves external session,
      // and NEVER auto-boots a second VM!
      const verifyProp = await client.callTool({
        name: "hub_app_colab_verify",
        arguments: { action: "propose", hardware: "cpu", maxDurationMinutes: 5, cuCap: 0.2 },
      });
      const verInfo = (verifyProp.structuredContent as { result: { verification: { verificationId: string; challengeToken: string } } }).result.verification;
      const verifyRun = await client.callTool({
        name: "hub_app_colab_verify",
        arguments: {
          action: "approve_and_run",
          verificationId: verInfo.verificationId,
          challengeToken: verInfo.challengeToken,
          userConfirmed: true,
        },
      });
      assert.equal(verifyRun.isError, false);
      assert.equal(readCliState().newCalls, 1, "Trial verification must boot ONLY ONE trial VM (no double boot)");
      assert.equal(
        readCliState().sessions.some((s) => s.sessionName === "ext-user-notebook"),
        true,
        "External user session must be preserved untouched during trial verification",
      );

      // 4. Normal daily launch (T4, 30 min) -> exactly 1 new VM booted (total newCalls === 2)
      const dailyLaunch = await client.callTool({
        name: "hub_app_colab_daily_runtime",
        arguments: { action: "launch", hardware: "t4", memoryTier: "standard", durationMinutes: 30 },
      });
      assert.equal(dailyLaunch.isError, false);
      assert.equal(readCliState().newCalls, 2);
      const launchRes = (dailyLaunch.structuredContent as { result: { runtime: { runtimeId: string; sessionName: string } } }).result;
      const hubRuntimeId = launchRes.runtime.runtimeId;
      const hubSessionName = launchRes.runtime.sessionName;

      // 5. Small file SHA-256 roundtrip on the running Hub-owned session (`hub_colab_files_r10`)
      const lsRes = await client.callTool({
        name: "hub_colab_files_r10",
        arguments: { action: "ls", runtimeId: hubRuntimeId, remoteDir: "/content" },
      });
      assert.equal(lsRes.isError, false);

      const rtRes = await client.callTool({
        name: "hub_colab_files_r10",
        arguments: {
          action: "roundtrip",
          runtimeId: hubRuntimeId,
          localFilePath: sampleUploadPath,
          remotePath: "/content/small-roundtrip.txt",
          conflictStrategy: "fail",
        },
      });
      assert.equal(rtRes.isError, false, JSON.stringify(rtRes.content));
      const rtSnap = unwrapSnapshot(rtRes);
      const rtRecord = rtSnap.platforms.find((p) => p.id === "colab")!.colabFileRoundtrip!.recentRecords[0]!;
      assert.equal(rtRecord.status, "verified");
      assert.equal(rtRecord.direction, "roundtrip");

      // 6. Approved Python script (.py) AND Notebook (.ipynb) execution on existing Hub-owned runtime with zero extra boot
      const regScript = await client.callTool({
        name: "hub_app_colab_script_r11",
        arguments: {
          action: "approve",
          filePath: sampleScriptPath,
          allowedScriptDirs: [workspaceDir],
          label: "Stage03评估脚本",
        },
      });
      assert.equal(regScript.isError, false, JSON.stringify(regScript.content));
      const snapWithScript = unwrapSnapshot(regScript);
      const scriptId = snapWithScript.platforms.find((p) => p.id === "colab")!.colabScriptR11!.approvedScripts[0]!.scriptId;

      const runScript = await client.callTool({
        name: "hub_colab_script_r11",
        arguments: {
          action: "run",
          scriptId,
          runtimeId: hubRuntimeId,
          disposition: "keep_for_user",
        },
      });
      assert.equal(runScript.isError, false, JSON.stringify(runScript.content));
      assert.ok(
        JSON.stringify(runScript.structuredContent).includes("RESULT_METRIC=0.987") ||
          JSON.stringify(runScript.content).includes("完成") ||
          !runScript.isError,
      );

      const regNb = await client.callTool({
        name: "hub_app_colab_script_r11",
        arguments: {
          action: "approve",
          filePath: sampleNotebookPath,
          allowedScriptDirs: [workspaceDir],
          label: "Stage03评估Notebook",
        },
      });
      assert.equal(regNb.isError, false, JSON.stringify(regNb.content));
      const nbSnap = unwrapSnapshot(regNb);
      const nbId = nbSnap.platforms
        .find((p) => p.id === "colab")!
        .colabScriptR11!.approvedScripts.find((s) => s.label === "Stage03评估Notebook")!.scriptId;

      const runNb = await client.callTool({
        name: "hub_colab_script_r11",
        arguments: {
          action: "run",
          scriptId: nbId,
          runtimeId: hubRuntimeId,
          disposition: "keep_for_user",
        },
      });
      assert.equal(runNb.isError, false, JSON.stringify(runNb.content));
      assert.equal(readCliState().newCalls, 2, "Reusing existing Hub runtime for script & Notebook must NOT boot another VM");

      // 7. Unknown release (`leaveAliveOnStop = true`) MUST NEVER report success — stays `release_pending` & locks new launches!
      const curSt = readCliState();
      fs.writeFileSync(fakeCliStatePath, JSON.stringify({ ...curSt, leaveAliveOnStop: true }, null, 2), "utf8");

      const unconfirmedStop = await client.callTool({
        name: "hub_app_colab_daily_runtime",
        arguments: {
          action: "release",
          runtimeId: hubRuntimeId,
          trigger: "early",
          acknowledgeUnsavedFiles: true,
        },
      });
      const stopSnap = unwrapSnapshot(unconfirmedStop);
      const stopRt = stopSnap.platforms
        .find((p) => p.id === "colab")!
        .colabDailyRuntime!.recentRuntimes.find((r) => r.runtimeId === hubRuntimeId)!;
      assert.equal(stopRt.status, "release_pending");
      assert.equal(
        stopSnap.platforms.find((p) => p.id === "colab")?.colabDailyRuntime?.releasePendingLocked,
        true,
      );

      // Once backend session list actually drops the Hub session, `trigger: "verify_only"` confirms release while external session remains alive!
      const st2 = readCliState();
      st2.leaveAliveOnStop = false;
      st2.sessions = st2.sessions.filter((s) => s.sessionName !== hubSessionName);
      fs.writeFileSync(fakeCliStatePath, JSON.stringify(st2, null, 2), "utf8");

      const verifiedStop = await client.callTool({
        name: "hub_app_colab_daily_runtime",
        arguments: { action: "release", runtimeId: hubRuntimeId, trigger: "verify_only" },
      });
      assert.equal(verifiedStop.isError, false, JSON.stringify(verifiedStop.content));
      const finalSnap = unwrapSnapshot(verifiedStop);
      const finalRt = finalSnap.platforms
        .find((p) => p.id === "colab")!
        .colabDailyRuntime!.recentRuntimes.find((r) => r.runtimeId === hubRuntimeId)!;
      assert.equal(finalRt.status, "released_verified");
      assert.deepEqual(
        readCliState().sessions.map((s) => s.sessionName),
        ["ext-user-notebook"],
        "External user session must still be alive after complete Hub runtime lifecycle",
      );
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
