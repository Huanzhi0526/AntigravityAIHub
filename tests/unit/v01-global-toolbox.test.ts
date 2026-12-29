import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { AdapterRegistry, type PlatformAdapter } from "../../src/adapters/index.js";
import { HubService } from "../../src/server/snapshot.js";
import {
  CAPABILITY_LEVEL_LABELS,
  CONNECTION_STATUS_LABELS,
  GLOBAL_TOOLBOX_ALIAS,
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  deriveAliasProjectId,
  detectSensitivePatterns,
  normalizeAndValidateWorkspacePath,
  type HostDiagnostics,
  type PlatformId,
} from "../../src/shared/index.js";

function createOfflineAdapterRegistry(): AdapterRegistry {
  const mk = (id: PlatformId, displayName: string): PlatformAdapter => ({
    id,
    displayName,
    officialUrl: "https://example.invalid",
    getStatus: async () => ({
      id,
      displayName,
      connectionStatus: "unconfigured",
      connectionStatusLabel: CONNECTION_STATUS_LABELS.unconfigured,
      capabilityLevel: "unconfigured",
      capabilityLevelLabel: CAPABILITY_LEVEL_LABELS.unconfigured,
      accountAlias: "未配置（离线单元测试）",
      sampledAt: null,
      dataSourceLabel: "离线控制桩",
      metrics: [],
      missingPreconditions: [],
      nextStep: "离线测试桩",
      officialUrl: "https://example.invalid",
    }),
  });
  return new AdapterRegistry([
    mk("colab", "Google Colab"),
    mk("flow", "Google Flow"),
    mk("aistudio", "Google AI Studio"),
  ]);
}
import { HUB_MIGRATIONS, HubDatabase } from "../../src/storage/index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const HOST_AUX: HostDiagnostics = {
  clientName: "unit-test-host",
  clientVersion: "0.2.0",
  protocolVersion: "2025-11-25",
  supportsMcpUi: true,
  supportsAntigravityAuxPane: true,
  uiRenderMode: "aux_pane_capable",
  uiRenderNote: "aux pane test host",
};

