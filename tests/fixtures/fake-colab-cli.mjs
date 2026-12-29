import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Isolated fake `colab` CLI executable for T09 & T10 automated unit, stdio integration, and UI tests.
 * NEVER touches any real Google account, real Colab backend, or user's real `colab.exe`.
 * Driven entirely by a test-owned JSON state file via `process.env.FAKE_COLAB_STATE_FILE`.
 */

const stateFile = process.env.FAKE_COLAB_STATE_FILE;
if (!stateFile) {
  process.stderr.write("FAKE_COLAB_STATE_FILE is required for isolated fake colab CLI.\n");
  process.exit(2);
}

function defaultState() {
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
    saveCheckpointFlags: {},
    behaviors: {},
  };
}

function loadState() {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      if (!fs.existsSync(stateFile)) {
        return defaultState();
      }
      const raw = fs.readFileSync(stateFile, "utf-8");
      if (!raw.trim()) {
        throw new Error("empty state");
      }
      return JSON.parse(raw);
    } catch {
      const until = Date.now() + 15;
      while (Date.now() < until) {
        // Brief busy-wait for concurrent atomic rename on Windows
      }
    }
  }
  return defaultState();
}

function saveState(state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const payload = JSON.stringify(state, null, 2);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, "utf-8");
      fs.renameSync(tmp, stateFile);
      return;
    } catch {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      const until = Date.now() + 15 + attempt * 5;
      while (Date.now() < until) {
        // Brief backoff for Windows rename contention
      }
    }
  }
  // Last-resort direct write
  fs.writeFileSync(stateFile, payload, "utf-8");
}

function withStateLock(fn) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const lockFile = `${stateFile}.lock`;
  let fd = null;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    try {
      fd = fs.openSync(lockFile, "wx");
      break;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        try {
          const stat = fs.statSync(lockFile);
          if (Date.now() - stat.mtimeMs > 3000) {
            fs.unlinkSync(lockFile);
            continue;
          }
        } catch {
          // Lock vanished between check and stat
        }
        const until = Date.now() + 8;
        while (Date.now() < until) {
          // Brief spin wait
        }
        continue;
      }
      break;
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // ignore
      }
    }
  }
}

function updateState(mutator) {
  return withStateLock(() => {
    const s = loadState();
    const res = mutator(s);
    saveState(s);
    return { state: s, result: res };
  });
}

function remoteFileSidecarPath(sessionName, remotePath) {
  const key = crypto
    .createHash("sha256")
    .update(`${sessionName}:${remotePath}`)
    .digest("hex")
    .slice(0, 24);
  return path.join(`${stateFile}.files`, `${key}.bin`);
}

function writeRemoteFileSidecar(sessionName, remotePath, bytes) {
  const p = remoteFileSidecarPath(sessionName, remotePath);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, p);
}

function readRemoteFileSidecar(sessionName, remotePath) {
  const p = remoteFileSidecarPath(sessionName, remotePath);
  if (fs.existsSync(p)) {
    return fs.readFileSync(p);
  }
  return null;
}

