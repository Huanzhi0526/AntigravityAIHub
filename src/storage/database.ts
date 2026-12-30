import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  GLOBAL_TOOLBOX_ALIAS,
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  HubError,
  deriveAliasProjectId,
  isGlobalToolboxId,
  normalizeAndValidateWorkspacePath,
  sanitizeDisplayText,
  sanitizeProjectAlias,
  validateProjectId,
  type ActiveProjectSummary,
  type GlobalDraftDetail,
  type GlobalDraftStatus,
  type GlobalDraftSummary,
  type HubTabId,
  type PlatformId,
  type ProjectAuditEvent,
  type ProjectScopeKind,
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

export type GlobalDraftPlatform = PlatformId | "general";

export interface SaveGlobalDraftInput {
  draftId?: string;
  scopeId?: string;
  sessionId: string;
  callerRole: "panel" | "agent";
  /** R01 (#49): Optional account alias for strict cross-account draft isolation. */
  accountAlias?: string;
  platform?: GlobalDraftPlatform;
  toolId?: string;
  title: string;
  promptText: string;
  params?: Record<string, unknown>;
  attachments?: string[];
  sharedWithAgent?: boolean;
  status?: GlobalDraftStatus;
}

export interface ListGlobalDraftsParams {
  scopeId?: string;
  sessionId: string;
  callerRole: "panel" | "agent";
  /** R01 (#49): Optional account alias filter for strict cross-account draft isolation. */
  accountAlias?: string;
  includeClosed?: boolean;
  platform?: GlobalDraftPlatform;
}

export interface GlobalDraftLookupParams {
  draftId: string;
  scopeId?: string;
  sessionId: string;
  callerRole: "panel" | "agent";
  /** R01 (#49): Optional account alias filter for strict cross-account draft isolation. */
  accountAlias?: string;
}

const VALID_GLOBAL_DRAFT_PLATFORMS = new Set<GlobalDraftPlatform>([
  "colab",
  "flow",
  "aistudio",
  "general",
]);

function normalizeScopeKind(raw: string | null | undefined, projectId: string, hasFingerprint: boolean): ProjectScopeKind {
  if (isGlobalToolboxId(projectId) || raw === "global") {
    return "global";
  }
  if (raw === "workspace" || (raw !== "legacy_alias" && hasFingerprint)) {
    return "workspace";
  }
  return "legacy_alias";
}

function normalizeGlobalDraftPlatform(raw?: string): GlobalDraftPlatform {
  if (raw && VALID_GLOBAL_DRAFT_PLATFORMS.has(raw as GlobalDraftPlatform)) {
    return raw as GlobalDraftPlatform;
  }
  return "general";
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore invalid json
  }
  return {};
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    // ignore invalid json
  }
  return [];
}

function makePromptPreview(promptText: string, maxLen = 96): string {
  const compact = promptText.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) {
    return compact;
  }
  return `${compact.slice(0, maxLen - 1)}…`;
}

function normalizeDraftAccountAlias(raw?: string | null): string {
  if (!raw) return "";
  const cleaned = sanitizeDisplayText(raw, 64).trim();
  if (!cleaned || cleaned === "未绑定" || cleaned === "未知") {
    return "";
  }
  return cleaned;
}

interface GlobalDraftRow {
  draft_id: string;
  scope_id: string;
  session_id: string;
  account_alias?: string;
  platform: string;
  tool_id: string;
  title: string;
  prompt_text: string;
  params_json: string;
  attachments_json: string;
  shared_with_agent: number;
  status: string;
  created_at: string;
  updated_at: string;
}

