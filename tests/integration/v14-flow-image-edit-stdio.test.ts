import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { encodeValidPng } from "../../src/adapters/index.js";
import type {
  FlowImageEditCapabilityView,
  FlowImageEditExecuteResult,
  FlowImageEditImportResult,
  FlowImageVersionView,
  HubSnapshot,
} from "../../src/shared/index.js";
import { HubDatabase } from "../../src/storage/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const serverEntryPath = path.join(repoRoot, "build", "plugin", "bin", "ai-hub-server.mjs");

function sha256Of(buf: Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

describe("V14 (#34) stdio MCP integration: hub_artifacts flow image edit & lineage", () => {
  it("supports inspect, web_handoff prepare, strict XSS/attribution-checked import, lineage list, and HubSnapshot exposure", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-v14-stdio-"));
    const dataDir = path.join(tmpDir, "hub-data");
    const inputsDir = path.join(tmpDir, "authorized-inputs");
    const outsideDir = path.join(tmpDir, "outside-secret");
    const outputsDir = path.join(tmpDir, "AIHub", "outputs");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(inputsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(outputsDir, { recursive: true });

    const originalBytes = encodeValidPng(96, 64, 42);
    const originalRel = "AIHub/outputs/stdio-orig-1.png";
    const originalAbs = path.join(tmpDir, originalRel);
    fs.writeFileSync(originalAbs, originalBytes);
    const originalSha = sha256Of(originalBytes);

    const outsideRef = path.join(outsideDir, "unauth.png");
    fs.writeFileSync(outsideRef, encodeValidPng(32, 32, 7));

    const safeSvgPath = path.join(inputsDir, "safe-edit.svg");
    fs.writeFileSync(
      safeSvgPath,
      `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="96" viewBox="0 0 128 96"><circle cx="64" cy="48" r="36" fill="#38a169"/></svg>`,
      "utf-8",
    );

    const xssSvgPath = path.join(inputsDir, "xss-edit.svg");
    fs.writeFileSync(
      xssSvgPath,
      `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><script>fetch("http://evil")</script></svg>`,
      "utf-8",
    );

    // Pre-seed project, policy allowed dir, and completed Flow original image artifact
    const seedDb = new HubDatabase(dataDir);
    const proj = seedDb.upsertWorkspaceProject({ workspacePath: tmpDir, projectAlias: "v14-stdio" });
    const nowIso = "2026-12-29T08:05:00.000Z";
    const conn = seedDb.getConnection();
    const realInputs = fs.realpathSync(inputsDir);
    conn
      .prepare(
        `INSERT INTO project_policies (project_id, policy_version, account_alias, time_zone, cycle_type, output_dir_scope, allowed_platforms_json, allowed_actions_json, colab_config_json, flow_config_json, aistudio_config_json, updated_at)
         VALUES (?, 1, 'acct-v14-stdio', 'Asia/Shanghai', 'daily', 'AIHub/outputs', '["flow"]', '["flow:generate_image"]', '{}', '{}', '{}', ?)`,
      )
      .run(proj.projectId, nowIso);
    conn
      .prepare(
        `INSERT INTO project_allowed_dirs (dir_id, project_id, label, real_path, path_fingerprint, created_at)
         VALUES ('dir_v14_1', ?, '授权导入目录', ?, 'fp_v14_1', ?)`,
      )
      .run(proj.projectId, realInputs, nowIso);
    conn
      .prepare(
        `INSERT INTO task_plans (plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, created_at)
         VALUES ('plan_v14_stdio', ?, 1, 'Flow 原图', 'AIHub/outputs', 1, '{}', ?)`,
      )
      .run(proj.projectId, nowIso);
    conn
      .prepare(
        `INSERT INTO jobs (job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias, submitted_policy_version, effective_policy_version, goal, output_dir, status, execution_mode, total_steps, created_at, updated_at)
         VALUES ('job_v14_stdio', ?, 'plan_v14_stdio', 'rk_v14_stdio', 'fp_v14_stdio', 'acct-v14-stdio', 1, 1, 'Flow 原图', 'AIHub/outputs', 'completed', 'real', 1, ?, ?)`,
      )
      .run(proj.projectId, nowIso, nowIso);
    conn
      .prepare(
        `INSERT INTO job_steps (job_id, step_id, step_order, title, platform, action, depends_on_json, step_spec_json, status, updated_at)
         VALUES ('job_v14_stdio', 'flow_img_1', 1, '生图', 'flow', 'flow:generate_image', '[]', '{}', 'completed', ?)`,
      )
      .run(nowIso);
    conn
      .prepare(
        `INSERT INTO job_artifacts (artifact_id, job_id, step_id, project_id, platform, kind, title, relative_path, mime_type, size_bytes, sha256, verification_status, verification_note, is_simulated, created_at)
         VALUES ('art_v14_stdio_1', 'job_v14_stdio', 'flow_img_1', ?, 'flow', 'image', '原图', ?, 'image/png', ?, ?, 'verified', 'ok', 0, ?)`,
      )
      .run(proj.projectId, originalRel, originalBytes.byteLength, originalSha, nowIso);
    seedDb.close();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntryPath],
      env: {
        ...process.env,
        AI_HUB_DATA_DIR: dataDir,
        AI_HUB_FLOW_DISABLE_PATH_LOOKUP: "true",
        AI_HUB_COLAB_DISABLE_PATH_LOOKUP: "true",
      },
    });
    const client = new Client({ name: "v14-stdio-test", version: "0.1.0" });

    try {
      await client.connect(transport);

      // Backward compatibility: default hub_artifacts list still works
      const listDefault = await client.callTool({
        name: "hub_artifacts",
        arguments: { projectId: proj.projectId },
      });
      assert.equal(listDefault.isError, false);

      // 1. Inspect capability for inpaint_local -> web_handoff
      const inspectRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_inspect_image_edit",
          projectId: proj.projectId,
          sourceArtifactId: "art_v14_stdio_1",
          editOperation: "inpaint_local",
        },
      });
      assert.equal(inspectRes.isError, false);
      const inspectData = inspectRes.structuredContent as {
        editCapability: FlowImageEditCapabilityView;
      };
      assert.equal(inspectData.editCapability.channel, "web_handoff");
      assert.equal(inspectData.editCapability.providerLocked, "flow");

      // 2. Third-party provider rejected
      const badProviderRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_edit_image",
          projectId: proj.projectId,
          sourceArtifactId: "art_v14_stdio_1",
          editOperation: "reference_edit",
          provider: "openai",
          instruction: "bad",
        },
      });
      assert.equal(badProviderRes.isError, true);
      const badProvErr = (badProviderRes.structuredContent as { error: { code: string } }).error;
      assert.equal(badProvErr.code, "POLICY_CONFLICT");

      // 3. Unauthorized extra reference rejected
      const badRefRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_edit_image",
          projectId: proj.projectId,
          sourceArtifactId: "art_v14_stdio_1",
          editOperation: "reference_edit",
          extraReferencePaths: [outsideRef],
          instruction: "尝试越界引用",
        },
      });
      assert.equal(badRefRes.isError, true);
      const badRefErr = (badRefRes.structuredContent as { error: { code: string } }).error;
      assert.equal(badRefErr.code, "PATH_FORBIDDEN");

      // 4. Prepare SVG edit web handoff
      const prepRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_edit_image",
          projectId: proj.projectId,
          sourceArtifactId: "art_v14_stdio_1",
          editOperation: "svg_edit",
          instruction: "转为矢量图标",
        },
      });
      assert.equal(prepRes.isError, false);
      const prepData = prepRes.structuredContent as {
        editResult: FlowImageEditExecuteResult;
      };
      assert.equal(prepData.editResult.channel, "web_handoff");
      const handoffRef = prepData.editResult.handoffRef!;
      assert.ok(handoffRef);

      // 5. Reject XSS SVG import
      const xssRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_import_edited_image",
          projectId: proj.projectId,
          handoffRef,
          filePath: xssSvgPath,
        },
      });
      assert.equal(xssRes.isError, true);
      assert.equal(
        (xssRes.structuredContent as { error: { code: string } }).error.code,
        "HANDOFF_VALIDATION_FAILED",
      );

      // 6. Reject wrong jobId attribution
      const mismatchRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_import_edited_image",
          projectId: proj.projectId,
          handoffRef,
          jobId: "job_other",
          filePath: safeSvgPath,
        },
      });
      assert.equal(mismatchRes.isError, true);
      assert.equal(
        (mismatchRes.structuredContent as { error: { code: string } }).error.code,
        "HANDOFF_ATTRIBUTION_MISMATCH",
      );

      // 7. Import valid safe SVG -> web_handoff_import origin, original SHA-256 untouched
      const importRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_import_edited_image",
          projectId: proj.projectId,
          handoffRef,
          jobId: "job_v14_stdio",
          filePath: safeSvgPath,
        },
      });
      assert.equal(importRes.isError, false);
      const importData = importRes.structuredContent as {
        importResult: FlowImageEditImportResult;
        snapshot: HubSnapshot;
      };
      assert.equal(importData.importResult.origin, "web_handoff_import");
      assert.equal(importData.importResult.originalPreserved, true);
      assert.equal(importData.importResult.originalSha256, originalSha);
      assert.ok(importData.snapshot.flowImageVersions && importData.snapshot.flowImageVersions.length === 2);

      // 8. List versions confirms v1 original -> v2 web_handoff_import
      const versionsRes = await client.callTool({
        name: "hub_artifacts",
        arguments: {
          action: "flow_list_image_versions",
          projectId: proj.projectId,
          sourceArtifactId: "art_v14_stdio_1",
        },
      });
      assert.equal(versionsRes.isError, false);
      const versionsData = versionsRes.structuredContent as {
        imageVersions: FlowImageVersionView[];
      };
      assert.equal(versionsData.imageVersions.length, 2);
      assert.equal(versionsData.imageVersions[0]!.origin, "original");
      assert.equal(versionsData.imageVersions[1]!.origin, "web_handoff_import");
      assert.equal(versionsData.imageVersions[1]!.parentVersionId, versionsData.imageVersions[0]!.versionId);

      // Original file on disk 100% untouched
      assert.equal(sha256Of(fs.readFileSync(originalAbs)), originalSha);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
