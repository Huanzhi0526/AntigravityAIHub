import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createAgentShare,
  ensureAgentShareSchema,
  getAgentShareSummary,
  listAgentShares,
  receiveAgentShare,
  reclaimOrRevokeAgentShare,
} from "../../src/handoff/index.js";
import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  HubError,
  type JobArtifactView,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function seedArtifacts(
  dataDir: string,
  projectId: string,
  jobId: string,
  count: number,
): { artifacts: JobArtifactView[]; paths: string[] } {
  const artifacts: JobArtifactView[] = [];
  const paths: string[] = [];
  for (let i = 1; i <= count; i++) {
    const rel = `outputs/${jobId}/ref_${i}.png`;
    const full = path.join(dataDir, "artifacts", projectId, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const bytes = Buffer.from(`fake-png-content-number-${i}`, "utf8");
    fs.writeFileSync(full, bytes);
    paths.push(full);
    artifacts.push({
      artifactId: `art_v08_${i}`,
      jobId,
      stepId: `step_${i}`,
      projectId,
      platform: "flow",
      kind: "image",
      title: `参考图 ${i}`,
      relativePath: rel,
      mimeType: "image/png",
      sizeBytes: bytes.byteLength,
      sha256: sha256(bytes),
      verificationStatus: "simulated_verified",
      verificationNote: "单元测试桩",
      remoteRef: null,
      isSimulated: true,
      createdAt: "2026-12-29T08:00:00.000Z",
    });
  }
  return { artifacts, paths };
}

describe("V08 (#28) Selective object handoff engine (unit)", () => {
  it("shares strictly 2 of 4 selected artifacts and never leaks unselected items or realPath", () => {
    const dataDir = createTempDir("ai-hub-v08-unit-");
    const db = new HubDatabase(dataDir);
    try {
      const proj = db.ensureGlobalToolboxProject();
      const { artifacts } = seedArtifacts(dataDir, proj.projectId, "job_four_imgs", 4);

      const bundle = createAgentShare({
        db,
        projectId: proj.projectId,
        callerRole: "panel",
        sourceJobId: "job_four_imgs",
        artifactIds: ["art_v08_2", "art_v08_4"],
        availableArtifacts: artifacts,
        purpose: "仅分析第 2 张和第 4 张参考图",
      });

      assert.equal(bundle.grantsNewSpendAuth, false);
      assert.match(bundle.shareRef, /^share_[a-f0-9]{8}$/);
      assert.equal(bundle.items.length, 2);
      assert.deepEqual(
        bundle.items.map((i) => i.artifactId),
        ["art_v08_2", "art_v08_4"],
      );
      const serialized = JSON.stringify(bundle);
      assert.ok(!serialized.includes("art_v08_1"), "Unselected artifact 1 must not appear");
      assert.ok(!serialized.includes("art_v08_3"), "Unselected artifact 3 must not appear");
      assert.ok(!serialized.includes(dataDir), "Real disk path must never leak in bundle");
      assert.ok(bundle.authBoundaryNotice.includes("不隐含任何新的消费"));

      // Agent list shows only active/received and exact 2 items
      const agentList = listAgentShares({
        db,
        projectId: proj.projectId,
        callerRole: "agent",
      });
      assert.equal(agentList.length, 1);
      assert.equal(agentList[0]!.items.length, 2);

      // Receive first time
      const rec1 = receiveAgentShare({
        db,
        shareRef: bundle.shareRef,
        projectId: proj.projectId,
        expectedSourceJobId: "job_four_imgs",
      });
      assert.equal(rec1.idempotentReplay, false);
      assert.equal(rec1.verifiedFilesCount, 2);
      assert.equal(rec1.verifiedMessagesCount, 0);
      assert.equal(rec1.bundle.grantsNewSpendAuth, false);
      assert.equal(rec1.bundle.status, "received");
      assert.equal(rec1.bundle.receiveCount, 1);

      // Receive second time is strictly idempotent
      const rec2 = receiveAgentShare({
        db,
        shareRef: bundle.shareRef,
        projectId: proj.projectId,
        expectedSourceJobId: "job_four_imgs",
      });
      assert.equal(rec2.idempotentReplay, true);
      assert.deepEqual(rec2.bundle.items, rec1.bundle.items);
      assert.equal(rec2.bundle.receiveCount, 2);

      // SQLite CHECK constraint forbids grants_new_spend_auth = 1
      assert.throws(() => {
        db.getConnection()
          .prepare("UPDATE agent_share_bundles SET grants_new_spend_auth = 1 WHERE share_id = ?")
          .run(bundle.shareId);
      });
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("shares strictly a single message with SHA-256 and blocks sensitive credentials", () => {
    const dataDir = createTempDir("ai-hub-v08-msg-");
    const db = new HubDatabase(dataDir);
    try {
      const msgContent = "候选构图建议：主光源偏左 35 度，保留冷暖对比。";
      const bundle = createAgentShare({
        db,
        projectId: GLOBAL_TOOLBOX_PROJECT_ID,
        callerRole: "panel",
        messages: [
          {
            messageId: "msg_sel_002",
            title: "AI 回复 #2",
            contentText: msgContent,
            originLabel: "AI Studio 单条回复",
          },
        ],
        purpose: "仅将第 2 条回复交给 Agent 提炼参数",
      });

      assert.equal(bundle.grantsNewSpendAuth, false);
      assert.equal(bundle.items.length, 1);
      assert.equal(bundle.items[0]!.itemKind, "message");
      assert.equal(bundle.items[0]!.messageId, "msg_sel_002");
      assert.equal(bundle.items[0]!.contentExcerpt, msgContent);
      assert.equal(bundle.items[0]!.sha256, sha256(msgContent));

      const rec = receiveAgentShare({
        db,
        shareRef: bundle.shareRef,
      });
      assert.equal(rec.verifiedMessagesCount, 1);
      assert.equal(rec.verifiedFilesCount, 0);

      // Reject credential leakage in message content
      assert.throws(
        () =>
          createAgentShare({
            db,
            projectId: GLOBAL_TOOLBOX_PROJECT_ID,
            callerRole: "panel",
            messages: [
              {
                messageId: "msg_secret",
                contentText: "这里不小心贴了 AIzaSyFakeKey1234567890123456789012345",
              },
            ],
          }),
        (err: unknown) =>
          err instanceof HubError && err.code === HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      );
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("enforces callerRole, attribution, workspace mismatch, expiration, tamper/missing, and reclaim guards", () => {
    const dataDir = createTempDir("ai-hub-v08-guards-");
    const db = new HubDatabase(dataDir);
    let nowMs = Date.parse("2026-12-29T10:00:00.000Z");
    const clock = () => new Date(nowMs);

    try {
      ensureAgentShareSchema(db);
      const proj = db.ensureGlobalToolboxProject();
      const { artifacts, paths } = seedArtifacts(dataDir, proj.projectId, "job_guards", 2);

      // Agent cannot create share
      assert.throws(
        () =>
          createAgentShare({
            db,
            projectId: proj.projectId,
            callerRole: "agent",
            sourceJobId: "job_guards",
            artifactIds: ["art_v08_1"],
            availableArtifacts: artifacts,
            clock,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.AUTH_REQUIRED,
      );

      // Panel creates workspace-bound share expiring in 60s
      const bundle = createAgentShare({
        db,
        projectId: proj.projectId,
        callerRole: "panel",
        sourceJobId: "job_guards",
        artifactIds: ["art_v08_1"],
        availableArtifacts: artifacts,
        workspaceFingerprint: "wsfp_alpha_1111",
        expiresInSeconds: 60,
        clock,
      });

      // Attribution mismatch blocked
      assert.throws(
        () =>
          receiveAgentShare({
            db,
            shareRef: bundle.shareRef,
            expectedSourceJobId: "job_other",
            expectedWorkspaceFingerprint: "wsfp_alpha_1111",
            clock,
          }),
        (err: unknown) =>
          err instanceof HubError && err.code === HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
      );

      // Workspace switch blocked
      assert.throws(
        () =>
          receiveAgentShare({
            db,
            shareRef: bundle.shareRef,
            expectedWorkspaceFingerprint: "wsfp_beta_2222",
            clock,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );

      // Disk tamper blocked with SCRIPT_CHANGED
      const origBytes = fs.readFileSync(paths[0]!);
      fs.writeFileSync(paths[0]!, Buffer.from("TAMPERED_CONTENT", "utf8"));
      assert.throws(
        () =>
          receiveAgentShare({
            db,
            shareRef: bundle.shareRef,
            expectedWorkspaceFingerprint: "wsfp_alpha_1111",
            clock,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.SCRIPT_CHANGED,
      );

      // Deleted file blocked with PATH_FORBIDDEN
      fs.unlinkSync(paths[0]!);
      assert.throws(
        () =>
          receiveAgentShare({
            db,
            shareRef: bundle.shareRef,
            expectedWorkspaceFingerprint: "wsfp_alpha_1111",
            clock,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.PATH_FORBIDDEN,
      );

      // Restore original file
      fs.writeFileSync(paths[0]!, origBytes);

      // Expiration blocked with AUTH_REQUIRED
      nowMs += 61_000;
      assert.throws(
        () =>
          receiveAgentShare({
            db,
            shareRef: bundle.shareRef,
            expectedWorkspaceFingerprint: "wsfp_alpha_1111",
            clock,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.AUTH_REQUIRED,
      );

      // Fresh bundle to verify reclaim & Agent reclaim rejection
      const bundle2 = createAgentShare({
        db,
        projectId: proj.projectId,
        callerRole: "panel",
        sourceJobId: "job_guards",
        artifactIds: ["art_v08_2"],
        availableArtifacts: artifacts,
        expiresInSeconds: 3600,
        clock,
      });

      // Agent cannot reclaim
      assert.throws(
        () =>
          reclaimOrRevokeAgentShare({
            db,
            callerRole: "agent",
            targetStatus: "reclaimed",
            shareRef: bundle2.shareRef,
            clock,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.AUTH_REQUIRED,
      );

      // Panel reclaims -> Agent blocked AND hidden from agent list, original file untouched
      const reclaimed = reclaimOrRevokeAgentShare({
        db,
        callerRole: "panel",
        targetStatus: "reclaimed",
        shareRef: bundle2.shareRef,
        clock,
      });
      assert.equal(reclaimed.status, "reclaimed");
      assert.ok(fs.existsSync(paths[1]!), "Original file must remain untouched after reclaim");

      const agentVisible = listAgentShares({
        db,
        projectId: proj.projectId,
        callerRole: "agent",
        clock,
      });
      assert.equal(agentVisible.length, 0);

      const summary = getAgentShareSummary(db, proj.projectId, {
        callerRole: "panel",
        clock,
      });
      assert.equal(summary.reclaimedCount, 1);

      assert.throws(
        () =>
          receiveAgentShare({
            db,
            shareRef: bundle2.shareRef,
            clock,
          }),
        (err: unknown) => err instanceof HubError && err.code === HUB_ERROR_CODES.AUTH_REQUIRED,
      );
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
