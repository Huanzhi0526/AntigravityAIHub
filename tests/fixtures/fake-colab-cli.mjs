import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Isolated fake `colab` CLI executable for T09 automated unit, stdio integration, and UI tests.
 * NEVER touches any real Google account, real Colab backend, or user's real `colab.exe`.
 * Driven entirely by a test-owned JSON state file via `process.env.FAKE_COLAB_STATE_FILE`.
 */

const stateFile = process.env.FAKE_COLAB_STATE_FILE;
if (!stateFile) {
  process.stderr.write("FAKE_COLAB_STATE_FILE is required for isolated fake colab CLI.\n");
  process.exit(2);
}

function loadState() {
  if (!fs.existsSync(stateFile)) {
    return {
      version: "0.8.1",
      email: "synthetic.owner@example.com",
      authProvider: "oauth2",
      authError: null,
      balanceCu: 42.5,
      burnRatePerActive: 1.96,
      execCuDeduction: 0.15,
      nextEndpointSeq: 1,
      sessions: [],
      remoteFiles: {},
      uploadedFiles: [],
      invocations: [],
      execCountBySession: {},
      stoppedSessions: [],
      unrelatedSessionsStopped: 0,
      downloadAttempts: 0,
      behaviors: {},
    };
  }
  return JSON.parse(fs.readFileSync(stateFile, "utf-8"));
}

function saveState(state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8");
  fs.renameSync(tmp, stateFile);
}

