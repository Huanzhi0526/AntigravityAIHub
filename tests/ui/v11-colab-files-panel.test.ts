import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { chromium } from "playwright-core";
import {
  AdapterRegistry,
  AiStudioStore,
  ColabCombinedStepDriver,
  ColabFileBrowserService,
  ColabLongJobDriver,
  ColabReadOnlyAdapter,
  ColabRuntimeLedger,
  ColabShortJobDriver,
  ColabStandaloneRuntimeDriver,
  ProcessColabExecRunner,
  createAiStudioAdapter,
  createFlowAdapter,
} from "../../src/adapters/index.js";
import { parseColabWhoamiOutput } from "../../src/adapters/colab/parser.js";
import { PolicyEngine } from "../../src/policy/index.js";
import { createHubMcpServer } from "../../src/server/mcp-server.js";
import { HubService } from "../../src/server/snapshot.js";
import { HubDatabase } from "../../src/storage/index.js";
import { setDefaultSaveDir } from "../../src/workspace/index.js";
import { CompositeStepDriver, SimulatedStepDriver } from "../../src/worker/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const builtPanelHtmlPath = path.join(repoRoot, "build", "plugin", "bin", "panel.html");
const fakeCliPath = path.join(repoRoot, "tests", "fixtures", "fake-colab-cli.mjs");

function findLocalChromiumExecutable(): string {
  const candidates = [
    process.env.AI_HUB_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("未在本机找到 Chrome/Edge 可执行文件");
}

function buildHostHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>V11 Colab Files Harness</title>
  <style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden}#mcp-app-frame{width:100%;height:100%;border:0;display:block}</style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/panel.html"></iframe>
  <script>
    window.__hostBridge = { pendingInitialResult: null };
    window.addEventListener("message", async (event) => {
      const frame = document.getElementById("mcp-app-frame");
      if (!frame || event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;
      if (msg.method === "ui/initialize") {
        frame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2026-01-26",
            hostInfo: { name: "AntigravityHostSim", version: "2.43.1" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { theme: "light", platform: "web", displayMode: "inline", locale: "zh-CN" }
          }
        }, "*");
        return;
      }
      if (msg.method === "ui/notifications/initialized") {
        if (window.__hostBridge.pendingInitialResult) {
          const initial = window.__hostBridge.pendingInitialResult;
          window.__hostBridge.pendingInitialResult = null;
          frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: initial }, "*");
        }
        return;
      }
      if (msg.method === "tools/call") {
        try {
          const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments || {});
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
        } catch (err) {
          frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err && err.message || err) } }, "*");
        }
        return;
      }
    });
  </script>
