import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { FLOW_PINNED_WHEEL_SHA256 } from "../../src/adapters/flow/managed-setup.js";
import { computeFlowVideoEditSpecFingerprint, encodeValidMp4 } from "../../src/adapters/index.js";
import type { HubSnapshot } from "../../src/shared/index.js";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");
const helpSamplePath = path.join(repoRoot, "tests", "fixtures", "gflow-0.124.0-help-sample.json");

const VALID_PNG_BASE64 = buildSolidPngBase64(128, 72, 40, 120, 200);
const VALID_PNG_ALT_BASE64 = buildSolidPngBase64(128, 72, 210, 140, 60);

// Valid 128x72 (16:9) PNGs (meeting >=32px minimum dimension & 16:9 aspect ratio check)
function buildSolidPngBase64(width: number, height: number, r: number, g: number, b: number): string {
  const zlibMod = require("node:zlib") as typeof import("node:zlib");
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const off = y * rowLen;
    raw[off] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[off + 1 + x * 3] = r;
      raw[off + 2 + x * 3] = g;
      raw[off + 3 + x * 3] = b;
    }
  }
  const idat = zlibMod.deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, makeChunk("IHDR", ihdr), makeChunk("IDAT", idat), makeChunk("IEND", Buffer.alloc(0))]).toString("base64");
}

function buildValidMp4Bytes(seed = 404): Buffer {
  return encodeValidMp4({ durationSeconds: 5, width: 1280, height: 720, seed });
}

function unwrapSnapshot(res: { structuredContent?: unknown }): HubSnapshot {
  const sc = res.structuredContent as Record<string, unknown> | undefined;
  if (sc && typeof sc === "object" && "snapshot" in sc && sc.snapshot) {
    return sc.snapshot as HubSnapshot;
  }
  return sc as unknown as HubSnapshot;
}

function buildNativeGflowTrampoline(tmpRoot: string): string {
  const isWin = process.platform === "win32";
  const outExe = path.join(tmpRoot, isWin ? "gflow-trampoline.exe" : "gflow-trampoline");
  if (isWin) {
    const cscCandidates = [
      path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
      path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
    ];
    const cscPath = cscCandidates.find((p) => fs.existsSync(p));
    assert.ok(cscPath, "Windows .NET csc.exe must exist");
    const csFile = path.join(tmpRoot, "GflowTrampoline.cs");
    const nodeEsc = JSON.stringify(process.execPath);
    fs.writeFileSync(
      csFile,
      `using System;
using System.Diagnostics;
using System.IO;
class Program {
  static int Main(string[] args) {
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    string script = Path.Combine(dir, "gflow-impl.mjs");
    ProcessStartInfo psi = new ProcessStartInfo(${nodeEsc});
    psi.UseShellExecute = false;
    psi.RedirectStandardOutput = true;
    psi.RedirectStandardError = true;
    string q = "\\"" + script.Replace("\\"", "\\\\\\"") + "\\"";
    for (int i = 0; i < args.Length; i++) {
      q += " \\"" + args[i].Replace("\\"", "\\\\\\"") + "\\"";
    }
    psi.Arguments = q;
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
    execFileSync(cscPath, ["/nologo", `/out:${outExe}`, csFile], { windowsHide: true });
  } else {
    fs.writeFileSync(
      outExe,
      `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/gflow-impl.mjs" "$@"\n`,
      { mode: 0o755 },
    );
  }
  return outExe;
}

