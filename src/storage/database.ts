import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  HUB_ERROR_CODES,
  HubError,
  deriveAliasProjectId,
  normalizeAndValidateWorkspacePath,
  sanitizeDisplayText,
  sanitizeProjectAlias,
  validateProjectId,
  type ActiveProjectSummary,
  type HubTabId,
  type ProjectAuditEvent,
  type SelectableProject,
} from "../shared/index.js";
import { runMigrations, type Migration } from "./migrations.js";

export interface HubDatabaseOptions {
  extraMigrations?: readonly Migration[];
}

export interface SessionRecord {
  sessionId: string;
  activeProjectId: string | null;
  openCount: number;
  activeTab: HubTabId;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertWorkspaceProjectInput {
  workspacePath: string;
  projectAlias?: string;
}

export interface UpsertAliasProjectInput {
  projectAlias: string;
}

export interface TouchSessionOpenResult {
  session: SessionRecord;
  reusedExistingSession: boolean;
  stateVersion: number;
}

const VALID_TABS = new Set<HubTabId>([
  "overview",
  "colab",
  "flow",
  "aistudio",
  "tasks",
  "settings",
]);

export function normalizeHubTab(tab?: string | null): HubTabId {
  if (!tab) {
    return "overview";
  }
  const normalized = tab.trim().toLowerCase();
  if (normalized === "budget") {
    return "settings";
  }
  if (VALID_TABS.has(normalized as HubTabId)) {
    return normalized as HubTabId;
  }
  return "overview";
}

function normalizeTab(tab?: string): HubTabId {
  return normalizeHubTab(tab);
}

function tryResolveExistingDirectoryRealPath(rawPath: string): string | null {
  try {
    const stat = fs.statSync(rawPath);
    if (!stat.isDirectory()) {
      return null;
    }
    return fs.realpathSync(rawPath);
  } catch {
    return null;
  }
}

export class HubDatabase {
  private readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly dataDir: string | null;
  readonly schemaVersion: number;

  constructor(dataDir: string, options?: HubDatabaseOptions) {
    if (dataDir === ":memory:") {
      this.dbPath = ":memory:";
      this.dataDir = null;
      this.db = new DatabaseSync(":memory:");
    } else {
      fs.mkdirSync(dataDir, { recursive: true });
      this.dataDir = path.resolve(dataDir);
      this.dbPath = path.join(this.dataDir, "ai-hub.sqlite");
      this.db = new DatabaseSync(this.dbPath);
    }

    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.schemaVersion = runMigrations(this.db, {
      extraMigrations: options?.extraMigrations,
    });
  }

  close(): void {
    this.db.close();
  }

  getConnection(): DatabaseSync {
    return this.db;
  }

  getDataDir(): string | null {
    return this.dataDir;
  }