function createV4DatabaseWithSameNameProjects(dataDir: string): {
  wsProjectId: string;
  aliasProjectId: string;
  wsPath: string;
  jobId: string;
  runtimeId: string;
  planId: string;
} {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "ai-hub.sqlite");
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  for (const m of HUB_MIGRATIONS.filter((x) => x.version <= 4)) {
    raw.exec(m.sql);
    raw
      .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
      .run(m.version, m.name, "2026-12-20T00:00:00.000Z");
  }

  const wsPath = "D:\\SampleWorkspaces\\Demo";
  const parsed = normalizeAndValidateWorkspacePath(wsPath);
  const wsProjectId = parsed.projectId;
  const aliasProjectId = deriveAliasProjectId("Demo");
  assert.notEqual(wsProjectId, aliasProjectId, "Workspace and alias Demo IDs must differ");

  const now = "2026-12-20T08:00:00.000Z";
  // Insert workspace project named "Demo"
  raw
    .prepare(
      "INSERT INTO projects (project_id, alias, workspace_fingerprint, workspace_real_path, output_dir_label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(wsProjectId, "Demo", parsed.workspaceFingerprint, null, "AIHub/ws-demo/", now, now);

  // Insert legacy alias project ALSO named "Demo"
  raw
    .prepare(
      "INSERT INTO projects (project_id, alias, workspace_fingerprint, workspace_real_path, output_dir_label, created_at, updated_at) VALUES (?, ?, NULL, NULL, ?, ?, ?)",
    )
    .run(aliasProjectId, "Demo", "AIHub/alias-demo/", now, now);

  // Legacy policy & budget & reservation rows
  raw
    .prepare(
      `INSERT INTO project_policies (
        project_id, policy_version, account_alias, time_zone, cycle_type, output_dir_scope,
        allowed_platforms_json, allowed_actions_json, colab_config_json, flow_config_json, aistudio_config_json,
        revoked_at, updated_at
      ) VALUES (?, 3, 'demo_acct', 'Asia/Shanghai', 'daily', 'AIHub/ws-demo', '["flow","colab"]', '["flow:generate_image","colab:run_script"]', '{}', '{}', '{}', NULL, ?)`,
    )
    .run(wsProjectId, now);

  raw
    .prepare(
      `INSERT INTO project_policies (
        project_id, policy_version, account_alias, time_zone, cycle_type, output_dir_scope,
        allowed_platforms_json, allowed_actions_json, colab_config_json, flow_config_json, aistudio_config_json,
        revoked_at, updated_at
      ) VALUES (?, 1, 'alias_acct', 'Asia/Shanghai', 'daily', 'AIHub/alias-demo', '["flow"]', '["flow:generate_image"]', '{}', '{}', '{}', NULL, ?)`,
    )
    .run(aliasProjectId, now);

  raw
    .prepare(
      `INSERT INTO account_cycle_budgets (
        account_alias, platform, unit_key, scale, cycle_type, cycle_key, limit_minor, used_minor, reserved_minor, updated_at
      ) VALUES ('demo_acct', 'flow', 'flow_credits', 1, 'daily', '2026-12-20', 100, 12, 8, ?)`,
    )
    .run(now);

  const planId = "plan_v4_legacy_demo_1";
  raw
    .prepare(
      "INSERT INTO task_plans (plan_id, project_id, policy_version, goal, output_dir, can_dispatch, plan_json, created_at) VALUES (?, ?, 3, ?, 'AIHub/ws-demo', 1, '{}', ?)",
    )
    .run(planId, wsProjectId, "旧版 v4 工作区任务", now);

  const jobId = "job_v4_legacy_demo_1";
  raw
    .prepare(
      `INSERT INTO jobs (
        job_id, project_id, plan_id, request_key, payload_fingerprint, account_alias,
        submitted_policy_version, effective_policy_version, goal, output_dir, status,
        execution_mode, total_steps, completed_steps, created_at, updated_at
      ) VALUES (?, ?, ?, 'req-v4-1', 'fp-v4-1', 'demo_acct', 3, 3, '旧版 v4 保留任务', 'AIHub/ws-demo', 'reconciling', 'simulated', 1, 0, ?, ?)`,
    )
    .run(jobId, wsProjectId, planId, now, now);

  raw
    .prepare(
      `INSERT INTO job_steps (
        job_id, step_id, step_order, title, platform, action, depends_on_json, step_spec_json,
        status, attempt_count, updated_at
      ) VALUES (?, 'step_1', 1, '旧版待对账步骤', 'colab', 'colab:run_script', '[]', '{}', 'reconciling', 1, ?)`,
    )
    .run(jobId, now);

  raw
    .prepare(
      `INSERT INTO step_attempts (
        attempt_id, job_id, step_id, attempt_no, idempotency_token, status, submission_state, started_at
      ) VALUES ('att_v4_1', ?, 'step_1', 1, 'tok_v4_1', 'unknown_submission', 'unknown', ?)`,
    )
    .run(jobId, now);

  raw
    .prepare(
      `INSERT INTO budget_ledger_entries (
        entry_id, idempotency_key, job_id, step_id, attempt_id, project_id, account_alias,
        platform, unit_key, unit_label, scale, cycle_key, entry_type, amount_minor,
        reserved_delta_minor, used_delta_minor, basis, note, created_at
      ) VALUES ('led_v4_1', 'lk_v4_1', ?, 'step_1', 'att_v4_1', ?, 'demo_acct', 'flow', 'flow_credits', 'Flow 积分', 1, '2026-12-20', 'reserve', 8, 8, 0, 'upper_bound_reserve', '旧版预留冻结', ?)`,
    )
    .run(jobId, wsProjectId, now);

  const runtimeId = "rt_v4_legacy_1";
  raw
    .prepare(
      `INSERT INTO job_runtimes (
        runtime_id, job_id, step_id, attempt_id, project_id, platform, session_name,
        hardware, ownership, ownership_reason, status, control_version, created_at, updated_at
      ) VALUES (?, ?, 'step_1', 'att_v4_1', ?, 'colab', 'legacy-gpu-session', 't4', 'hub_owned', 'legacy owner', 'release_pending', 1, ?, ?)`,
    )
    .run(runtimeId, jobId, wsProjectId, now, now);

  raw.close();
  return { wsProjectId, aliasProjectId, wsPath, jobId, runtimeId, planId };
}

