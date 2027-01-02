import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { approveProjectPolicy, connectPackagedServer, unwrapSnapshot } from "./scoped-fixture.js";
import { browserCheckMessage, browserObservations } from "../../src/adapters/aistudio/builtin-browser.js";
import type { ScopedTaskActionResult } from "../../src/server/snapshot.js";

test("05 · 正式包双入口只读检查，重启、拒绝伪造与停止，禁止以观察解锁会员", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "hub05-"));
  const options = { cwd, dataDir: path.join(cwd, "data"), uiCapable: true };
  let { client } = await connectPackagedServer(options);
  try {
    const workspacePath = path.join(cwd, "work");
    fs.mkdirSync(workspacePath);
    const opened = await client.callTool({ name: "hub_open", arguments: { workspacePath, projectAlias: "studio" } });
    const projectId = unwrapSnapshot(opened).activeProject!.projectId;
    await client.callTool({ name: "hub_app_select_project", arguments: { projectId } });
    await approveProjectPolicy(client, { projectId, accountAlias: "studio-test", flowProjectCreditsLimit: 5, flowTaskCreditsLimit: 5 });
    async function call(panel: boolean, args: Record<string, unknown>, ok = true) {
      const out = await client.callTool({ name: panel ? "hub_app_scoped_task" : "hub_scoped_task",
        arguments: { projectId, ...args } });
      const result = (out.structuredContent as {result: ScopedTaskActionResult}).result;
      assert.equal(result?.ok, ok, result?.message ?? JSON.stringify(out.content));
      assert.equal(result.externalSubmitCalls, 0);
      return result;
    }
    const draft = await call(true, { action: "save_draft", platform: "aistudio", toolId: "chat", promptText: "私密内容" });
    const taskId = draft.task!.taskId;
    for (const action of ["get", "dispatch", "preview", "stop", "mark_interrupted"]) {
      const denied = await call(false, { action, taskId, platform: "flow", requestKey: "no" }, false);
      assert.ok(!JSON.stringify(denied).includes("私密内容"));
    }
    await call(false, { action: "browser_check", requestKey: "missing-grant" }, false);
    for (const [observation, reason] of Object.entries(browserObservations)) {
      const current = observation === "drive";
      const request = { action: "browser_check", requestKey: "read-" + observation, params: { target: current ? "current" : "new" } };
      const start = (await call(true, request)).dispatchOutcome!;
      assert.equal(start.externalSubmitAllowed, false);
      const id = start.task!.taskId;
      const receiptNonce = start.receiptNonce!;
      const msg = browserCheckMessage(id, receiptNonce, current);
      assert.equal(msg._meta?.["com.google.antigravity/message"].target, current ? undefined : "new");
      assert.ok(!JSON.stringify(msg).includes("私密内容"));
      assert.equal((await call(true, request)).dispatchOutcome!.receiptNonce, null);
      const report = { action: "browser_report", taskId: id, receiptNonce, observation };
      await call(false, { ...report, receiptNonce: "wrong" }, false);
      await call(false, { ...report, action: "commit_receipt", resultText: "fake" }, false);
      if (current) {
        await client.close();
        ({ client } = await connectPackagedServer(options));
      }
      const result = await call(false, { ...report, resultText: "fake", hostModelCallsDelta: 42 });
      assert.ok(result.task!.resultText!.includes(reason));
      assert.equal(result.task!.hostModelCallsUsed, 0);
      await call(false, report, false);
      assert.equal((await call(true, {action: "get", taskId: id})).task!.resultText, result.task!.resultText);
      for (const panel of [true, false]) {
        await call(panel, { action: "dispatch", platform: "aistudio", requestKey: "no-" + observation }, false);
      }
    }
    const last = (await call(true, { action: "browser_check", requestKey: "stop" })).dispatchOutcome!;
    // Stage 06: lifecycle inventory covers the pending check, never the private draft.
    async function activeCount() {
      const out = await client.callTool({ name: "hub_diagnostics", arguments: { action: "lifecycle_preflight", projectId } });
      assert.equal(out.isError, false);
      assert.ok(!JSON.stringify(out.structuredContent).includes("私密内容"));
      return (out.structuredContent as { result: { lifecycle: { upgradeReadiness: { activeJobCount: number } } } })
        .result.lifecycle.upgradeReadiness.activeJobCount;
    }
    assert.equal(await activeCount(), 1);
    const paused = await client.callTool({ name: "hub_control", arguments: {
      action: "pause_project", projectId, expectedVersion: 1, reason: "升级前暂停新派发",
    } });
    assert.equal(paused.isError, false);
    await call(true, { action: "stop", taskId: last.task!.taskId });
    assert.equal(await activeCount(), 0);
    const blocked = await call(true, { action: "browser_check", requestKey: "paused" }, false);
    assert.match(blocked.message, /暂停派发/);
    assert.equal(await activeCount(), 0);
    await call(false, { action: "browser_report", taskId: last.task!.taskId, receiptNonce: last.receiptNonce, observation: "member" }, false);
  } finally {
    await client.close();
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
});
