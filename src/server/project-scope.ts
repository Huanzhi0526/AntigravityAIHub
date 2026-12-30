import {
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  HubError,
  isGlobalToolboxId,
  validateProjectId,
  type ActiveProjectSummary,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";

export const DEFAULT_SESSION_ID = "session_primary";

export type RequestProjectScopeSource =
  | "explicit_project"
  | "explicit_global"
  | "session_project"
  | "session_global"
  | "global_default";

export interface ResolvedRequestScope {
  sessionId: string;
  project: ActiveProjectSummary;
  projectId: string;
  source: RequestProjectScopeSource;
  reusedExistingSession: boolean;
}

export function normalizeRequestSessionId(raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return DEFAULT_SESSION_ID;
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 64);
  return safe.length > 0 ? safe : DEFAULT_SESSION_ID;
}

/**
 * Single authoritative resolver for request project scope across both panel and Agent entry points.
 *
 * Resolution priority (Issue #81 Stage 01):
 * 1. Explicit `projectId` (`input.projectId !== undefined`):
 *    - Empty/malformed ID -> throws `INVALID_INPUT`.
 *    - Global Toolbox ID (`proj_000000000000`) -> resolves Global (`explicit_global`).
 *    - Registered project ID -> resolves that project (`explicit_project`).
 *    - Missing project ID -> throws `PROJECT_NOT_FOUND` (never silently falls back!).
 * 2. Active session binding (`sessions.active_project_id`):
 *    - Global Toolbox ID -> resolves Global (`session_global`).
 *    - Registered project ID -> resolves that project (`session_project`).
 *    - Stale/deleted project ID -> throws `PROJECT_NOT_FOUND` (never silently reroutes!).
 * 3. Unbound session -> resolves Global Toolbox (`global_default`).
 *
 * Never mutates `sessions.active_project_id` on query or action calls.
 */
export function resolveRequestProjectScope(
  db: HubDatabase,
  input: { projectId?: string | null; sessionId?: string | null },
): ResolvedRequestScope {
  const sessionId = normalizeRequestSessionId(input.sessionId);
  const existingSession = db.getSession(sessionId);
  const reusedExistingSession = Boolean(existingSession);

  if (input.projectId !== undefined && input.projectId !== null) {
    const trimmed = input.projectId.trim();
    if (!trimmed) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "项目标识为空，拒绝静默切换到其他项目或全局工具箱。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请传入有效的已登记 projectId，或省略 projectId 以沿用当前会话选择。",
      });
    }
    const validId = validateProjectId(trimmed);
    if (isGlobalToolboxId(validId)) {
      const globalProj = db.ensureGlobalToolboxProject();
      return {
        sessionId,
        project: globalProj,
        projectId: globalProj.projectId,
        source: "explicit_global",
        reusedExistingSession,
      };
    }
    const found = db.getProjectById(validId);
    if (!found) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: `未找到指定的项目（${validId}），未切换或读取其他项目数据。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请从已登记项目列表中选择有效项目，或显式选择全局工具箱。",
      });
    }
    return {
      sessionId,
      project: found,
      projectId: found.projectId,
      source: "explicit_project",
      reusedExistingSession,
    };
  }

  const sessionProjectId = existingSession?.activeProjectId ?? null;
  if (sessionProjectId) {
    if (isGlobalToolboxId(sessionProjectId)) {
      const globalProj = db.ensureGlobalToolboxProject();
      return {
        sessionId,
        project: globalProj,
        projectId: globalProj.projectId,
        source: "session_global",
        reusedExistingSession,
      };
    }
    const bound = db.getProjectById(sessionProjectId);
    if (!bound) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: `当前会话关联的项目（${sessionProjectId}）已失效或不存在，拒绝静默改投全局工具箱。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请重新选择有效的已登记项目，或显式返回全局工具箱。",
      });
    }
    return {
      sessionId,
      project: bound,
      projectId: bound.projectId,
      source: "session_project",
      reusedExistingSession,
    };
  }

  const globalProj = db.ensureGlobalToolboxProject();
  return {
    sessionId,
    project: globalProj,
    projectId: globalProj.projectId,
    source: "global_default",
    reusedExistingSession,
  };
}

/**
 * Enforce strict by-ID resource ownership within the resolved project scope.
 * Passing a resource ID from another project MUST be rejected explicitly.
 */
export function assertResourceProjectOwnership(
  actualProjectId: string | null | undefined,
  expectedProjectId: string,
  resourceLabel: string,
): void {
  const actual = actualProjectId?.trim() || "";
  const expected = expectedProjectId.trim();
  if (!actual || actual !== expected) {
    throw new HubError({
      code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
      message: `无权在当前项目访问或操作其他项目的${resourceLabel}（归属不匹配）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请先切换到该${resourceLabel}所属项目，或使用当前项目下的资源编号。`,
    });
  }
}

export function isExplicitGlobalScopeId(projectId: string | null | undefined): boolean {
  return Boolean(projectId && projectId.trim() === GLOBAL_TOOLBOX_PROJECT_ID);
}