</body>
</html>`;
}

describe("V11 (#31) Colab runtime file browser panel UI (headless Chromium)", () => {
  it("lists remote files, blocks sensitive/symlink downloads, downloads verified file to toolbox, uploads authorized file, and shows Drive unauth notice", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v11-ui-"));
    const toolboxDir = path.join(tmpDir, "toolbox-out");
    const allowedDir = path.join(tmpDir, "authorized-in");
    const stateFile = path.join(tmpDir, "fake-colab-state.json");
    fs.mkdirSync(toolboxDir, { recursive: true });
    fs.mkdirSync(allowedDir, { recursive: true });

    const remoteReport = Buffer.from(JSON.stringify({ summary: "ok", value: 7 }), "utf-8");
    const remoteShaShort = crypto
      .createHash("sha256")
      .update(remoteReport)
      .digest("hex")
      .slice(0, 12);

    const uploadSrc = path.join(allowedDir, "params.json");
    fs.writeFileSync(uploadSrc, JSON.stringify({ lr: 0.001 }), "utf-8");

    const sessionName = "aihub-std-v11ui-a1";
    fs.writeFileSync(
      stateFile,
      JSON.stringify(
        {
          version: "0.8.1",
          email: "v11.ui@example.test",
          authProvider: "oauth2",
          balanceCu: 60,
          burnRatePerActive: 2.0,
          sessions: [
            {
              sessionName,
              endpoint: "m-s-hub-0202",
              hardware: "T4",
              machineShape: "Standard",
              variant: "GPU",
              hasLocalRecord: true,
              isUnrelated: false,
              statusText: "IDLE",
            },
          ],
          remoteFiles: {
            [sessionName]: {
              "/content/result.json": remoteReport.toString("base64"),
              "/content/.env": Buffer.from("SECRET=1", "utf-8").toString("base64"),
            },
          },
          uploadedFiles: [],
          invocations: [],
          behaviors: {},
        },
        null,
        2,
      ),
      "utf-8",
    );

    const runner = new ProcessColabExecRunner({
      locateOptions: { explicitExecutablePath: fakeCliPath },
      env: { ...process.env, FAKE_COLAB_STATE_FILE: stateFile },
    });
    const whoRes = await runner.exec(fakeCliPath, ["whoami"], { timeoutMs: 5000 });
    const parsedWho = parseColabWhoamiOutput(whoRes.stdout);
    assert.equal(parsedWho.ok, true);
    const tagMatch = /#([0-9a-f]{4,6})\b/i.exec(parsedWho.data.maskedAccountAlias);
    const policyAlias = tagMatch ? `Colab主号 #${tagMatch[1]}` : "Colab主号";

    const db = new HubDatabase(tmpDir);
    const project = db.ensureGlobalToolboxProject();
    setDefaultSaveDir(db, toolboxDir);
    const policyEngine = new PolicyEngine({ db });
    const proposal = policyEngine.handlePolicyRequest(
      {
        action: "propose",
        projectId: project.projectId,
        reason: "V11 UI 测试授权",
        changes: {
          accountAlias: policyAlias,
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
          addAllowedInputDirs: [{ path: allowedDir, label: "授权输入" }],
        },
      },
      "agent",
    );
    assert.ok(proposal.proposal);
    policyEngine.confirmPolicyProposal({
      projectId: project.projectId,
      proposalId: proposal.proposal.proposalId,
      challengeToken: proposal.proposal.challengeToken,
      basePolicyVersion: proposal.policyVersion,
      decision: "approve",
    });

    const runtimeLedger = new ColabRuntimeLedger(db);
    const standaloneDriver = new ColabStandaloneRuntimeDriver({
      db,
      policyEngine,
      runtimeLedger,
      runner,
      targetPlatform: "win32",
    });
    const nowIso = new Date().toISOString();
    standaloneDriver.standaloneLedger.recordPreProvision({
      runtimeId: "rt_v11_ui",
      sessionName,
      projectId: project.projectId,
      jobId: "job_v11_ui",
      stepId: "s1",
      attemptId: "att_v11_ui",
      accountAlias: policyAlias,
      hardware: "t4",
      highMem: false,
      maxDurationMinutes: 20,
      reclaimMarginMinutes: 2,
      cuRateUpperBound: 1.96,
      reservedCuMinor: 66,
      startedAt: nowIso,
      scheduledStopAt: new Date(Date.now() + 20 * 60_000).toISOString(),
    });
    standaloneDriver.standaloneLedger.updateStatus({
      runtimeId: "rt_v11_ui",
      status: "active",
      endpoint: "m-s-hub-0202",
      nowIso,
    });

    const fileBrowser = new ColabFileBrowserService({
      db,
      policyEngine,
      standaloneLedger: standaloneDriver.standaloneLedger,
      runner,
    });

    const shortDriver = new ColabShortJobDriver({
      db,
      policyEngine,
      runtimeLedger,
      runner,
      targetPlatform: "win32",
    });
    const longDriver = new ColabLongJobDriver({
      db,
      policyEngine,
      runtimeLedger,
      runner,
      targetPlatform: "win32",
    });
    const aiStudioStore = new AiStudioStore(tmpDir);
    const aiStudioAdapter = createAiStudioAdapter(aiStudioStore);
    const adapters = new AdapterRegistry([
      new ColabReadOnlyAdapter({ runner, ownedRuntimeLookup: runtimeLedger.asOwnedRuntimeLookup() }),
      createFlowAdapter(),
      aiStudioAdapter,
    ]);
    const service = new HubService({
      db,
      adapters,
      aiStudio: aiStudioAdapter,
      policyEngine,
      colabRuntimeLedger: runtimeLedger,
      colabStandaloneDriver: standaloneDriver,
      colabFileBrowser: fileBrowser,
      colabTargetPlatform: "win32",
      stepDriver: new CompositeStepDriver({
        fallback: new SimulatedStepDriver(),
        drivers: {
          colab: new ColabCombinedStepDriver({
            shortDriver,
            longDriver,
            runtimeLedger,
            standaloneDriver,
          }),
        },
        shouldRoute: ({ platform }) => platform === "colab",
      }),
    });

    const server = createHubMcpServer({
      service,
      panelLoader: { panelHtmlPath: builtPanelHtmlPath },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "V11UiClient", version: "1.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);

    const panelHtml = fs.readFileSync(builtPanelHtmlPath, "utf-8");
    const httpServer = http.createServer((req, res) => {
      if (req.url === "/panel.html") {
        res.writeHead(200, { "Content-Type": RESOURCE_MIME_TYPE });
        res.end(panelHtml);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildHostHtml());
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const browser = await chromium.launch({
      executablePath: findLocalChromiumExecutable(),
      headless: true,
    });

    try {
      const page = await browser.newPage({ viewport: { width: 420, height: 860 } });
      await page.exposeFunction(
        "__mcpCallTool",
        async (name: string, args: Record<string, unknown>) =>
          client.callTool({ name, arguments: args }),
      );

      const initialResult = await client.callTool({
        name: "hub_open",
        arguments: { tab: "colab" },
      });
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.evaluate((initial) => {
        (window as unknown as { __hostBridge: { pendingInitialResult: unknown } }).__hostBridge.pendingInitialResult = initial;
      }, initialResult);

      const frame = page.frameLocator("#mcp-app-frame");
      await frame.getByTestId("colab-files-section").waitFor({ state: "visible", timeout: 10_000 });
      const driveNotice = await frame.getByTestId("colab-drive-auth-notice").textContent();
      assert.match(driveNotice ?? "", /Google Drive 归档：未授权/);

      // Browse remote directory
      await frame.getByTestId("btn-colab-list-files").click();
      await frame.getByTestId("colab-remote-files-list").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await frame.getByTestId("btn-colab-dl-toolbox-.env").isDisabled(), true);
      assert.equal(await frame.getByTestId("btn-colab-dl-toolbox-result.json").isDisabled(), false);

      // Download result.json to toolbox
      await frame.getByTestId("btn-colab-dl-toolbox-result.json").click();
      await frame.getByTestId("colab-file-transfers").waitFor({ state: "visible", timeout: 10_000 });
      const receiptText = await frame.getByTestId("colab-file-transfers").textContent();
      assert.ok(receiptText?.includes(remoteShaShort), `Expected SHA ${remoteShaShort} in receipt`);
      assert.ok(receiptText?.includes("Drive 归档：未授权"));
      assert.ok(receiptText?.includes("计算重跑：0 次"));

      // Upload authorized file from UI
      await frame.getByTestId("input-colab-files-upload-local").fill(uploadSrc);
      await frame.getByTestId("input-colab-files-upload-remote").fill("/content/params.json");
      await frame.getByTestId("btn-colab-upload-file").click();
      await page.waitForFunction(
        () => {
          const iframe = document.getElementById("mcp-app-frame") as HTMLIFrameElement | null;
          return iframe?.contentDocument?.body.textContent?.includes("params.json") ?? false;
        },
        undefined,
        { timeout: 10_000 },
      );

      // Confirm Agent sees the exact same verified transfers
      const agentList = await client.callTool({
        name: "hub_artifacts",
        arguments: { action: "colab_list_transfers", projectId: project.projectId, runtimeId: "rt_v11_ui" },
      });
      const transfers = (agentList.structuredContent as { colabTransfers: Array<{ fileName: string; status: string }> }).colabTransfers;
      assert.ok(transfers.some((t) => t.fileName === "result.json" && t.status === "verified"));
      assert.ok(transfers.some((t) => t.fileName === "params.json" && t.status === "verified"));
    } finally {
      await browser.close().catch(() => undefined);
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      service.close();
      aiStudioStore.close();
      db.close();
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // Ignore transient Windows handle release delay in temp cleanup
      }
    }
  });
});