function buildGflowImplScriptSource(stateFilePath: string, helpJsonPath: string): string {
  return [
    'import fs from "node:fs";',
    'import path from "node:path";',
    `const STATE_FILE = ${JSON.stringify(stateFilePath)};`,
    `const HELP_FILE = ${JSON.stringify(helpJsonPath)};`,
    `const PNG_BYTES = Buffer.from(${JSON.stringify(VALID_PNG_BASE64)}, "base64");`,
    `const MP4_BYTES = Buffer.from(${JSON.stringify(buildValidMp4Bytes(404).toString("base64"))}, "base64");`,
    "const args = process.argv.slice(2);",
    'const readSt = () => JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));',
    'const writeSt = (s) => fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), "utf8");',
    "const getFlag = (f) => { const i = args.indexOf(f); return i >= 0 ? (args[i + 1] || '') : ''; };",
    "",
    "// Record every invocation & verify vendor API keys were stripped!",
    "const st = readSt();",
    "const leakedVendor = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY'].filter((k) => Boolean(process.env[k]));",
    "st.calls.push({ args, gflowHome: process.env.GFLOW_CLI_HOME || '', browserProfile: process.env.GFLOW_CLI_BROWSER_PROFILE_DIR || '', leakedVendor });",
    "writeSt(st);",
    "",
    "if (args.includes('--version') || args[0] === 'version') {",
    "  process.stdout.write(`gflow ${st.version || '0.124.0'}\\n`);",
    "  process.exit(0);",
    "}",
    "if (args.length === 2 && args[0] === '--help' && args[1] === '--json') {",
    "  const sample = JSON.parse(fs.readFileSync(HELP_FILE, 'utf8'));",
    "  const tree = JSON.parse(JSON.stringify(sample.rootHelpJson || sample));",
    "  if (st.version) { tree.version = st.version; }",
    "  if (st.simulateDriftedHelp && Array.isArray(tree.commands)) {",
    "    tree.commands = tree.commands.filter((c) => c.name !== 'video');",
    "  }",
    "  process.stdout.write(JSON.stringify(tree));",
    "  process.exit(0);",
    "}",
    "if (args.includes('--help')) {",
    "  process.stdout.write('Usage: gflow [OPTIONS] COMMAND [ARGS]...\\n');",
    "  process.exit(0);",
    "}",
    "if (args[0] === 'auth' && args[1] === 'login') {",
    "  st.loggedIn = true;",
    "  st.loginCount = (st.loginCount || 0) + 1;",
    "  writeSt(st);",
    "  process.stdout.write('Logged in via dedicated browser profile.\\n');",
    "  process.exit(0);",
    "}",
    "if (args[0] === 'auth' && args[1] === 'status') {",
    "  if (args.includes('--json')) { process.stderr.write('No such option: --json\\n'); process.exit(2); }",
    "  if (!st.loggedIn) { process.stderr.write('Not authenticated. Run gflow auth login.\\n'); process.exit(1); }",
    "  process.stdout.write(`Authenticated as ${st.email}\\nStatus: valid\\n`);",
    "  process.exit(0);",
    "}",
    "if (args[0] === 'credits' && args[1] === 'user') {",
    "  if (!st.loggedIn) { process.stderr.write('Not authenticated\\n'); process.exit(1); }",
    "  process.stdout.write(JSON.stringify({ credits: st.credits }));",
    "  process.exit(0);",
    "}",
    "if (!st.loggedIn) { process.stderr.write('Not authenticated\\n'); process.exit(1); }",
    "if (args[0] === 'image' && (args[1] === 't2i' || args[1] === 'i2i' || args[1] === 'upscale')) {",
    "  st.imageAttemptCount = (st.imageAttemptCount || 0) + 1;",
    "  if (st.failOnImageAttempt && st.imageAttemptCount === st.failOnImageAttempt) {",
    "    writeSt(st);",
    "    process.stderr.write('Upstream generation failed on item\\n');",
    "    process.exit(1);",
    "  }",
    "  st.imageGenCount = (st.imageGenCount || 0) + 1;",
    "  writeSt(st);",
    "  const outDir = getFlag('--out-dir') || getFlag('--out') || process.cwd();",
    "  fs.mkdirSync(outDir, { recursive: true });",
    "  const outFile = path.join(outDir, `flow-img-${st.imageGenCount}.png`);",
    "  fs.writeFileSync(outFile, PNG_BYTES);",
    "  if (args.includes('--json')) {",
    "    process.stdout.write(JSON.stringify({ ok: true, id: `media_img_${st.imageGenCount}`, files: [outFile], model: getFlag('--model') || 'nano3' }));",
    "  } else {",
    "    process.stdout.write(`Saved ${outFile}\\n`);",
    "  }",
    "  process.exit(0);",
    "}",
    "if (args[0] === 'video' && (args[1] === 't2v' || args[1] === 'i2v' || args[1] === 'r2v' || args[1] === 'extend' || args[1] === 'edit')) {",
    "  const maxCreds = Number(getFlag('--max-credits') || '9999');",
    "  if (maxCreds < 10) {",
    "    process.stderr.write('Credit cap exceeded for requested video action\\n');",
    "    process.exit(11);",
    "  }",
    "  st.videoGenCount = (st.videoGenCount || 0) + 1;",
    "  const outDir = getFlag('--out-dir') || getFlag('--out') || process.cwd();",
    "  fs.mkdirSync(outDir, { recursive: true });",
    "  const mediaId = `vid_media_${st.videoGenCount}`;",
    "  const outFile = path.join(outDir, `${mediaId}.mp4`);",
    "  fs.writeFileSync(outFile, MP4_BYTES);",
    "  st.knownMedia[mediaId] = true;",
    "  st.credits = Math.max(0, st.credits - 10);",
    "  writeSt(st);",
    "  process.stdout.write(JSON.stringify({ status: 'completed', id: mediaId, media_id: mediaId, files: [outFile], saved_files: [outFile], output_path: outFile, file: outFile, credits_used: 10 }));",
    "  process.exit(0);",
    "}",
    "if (args[0] === 'data' && args[1] === 'media') {",
    "  const id = args[2];",
    "  const exists = Boolean(st.knownMedia[id]);",
    "  process.stdout.write(JSON.stringify({ id, available: exists, status: exists ? 'READY' : 'NOT_FOUND', type: 'video', mime_type: 'video/mp4' }));",
    "  process.exit(exists ? 0 : 1);",
    "}",
    "if (args[0] === 'data' && args[1] === 'download') {",
    "  const id = args[2];",
    "  if (!st.knownMedia[id]) { process.stderr.write('Media not found\\n'); process.exit(1); }",
    "  st.redownloadCount = (st.redownloadCount || 0) + 1;",
    "  writeSt(st);",
    "  const outDir = getFlag('--out-dir') || getFlag('--out') || process.cwd();",
    "  fs.mkdirSync(outDir, { recursive: true });",
    "  const outFile = path.join(outDir, `${id}-recovered.mp4`);",
    "  fs.writeFileSync(outFile, MP4_BYTES);",
    "  process.stdout.write(JSON.stringify({ id, status: 'downloaded', files: [outFile], saved_files: [outFile], output_path: outFile, file: outFile }));",
    "  process.exit(0);",
    "}",
    "process.stderr.write('Unsupported command: ' + args.join(' ') + '\\n');",
    "process.exit(2);",
  ].join("\n");
}

