import type { DatabaseSync } from "node:sqlite";

export function isProjectDispatchPaused(conn: DatabaseSync, projectId: string): boolean {
  if (!conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_dispatch_controls'").get()) {
    return false;
  }
  const row = conn
    .prepare("SELECT dispatch_paused FROM project_dispatch_controls WHERE project_id = ?")
    .get(projectId) as { dispatch_paused: number } | undefined;
  return Boolean(row && Number(row.dispatch_paused) === 1);
}
