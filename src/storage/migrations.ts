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
