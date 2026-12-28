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
];

export function runMigrations(db: DatabaseSync): number {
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

  for (const migration of HUB_MIGRATIONS) {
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
      db.exec("ROLLBACK;");
      throw error;
    }
  }

  return currentVersion;
}