function mapGlobalDraftSummary(row: GlobalDraftRow): GlobalDraftSummary {
  const attachments = safeParseStringArray(row.attachments_json);
  const alias = row.account_alias ? row.account_alias.trim() : "";
  return {
    draftId: row.draft_id,
    scopeId: row.scope_id,
    sessionId: row.session_id,
    ...(alias ? { accountAlias: alias } : {}),
    platform: normalizeGlobalDraftPlatform(row.platform),
    toolId: row.tool_id || "general",
    title: row.title,
    promptPreview: makePromptPreview(row.prompt_text),
    attachmentCount: attachments.length,
    sharedWithAgent: Number(row.shared_with_agent) === 1,
    status: row.status === "closed" ? "closed" : "open",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapGlobalDraftDetail(row: GlobalDraftRow): GlobalDraftDetail {
  const attachments = safeParseStringArray(row.attachments_json);
  return {
    ...mapGlobalDraftSummary(row),
    promptText: row.prompt_text,
    params: safeParseJsonObject(row.params_json),
    attachments,
  };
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
    this.ensureGlobalToolboxProject();
    this.ensureGlobalDraftAccountColumn();
  }

  /** R01 (#49): Idempotent column bootstrap for account-isolated global drafts (no migration bump). */
  private ensureGlobalDraftAccountColumn(): void {
    const cols = this.db
      .prepare("PRAGMA table_info(global_drafts)")
      .all() as Array<{ name: string }>;
    if (cols.length > 0 && !cols.some((c) => c.name === "account_alias")) {
      this.db.exec("ALTER TABLE global_drafts ADD COLUMN account_alias TEXT NOT NULL DEFAULT '';");
    }
  }

  ensureGlobalToolboxProject(): ActiveProjectSummary {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO projects (
          project_id,
          alias,
          workspace_fingerprint,
          workspace_real_path,
          output_dir_label,
          scope_kind,
          created_at,
          updated_at
        ) VALUES (?, ?, NULL, NULL, 'AIHub/outputs/', 'global', ?, ?)`,
      )
      .run(GLOBAL_TOOLBOX_PROJECT_ID, GLOBAL_TOOLBOX_ALIAS, now, now);

    const row = this.db
      .prepare(
        "SELECT project_id, alias, output_dir_label, workspace_fingerprint, scope_kind, created_at, updated_at FROM projects WHERE project_id = ?",
      )
      .get(GLOBAL_TOOLBOX_PROJECT_ID) as {
      project_id: string;
      alias: string;
      output_dir_label: string;
      workspace_fingerprint: string | null;
      scope_kind: string | null;
      created_at: string;
      updated_at: string;
    };

    return {
      projectId: row.project_id,
      alias: row.alias,
      outputDirLabel: row.output_dir_label,
      scopeKind: normalizeScopeKind(row.scope_kind, row.project_id, row.workspace_fingerprint !== null),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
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
          scopeKind: "workspace",
          createdAt: existing.created_at,
          updatedAt: now,
        };
      }

      const outputDirLabel = "AIHub/outputs/";
      this.db
        .prepare(
          "INSERT INTO projects (project_id, alias, workspace_fingerprint, workspace_real_path, output_dir_label, scope_kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'workspace', ?, ?)",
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
        scopeKind: "workspace",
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
          scopeKind: "legacy_alias",
          createdAt: existing.created_at,
          updatedAt: now,
        };
      }

      const outputDirLabel = "AIHub/outputs/";
      this.db
        .prepare(
          "INSERT INTO projects (project_id, alias, workspace_fingerprint, output_dir_label, scope_kind, created_at, updated_at) VALUES (?, ?, NULL, ?, 'legacy_alias', ?, ?)",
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
        scopeKind: "legacy_alias",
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
      .prepare(
        "SELECT project_id, alias, output_dir_label, workspace_fingerprint, scope_kind, created_at, updated_at FROM projects WHERE project_id = ?",
      )
      .get(projectId) as
      | {
          project_id: string;
          alias: string;
          output_dir_label: string;
          workspace_fingerprint: string | null;
          scope_kind: string | null;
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
      scopeKind: normalizeScopeKind(row.scope_kind, row.project_id, row.workspace_fingerprint !== null),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listLegacyProjects(): SelectableProject[] {
    const rows = this.db
      .prepare(
        "SELECT project_id, alias, workspace_fingerprint, scope_kind, updated_at FROM projects WHERE project_id != ? ORDER BY updated_at DESC, project_id ASC",
      )
      .all(GLOBAL_TOOLBOX_PROJECT_ID) as Array<{
      project_id: string;
      alias: string;
      workspace_fingerprint: string | null;
      scope_kind: string | null;
      updated_at: string;
    }>;

    return rows.map((row) => ({
      projectId: row.project_id,
      alias: row.alias,
      updatedAt: row.updated_at,
      scopeKind: normalizeScopeKind(row.scope_kind, row.project_id, row.workspace_fingerprint !== null),
    }));
  }

  listSelectableProjects(): SelectableProject[] {
    return this.listLegacyProjects();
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

  saveGlobalDraft(input: SaveGlobalDraftInput): GlobalDraftDetail {
    const scopeId = input.scopeId ? validateProjectId(input.scopeId) : GLOBAL_TOOLBOX_PROJECT_ID;
    const sessionId = sanitizeDisplayText(input.sessionId, 64) || "session_primary";
    const accountAlias = normalizeDraftAccountAlias(input.accountAlias);
    const title = sanitizeDisplayText(input.title, 160);
    if (!title) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "全局草稿标题不能为空。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请填写草稿标题后重新保存。",
      });
    }
    const promptText = input.promptText.trim();
    if (!promptText || promptText.length > 20_000) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "全局草稿正文不能为空且不超过 20000 字符。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请填写有效的草稿正文后重试。",
      });
    }

    const platform = normalizeGlobalDraftPlatform(input.platform);
    const toolId = sanitizeDisplayText(input.toolId ?? "general", 64) || "general";
    const paramsJson = JSON.stringify(input.params ?? {});
    const safeAttachments = (input.attachments ?? [])
      .map((item) => sanitizeDisplayText(item, 240))
      .filter((item) => item.length > 0)
      .slice(0, 20);
    const attachmentsJson = JSON.stringify(safeAttachments);
    const sharedFlag = input.sharedWithAgent ? 1 : 0;
    const status: GlobalDraftStatus = input.status === "closed" ? "closed" : "open";
    const now = new Date().toISOString();

    const rawDraftId = input.draftId?.trim();
    if (rawDraftId && !/^[a-zA-Z0-9._:-]{3,64}$/.test(rawDraftId)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "无效的全局草稿编号格式。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请留空以自动生成编号，或传入有效的草稿编号。",
      });
    }

    return this.runInTransaction((conn) => {
      if (rawDraftId) {
        const existing = conn
          .prepare("SELECT * FROM global_drafts WHERE draft_id = ? AND scope_id = ?")
          .get(rawDraftId, scopeId) as GlobalDraftRow | undefined;
        if (existing) {
          const existingAccount = normalizeDraftAccountAlias(existing.account_alias);
          const accountMatched = existingAccount === accountAlias;
          const accessible =
            accountMatched &&
            (input.callerRole === "agent"
              ? Number(existing.shared_with_agent) === 1
              : existing.session_id === sessionId || Number(existing.shared_with_agent) === 1);
          if (!accessible) {
            throw new HubError({
              code: HUB_ERROR_CODES.DRAFT_NOT_FOUND,
              message: "未找到指定的全局草稿或无权访问。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请仅访问当前账号、当前会话或已显式共享的草稿。",
            });
          }
          const nextShared =
            input.sharedWithAgent !== undefined
              ? sharedFlag
              : Number(existing.shared_with_agent);
          const nextStatus: GlobalDraftStatus = input.status ?? (existing.status === "closed" ? "closed" : "open");
          conn
            .prepare(
              `UPDATE global_drafts
               SET platform = ?, tool_id = ?, title = ?, prompt_text = ?, params_json = ?, attachments_json = ?, shared_with_agent = ?, status = ?, updated_at = ?
               WHERE draft_id = ? AND scope_id = ? AND COALESCE(account_alias, '') = ?`,
            )
            .run(
              platform,
              toolId,
              title,
              promptText,
              paramsJson,
              attachmentsJson,
              nextShared,
              nextStatus,
              now,
              rawDraftId,
              scopeId,
              accountAlias,
            );
          this.bumpStateVersionInTx();
          const updated = conn
            .prepare("SELECT * FROM global_drafts WHERE draft_id = ? AND scope_id = ?")
            .get(rawDraftId, scopeId) as unknown as GlobalDraftRow;
          return mapGlobalDraftDetail(updated);
        }
      }

      const draftId = rawDraftId || `gdraft_${crypto.randomBytes(6).toString("hex")}`;
      conn
        .prepare(
          `INSERT INTO global_drafts (
            draft_id, scope_id, session_id, account_alias, platform, tool_id, title, prompt_text,
            params_json, attachments_json, shared_with_agent, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          draftId,
          scopeId,
          sessionId,
          accountAlias,
          platform,
          toolId,
          title,
          promptText,
          paramsJson,
          attachmentsJson,
          sharedFlag,
          status,
          now,
          now,
        );
      this.bumpStateVersionInTx();
      const inserted = conn
        .prepare("SELECT * FROM global_drafts WHERE draft_id = ? AND scope_id = ?")
        .get(draftId, scopeId) as unknown as GlobalDraftRow;
      return mapGlobalDraftDetail(inserted);
    });
  }

  listGlobalDrafts(params: ListGlobalDraftsParams): GlobalDraftSummary[] {
    const scopeId = params.scopeId ? validateProjectId(params.scopeId) : GLOBAL_TOOLBOX_PROJECT_ID;
    const sessionId = sanitizeDisplayText(params.sessionId, 64) || "session_primary";
    const accountAlias = normalizeDraftAccountAlias(params.accountAlias);
    const conditions: string[] = ["scope_id = ?", "COALESCE(account_alias, '') = ?"];
    const args: Array<string | number> = [scopeId, accountAlias];

    if (params.callerRole === "agent") {
      conditions.push("shared_with_agent = 1");
    } else {
      conditions.push("(session_id = ? OR shared_with_agent = 1)");
      args.push(sessionId);
    }

    if (!params.includeClosed) {
      conditions.push("status = 'open'");
    }
    if (params.platform) {
      conditions.push("platform = ?");
      args.push(normalizeGlobalDraftPlatform(params.platform));
    }

    const sql = `SELECT * FROM global_drafts WHERE ${conditions.join(" AND ")} ORDER BY updated_at DESC, draft_id ASC`;
    const rows = this.db.prepare(sql).all(...args) as unknown as GlobalDraftRow[];
    return rows.map(mapGlobalDraftSummary);
  }

  getGlobalDraft(params: GlobalDraftLookupParams): GlobalDraftDetail | null {
    const scopeId = params.scopeId ? validateProjectId(params.scopeId) : GLOBAL_TOOLBOX_PROJECT_ID;
    const sessionId = sanitizeDisplayText(params.sessionId, 64) || "session_primary";
    const accountAlias = normalizeDraftAccountAlias(params.accountAlias);
    const draftId = params.draftId.trim();
    if (!draftId) {
      return null;
    }

    const sql =
      params.callerRole === "agent"
        ? "SELECT * FROM global_drafts WHERE draft_id = ? AND scope_id = ? AND COALESCE(account_alias, '') = ? AND shared_with_agent = 1"
        : "SELECT * FROM global_drafts WHERE draft_id = ? AND scope_id = ? AND COALESCE(account_alias, '') = ? AND (session_id = ? OR shared_with_agent = 1)";
    const row =
      params.callerRole === "agent"
        ? (this.db.prepare(sql).get(draftId, scopeId, accountAlias) as GlobalDraftRow | undefined)
        : (this.db.prepare(sql).get(draftId, scopeId, accountAlias, sessionId) as GlobalDraftRow | undefined);

    return row ? mapGlobalDraftDetail(row) : null;
  }

  closeGlobalDraft(params: GlobalDraftLookupParams): GlobalDraftDetail | null {
    const scopeId = params.scopeId ? validateProjectId(params.scopeId) : GLOBAL_TOOLBOX_PROJECT_ID;
    const sessionId = sanitizeDisplayText(params.sessionId, 64) || "session_primary";
    const accountAlias = normalizeDraftAccountAlias(params.accountAlias);
    const draftId = params.draftId.trim();
    if (!draftId) {
      return null;
    }
    const now = new Date().toISOString();

    return this.runInTransaction((conn) => {
      const sql =
        params.callerRole === "agent"
          ? "SELECT * FROM global_drafts WHERE draft_id = ? AND scope_id = ? AND COALESCE(account_alias, '') = ? AND shared_with_agent = 1"
          : "SELECT * FROM global_drafts WHERE draft_id = ? AND scope_id = ? AND COALESCE(account_alias, '') = ? AND (session_id = ? OR shared_with_agent = 1)";
      const existing =
        params.callerRole === "agent"
          ? (conn.prepare(sql).get(draftId, scopeId, accountAlias) as GlobalDraftRow | undefined)
          : (conn.prepare(sql).get(draftId, scopeId, accountAlias, sessionId) as GlobalDraftRow | undefined);

      if (!existing) {
        return null;
      }

      conn
        .prepare(
          "UPDATE global_drafts SET status = 'closed', updated_at = ? WHERE draft_id = ? AND scope_id = ? AND COALESCE(account_alias, '') = ?",
        )
        .run(now, draftId, scopeId, accountAlias);
      this.bumpStateVersionInTx();
      const updated = conn
        .prepare("SELECT * FROM global_drafts WHERE draft_id = ? AND scope_id = ?")
        .get(draftId, scopeId) as unknown as GlobalDraftRow;
      return mapGlobalDraftDetail(updated);
    });
  }
}