function saveFlagSidecarPath(sessionName) {
  return `${stateFile}.${sessionName.replace(/[^a-zA-Z0-9_-]/g, "_")}.saveflag`;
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

async function runLongJobExec(sessionName, scriptFile, sess, initialState) {
  const lj = initialState.behaviors.longJob;
  const totalEpochs = Number(lj.totalEpochs || 4);
  const stepsPerEpoch = Number(lj.stepsPerEpoch || 25);
  const epochDelayMs = Number(lj.epochDelayMs ?? 160);
  const checkpointEveryEpochs = Math.max(1, Number(lj.checkpointEveryEpochs || 1));
  const cuPerEpoch = Number(lj.cuPerEpoch ?? 0.2);
  const scriptBytes = fs.readFileSync(scriptFile);
  const scriptSha = crypto.createHash("sha256").update(scriptBytes).digest("hex");
  const flagSidecar = saveFlagSidecarPath(sessionName);

  const emitCheckpoint = (fileName, epoch, trainStep, isFinal) => {
    const remotePath = `/content/aihub/checkpoints/${sessionName}/${fileName}`;
    const ckptPayload = Buffer.from(
      JSON.stringify(
        {
          kind: "colab_long_job_checkpoint",
          sessionName,
          endpoint: sess.endpoint,
          hardware: sess.hardware,
          templateSha256: scriptSha,
          epoch,
          trainStep,
          isFinal,
          loss: Number((1.0 / (epoch + 1)).toFixed(4)),
          savedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      "utf-8",
    );
    const ckptSha = crypto.createHash("sha256").update(ckptPayload).digest("hex");

    writeRemoteFileSidecar(sessionName, remotePath, ckptPayload);
    updateState((st) => {
      st.remoteFiles = st.remoteFiles || {};
      st.remoteFiles[sessionName] = st.remoteFiles[sessionName] || {};
      st.remoteFiles[sessionName][remotePath] = ckptPayload.toString("base64");
    });

    process.stdout.write(
      `AIHUB_CHECKPOINT_JSON:${JSON.stringify({
        remotePath,
        fileName,
        epoch,
        trainStep,
        sha256: ckptSha,
        sizeBytes: ckptPayload.byteLength,
        isFinal,
      })}\n`,
    );
  };

  process.stdout.write(
    `AIHUB_LOG:开始执行长任务模板 ${path.basename(scriptFile)}（总计 ${totalEpochs} 轮）\n`,
  );

  for (let epoch = 1; epoch <= totalEpochs; epoch += 1) {
    const trainStep = epoch * stepsPerEpoch;
    const progressPercent = Math.min(98, Math.round((epoch / totalEpochs) * 95));
    const loss = Number((1.0 / (epoch + 1)).toFixed(4));

    process.stdout.write(
      `AIHUB_PROGRESS_JSON:${JSON.stringify({
        epoch,
        totalEpochs,
        trainStep,
        progressPercent,
        stage: `第 ${epoch}/${totalEpochs} 轮训练中`,
        loss,
        unsavedNote: `第 ${epoch} 轮梯度缓冲`,
      })}\n`,
    );
    process.stdout.write(
      `AIHUB_LOG:完成第 ${epoch}/${totalEpochs} 轮前向与反向计算（step=${trainStep}, loss=${loss}）\n`,
    );

    // Optional fault triggers at a specific epoch
    if (lj.triggerClockJumpAtEpoch === epoch && lj.clockOffsetFile && lj.clockJumpMs) {
      fs.writeFileSync(
        lj.clockOffsetFile,
        JSON.stringify({ offsetMs: Number(lj.clockJumpMs) }),
        "utf-8",
      );
    }
    if (lj.triggerSessionsFailAtEpoch === epoch) {
      updateState((st) => {
        st.behaviors = st.behaviors || {};
        if (lj.sessionsFailPermanentOnTrigger) {
          st.behaviors.sessionsFailPermanent = true;
        } else {
          st.behaviors.sessionsFailNextN = Number(lj.sessionsFailCount || 2);
        }
      });
    }

    // Wait epochDelayMs in responsive 25ms slices so graceful save flag triggers quickly!
    const sliceMs = 25;
    let waited = 0;
    while (waited < epochDelayMs) {
      if (!lj.ignoreGracefulSaveFlag && fs.existsSync(flagSidecar)) {
        emitCheckpoint(`ckpt_graceful_e${epoch}_s${trainStep}.json`, epoch, trainStep, true);
        process.stdout.write(
          `AIHUB_LOG:收到优雅保存检查点信号，已保存最终检查点 ckpt_graceful_e${epoch}_s${trainStep}.json 并安全收敛退出\n`,
        );
        updateState((st) => {
          const live = (st.sessions || []).find((s) => s.sessionName === sessionName);
          if (live) live.statusText = "IDLE";
        });
        return;
      }
      await sleep(Math.min(sliceMs, epochDelayMs - waited));
      waited += sliceMs;
    }

    // Deduct CU for this epoch (or apply low-CU drop trigger)
    updateState((st) => {
      if (lj.cuDropAtEpoch === epoch && typeof lj.cuDropToValue === "number") {
        st.balanceCu = Number(lj.cuDropToValue);
      } else {
        st.balanceCu = Math.max(0, Number((Number(st.balanceCu) - cuPerEpoch).toFixed(2)));
      }
    });

    if (lj.failAtEpoch === epoch) {
      process.stderr.write(`RuntimeError: synthetic training failure at epoch ${epoch}\n`);
      process.exit(1);
    }

    if (epoch % checkpointEveryEpochs === 0) {
      emitCheckpoint(`ckpt_epoch_${epoch}.json`, epoch, trainStep, epoch === totalEpochs);
    }

    // Check graceful save flag again immediately after epoch checkpoint
    if (!lj.ignoreGracefulSaveFlag && fs.existsSync(flagSidecar)) {
      emitCheckpoint(`ckpt_graceful_e${epoch}_s${trainStep}.json`, epoch, trainStep, true);
      process.stdout.write(
        `AIHUB_LOG:收到优雅保存检查点信号，已完成最终落盘并安全退出\n`,
      );
      updateState((st) => {
        const live = (st.sessions || []).find((s) => s.sessionName === sessionName);
        if (live) live.statusText = "IDLE";
      });
      return;
    }
  }

  // Optional hold after epochs (for testing manual early stop / pause / clock jump / CU threshold!)
  if (lj.holdMsAfterEpochs && Number(lj.holdMsAfterEpochs) > 0) {
    const holdMax = Number(lj.holdMsAfterEpochs);
    let held = 0;
    while (held < holdMax) {
      if (!lj.ignoreGracefulSaveFlag && fs.existsSync(flagSidecar)) {
        emitCheckpoint(
          `ckpt_graceful_final.json`,
          totalEpochs,
          totalEpochs * stepsPerEpoch + 10,
          true,
        );
        process.stdout.write("AIHUB_LOG:收到优雅保存信号，已保存最终检查点并退出\n");
        return;
      }
      await sleep(25);
      held += 25;
    }
  }

  updateState((st) => {
    const live = (st.sessions || []).find((s) => s.sessionName === sessionName);
    if (live) live.statusText = "IDLE";
  });
  process.stdout.write(
    `AIHUB_PROGRESS_JSON:${JSON.stringify({
      epoch: totalEpochs,
      totalEpochs,
      trainStep: totalEpochs * stepsPerEpoch,
      progressPercent: 100,
      stage: "全部训练轮次完成",
    })}\n`,
  );
  process.stdout.write("AIHUB_LOG:长任务训练模板正常完成\n");
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const args = stripGlobalFlags(rawArgs);
  const sub = (args[0] || "").toLowerCase();

  const { state } = updateState((st) => {
    st.invocations = st.invocations || [];
    st.invocations.push({ args: rawArgs, sub, at: new Date().toISOString() });
  });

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
    if (Number(b.usageFailNextN || 0) > 0) {
      updateState((st) => {
        st.behaviors.usageFailNextN = Math.max(0, Number(st.behaviors.usageFailNextN || 0) - 1);
      });
      process.stderr.write("Transient network error while querying usage\n");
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
    if (b.sessionsFailPermanent || b.sessionsFailMode === "error") {
      process.stderr.write("HTTP 503 Service Unavailable while querying sessions\n");
      process.exit(1);
    }
    if (Number(b.sessionsFailNextN || 0) > 0) {
      updateState((st) => {
        st.behaviors.sessionsFailNextN = Math.max(
          0,
          Number(st.behaviors.sessionsFailNextN || 0) - 1,
        );
      });
      process.stderr.write("ETIMEDOUT transient network error while querying sessions\n");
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
    const highMem = args.includes("--high-mem");
    const hardware =
      gpuIdx >= 0 ? args[gpuIdx + 1] : tpuIdx >= 0 ? `TPU-${args[tpuIdx + 1]}` : "CPU";
    const variant = gpuIdx >= 0 ? "GPU" : tpuIdx >= 0 ? "TPU" : "DEFAULT";
    const machineShape = highMem ? "High-RAM" : "Standard";

    if (b.newTimeoutWithoutCreate) {
      await sleep(30_000);
      return;
    }
    if (b.newFailExitCode) {
      process.stderr.write("Quota exhausted or backend refused new session\n");
      process.exit(Number(b.newFailExitCode));
    }

    const { result: endpoint } = updateState((st) => {
      const seq = Number(st.nextEndpointSeq || 1);
      st.nextEndpointSeq = seq + 1;
      const ep = `m-s-hub-${String(seq).padStart(4, "0")}`;
      st.sessions = st.sessions || [];
      st.sessions.push({
        sessionName,
        endpoint: ep,
        hardware,
        machineShape,
        highMem,
        variant,
        hasLocalRecord: true,
        isUnrelated: false,
        statusText: "IDLE",
      });
      return ep;
    });

    if (b.newTimeoutAfterCreate) {
      await sleep(30_000);
      return;
    }

    process.stdout.write(
      `[colab] Created session [${sessionName}] endpoint ${endpoint} (${hardware})\n`,
    );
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
    // V11 (#31): Persist uploaded bytes in session remoteFiles & sidecar so `files ls` and `download` observe them.
    writeRemoteFileSidecar(sessionName, remotePath, content);
    updateState((st) => {
      st.uploadedFiles = st.uploadedFiles || [];
      st.uploadedFiles.push({
        sessionName,
        fileName: path.basename(localFile),
        remotePath,
        sizeBytes: content.byteLength,
        sha256,
      });
      st.remoteFiles = st.remoteFiles || {};
      st.remoteFiles[sessionName] = st.remoteFiles[sessionName] || {};
      st.remoteFiles[sessionName][remotePath] = content.toString("base64");
      if (remotePath.endsWith("aihub_save_checkpoint.flag")) {
        st.saveCheckpointFlags = st.saveCheckpointFlags || {};
        st.saveCheckpointFlags[sessionName] = true;
      }
    });
    if (remotePath.endsWith("aihub_save_checkpoint.flag")) {
      fs.writeFileSync(saveFlagSidecarPath(sessionName), "1", "utf-8");
    }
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
    updateState((st) => {
      st.execCountBySession = st.execCountBySession || {};
      st.execCountBySession[sessionName] = (st.execCountBySession[sessionName] || 0) + 1;
      const live = (st.sessions || []).find((s) => s.sessionName === sessionName);
      if (live) live.statusText = `BUSY (${path.basename(scriptFile)})`;
    });

    // T10 long-job streaming mode (strictly opt-in via behaviors.longJob.enabled)
    if (b.longJob && b.longJob.enabled) {
      await runLongJobExec(sessionName, scriptFile, sess, state);
      return;
    }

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

    writeRemoteFileSidecar(sessionName, outputRemotePath, resultPayload);
    updateState((latestState) => {
      latestState.remoteFiles = latestState.remoteFiles || {};
      latestState.remoteFiles[sessionName] = latestState.remoteFiles[sessionName] || {};
      latestState.remoteFiles[sessionName][outputRemotePath] = resultPayload.toString("base64");
      latestState.balanceCu = Math.max(
        0,
        Number(
          (Number(latestState.balanceCu) - Number(latestState.execCuDeduction ?? 0.15)).toFixed(2),
        ),
      );
      const liveSess = (latestState.sessions || []).find((s) => s.sessionName === sessionName);
      if (liveSess) {
        liveSess.statusText = "IDLE";
      }
    });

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
    const { result: attemptNum } = updateState((st) => {
      st.downloadAttempts = Number(st.downloadAttempts || 0) + 1;
      return st.downloadAttempts;
    });

    if (b.downloadDelayMs && Number(b.downloadDelayMs) > 0) {
      await sleep(Number(b.downloadDelayMs));
    }

    if (b.downloadDiskFull) {
      process.stderr.write("ENOSPC: no space left on device while saving checkpoint\n");
      process.exit(1);
    }
    if (
      typeof b.downloadDiskFullAfterN === "number" &&
      attemptNum > Number(b.downloadDiskFullAfterN)
    ) {
      process.stderr.write("ENOSPC: no space left on device while saving checkpoint\n");
      process.exit(1);
    }
    if (b.downloadFailAlways) {
      process.stderr.write("Persistent remote download stream failure (502)\n");
      process.exit(1);
    }
    if (b.downloadCorruptAlways) {
      fs.mkdirSync(path.dirname(localDest), { recursive: true });
      fs.writeFileSync(localDest, Buffer.from("corrupted-checkpoint-payload", "utf-8"));
      process.stdout.write("[colab] Downloaded corrupted checkpoint bytes (simulated)\n");
      return;
    }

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

    const latest = loadState();
    const encoded = latest.remoteFiles?.[sessionName]?.[remotePath];
    const sidecarBytes = encoded ? null : readRemoteFileSidecar(sessionName, remotePath);
    if (!encoded && !sidecarBytes) {
      process.stderr.write(`Remote file not found: ${remotePath}\n`);
      process.exit(1);
    }
    const bytes = encoded ? Buffer.from(encoded, "base64") : sidecarBytes;
    fs.mkdirSync(path.dirname(localDest), { recursive: true });
    fs.writeFileSync(localDest, bytes);
    process.stdout.write(`[colab] Downloaded ${remotePath} (${bytes.byteLength} bytes)\n`);
    return;
  }

  // V11 (#31): Session-bound remote directory listing: `files ls -s <sessionName> <remoteDir>`
  if (sub === "files" && (args[1] || "").toLowerCase() === "ls") {
    const sIdx = args.indexOf("-s");
    const sessionName = sIdx >= 0 ? args[sIdx + 1] : "";
    const rawDir = sIdx >= 0 ? args[sIdx + 2] || "/content" : "/content";
    const remoteDir = rawDir === "/content" ? "/content" : rawDir.replace(/\/+$/, "") || "/content";
    const exists = (state.sessions || []).some((s) => s.sessionName === sessionName);
    if (!exists) {
      process.stderr.write(`Session ${sessionName} not found\n`);
      process.exit(1);
    }
    if (b.filesLsFailMessage) {
      process.stderr.write(`${b.filesLsFailMessage}\n`);
      process.exit(1);
    }
    if (Number(b.filesLsFailNextN || 0) > 0) {
      updateState((st) => {
        st.behaviors.filesLsFailNextN = Math.max(0, Number(st.behaviors.filesLsFailNextN || 0) - 1);
      });
      process.stderr.write("Transient error listing remote directory\n");
      process.exit(1);
    }

    const sessionFiles = state.remoteFiles?.[sessionName] || {};
    const sessionMeta = state.remoteFileMeta?.[sessionName] || {};
    const sessionSymlinks = state.remoteSymlinks?.[sessionName] || {};
    const dirPrefix = remoteDir === "/content" ? "/content/" : `${remoteDir}/`;

    const entriesMap = new Map();
    const recordEntry = (entry) => {
      if (!entriesMap.has(entry.path)) {
        entriesMap.set(entry.path, entry);
      }
    };

    const allPaths = new Set([
      ...Object.keys(sessionFiles),
      ...Object.keys(sessionMeta),
      ...Object.keys(sessionSymlinks),
    ]);

    for (const fullPath of allPaths) {
      if (!fullPath.startsWith(dirPrefix)) continue;
      const rest = fullPath.slice(dirPrefix.length);
      if (!rest) continue;
      const slashIdx = rest.indexOf("/");
      if (slashIdx >= 0) {
        const subDirName = rest.slice(0, slashIdx);
        const subDirPath = `${dirPrefix}${subDirName}`;
        recordEntry({
          path: subDirPath,
          name: subDirName,
          isDir: true,
          sizeBytes: 0,
          sha256: null,
          modifiedAt: null,
          isSymlink: false,
          symlinkTarget: null,
        });
        continue;
      }

      const symlinkInfo = sessionSymlinks[fullPath];
      const meta = sessionMeta[fullPath] || {};
      const encoded = sessionFiles[fullPath];
      const sidecarBytes = encoded ? null : readRemoteFileSidecar(sessionName, fullPath);
      const bytes = encoded ? Buffer.from(encoded, "base64") : sidecarBytes;
      const sizeBytes =
        typeof meta.sizeBytes === "number" ? meta.sizeBytes : bytes ? bytes.byteLength : 0;
      const sha256 =
        typeof meta.sha256 === "string"
          ? meta.sha256
          : bytes
            ? crypto.createHash("sha256").update(bytes).digest("hex")
            : null;
      recordEntry({
        path: fullPath,
        name: rest,
        isDir: meta.isDir === true,
        sizeBytes,
        sha256,
        modifiedAt: meta.modifiedAt || null,
        isSymlink: Boolean(symlinkInfo || meta.isSymlink),
        symlinkTarget: typeof symlinkInfo === "string" ? symlinkInfo : meta.symlinkTarget || null,
      });
    }

    const entries = [...entriesMap.values()].sort((a, c) => {
      if (a.isDir !== c.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(c.name);
    });
    process.stdout.write(
      `AIHUB_FILES_JSON:${JSON.stringify({ sessionName, remoteDir, entries })}\n`,
    );
    return;
  }

  if (sub === "stop") {
    const sessionName = args[2];
    const { result: stopOutcome } = updateState((st) => {
      st.stoppedSessions = st.stoppedSessions || [];
      st.stoppedSessions.push(sessionName);

      const target = (st.sessions || []).find((s) => s.sessionName === sessionName);
      if (target && target.isUnrelated) {
        st.unrelatedSessionsStopped = Number(st.unrelatedSessionsStopped || 0) + 1;
      }

      const beh = st.behaviors || {};
      if (beh.stopFailExitCode) {
        return { kind: "fail", code: Number(beh.stopFailExitCode) };
      }
      if (beh.stopLeavesRuntimeAlive) {
        return { kind: "alive" };
      }
      st.sessions = (st.sessions || []).filter((s) => s.sessionName !== sessionName);
      return { kind: "stopped" };
    });

    if (stopOutcome.kind === "fail") {
      process.stderr.write("HTTP 500 failed to stop runtime on backend\n");
      process.exit(stopOutcome.code);
    }
    if (stopOutcome.kind === "alive") {
      process.stdout.write(`[colab] Stop request sent for ${sessionName}\n`);
      return;
    }
    process.stdout.write(`[colab] Stopped session [${sessionName}]\n`);
    return;
  }

  // V12 (#32): Optional opt-in `restart-kernel` verb for isolated reuse tests (preserves VM!)
  if (sub === "restart-kernel") {
    if (!b.supportRestartKernel) {
      process.stderr.write("Unsupported command: restart-kernel\n");
      process.exit(1);
    }
    const sIdx = args.indexOf("-s");
    const sessionName = sIdx >= 0 ? args[sIdx + 1] : args[1];
    const target = (state.sessions || []).find((s) => s.sessionName === sessionName);
    if (!target) {
      process.stderr.write(`Session ${sessionName} not found\n`);
      process.exit(1);
    }
    updateState((st) => {
      st.restartedKernels = st.restartedKernels || [];
      st.restartedKernels.push(sessionName);
      const live = (st.sessions || []).find((s) => s.sessionName === sessionName);
      if (live) live.statusText = "IDLE (kernel restarted)";
    });
    process.stdout.write(`[colab] Restarted kernel for session [${sessionName}] (VM preserved)\n`);
    return;
  }

  process.stderr.write(`Unsupported fake colab subcommand: ${rawArgs.join(" ")}\n`);
  process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
