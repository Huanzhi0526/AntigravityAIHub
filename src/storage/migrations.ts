import type { DatabaseSync } from "node:sqlite";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const HUB_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "001_initial_hub_core",
    sql: `
      CREATE TABLE IF NOT EXISTS hub_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      INSERT OR IGNORE INTO hub_meta (key, value) VALUES ('state_version', '1');

      CREATE TABLE IF NOT EXISTS projects (
        project_id TEXT PRIMARY KEY,
        alias TEXT NOT NULL,
        workspace_fingerprint TEXT UNIQUE,
        output_dir_label TEXT NOT NULL DEFAULT 'AIHub/outputs/',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        active_project_id TEXT NULL REFERENCES projects(project_id) ON DELETE SET NULL,
        open_count INTEGER NOT NULL DEFAULT 0,
        active_tab TEXT NOT NULL DEFAULT 'overview',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_project_events_project_id
        ON project_events (project_id, id DESC);
    `,
  },
  {
    version: 2,
    name: "002_policy_budget_and_plans",
    sql: `
      ALTER TABLE projects ADD COLUMN workspace_real_path TEXT NULL;

      CREATE TABLE IF NOT EXISTS project_policies (
        project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
        policy_version INTEGER NOT NULL DEFAULT 0,
        account_alias TEXT NULL,
        time_zone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
        cycle_type TEXT NOT NULL DEFAULT 'daily',
        output_dir_scope TEXT NOT NULL DEFAULT 'AIHub/outputs',
        allowed_platforms_json TEXT NOT NULL DEFAULT '[]',
        allowed_actions_json TEXT NOT NULL DEFAULT '[]',
        colab_config_json TEXT NOT NULL DEFAULT '{}',
        flow_config_json TEXT NOT NULL DEFAULT '{}',
        aistudio_config_json TEXT NOT NULL DEFAULT '{}',
        revoked_at TEXT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS account_cycle_budgets (
        account_alias TEXT NOT NULL,
        platform TEXT NOT NULL,
        unit_key TEXT NOT NULL,
        scale INTEGER NOT NULL DEFAULT 1,
        cycle_type TEXT NOT NULL DEFAULT 'daily',
        cycle_key TEXT NOT NULL,
        limit_minor INTEGER NULL,
        used_minor INTEGER NOT NULL DEFAULT 0,
        reserved_minor INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_alias, platform, unit_key)
      );

      CREATE TABLE IF NOT EXISTS project_budget_usage (
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        unit_key TEXT NOT NULL,
        scale INTEGER NOT NULL DEFAULT 1,
        cycle_key TEXT NOT NULL,
        used_minor INTEGER NOT NULL DEFAULT 0,
        reserved_minor INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, platform, unit_key)
      );

      CREATE TABLE IF NOT EXISTS project_allowed_dirs (
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        dir_id TEXT NOT NULL,
        label TEXT NOT NULL,
        real_path TEXT NOT NULL,
        path_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, dir_id)
      );

      CREATE TABLE IF NOT EXISTS project_approved_scripts (
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        script_id TEXT NOT NULL,
        label TEXT NOT NULL,
        platform TEXT NOT NULL,
        real_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        PRIMARY KEY (project_id, script_id)
      );

      CREATE TABLE IF NOT EXISTS policy_proposals (
        proposal_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        base_policy_version INTEGER NOT NULL,
        challenge_token TEXT NOT NULL,
        diff_hash TEXT NOT NULL,
        classification TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_by TEXT NOT NULL,
        status TEXT NOT NULL,
        diff_json TEXT NOT NULL,
        proposed_state_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_policy_proposals_project
        ON policy_proposals (project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS policy_change_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        policy_version INTEGER NOT NULL,
        change_kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        proposal_id TEXT NULL,
        summary TEXT NOT NULL,
        diff_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_policy_change_history_project
        ON policy_change_history (project_id, id DESC);

      CREATE TRIGGER IF NOT EXISTS trg_policy_change_history_no_update
      BEFORE UPDATE ON policy_change_history
      BEGIN
        SELECT RAISE(ABORT, 'policy_change_history is immutable');
      END;

      CREATE TABLE IF NOT EXISTS task_plans (
        plan_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        policy_version INTEGER NOT NULL,
        goal TEXT NOT NULL,
        output_dir TEXT NOT NULL,
        can_dispatch INTEGER NOT NULL,
        plan_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_task_plans_project
        ON task_plans (project_id, created_at DESC);
    `,
  },
  {
    version: 3,
    name: "003_worker_jobs_reservations_and_settlements",
    sql: `
      ALTER TABLE task_plans ADD COLUMN plan_input_json TEXT NULL;

      CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        plan_id TEXT NOT NULL REFERENCES task_plans(plan_id) ON DELETE RESTRICT,
        request_key TEXT NOT NULL,
        payload_fingerprint TEXT NOT NULL,
        account_alias TEXT NOT NULL,
        submitted_policy_version INTEGER NOT NULL,
        effective_policy_version INTEGER NOT NULL,
        goal TEXT NOT NULL,
        output_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        execution_mode TEXT NOT NULL DEFAULT 'simulated',
        blocked_code TEXT NULL,
        blocked_reason TEXT NULL,
        blocked_step_id TEXT NULL,
        next_action TEXT NULL,
        total_steps INTEGER NOT NULL,
        completed_steps INTEGER NOT NULL DEFAULT 0,
        blocked_steps INTEGER NOT NULL DEFAULT 0,
        failed_steps INTEGER NOT NULL DEFAULT 0,
        external_real_calls INTEGER NOT NULL DEFAULT 0,
        paid_api_fallbacks INTEGER NOT NULL DEFAULT 0,
        auto_topups INTEGER NOT NULL DEFAULT 0,
        unauthorized_pool_charges INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        started_at TEXT NULL,
        finished_at TEXT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, request_key)
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_project_created
        ON jobs (project_id, created_at DESC, job_id DESC);

      CREATE INDEX IF NOT EXISTS idx_jobs_account_status
        ON jobs (account_alias, status);

      CREATE TABLE IF NOT EXISTS job_steps (
        job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        step_order INTEGER NOT NULL,
        title TEXT NOT NULL,
        platform TEXT NOT NULL,
        action TEXT NOT NULL,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        step_spec_json TEXT NOT NULL,
        planned_costs_json TEXT NOT NULL DEFAULT '[]',
        latest_quoted_costs_json TEXT NOT NULL DEFAULT '[]',
        actual_costs_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        remote_ref TEXT NULL,
        blocked_code TEXT NULL,
        blocked_reason TEXT NULL,
        next_action TEXT NULL,
        started_at TEXT NULL,
        finished_at TEXT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (job_id, step_id)
      );

      CREATE INDEX IF NOT EXISTS idx_job_steps_job_order
        ON job_steps (job_id, step_order ASC);

      CREATE INDEX IF NOT EXISTS idx_job_steps_platform_status
        ON job_steps (platform, status);

      CREATE TABLE IF NOT EXISTS step_attempts (
        attempt_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        idempotency_token TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        submission_state TEXT NOT NULL,
        remote_ref TEXT NULL,
        quoted_costs_json TEXT NOT NULL DEFAULT '[]',
        actual_costs_json TEXT NOT NULL DEFAULT '[]',
        error_code TEXT NULL,
        error_message TEXT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NULL,
        FOREIGN KEY (job_id, step_id) REFERENCES job_steps(job_id, step_id) ON DELETE CASCADE,
        UNIQUE (job_id, step_id, attempt_no)
      );

      CREATE INDEX IF NOT EXISTS idx_step_attempts_job_step
        ON step_attempts (job_id, step_id, attempt_no ASC);

      CREATE TABLE IF NOT EXISTS budget_ledger_entries (
        entry_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL REFERENCES step_attempts(attempt_id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        account_alias TEXT NOT NULL,
        platform TEXT NOT NULL,
        unit_key TEXT NOT NULL,
        unit_label TEXT NOT NULL,
        scale INTEGER NOT NULL DEFAULT 1,
        cycle_key TEXT NOT NULL,
        entry_type TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        reserved_delta_minor INTEGER NOT NULL,
        used_delta_minor INTEGER NOT NULL,
        basis TEXT NOT NULL,
        note TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_budget_ledger_job
        ON budget_ledger_entries (job_id, created_at ASC, entry_id ASC);

      CREATE INDEX IF NOT EXISTS idx_budget_ledger_attempt
        ON budget_ledger_entries (attempt_id, entry_type);

      CREATE INDEX IF NOT EXISTS idx_budget_ledger_account_unit
        ON budget_ledger_entries (account_alias, platform, unit_key, cycle_key);

      CREATE TRIGGER IF NOT EXISTS trg_budget_ledger_entries_no_update
      BEFORE UPDATE ON budget_ledger_entries
      BEGIN
        SELECT RAISE(ABORT, 'budget_ledger_entries is immutable');
      END;

      CREATE TABLE IF NOT EXISTS job_artifacts (
        artifact_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        verification_status TEXT NOT NULL,
        verification_note TEXT NOT NULL,
        remote_ref TEXT NULL,
        is_simulated INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        FOREIGN KEY (job_id, step_id) REFERENCES job_steps(job_id, step_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_job_artifacts_job
        ON job_artifacts (job_id, created_at ASC, artifact_id ASC);

      CREATE INDEX IF NOT EXISTS idx_job_artifacts_project
        ON job_artifacts (project_id, created_at DESC, artifact_id DESC);
    `,
  },
  {
    version: 4,
    name: "004_job_control_and_supervision",
    sql: `
      ALTER TABLE jobs ADD COLUMN control_version INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE jobs ADD COLUMN pause_requested_at TEXT NULL;
      ALTER TABLE jobs ADD COLUMN pause_source TEXT NULL;
      ALTER TABLE jobs ADD COLUMN pause_reason TEXT NULL;
      ALTER TABLE jobs ADD COLUMN cancel_requested_at TEXT NULL;
      ALTER TABLE jobs ADD COLUMN cancel_reason TEXT NULL;
      ALTER TABLE jobs ADD COLUMN unattended_long_task INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE jobs ADD COLUMN simulation_options_json TEXT NULL;

      CREATE TABLE IF NOT EXISTS project_dispatch_controls (
        project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
        control_version INTEGER NOT NULL DEFAULT 1,
        dispatch_paused INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT NULL,
        paused_by TEXT NULL,
        paused_at TEXT NULL,
        resumed_at TEXT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS job_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        step_id TEXT NULL,
        level TEXT NOT NULL DEFAULT 'info',
        category TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_job_logs_job_id
        ON job_logs (job_id, id ASC);

      CREATE TABLE IF NOT EXISTS job_runtimes (
        runtime_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
        step_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL REFERENCES step_attempts(attempt_id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        platform TEXT NOT NULL,
        session_name TEXT NOT NULL,
        hardware TEXT NOT NULL DEFAULT 't4',
        ownership TEXT NOT NULL,
        ownership_reason TEXT NOT NULL,
        status TEXT NOT NULL,
        control_version INTEGER NOT NULL DEFAULT 1,
        unsaved_files_json TEXT NOT NULL DEFAULT '[]',
        checkpoint_note TEXT NOT NULL DEFAULT '',
        scheduled_stop_at TEXT NULL,
        stopped_at TEXT NULL,
        stop_reason TEXT NULL,
        stop_confirmed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_job_runtimes_job
        ON job_runtimes (job_id, created_at ASC);

      CREATE INDEX IF NOT EXISTS idx_job_runtimes_project_status
        ON job_runtimes (project_id, status);

      CREATE TABLE IF NOT EXISTS control_commands (
        command_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        expected_version INTEGER NULL,
        resulting_version INTEGER NOT NULL,
        reason TEXT NULL,
        outcome_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_control_commands_target
        ON control_commands (project_id, target_type, target_id, created_at DESC);
    `,
  },
  {
    version: 5,
    name: "005_global_toolbox_and_drafts",
    sql: `
      ALTER TABLE projects ADD COLUMN scope_kind TEXT NOT NULL DEFAULT 'legacy_alias';

      UPDATE projects
        SET scope_kind = CASE
          WHEN project_id = 'proj_000000000000' THEN 'global'
          WHEN workspace_fingerprint IS NOT NULL THEN 'workspace'
          ELSE 'legacy_alias'
        END;

      INSERT OR IGNORE INTO projects (
        project_id,
        alias,
        workspace_fingerprint,
        workspace_real_path,
        output_dir_label,
        scope_kind,
        created_at,
        updated_at
      ) VALUES (
        'proj_000000000000',
        '全局工具箱',
        NULL,
        NULL,
        'AIHub/outputs/',
        'global',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z'
      );

      CREATE TABLE IF NOT EXISTS global_drafts (
        draft_id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        tool_id TEXT NOT NULL DEFAULT 'general',
        title TEXT NOT NULL,
        prompt_text TEXT NOT NULL,
        params_json TEXT NOT NULL DEFAULT '{}',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        shared_with_agent INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_global_drafts_scope_session
        ON global_drafts (scope_id, session_id, status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_global_drafts_scope_shared
        ON global_drafts (scope_id, shared_with_agent, status);
    `,
  },
];