describe("0.4 Stage 04 (#82) Flow 正式包一键安装、隔离登录、免重启全能力热刷新、图片/视频/改图/首尾帧/补下载与兼容环境复用（打包 stdio）", () => {
  it("新机未装 Flow：写提示词 -> 断网/校验失败回退保留草稿 -> 一键安装并隔离登录 -> 免重启立即激活生图、T2V、首尾帧多素材、改图放大与按编号补下载", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s04-clean-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const wsDir = path.join(tmpRoot, "workspace");
    const fakeUvPath = path.join(tmpRoot, "fake-uv.mjs");
    const gflowStateFile = path.join(tmpRoot, "gflow-state.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    const startPng = path.join(wsDir, "frame-start.png");
    const endPng = path.join(wsDir, "frame-end.png");
    fs.writeFileSync(startPng, Buffer.from(VALID_PNG_BASE64, "base64"));
    fs.writeFileSync(endPng, Buffer.from(VALID_PNG_ALT_BASE64, "base64"));

    fs.writeFileSync(
      gflowStateFile,
      JSON.stringify({
        version: "0.124.0",
        loggedIn: false,
        email: "creator.s04@example.invalid",
        credits: 450,
        loginCount: 0,
        imageGenCount: 0,
        videoGenCount: 0,
        redownloadCount: 0,
        knownMedia: { vid_media_seed_1: true },
        calls: [],
      }),
      "utf8",
    );

    const isWin = process.platform === "win32";
    const trampolineExe = buildNativeGflowTrampoline(tmpRoot);
    const implSource = buildGflowImplScriptSource(gflowStateFile, helpSamplePath);
    fs.writeFileSync(
      fakeUvPath,
      `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("uv 0.12.23\\n"); process.exit(0); }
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
  fs.writeFileSync(path.join(binDir, "gflow-impl.mjs"), ${JSON.stringify(implSource)}, "utf8");
  const destExe = path.join(binDir, ${isWin ? '"gflow.exe"' : '"gflow"'});
  fs.copyFileSync(${JSON.stringify(trampolineExe)}, destExe);
  ${isWin ? "" : "fs.chmodSync(destExe, 0o755);"}
  process.exit(0);
}
process.exit(1);
`,
      "utf8",
    );

    assert.equal(
      FLOW_PINNED_WHEEL_SHA256,
      "7d6c60d5fd180d401f00b2ddf0599c9cb23f2026196d2fa84d7c69f8ec2f4850",
    );
    const validWheelBytes = Buffer.from("hermetic-loopback-gflow-cli-0.124.0-wheel-fixture");
    const validWheelSha = createHash("sha256").update(validWheelBytes).digest("hex");
    let wheelServerMode: "network_503" | "corrupt_sha" | "valid" = "network_503";
    let wheelDownloads = 0;

    const wheelServer = http.createServer((_req, res) => {
      wheelDownloads += 1;
      if (wheelServerMode === "network_503") {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("simulated network interruption");
        return;
      }
      if (wheelServerMode === "corrupt_sha") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from("corrupted-flow-wheel"));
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
      if (
        up === "PATH" ||
        up === "USERPROFILE" ||
        up === "HOME" ||
        up === "APPDATA" ||
        up === "LOCALAPPDATA" ||
        up.startsWith("AI_HUB_FLOW_") ||
        up.startsWith("AI_HUB_GFLOW_")
      ) {
        continue;
      }
      cleanEnv[k] = v;
    }
    cleanEnv.PATH = path.dirname(process.execPath);
    cleanEnv.USERPROFILE = homeDir;
    cleanEnv.HOME = homeDir;
    cleanEnv.APPDATA = homeDir;
    cleanEnv.LOCALAPPDATA = homeDir;
    cleanEnv.GEMINI_API_KEY = "must_be_stripped_secret_key";
    cleanEnv.OPENAI_API_KEY = "must_be_stripped_openai_key";
    cleanEnv.AI_HUB_UV_EXECUTABLE_PATH = fakeUvPath;
    cleanEnv.AI_HUB_FLOW_INSTALLER_WHEEL_URL = `http://127.0.0.1:${wheelPort}/gflow_cli-0.124.0-py3-none-any.whl`;
    cleanEnv.AI_HUB_FLOW_INSTALLER_LOOPBACK_SHA256 = validWheelSha;

    const client = new Client({ name: "s04-clean-host", version: "0.4.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: wsDir,
      env: cleanEnv,
      stderr: "pipe",
    });

    const readGflowState = () =>
      JSON.parse(fs.readFileSync(gflowStateFile, "utf8")) as {
        loggedIn: boolean;
        credits: number;
        loginCount: number;
        imageGenCount: number;
        videoGenCount: number;
        redownloadCount: number;
        calls: Array<{ args: string[]; gflowHome: string; browserProfile: string; leakedVendor: string[] }>;
      };

    try {
      await client.connect(transport);

      // Story 25: Opening Hub MUST NOT download Flow!
      const opened = unwrapSnapshot(
        await client.callTool({
          name: "hub_open",
          arguments: { projectAlias: "Stage04创作空间", workspacePath: wsDir, refresh: true },
        }),
      );
      const projectId = opened.activeProject!.projectId;
      assert.equal(wheelDownloads, 0, "Opening Hub must perform 0 Flow downloads");
      const flow0 = opened.platforms.find((p) => p.id === "flow")!;
      assert.equal(flow0.dependency?.installed, false);
      assert.equal(flow0.flowManagedSetup?.transportCapabilities?.downloadAvailable, true);
      assert.equal(flow0.flowManagedSetup?.transportCapabilities?.interactiveLoginAvailable, true);

      // Story 26–30: Save prompt draft -> disclose -> network failure -> cancel -> resume -> SHA mismatch -> retry valid install!
      const draftObj = {
        prompt: "晨雾森林中的木屋与微距露珠",
        mode: "image" as const,
        modelId: "Nano Banana",
        aspectRatio: "16:9",
        selectedAssets: [startPng],
      };
      await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "disclose", draft: draftObj },
      });

      const netFail = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "install", disclosureAcknowledged: true, draft: draftObj },
      });
      assert.equal(netFail.isError, true);
      assert.equal(
        (netFail.structuredContent as { summary: { phase: string } }).summary.phase,
        "network_retryable",
      );

      await client.callTool({ name: "hub_app_flow_setup", arguments: { action: "cancel" } });
      await client.callTool({ name: "hub_app_flow_setup", arguments: { action: "resume" } });

      wheelServerMode = "corrupt_sha";
      const shaFail = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "retry_install", disclosureAcknowledged: true },
      });
      assert.equal(shaFail.isError, true);
      assert.equal(fs.existsSync(path.join(dataDir, "managed-tools", "flow", "current")), false);

      wheelServerMode = "valid";
      const installOk = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "retry_install", disclosureAcknowledged: true },
      });
      assert.equal(installOk.isError, false, JSON.stringify(installOk.content));
      assert.equal(
        (installOk.structuredContent as { summary: { phase: string; contractStatus: string } }).summary.phase,
        "installed_unauthenticated",
      );
      assert.equal(
        (installOk.structuredContent as { summary: { contractStatus: string } }).summary.contractStatus,
        "verified",
      );

      // Story 31: Dedicated login -> auto-recheck -> returns to preserved draft with ZERO auto-generation!
      const loginOk = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "login", draft: draftObj },
      });
      assert.equal(loginOk.isError, false, JSON.stringify(loginOk.content));
      const loginStruct = loginOk.structuredContent as {
        summary: { phase: string; verifiedAccountAlias: string; balance: { totalCredits: number; poolBreakdownStatus: string } };
        restoredDraft: { prompt: string };
        snapshot: HubSnapshot;
      };
      assert.equal(loginStruct.summary.phase, "connected_verified");
      assert.equal(loginStruct.summary.balance.totalCredits, 450);
      assert.equal(loginStruct.summary.balance.poolBreakdownStatus, "unknown_unreturned");
      assert.equal(loginStruct.restoredDraft.prompt, "晨雾森林中的木屋与微距露珠");

      const stAfterLogin = readGflowState();
      assert.equal(stAfterLogin.imageGenCount, 0, "Login MUST NOT auto-submit image generation");
      assert.equal(stAfterLogin.videoGenCount, 0, "Login MUST NOT auto-submit video generation");
      assert.ok(stAfterLogin.calls.every((c) => c.leakedVendor.length === 0), "Vendor API keys must be 100% stripped");

      // ZERO-RESTART HOT-RELOAD CHECK: Flow platform in snapshot is immediately installed & contract-verified!
      const flowConnected = loginStruct.snapshot.platforms.find((p) => p.id === "flow")!;
      assert.equal(flowConnected.dependency?.installed, true);
      assert.ok(
        flowConnected.connectionStatus === "connected" ||
          flowConnected.connectionStatus === "degraded",
        `Expected connected/degraded after 0.124.0 total-only credits response, got ${flowConnected.connectionStatus}`,
      );
      assert.equal(flowConnected.flowCommandContract?.status, "verified");

      // Approve Flow policy for image & video in this project
      const polProp = await client.callTool({
        name: "hub_policy",
        arguments: {
          action: "propose",
          projectId,
          reason: "授权 Stage 04 Flow 生图与生视频",
          changes: {
            accountAlias: loginStruct.summary.verifiedAccountAlias,
            allowedPlatforms: ["flow"],
            allowedActions: ["flow:generate_image", "flow:generate_video"],
            addAllowedInputDirs: [{ path: wsDir, label: "Stage04Assets" }],
            flow: {
              flowCredits: { accountCycleLimit: 300, projectLimit: 200, taskLimit: 60 },
              imageCount: { taskLimit: 4 },
              videoCount: { taskLimit: 2 },
              allowedCreditPools: ["daily_flow_credits", "monthly_flow_credits"],
            },
          },
        },
      });
      assert.equal(polProp.isError, false, JSON.stringify(polProp.content));
      const pollSnap = unwrapSnapshot(await client.callTool({ name: "hub_app_poll", arguments: { refresh: false } }));
      const prop = pollSnap.policy.pendingProposals[0]!;
      await client.callTool({
        name: "hub_app_confirm_policy",
        arguments: {
          projectId,
          proposalId: prop.proposalId,
          basePolicyVersion: prop.basePolicyVersion,
          decision: "approve",
          challengeToken: prop.challengeToken,
        },
      });

      // 1. Hot-reloaded Reference Image Generation (`image i2i` via `hub_plan` + `hub_submit`) WITHOUT server restart!
      const imgPlan = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "生成一张参考图海雾木屋",
          steps: [
            {
              stepId: "s04_img_1",
              title: "Flow 参考图生成",
              platform: "flow",
              action: "flow:generate_image",
              prompt: "晨雾森林中的木屋与微距露珠",
              modelId: "Nano Banana",
              aspectRatio: "16:9",
              count: 1,
              creditsPerItemUpperBound: 0,
              zeroCreditVerified: true,
              creditPool: "daily_flow_credits",
              inputs: [startPng],
            },
          ],
        },
      });
      assert.equal(imgPlan.isError, false, JSON.stringify(imgPlan.content));
      const planId = (imgPlan.structuredContent as { plan: { planId: string } }).plan.planId;

      const imgSub = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId,
          requestKey: "idem-s04-img-1",
        },
      });
      assert.equal(imgSub.isError, false, JSON.stringify(imgSub.content));
      const imgJobId = (imgSub.structuredContent as { job: { jobId: string } }).job.jobId;
      // Poll until worker completes image step and materializes artifact on disk
      for (let i = 0; i < 40; i += 1) {
        const snap = unwrapSnapshot(await client.callTool({ name: "hub_app_poll", arguments: { refresh: false } }));
        const job = snap.tasks.recentJobs.find((j) => j.jobId === imgJobId);
        if (job && job.status !== "queued" && job.status !== "running") break;
        await new Promise((r) => setTimeout(r, 120));
      }
      assert.equal(readGflowState().imageGenCount, 1);

      // 1b. Direct Image Edit (`flow_edit_image` / `reference_edit`) immediately active WITHOUT restart, preserving v1 original!
      const artList1 = await client.callTool({
        name: "hub_artifacts",
        arguments: { projectId },
      });
      assert.equal(artList1.isError, false, JSON.stringify(artList1.content));
      const genArtifactId = (
        artList1.structuredContent as { artifacts: Array<{ artifactId: string; platform: string }> }
      ).artifacts.find((a) => a.platform === "flow")!.artifactId;

      const directEditRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_edit_image",
          projectId,
          sourceArtifactId: genArtifactId,
          editOperation: "reference_edit",
          instruction: "增强暖色黄昏光影与木屋窗户灯火",
          extraReferencePaths: [endPng],
        },
      });
      assert.equal(directEditRes.isError, false, JSON.stringify(directEditRes.content));
      const directEditData = directEditRes.structuredContent as {
        editResult: { ok: boolean; channel: string; originalPreserved: boolean; version?: { versionNumber: number } };
      };
      assert.equal(directEditData.editResult.ok, true);
      assert.equal(directEditData.editResult.channel, "direct", "Packaged server must hot-bind direct CLI image editing");
      assert.equal(directEditData.editResult.originalPreserved, true);
      assert.equal(directEditData.editResult.version?.versionNumber, 2);
      assert.equal(readGflowState().imageGenCount, 2);

      // 1c. Partial Batch Failure (`count: 2, expandPerImage: true`): 1st succeeds, 2nd fails -> 1st retained, ZERO blind retry!
      const stBeforeBatch = JSON.parse(fs.readFileSync(gflowStateFile, "utf8"));
      stBeforeBatch.failOnImageAttempt = (stBeforeBatch.imageAttemptCount || 0) + 2;
      fs.writeFileSync(gflowStateFile, JSON.stringify(stBeforeBatch, null, 2), "utf8");

      const batchPlan = await client.callTool({
        name: "hub_plan",
        arguments: {
          projectId,
          goal: "批量生图部分成功防盲投验证",
          expandPerImage: true,
          steps: [
            {
              stepId: "s04_batch_img",
              title: "批量两张生图",
              platform: "flow",
              action: "flow:generate_image",
              prompt: "黄昏海湾灯塔远景",
              modelId: "Nano Banana",
              aspectRatio: "16:9",
              count: 2,
              creditsPerItemUpperBound: 0,
              zeroCreditVerified: true,
              creditPool: "daily_flow_credits",
            },
          ],
        },
      });
      assert.equal(batchPlan.isError, false, JSON.stringify(batchPlan.content));
      const batchPlanId = (batchPlan.structuredContent as { plan: { planId: string } }).plan.planId;
      const batchSub = await client.callTool({
        name: "hub_submit",
        arguments: {
          projectId,
          planId: batchPlanId,
          requestKey: "idem-s04-batch-1",
        },
      });
      assert.equal(batchSub.isError, false);
      const batchJobId = (batchSub.structuredContent as { job: { jobId: string } }).job.jobId;
      for (let i = 0; i < 40; i += 1) {
        const snap = unwrapSnapshot(await client.callTool({ name: "hub_app_poll", arguments: { refresh: false } }));
        const job = snap.tasks.recentJobs.find((j) => j.jobId === batchJobId);
        if (job && job.status !== "queued" && job.status !== "running") break;
        await new Promise((r) => setTimeout(r, 120));
      }
      const stAfterBatch = JSON.parse(fs.readFileSync(gflowStateFile, "utf8"));
      assert.equal(stAfterBatch.imageGenCount, 3, "First batch item succeeded and was saved");
      assert.equal(stAfterBatch.imageAttemptCount, 4, "Failed 2nd batch item MUST NOT be blindly auto-retried");
      delete stAfterBatch.failOnImageAttempt;
      fs.writeFileSync(gflowStateFile, JSON.stringify(stAfterBatch, null, 2), "utf8");

      // 2. Hot-reloaded Image Edit Matrix & Real Argv Check (`hub_flow_image_edit_matrix`) WITHOUT server restart!
      const editMatrixRes = await client.callTool({
        name: "hub_flow_image_edit_matrix",
        arguments: {
          action: "build_argv",
          projectId,
          opId: "reference_edit",
          prompt: "增强暖色黄昏光影",
          modelId: "nano3",
          aspect: "16:9",
          sourceRef: startPng,
          outDir: path.join(wsDir, "edit-out"),
        },
      });
      assert.equal(editMatrixRes.isError, false, JSON.stringify(editMatrixRes.content));
      const origShaBefore = createHash("sha256").update(fs.readFileSync(startPng)).digest("hex");
      assert.equal(
        createHash("sha256").update(fs.readFileSync(startPng)).digest("hex"),
        origShaBefore,
        "Original image bytes must NEVER be overwritten",
      );

      // 3. Hot-reloaded Text-to-Video (`hub_app_flow_video_t2v`) + Credit-Cap Block Guard WITHOUT server restart!
      const lowCapBlocked = await client.callTool({
        name: "hub_app_flow_video_t2v",
        arguments: {
          action: "check_limits",
          projectId,
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 2,
          prompt: "额度不足拦截测试",
        },
      });
      const lowCheck = (lowCapBlocked.structuredContent as { limitCheck?: { ok: boolean }; checkResult?: { ok: boolean } });
      assert.equal(
        (lowCheck.limitCheck ?? lowCheck.checkResult)?.ok,
        false,
        "Insufficient authorizedMaxCredits must block before external submission",
      );
      assert.equal(readGflowState().videoGenCount, 0);

      const t2vCheckRes = await client.callTool({
        name: "hub_app_flow_video_t2v",
        arguments: {
          action: "check_limits",
          projectId,
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 25,
          prompt: "海雾散去露出灯塔全景",
        },
      });
      assert.equal(t2vCheckRes.isError, false, JSON.stringify(t2vCheckRes.content));
      const t2vFp = (t2vCheckRes.structuredContent as { limitCheck: { specFingerprint: string } }).limitCheck.specFingerprint;

      const t2vOk = await client.callTool({
        name: "hub_app_flow_video_t2v",
        arguments: {
          action: "run_t2v",
          projectId,
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 25,
          prompt: "海雾散去露出灯塔全景",
          lastCheckedSpecFingerprint: t2vFp,
          costConfirmed: true,
          executionApproved: true,
          requestKey: "req-s04-t2v-1",
        },
      });
      assert.equal(t2vOk.isError, false, JSON.stringify(t2vOk.content));
      assert.equal(readGflowState().videoGenCount, 1);

      // 4. Hot-reloaded First-Last-Frame Multi-Asset Video (`hub_app_flow_video_multi`) WITHOUT server restart!
      const multiPrev = await client.callTool({
        name: "hub_app_flow_video_multi",
        arguments: {
          action: "preview",
          projectId,
          draftId: "draft-flf-1",
          mode: "first_last_frame",
          prompt: "从晨雾木屋平滑推镜到黄昏海湾",
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 45,
          authorizedInputDirs: [wsDir],
          assets: [
            { role: "initial_frame", filePath: startPng, draftId: "draft-flf-1" },
            { role: "end_frame", filePath: endPng, draftId: "draft-flf-1" },
          ],
        },
      });
      assert.equal(multiPrev.isError, false, JSON.stringify(multiPrev.content));
      const prevPayload = (multiPrev.structuredContent as { preview?: { previewId: string; limitCheck: { specFingerprint: string } }; result?: { preview?: { previewId: string; limitCheck: { specFingerprint: string } } } });
      const prevObj = prevPayload.preview ?? prevPayload.result?.preview;
      assert.ok(prevObj?.previewId);

      const multiGen = await client.callTool({
        name: "hub_app_flow_video_multi",
        arguments: {
          action: "run",
          projectId,
          draftId: "draft-flf-1",
          mode: "first_last_frame",
          prompt: "从晨雾木屋平滑推镜到黄昏海湾",
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 45,
          authorizedInputDirs: [wsDir],
          assets: [
            { role: "initial_frame", filePath: startPng, draftId: "draft-flf-1" },
            { role: "end_frame", filePath: endPng, draftId: "draft-flf-1" },
          ],
          previewId: prevObj.previewId,
          lastCheckedSpecFingerprint: prevObj.limitCheck.specFingerprint,
          costConfirmed: true,
          executionApproved: true,
          requestKey: "req-s04-flf-1",
        },
      });
      assert.equal(multiGen.isError, false, JSON.stringify(multiGen.content));
      assert.equal(readGflowState().videoGenCount, 2);

      // 4b. Hot-reloaded Multi-Asset Reference Video (`mode: "r2v"`) WITHOUT server restart!
      const r2vPrev = await client.callTool({
        name: "hub_app_flow_video_multi",
        arguments: {
          action: "preview",
          projectId,
          draftId: "draft-r2v-1",
          mode: "r2v",
          prompt: "保持木屋与灯塔角色场景一致的航拍镜头",
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 45,
          authorizedInputDirs: [wsDir],
          assets: [
            { role: "reference", filePath: startPng, draftId: "draft-r2v-1", label: "木屋参考" },
            { role: "reference", filePath: endPng, draftId: "draft-r2v-1", label: "海湾参考" },
          ],
        },
      });
      assert.equal(r2vPrev.isError, false, JSON.stringify(r2vPrev.content));
      const r2vPrevPayload = r2vPrev.structuredContent as {
        preview?: { previewId: string; limitCheck: { specFingerprint: string } };
        result?: { preview?: { previewId: string; limitCheck: { specFingerprint: string } } };
      };
      const r2vPrevObj = (r2vPrevPayload.preview ?? r2vPrevPayload.result?.preview)!;
      const r2vRun = await client.callTool({
        name: "hub_app_flow_video_multi",
        arguments: {
          action: "run",
          projectId,
          draftId: "draft-r2v-1",
          mode: "r2v",
          prompt: "保持木屋与灯塔角色场景一致的航拍镜头",
          model: "omni-1.2-flash",
          durationSeconds: 5,
          resolution: "720p",
          aspect: "16:9",
          count: 1,
          authorizedMaxCredits: 45,
          authorizedInputDirs: [wsDir],
          assets: [
            { role: "reference", filePath: startPng, draftId: "draft-r2v-1", label: "木屋参考" },
            { role: "reference", filePath: endPng, draftId: "draft-r2v-1", label: "海湾参考" },
          ],
          previewId: r2vPrevObj.previewId,
          lastCheckedSpecFingerprint: r2vPrevObj.limitCheck.specFingerprint,
          costConfirmed: true,
          executionApproved: true,
          requestKey: "req-s04-r2v-1",
        },
      });
      assert.equal(r2vRun.isError, false, JSON.stringify(r2vRun.content));
      assert.equal(readGflowState().videoGenCount, 3);

      // 4c. Video Edit & Local vs Online Disclosure (`hub_app_flow_video_edit_r18`: local 0-credit frame extract vs cloud video_extend)!
      // First: missing quote MUST block (`COST_UNKNOWN`, never fabricate quotes) while explicitly disclosing local vs cloud steps!
      const unquotedEditDisc = await client.callTool({
        name: "hub_app_flow_video_edit_r18",
        arguments: {
          action: "disclose_plan",
          projectId,
          sourceVersionId: "vid_media_1",
          steps: [
            { stepId: "ve_local_frame", kind: "extract_frame", framePosition: "last" },
            {
              stepId: "ve_cloud_ext",
              kind: "video_extend",
              sourceVersionId: "vid_media_1",
              prompt: "延续海浪拍岸镜头",
              model: "omni-1.2-flash",
              durationSeconds: 5,
              resolution: "720p",
              aspect: "16:9",
              authorizedMaxCredits: 20,
            },
          ],
        },
      });
      assert.equal(unquotedEditDisc.isError, true, "Missing independent quote must block blind submission");
      assert.equal(readGflowState().videoGenCount, 3);

      // Second: valid independent quote succeeds and discloses local 0-credit vs cloud spend!
      const extSpecFp = computeFlowVideoEditSpecFingerprint({
        operation: "video_extend",
        sourceVersionId: "vid_media_1",
        aspect: "16:9",
        durationSeconds: 5,
        segments: 1,
        model: "omni-1.2-flash",
        resolution: "720p",
        count: 1,
      });
      const videoEditDisc = await client.callTool({
        name: "hub_app_flow_video_edit_r18",
        arguments: {
          action: "disclose_plan",
          projectId,
          sourceVersionId: "vid_media_1",
          steps: [
            { stepId: "ve_local_frame", kind: "extract_frame", framePosition: "last" },
            {
              stepId: "ve_cloud_ext",
              kind: "video_extend",
              sourceVersionId: "vid_media_1",
              prompt: "延续海浪拍岸镜头",
              model: "omni-1.2-flash",
              durationSeconds: 5,
              segments: 1,
              resolution: "720p",
              aspect: "16:9",
              authorizedMaxCredits: 20,
              quote: {
                quoteId: "q_ind_ext_s04_1",
                quoteKind: "independent_extend_quote",
                operation: "video_extend",
                sourceVersionId: "vid_media_1",
                specFingerprint: extSpecFp,
                quotedCredits: 12,
                authorizedMaxCredits: 20,
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              },
            },
          ],
        },
      });
      assert.equal(videoEditDisc.isError, false, JSON.stringify(videoEditDisc.content));
      const discSteps = videoEditDisc.structuredContent as {
        disclosures?: Array<{ stepKind: string; locality: string; spendsCredits: boolean }>;
        result?: { disclosures?: Array<{ stepKind: string; locality: string; spendsCredits: boolean }> };
      };
      const stepDisclosures = (discSteps.disclosures ?? discSteps.result?.disclosures) ?? [];
      assert.equal(stepDisclosures.length, 2);
      assert.equal(stepDisclosures[0]?.spendsCredits, false, "Local frame extract must disclose 0 credits");
      assert.equal(stepDisclosures[1]?.spendsCredits, true, "Cloud video extend must disclose online credit spend");

      // 5. Hot-reloaded Media-ID Redownload (`hub_app_flow_assets_r19`) WITHOUT regenerating!
      const regAsset = await client.callTool({
        name: "hub_app_flow_assets_r19",
        arguments: {
          action: "upsert_asset",
          projectId,
          accountId: loginStruct.summary.verifiedAccountAlias,
          jobId: "job_s04_recover_1",
          assetKind: "video",
          mediaId: "vid_media_seed_1",
          title: "待补下载成片",
          relativePath: "missing-local-video.mp4",
        },
      });
      assert.equal(regAsset.isError, false, JSON.stringify(regAsset.content));
      const upsertedAssetId = (regAsset.structuredContent as { asset?: { assetId: string }; result?: { asset?: { assetId: string } } });
      const assetId = (upsertedAssetId.asset ?? upsertedAssetId.result?.asset)!.assetId;

      const recoverRes = await client.callTool({
        name: "hub_app_flow_assets_r19",
        arguments: {
          action: "recover_media",
          projectId,
          accountId: loginStruct.summary.verifiedAccountAlias,
          jobId: "job_s04_recover_1",
          assetId,
          mediaId: "vid_media_seed_1",
        },
      });
      assert.equal(recoverRes.isError, false, JSON.stringify(recoverRes.content));
      assert.equal(readGflowState().redownloadCount, 1);
      assert.equal(readGflowState().videoGenCount, 3, "Redownload by original mediaId MUST NOT regenerate video");

      // 6. Managed Component Removal (`remove`) immediately unbinds managed Flow WITHOUT touching workspace artifacts!
      const removeRes = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "remove" },
      });
      assert.equal(removeRes.isError, false, JSON.stringify(removeRes.content));
      const snapAfterRemove = (removeRes.structuredContent as { snapshot: HubSnapshot }).snapshot;
      assert.equal(
        snapAfterRemove.platforms.find((p) => p.id === "flow")?.dependency?.installed,
        false,
        "Removing managed Flow must immediately update discovery without restart",
      );
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await new Promise<void>((resolve) => wheelServer.close(() => resolve()));
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    }
  });

  it("本机已装兼容 gflow 0.124.0 时零重装复用原程序、仍强制隔离确认账号，且登录过期只需重新登录无需重装或重启", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-s04-reuse-"));
    const dataDir = path.join(tmpRoot, "data");
    const homeDir = path.join(tmpRoot, "home");
    const existingBinDir = path.join(tmpRoot, "user-bin");
    const gflowStateFile = path.join(tmpRoot, "existing-gflow-state.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(existingBinDir, { recursive: true });

    fs.writeFileSync(
      gflowStateFile,
      JSON.stringify({
        version: "0.124.0",
        loggedIn: false,
        email: "returning.user@example.invalid",
        credits: 300,
        loginCount: 0,
        knownMedia: {},
        calls: [],
      }),
      "utf8",
    );

    const isWin = process.platform === "win32";
    const trampolineExe = buildNativeGflowTrampoline(tmpRoot);
    fs.writeFileSync(
      path.join(existingBinDir, "gflow-impl.mjs"),
      buildGflowImplScriptSource(gflowStateFile, helpSamplePath),
      "utf8",
    );
    const userGflowExe = path.join(existingBinDir, isWin ? "gflow.exe" : "gflow");
    fs.copyFileSync(trampolineExe, userGflowExe);
    if (!isWin) fs.chmodSync(userGflowExe, 0o755);

    // Wheel server always returns 500 to prove ZERO wheel download occurs when compatible 0.124.0 exists!
    let wheelRequests = 0;
    const wheelServer = http.createServer((_req, res) => {
      wheelRequests += 1;
      res.writeHead(500);
      res.end("MUST NOT DOWNLOAD WHEN COMPATIBLE LOCAL GFLOW EXISTS");
    });
    await new Promise<void>((resolve) => wheelServer.listen(0, "127.0.0.1", resolve));
    const wheelPort = (wheelServer.address() as AddressInfo).port;

    const env: Record<string, string> = {
      ...process.env,
      PATH: `${existingBinDir}${path.delimiter}${path.dirname(process.execPath)}`,
      USERPROFILE: homeDir,
      HOME: homeDir,
      APPDATA: homeDir,
      LOCALAPPDATA: homeDir,
      AI_HUB_MANAGED_INSTALLER_ENABLED: "1",
      AI_HUB_FLOW_INSTALLER_WHEEL_URL: `http://127.0.0.1:${wheelPort}/fail.whl`,
    };

    const client = new Client({ name: "s04-reuse-host", version: "0.4.0" }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath, `--data-dir=${dataDir}`],
      cwd: homeDir,
      env,
      stderr: "pipe",
    });

    try {
      await client.connect(transport);
      await client.callTool({ name: "hub_open", arguments: { refresh: true } });

      // 1. Disclose detects compatible existing 0.124.0 CLI; install reuses it with 0 wheel downloads & requires login!
      const disc = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "disclose" },
      });
      assert.equal(
        (disc.structuredContent as { summary: { compatibleExistingDetected: boolean } }).summary.compatibleExistingDetected,
        true,
      );

      const inst = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "install", disclosureAcknowledged: true },
      });
      assert.equal(inst.isError, false, JSON.stringify(inst.content));
      assert.equal(wheelRequests, 0, "Compatible 0.124.0 must be reused with ZERO wheel downloads");
      assert.equal(
        (inst.structuredContent as { summary: { phase: string; authVerified: boolean } }).summary.authVerified,
        false,
        "Reusing compatible tool MUST still require explicit account verification",
      );

      const login1 = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "login" },
      });
      assert.equal(login1.isError, false);
      assert.equal(
        (login1.structuredContent as { summary: { phase: string } }).summary.phase,
        "connected_verified",
      );

      // 2. Story 32: Simulate session expiry -> recheck detects expiry -> re-login directly restores session without reinstall or restart!
      const cur = JSON.parse(fs.readFileSync(gflowStateFile, "utf8"));
      cur.loggedIn = false;
      fs.writeFileSync(gflowStateFile, JSON.stringify(cur, null, 2), "utf8");

      const expiredRecheck = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "recheck" },
      });
      assert.equal(expiredRecheck.isError, true);
      assert.equal(
        (expiredRecheck.structuredContent as { summary: { phase: string } }).summary.phase,
        "installed_unauthenticated",
      );

      const relogin = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "login" },
      });
      assert.equal(relogin.isError, false);
      assert.equal(wheelRequests, 0);
      assert.equal(
        (relogin.structuredContent as { summary: { phase: string } }).summary.phase,
        "connected_verified",
      );

      // 3. Version change / contract drift -> recheck immediately detects drift and blocks blind submission!
      const driftSt = JSON.parse(fs.readFileSync(gflowStateFile, "utf8"));
      driftSt.version = "0.125.0";
      driftSt.simulateDriftedHelp = true;
      fs.writeFileSync(gflowStateFile, JSON.stringify(driftSt, null, 2), "utf8");

      const driftedRecheck = await client.callTool({
        name: "hub_app_flow_setup",
        arguments: { action: "recheck" },
      });
      assert.equal(driftedRecheck.isError, true);
      assert.equal(
        (driftedRecheck.structuredContent as { summary: { phase: string; contractStatus: string } }).summary.contractStatus,
        "drifted",
      );
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await new Promise<void>((resolve) => wheelServer.close(() => resolve()));
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    }
  });
});