function stripGlobalFlags(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--auth=")) continue;
    if (token === "--auth" || token === "--config") {
      i += 1;
      continue;
    }
    out.push(token);
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const args = stripGlobalFlags(rawArgs);
  const sub = (args[0] || "").toLowerCase();

  const state = loadState();
  state.invocations = state.invocations || [];
  state.invocations.push({ args: rawArgs, sub, at: new Date().toISOString() });
  saveState(state);

  if (sub === "version") {
    process.stdout.write(`Version: ${state.version || "0.8.1"}\n`);
    return;
  }

  if (sub === "-h" || sub === "--help") {
    process.stdout.write(`google-colab-cli ${state.version || "0.8.1"}\n`);
    return;
  }

  if (state.authError) {
    process.stderr.write(`${state.authError}\n`);
    process.exit(1);
  }

  const b = state.behaviors || {};

  if (sub === "whoami") {
    process.stdout.write(
      [
        `Auth provider: ${state.authProvider || "oauth2"}`,
        `Email: ${state.email || "synthetic.owner@example.com"}`,
        "Expires in: 50m",
        "Scopes:",
        "  - https://www.googleapis.com/auth/colaboratory",
        "  - https://www.googleapis.com/auth/userinfo.email",
      ].join("\n") + "\n",
    );
    return;
  }

  if (sub === "usage") {
    if (b.usageFailMessage) {
      process.stderr.write(`${b.usageFailMessage}\n`);
      process.exit(1);
    }
    const activeCount = (state.sessions || []).length;
    const rate =
      typeof state.overrideBurnRate === "number"
        ? state.overrideBurnRate
        : activeCount * (state.burnRatePerActive ?? 1.96);
    process.stdout.write(
      [
        `Current balance: ${Number(state.balanceCu).toFixed(2)} compute units`,
        `Usage rate: ${Number(rate).toFixed(2)}/hr`,
        `Active assignments: ${activeCount}`,
      ].join("\n") + "\n",
    );
    return;
  }

  if (sub === "sessions") {
    if (b.sessionsFailMode === "error") {
      process.stderr.write("HTTP 503 Service Unavailable while querying sessions\n");
      process.exit(1);
    }
    if (b.sessionsFailMode === "timeout") {
      await sleep(30_000);
      return;
    }
    const sessions = state.sessions || [];
    if (sessions.length === 0) {
      process.stdout.write("[colab] No active sessions found on server.\n");
      return;
    }
    for (const s of sessions) {
      const name = s.hasLocalRecord === false ? "?" : s.sessionName;
      process.stdout.write(
        `[${name}] ${s.endpoint} | Hardware: ${s.hardware} | Shape: ${s.machineShape || "Standard"} | Variant: ${s.variant || "DEFAULT"}\n`,
      );
    }
    return;
  }

  if (sub === "status") {
    const localSessions = (state.sessions || []).filter((s) => s.hasLocalRecord !== false);
    if (localSessions.length === 0) {
      process.stdout.write("[colab] No active sessions.\n");
      return;
    }
    for (const s of localSessions) {
      process.stdout.write(
        `[${s.sessionName}] ${s.endpoint} | Hardware: ${s.hardware} | Shape: ${s.machineShape || "Standard"} | Variant: ${s.variant || "DEFAULT"} | Status: ${s.statusText || "IDLE"}\n`,
      );
    }
    return;
  }

  if (sub === "new") {
    const sIdx = args.indexOf("-s");
    const sessionName = sIdx >= 0 ? args[sIdx + 1] : "";
    const gpuIdx = args.indexOf("--gpu");
    const tpuIdx = args.indexOf("--tpu");
    const hardware =
      gpuIdx >= 0 ? args[gpuIdx + 1] : tpuIdx >= 0 ? `TPU-${args[tpuIdx + 1]}` : "CPU";
    const variant = gpuIdx >= 0 ? "GPU" : tpuIdx >= 0 ? "TPU" : "DEFAULT";

    if (b.newTimeoutWithoutCreate) {
      await sleep(30_000);
      return;
    }
    if (b.newFailExitCode) {
      process.stderr.write("Quota exhausted or backend refused new session\n");
      process.exit(Number(b.newFailExitCode));
    }

    const seq = Number(state.nextEndpointSeq || 1);
    state.nextEndpointSeq = seq + 1;
    const endpoint = `m-s-hub-${String(seq).padStart(4, "0")}`;
    state.sessions = state.sessions || [];
    state.sessions.push({
      sessionName,
      endpoint,
      hardware,
      machineShape: "Standard",
      variant,
      hasLocalRecord: true,
      isUnrelated: false,
      statusText: "IDLE",
    });
    saveState(state);

    if (b.newTimeoutAfterCreate) {
      // Simulate backend created the VM, then network dropped before CLI returned!
      await sleep(30_000);
      return;
    }

    process.stdout.write(`[colab] Created session [${sessionName}] endpoint ${endpoint} (${hardware})\n`);
    return;
  }

  if (sub === "upload") {
    const sessionName = args[2];
    const localFile = args[3];
    const remotePath = args[4];
    const exists = (state.sessions || []).some((s) => s.sessionName === sessionName);
    if (!exists) {
      process.stderr.write(`Session ${sessionName} not found\n`);
      process.exit(1);
    }
    const content = fs.readFileSync(localFile);
    const sha256 = crypto.createHash("sha256").update(content).digest("hex");
    state.uploadedFiles = state.uploadedFiles || [];
    state.uploadedFiles.push({
      sessionName,
      fileName: path.basename(localFile),
      remotePath,
      sizeBytes: content.byteLength,
      sha256,
    });
    saveState(state);
    process.stdout.write(`[colab] Uploaded ${path.basename(localFile)} -> ${remotePath}\n`);
    return;
  }

  if (sub === "exec") {
    const sessionName = args[2];
    const scriptFile = args[4];
    const sess = (state.sessions || []).find((s) => s.sessionName === sessionName);
    if (!sess) {
      process.stderr.write(`Session ${sessionName} not found\n`);
      process.exit(1);
    }
    state.execCountBySession = state.execCountBySession || {};
    state.execCountBySession[sessionName] = (state.execCountBySession[sessionName] || 0) + 1;
    sess.statusText = `BUSY (${path.basename(scriptFile)})`;
    saveState(state);

    if (b.execDelayMs && Number(b.execDelayMs) > 0) {
      await sleep(Number(b.execDelayMs));
    }

    if (b.execFailExitCode) {
      process.stderr.write("Traceback: RuntimeError: synthetic short script failure\n");
      process.exit(Number(b.execFailExitCode));
    }

    const scriptBytes = fs.readFileSync(scriptFile);
    const scriptSha = crypto.createHash("sha256").update(scriptBytes).digest("hex");
    const uploadedForSession = (state.uploadedFiles || []).filter(
      (u) => u.sessionName === sessionName,
    );

    const outputRemotePath = b.outputRemotePath || "/content/aihub_result.json";
    const resultPayload = Buffer.from(
      JSON.stringify(
        {
          ok: true,
          kind: "colab_short_job_smoke_result",
          sessionName,
          endpoint: sess.endpoint,
          hardware: sess.hardware,
          scriptSha256: scriptSha,
          uploadedInputs: uploadedForSession.map((u) => ({
            fileName: u.fileName,
            sha256: u.sha256,
            sizeBytes: u.sizeBytes,
          })),
          metrics: { loss: 0.125, steps: 3 },
        },
        null,
        2,
      ) + "\n",
      "utf-8",
    );
    const outputSha = crypto.createHash("sha256").update(resultPayload).digest("hex");

    const latestState = loadState();
    latestState.remoteFiles = latestState.remoteFiles || {};
    latestState.remoteFiles[sessionName] = latestState.remoteFiles[sessionName] || {};
    latestState.remoteFiles[sessionName][outputRemotePath] = resultPayload.toString("base64");
    latestState.balanceCu = Math.max(
      0,
      Number((Number(latestState.balanceCu) - Number(latestState.execCuDeduction ?? 0.15)).toFixed(2)),
    );
    const liveSess = (latestState.sessions || []).find((s) => s.sessionName === sessionName);
    if (liveSess) {
      liveSess.statusText = "IDLE";
    }
    saveState(latestState);

    process.stdout.write(
      `[short-script] completed cleanly\nAIHUB_OUTPUT_JSON:${JSON.stringify({
        outputs: [
          {
            remotePath: outputRemotePath,
            localFileName: b.outputLocalFileName || "colab-short-job-result.json",
            sha256: outputSha,
            sizeBytes: resultPayload.byteLength,
            title: "Colab 短任务输出结果",
            kind: "training_report",
            mimeType: "application/json",
          },
        ],
      })}\n`,
    );
    return;
  }

  if (sub === "download") {
    const sessionName = args[2];
    const remotePath = args[3];
    const localDest = args[4];
    state.downloadAttempts = Number(state.downloadAttempts || 0) + 1;
    const attemptNum = state.downloadAttempts;
    saveState(state);

    const failFirstN = Number(b.downloadFailFirstN || 0);
    if (attemptNum <= failFirstN) {
      if (b.downloadCorruptFirst) {
        fs.mkdirSync(path.dirname(localDest), { recursive: true });
        fs.writeFileSync(localDest, Buffer.from("corrupted-truncated-bytes", "utf-8"));
        process.stdout.write("[colab] Downloaded corrupted bytes (simulated)\n");
        return;
      }
      process.stderr.write("Transient download stream error\n");
      process.exit(1);
    }

    const encoded = state.remoteFiles?.[sessionName]?.[remotePath];
    if (!encoded) {
      process.stderr.write(`Remote file not found: ${remotePath}\n`);
      process.exit(1);
    }
    const bytes = Buffer.from(encoded, "base64");
    fs.mkdirSync(path.dirname(localDest), { recursive: true });
    fs.writeFileSync(localDest, bytes);
    process.stdout.write(`[colab] Downloaded ${remotePath} (${bytes.byteLength} bytes)\n`);
    return;
  }

  if (sub === "stop") {
    const sessionName = args[2];
    state.stoppedSessions = state.stoppedSessions || [];
    state.stoppedSessions.push(sessionName);

    const target = (state.sessions || []).find((s) => s.sessionName === sessionName);
    if (target && target.isUnrelated) {
      state.unrelatedSessionsStopped = Number(state.unrelatedSessionsStopped || 0) + 1;
    }

    if (b.stopFailExitCode) {
      saveState(state);
      process.stderr.write("HTTP 500 failed to stop runtime on backend\n");
      process.exit(Number(b.stopFailExitCode));
    }

    if (b.stopLeavesRuntimeAlive) {
      // Simulate `colab stop` exits 0, YET backend still shows the session alive!
      saveState(state);
      process.stdout.write(`[colab] Stop request sent for ${sessionName}\n`);
      return;
    }

    state.sessions = (state.sessions || []).filter((s) => s.sessionName !== sessionName);
    saveState(state);
    process.stdout.write(`[colab] Stopped session [${sessionName}]\n`);
    return;
  }

  process.stderr.write(`Unsupported fake colab subcommand: ${rawArgs.join(" ")}\n`);
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