  getMetaValue(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM hub_meta WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMetaValue(key: string, value: string | null): void {
    this.runInTransaction((conn) => {
      if (value === null) {
        conn.prepare("DELETE FROM hub_meta WHERE key = ?").run(key);
      } else {
        conn
          .prepare(
            "INSERT INTO hub_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          )
          .run(key, value);
      }
    });
  }

  runInTransaction<T>(fn: (db: DatabaseSync) => T): T {
    const maxAttempts = 8;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let begun = false;
      try {
        this.db.exec("BEGIN IMMEDIATE;");
        begun = true;
        const result = fn(this.db);
        this.db.exec("COMMIT;");
        return result;
      } catch (error) {
        if (begun) {
          try {
            this.db.exec("ROLLBACK;");
          } catch {
            // Ignore secondary rollback error if SQLite already aborted the transaction.
          }
        }
        const msg = error instanceof Error ? error.message : String(error);
        if (!begun && /database is locked|SQLITE_BUSY/i.test(msg) && attempt < maxAttempts) {
          const sab = new SharedArrayBuffer(4);
          const arr = new Int32Array(sab);
          Atomics.wait(arr, 0, 0, 15 * attempt + Math.floor(Math.random() * 25));
          continue;
        }
        throw error;
      }
    }
    throw new Error("SQLite transaction retry limit exceeded");
  }

  getStateVersion(): number {
    const row = this.db
      .prepare("SELECT value FROM hub_meta WHERE key = 'state_version'")
      .get() as { value: string } | undefined;
    const parsed = row ? Number.parseInt(row.value, 10) : 1;
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
  }

  bumpStateVersionInTx(): number {
    const next = this.getStateVersion() + 1;
    this.db
      .prepare("INSERT INTO hub_meta (key, value) VALUES ('state_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(next));
    return next;
  }

  bumpStateVersion(): number {
    return this.runInTransaction(() => this.bumpStateVersionInTx());
  }

  getProjectWorkspaceRealPath(rawProjectId: string): string | null {
    const projectId = validateProjectId(rawProjectId);
    const row = this.db
      .prepare("SELECT workspace_real_path FROM projects WHERE project_id = ?")
      .get(projectId) as { workspace_real_path: string | null } | undefined;
    return row?.workspace_real_path ?? null;
  }

  updateProjectOutputDirLabelInTx(projectId: string, outputDirScope: string, now: string): void {
    const normalized = outputDirScope.endsWith("/") ? outputDirScope : `${outputDirScope}/`;
    this.db
      .prepare("UPDATE projects SET output_dir_label = ?, updated_at = ? WHERE project_id = ?")
      .run(normalized, now, projectId);
  }

  appendProjectEventInTx(
    projectId: string,
    eventType: string,
    summary: string,
    createdAt: string,
  ): void {
    const safeSummary = sanitizeDisplayText(summary, 200);
    const safeType = sanitizeDisplayText(eventType, 48);
    this.db
      .prepare(
        "INSERT INTO project_events (project_id, event_type, summary, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(projectId, safeType, safeSummary, createdAt);
  }

  upsertWorkspaceProject(input: UpsertWorkspaceProjectInput): ActiveProjectSummary {
    const parsed = normalizeAndValidateWorkspacePath(input.workspacePath);
    const alias = input.projectAlias
      ? sanitizeProjectAlias(input.projectAlias)
      : parsed.defaultAlias;
    const workspaceRealPath = tryResolveExistingDirectoryRealPath(input.workspacePath.trim());
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.db
        .prepare("SELECT project_id, alias, output_dir_label, workspace_real_path, created_at, updated_at FROM projects WHERE project_id = ?")
        .get(parsed.projectId) as
        | {
            project_id: string;
            alias: string;
            output_dir_label: string;
            workspace_real_path: string | null;
            created_at: string;
            updated_at: string;
          }
        | undefined;

      if (existing) {
        const nextAlias = input.projectAlias ? alias : existing.alias;
        const nextRealPath = workspaceRealPath ?? existing.workspace_real_path;
        this.db
          .prepare("UPDATE projects SET alias = ?, workspace_real_path = ?, updated_at = ? WHERE project_id = ?")
          .run(nextAlias, nextRealPath, now, parsed.projectId);
        this.bumpStateVersionInTx();
        this.db.exec("COMMIT;");
        return {
          projectId: existing.project_id,
          alias: nextAlias,
          outputDirLabel: existing.output_dir_label,
          createdAt: existing.created_at,
          updatedAt: now,
        };
      }

      const outputDirLabel = "AIHub/outputs/";
      this.db
        .prepare(
          "INSERT INTO projects (project_id, alias, workspace_fingerprint, workspace_real_path, output_dir_label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          parsed.projectId,
          alias,
          parsed.workspaceFingerprint,
          workspaceRealPath,
          outputDirLabel,
          now,
          now,
        );

      this.appendProjectEventInTx(
        parsed.projectId,
        "project_registered",
        `已登记工作区项目「${alias}」（输出目录：${outputDirLabel}）。`,
        now,
      );
      this.bumpStateVersionInTx();
      this.db.exec("COMMIT;");

      return {
        projectId: parsed.projectId,
        alias,
        outputDirLabel,
        createdAt: now,
        updatedAt: now,
      };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  upsertAliasProject(input: UpsertAliasProjectInput): ActiveProjectSummary {
    const alias = sanitizeProjectAlias(input.projectAlias);
    const projectId = deriveAliasProjectId(alias);
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.db
        .prepare("SELECT project_id, alias, output_dir_label, created_at, updated_at FROM projects WHERE project_id = ?")
        .get(projectId) as
        | {
            project_id: string;
            alias: string;
            output_dir_label: string;
            created_at: string;
            updated_at: string;
          }
        | undefined;

      if (existing) {
        this.db
          .prepare("UPDATE projects SET alias = ?, updated_at = ? WHERE project_id = ?")
          .run(alias, now, projectId);
        this.bumpStateVersionInTx();
        this.db.exec("COMMIT;");
        return {
          projectId: existing.project_id,
          alias,
          outputDirLabel: existing.output_dir_label,
          createdAt: existing.created_at,
          updatedAt: now,
        };
      }

      const outputDirLabel = "AIHub/outputs/";
      this.db
        .prepare(
          "INSERT INTO projects (project_id, alias, workspace_fingerprint, output_dir_label, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?)",
        )
        .run(projectId, alias, outputDirLabel, now, now);

      this.appendProjectEventInTx(
        projectId,
        "project_registered",
        `已通过别名登记项目「${alias}」（输出目录：${outputDirLabel}）。`,
        now,
      );
      this.bumpStateVersionInTx();
      this.db.exec("COMMIT;");

      return {
        projectId,
        alias,
        outputDirLabel,
        createdAt: now,
        updatedAt: now,
      };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  getProjectById(rawProjectId: string): ActiveProjectSummary | null {
    const projectId = validateProjectId(rawProjectId);
    const row = this.db
      .prepare("SELECT project_id, alias, output_dir_label, created_at, updated_at FROM projects WHERE project_id = ?")
      .get(projectId) as
      | {
          project_id: string;
          alias: string;
          output_dir_label: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return null;
    }
    return {
      projectId: row.project_id,
      alias: row.alias,
      outputDirLabel: row.output_dir_label,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listSelectableProjects(): SelectableProject[] {
    const rows = this.db
      .prepare("SELECT project_id, alias, updated_at FROM projects ORDER BY updated_at DESC, project_id ASC")
      .all() as Array<{ project_id: string; alias: string; updated_at: string }>;

    return rows.map((row) => ({
      projectId: row.project_id,
      alias: row.alias,
      updatedAt: row.updated_at,
    }));
  }

  getSession(sessionId: string): SessionRecord | null {
    const row = this.db
      .prepare(
        "SELECT session_id, active_project_id, open_count, active_tab, created_at, updated_at FROM sessions WHERE session_id = ?",
      )
      .get(sessionId) as
      | {
          session_id: string;
          active_project_id: string | null;
          open_count: number;
          active_tab: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return null;
    }
    return {
      sessionId: row.session_id,
      activeProjectId: row.active_project_id,
      openCount: Number(row.open_count),
      activeTab: normalizeTab(row.active_tab),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  touchSessionOpen(params: {
    sessionId: string;
    activeProjectId?: string | null;
    tab?: HubTabId;
    incrementOpenCount: boolean;
    eventSummary?: string;
  }): TouchSessionOpenResult {
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.getSession(params.sessionId);
      const reusedExistingSession = existing !== null && existing.openCount > 0;
      const nextProjectId =
        params.activeProjectId !== undefined
          ? params.activeProjectId
          : existing?.activeProjectId ?? null;
      const nextTab = params.tab ? normalizeHubTab(params.tab) : (existing?.activeTab ?? "overview");
      const nextOpenCount = existing
        ? existing.openCount + (params.incrementOpenCount ? 1 : 0)
        : params.incrementOpenCount
          ? 1
          : 0;

      if (existing) {
        this.db
          .prepare(
            "UPDATE sessions SET active_project_id = ?, open_count = ?, active_tab = ?, updated_at = ? WHERE session_id = ?",
          )
          .run(nextProjectId, nextOpenCount, nextTab, now, params.sessionId);
      } else {
        this.db
          .prepare(
            "INSERT INTO sessions (session_id, active_project_id, open_count, active_tab, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(params.sessionId, nextProjectId, nextOpenCount, nextTab, now, now);
      }

      if (nextProjectId && params.eventSummary) {
        this.appendProjectEventInTx(
          nextProjectId,
          params.incrementOpenCount ? "hub_opened" : "project_selected",
          params.eventSummary,
          now,
        );
      }

      const shouldBump =
        params.incrementOpenCount ||
        existing === null ||
        existing.activeProjectId !== nextProjectId ||
        existing.activeTab !== nextTab;

      const stateVersion = shouldBump ? this.bumpStateVersionInTx() : this.getStateVersion();
      this.db.exec("COMMIT;");

      return {
        session: {
          sessionId: params.sessionId,
          activeProjectId: nextProjectId,
          openCount: nextOpenCount,
          activeTab: nextTab,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        },
        reusedExistingSession,
        stateVersion,
      };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  selectSessionProject(sessionId: string, rawProjectId: string): {
    project: ActiveProjectSummary;
    session: SessionRecord;
    stateVersion: number;
  } {
    const project = this.getProjectById(rawProjectId);
    if (!project) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "指定的项目不存在或尚未登记。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请从当前可用项目列表中选择，或重新传入项目别名进行登记。",
      });
    }

    const result = this.touchSessionOpen({
      sessionId,
      activeProjectId: project.projectId,
      incrementOpenCount: false,
      eventSummary: `会话已切换至项目「${project.alias}」。`,
    });

    return {
      project,
      session: result.session,
      stateVersion: result.stateVersion,
    };
  }

  clearSessionProject(sessionId: string): {
    session: SessionRecord;
    stateVersion: number;
  } {
    const result = this.touchSessionOpen({
      sessionId,
      activeProjectId: null,
      incrementOpenCount: false,
    });
    return {
      session: result.session,
      stateVersion: result.stateVersion,
    };
  }

  appendProjectEvent(projectId: string, eventType: string, summary: string): number {
    const validId = validateProjectId(projectId);
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.appendProjectEventInTx(validId, eventType, summary, now);
      const nextVersion = this.bumpStateVersionInTx();
      this.db.exec("COMMIT;");
      return nextVersion;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  listProjectEvents(rawProjectId: string, limit = 10): ProjectAuditEvent[] {
    const projectId = validateProjectId(rawProjectId);
    const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = this.db
      .prepare(
        "SELECT id, event_type, summary, created_at FROM project_events WHERE project_id = ? ORDER BY id DESC LIMIT ?",
      )
      .all(projectId, boundedLimit) as Array<{
      id: number;
      event_type: string;
      summary: string;
      created_at: string;
    }>;

    return rows.map((row) => ({
      id: Number(row.id),
      eventType: row.event_type,
      summary: row.summary,
      createdAt: row.created_at,
    }));
  }
}