export interface RunMigrationsOptions {
  /**
   * Optional test/upgrade migrations appended after built-in HUB_MIGRATIONS.
   * Production schemaVersion remains 5 unless explicit extraMigrations are injected.
   */
  extraMigrations?: readonly Migration[];
}

export class MigrationFailedError extends Error {
  readonly migrationVersion: number;
  readonly migrationName: string;
  readonly previousSchemaVersion: number;
  readonly causeMessage: string;

  constructor(params: {
    migrationVersion: number;
    migrationName: string;
    previousSchemaVersion: number;
    causeMessage: string;
  }) {
    super(
      `数据库迁移 v${params.migrationVersion}（${params.migrationName}）失败并已事务回滚（保持在 v${params.previousSchemaVersion}）：${params.causeMessage}`,
    );
    this.name = "MigrationFailedError";
    this.migrationVersion = params.migrationVersion;
    this.migrationName = params.migrationName;
    this.previousSchemaVersion = params.previousSchemaVersion;
    this.causeMessage = params.causeMessage;
  }
}

export function runMigrations(db: DatabaseSync, options?: RunMigrationsOptions): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedStmt = db.prepare("SELECT version FROM schema_migrations");
  const appliedRows = appliedStmt.all() as Array<{ version: number }>;
  const appliedSet = new Set(appliedRows.map((row) => Number(row.version)));

  let currentVersion = appliedRows.reduce((max, row) => Math.max(max, Number(row.version)), 0);

  const allMigrations = options?.extraMigrations?.length
    ? [...HUB_MIGRATIONS, ...options.extraMigrations].sort((a, b) => a.version - b.version)
    : HUB_MIGRATIONS;

  for (const migration of allMigrations) {
    if (appliedSet.has(migration.version)) {
      continue;
    }

    db.exec("BEGIN IMMEDIATE;");
    try {
      db.exec(migration.sql);
      const insert = db.prepare(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      );
      insert.run(migration.version, migration.name, new Date().toISOString());
      db.exec("COMMIT;");
      currentVersion = Math.max(currentVersion, migration.version);
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback errors if SQLite already aborted the transaction.
      }
      const causeMessage = error instanceof Error ? error.message : String(error);
      throw new MigrationFailedError({
        migrationVersion: migration.version,
        migrationName: migration.name,
        previousSchemaVersion: currentVersion,
        causeMessage,
      });
    }
  }

  return currentVersion;
}