describe("V01 (#21) Global Toolbox entry, draft privacy, and v4 -> v5 migration compatibility", () => {
  it("enters Global Toolbox directly for empty {}, workspacePath-only, and AI_HUB_TRUSTED_WORKSPACE without auto-binding or registering", async () => {
    const dir = createTempDir("ai-hub-v01-entry-");
    try {
      const db = new HubDatabase(dir);
      const service = new HubService({
        db,
        adapters: createOfflineAdapterRegistry(),
        trustedWorkspaceEnv: "D:\\TrustedRepos\\SampleWorkspace",
      });
      try {
        // 1. Empty open with AI_HUB_TRUSTED_WORKSPACE set -> still Global Toolbox, workspace NOT registered or bound
        const open1 = await service.openHub({ sessionId: "s-empty" }, HOST_AUX);
        assert.equal(open1.isError, false);
        assert.equal(open1.snapshot.projectResolution, "resolved");
        assert.equal(open1.snapshot.scopeMode, "global");
        assert.equal(open1.snapshot.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
        assert.equal(open1.snapshot.activeProject?.alias, GLOBAL_TOOLBOX_ALIAS);
        assert.equal(open1.snapshot.detectedWorkspace?.available, true);
        assert.equal(open1.snapshot.detectedWorkspace?.trusted, true);
        assert.equal(open1.snapshot.detectedWorkspace?.boundToCurrentTask, false);
        assert.equal(open1.snapshot.legacyProjects?.length, 0);
        assert.equal(db.listLegacyProjects().length, 0);

        // 2. Repeated open reuses same session without duplicating projects or drafts
        const open2 = await service.openHub({ sessionId: "s-empty" }, HOST_AUX);
        assert.equal(open2.snapshot.session.reusedExistingSession, true);
        assert.equal(open2.snapshot.session.openCount, 2);
        assert.equal(open2.snapshot.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
        assert.equal(db.listLegacyProjects().length, 0);

        // 3. Passing workspacePath alone -> STILL Global Toolbox, NOT registered, NOT auto-bound
        const open3 = await service.openHub(
          {
            sessionId: "s-ws-only",
            workspacePath: "D:\\UnregisteredRepos\\TempCheck",
          },
          HOST_AUX,
        );
        assert.equal(open3.isError, false);
        assert.equal(open3.snapshot.scopeMode, "global");
        assert.equal(open3.snapshot.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
        assert.equal(open3.snapshot.detectedWorkspace?.available, true);
        assert.equal(open3.snapshot.detectedWorkspace?.trusted, false);
        assert.equal(open3.snapshot.detectedWorkspace?.alias, "TempCheck");
        assert.equal(open3.snapshot.detectedWorkspace?.boundToCurrentTask, false);
        assert.equal(db.listLegacyProjects().length, 0);
        assert.equal(detectSensitivePatterns(JSON.stringify(open3.snapshot)).length, 0);

        // 4. Without any trusted workspace env at all -> STILL Global Toolbox
        const serviceNoEnv = new HubService({ db, adapters: createOfflineAdapterRegistry() });
        try {
          const open4 = await serviceNoEnv.openHub({ sessionId: "s-no-env" }, HOST_AUX);
          assert.equal(open4.isError, false);
          assert.equal(open4.snapshot.scopeMode, "global");
          assert.equal(open4.snapshot.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);
          assert.equal(open4.snapshot.detectedWorkspace, null);
        } finally {
          serviceNoEnv.close();
        }
      } finally {
        service.close();
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists global drafts across restart, allows hub_handoff save_draft in global mode, and enforces strict cross-session/Agent privacy", async () => {
    const dir = createTempDir("ai-hub-v01-drafts-");
    let unsharedDraftId = "";
    let sharedDraftId = "";

    try {
      // Session 1: Save private draft (default sharedWithAgent=false) & shared draft (sharedWithAgent=true)
      {
        const db1 = new HubDatabase(dir);
        const svc1 = new HubService({ db: db1, adapters: createOfflineAdapterRegistry() });
        try {
          const privSave = await svc1.handleAiStudioHandoff(
            {
              action: "save_global_draft",
              sessionId: "session_panel_a",
              globalPlatform: "aistudio",
              toolId: "voice-draft",
              title: "私有草稿",
              promptText: "PRIVATE-MARKER-8841 仅当前面板会话可见",
              attachments: ["sample-ref-01.png"],
              sharedWithAgent: false,
            },
            HOST_AUX,
            "panel",
          );
          assert.equal(privSave.isError, false);
          unsharedDraftId = privSave.result.globalDraft!.draftId;
          assert.equal(privSave.result.globalDraft?.sharedWithAgent, false);

          const sharedSave = await svc1.handleAiStudioHandoff(
            {
              action: "save_global_draft",
              sessionId: "session_panel_a",
              globalPlatform: "flow",
              toolId: "image-gen",
              title: "共享草稿",
              promptText: "SHARED-MARKER-2209 允许 Agent 读取",
              sharedWithAgent: true,
            },
            HOST_AUX,
            "panel",
          );
          assert.equal(sharedSave.isError, false);
          sharedDraftId = sharedSave.result.globalDraft!.draftId;

          // Legacy save_draft via hub_handoff also works cleanly in Global Toolbox mode
          const legacyDraftSave = await svc1.handleAiStudioHandoff(
            {
              action: "save_draft",
              sessionId: "session_panel_a",
              title: "全局兼容 AI Studio 草稿",
              targetModel: "gemini-2.5-pro",
              promptText: "GLOBAL-COMPAT-DRAFT",
            },
            HOST_AUX,
            "agent",
          );
          assert.equal(legacyDraftSave.isError, false);
          assert.equal(legacyDraftSave.result.projectId, GLOBAL_TOOLBOX_PROJECT_ID);

          // Re-saving same draftId updates in place without duplicating
          await svc1.handleAiStudioHandoff(
            {
              action: "save_global_draft",
              sessionId: "session_panel_a",
              draftId: unsharedDraftId,
              title: "私有草稿（已修订）",
              promptText: "PRIVATE-MARKER-8841 修订版",
              sharedWithAgent: false,
            },
            HOST_AUX,
            "panel",
          );
          const panelList = await svc1.handleAiStudioHandoff(
            { action: "list_global_drafts", sessionId: "session_panel_a" },
            HOST_AUX,
            "panel",
          );
          assert.equal(panelList.result.globalDrafts?.length, 2);
        } finally {
          svc1.close();
          db1.close();
        }
      }

      // Restart server on the same SQLite directory
      {
        const db2 = new HubDatabase(dir);
        const svc2 = new HubService({ db: db2, adapters: createOfflineAdapterRegistry() });
        try {
          // Own panel session recovers BOTH drafts intact
          const panelReopen = await svc2.openHub(
            { sessionId: "session_panel_a", callerRole: "panel" },
            HOST_AUX,
          );
          assert.equal(panelReopen.snapshot.globalDrafts?.length, 2);
          assert.ok(
            panelReopen.snapshot.globalDrafts?.some(
              (d) => d.draftId === unsharedDraftId && d.title === "私有草稿（已修订）",
            ),
          );

          // Another panel session MUST NOT see unshared draft
          const otherPanel = await svc2.openHub(
            { sessionId: "session_other", callerRole: "panel" },
            HOST_AUX,
          );
          assert.equal(otherPanel.snapshot.globalDrafts?.length, 1);
          assert.equal(otherPanel.snapshot.globalDrafts?.[0]?.draftId, sharedDraftId);
          assert.ok(!JSON.stringify(otherPanel.snapshot).includes("PRIVATE-MARKER-8841"));

          // Agent openHub / getStatus EVEN WITH same sessionId MUST NOT see unshared draft
          const agentOpen = await svc2.openHub(
            { sessionId: "session_panel_a", callerRole: "agent" },
            HOST_AUX,
          );
          assert.equal(agentOpen.snapshot.globalDrafts?.length, 1);
          assert.equal(agentOpen.snapshot.globalDrafts?.[0]?.draftId, sharedDraftId);
          assert.ok(!JSON.stringify(agentOpen.snapshot).includes("PRIVATE-MARKER-8841"));

          // Agent direct get_global_draft on unshared draft MUST fail with DRAFT_NOT_FOUND
          // even if Agent spoofs source: "panel"!
          const agentSteal = await svc2.handleAiStudioHandoff(
            {
              action: "get_global_draft",
              sessionId: "session_panel_a",
              draftId: unsharedDraftId,
              source: "panel",
            },
            HOST_AUX,
            "agent",
          );
          assert.equal(agentSteal.isError, true);
          assert.equal(agentSteal.result.error?.code, HUB_ERROR_CODES.DRAFT_NOT_FOUND);
          assert.ok(!JSON.stringify(agentSteal.result).includes("PRIVATE-MARKER-8841"));

          // Agent CAN read explicitly shared draft
          const agentShared = await svc2.handleAiStudioHandoff(
            {
              action: "get_global_draft",
              sessionId: "session_other",
              draftId: sharedDraftId,
            },
            HOST_AUX,
            "agent",
          );
          assert.equal(agentShared.isError, false);
          assert.equal(agentShared.result.globalDraft?.draftId, sharedDraftId);
          assert.ok(agentShared.result.globalDraft?.promptText.includes("SHARED-MARKER-2209"));

          // Own panel session can close private draft cleanly
          const closeRes = await svc2.handleAiStudioHandoff(
            {
              action: "close_global_draft",
              sessionId: "session_panel_a",
              draftId: unsharedDraftId,
            },
            HOST_AUX,
            "panel",
          );
          assert.equal(closeRes.isError, false);
          assert.equal(closeRes.result.closedDraftId, unsharedDraftId);
        } finally {
          svc2.close();
          db2.close();
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates real v4 SQLite DB with same-name workspace & alias 'Demo' projects to v5 without merging or rewriting legacy data", async () => {
    const dir = createTempDir("ai-hub-v01-v4-migrate-");
    try {
      const seeded = createV4DatabaseWithSameNameProjects(dir);

      const db = new HubDatabase(dir);
      const service = new HubService({ db, adapters: createOfflineAdapterRegistry() });
      try {
        assert.equal(db.schemaVersion, 5);

        // Opening Global Toolbox directly works immediately without forced selection
        const globalOpen = await service.openHub({ sessionId: "s-global" }, HOST_AUX);
        assert.equal(globalOpen.isError, false);
        assert.equal(globalOpen.snapshot.scopeMode, "global");
        assert.equal(globalOpen.snapshot.activeProject?.projectId, GLOBAL_TOOLBOX_PROJECT_ID);

        // BOTH same-name "Demo" projects remain completely separate in legacyProjects
        const legacy = globalOpen.snapshot.legacyProjects ?? [];
        assert.equal(legacy.length, 2);
        const wsEntry = legacy.find((p) => p.projectId === seeded.wsProjectId);
        const aliasEntry = legacy.find((p) => p.projectId === seeded.aliasProjectId);
        assert.ok(wsEntry);
        assert.ok(aliasEntry);
        assert.equal(wsEntry.alias, "Demo");
        assert.equal(wsEntry.scopeKind, "workspace");
        assert.equal(aliasEntry.alias, "Demo");
        assert.equal(aliasEntry.scopeKind, "legacy_alias");

        // Explicit lookup of workspace Demo preserves policy, reservation, job, and runtime untouched
        const wsOpen = await service.getStatus(
          { sessionId: "s-inspect-ws", projectId: seeded.wsProjectId },
          HOST_AUX,
        );
        assert.equal(wsOpen.isError, false);
        assert.equal(wsOpen.snapshot.scopeMode, "workspace_bound");
        assert.equal(wsOpen.snapshot.policy.policyVersion, 3);
        assert.equal(wsOpen.snapshot.policy.accountAlias, "demo_acct");

        const wsJobs = await service.listJobs({ projectId: seeded.wsProjectId });
        assert.equal(wsJobs.isError, false);
        assert.equal(wsJobs.result?.jobs.length, 1);
        assert.equal(wsJobs.result?.jobs[0]?.jobId, seeded.jobId);
        assert.equal(wsJobs.result?.jobs[0]?.status, "reconciling");

        // Check reservation and runtime rows untouched in SQLite
        const ledgerRow = db
          .getConnection()
          .prepare("SELECT amount_minor, reserved_delta_minor, entry_type FROM budget_ledger_entries WHERE entry_id = 'led_v4_1'")
          .get() as { amount_minor: number; reserved_delta_minor: number; entry_type: string };
        assert.equal(ledgerRow.amount_minor, 8);
        assert.equal(ledgerRow.reserved_delta_minor, 8);
        assert.equal(ledgerRow.entry_type, "reserve");

        const rtRow = db
          .getConnection()
          .prepare("SELECT runtime_id, status, session_name FROM job_runtimes WHERE runtime_id = ?")
          .get(seeded.runtimeId) as { runtime_id: string; status: string; session_name: string };
        assert.equal(rtRow.status, "release_pending");
        assert.equal(rtRow.session_name, "legacy-gpu-session");

        // Explicit lookup of alias Demo preserves its own separate policy (v1, alias_acct)
        const aliasOpen = await service.getStatus(
          { sessionId: "s-inspect-alias", projectId: seeded.aliasProjectId },
          HOST_AUX,
        );
        assert.equal(aliasOpen.isError, false);
        assert.equal(aliasOpen.snapshot.scopeMode, "legacy_project");
        assert.equal(aliasOpen.snapshot.policy.policyVersion, 1);
        assert.equal(aliasOpen.snapshot.policy.accountAlias, "alias_acct");

        const aliasJobs = await service.listJobs({ projectId: seeded.aliasProjectId });
        assert.equal(aliasJobs.isError, false);
        assert.equal(aliasJobs.result?.jobs.length, 0);
      } finally {
        service.close();
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
