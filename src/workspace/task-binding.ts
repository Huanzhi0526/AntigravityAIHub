import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isPathInsideRealDir,
  isSensitiveFilePath,
  normalizeAndValidateOutputDirScope,
} from "../policy/security.js";
import {
  HUB_ERROR_CODES,
  HubError,
  normalizeAndValidateWorkspacePath,
  sanitizeDisplayText,
  validateProjectId,
  type HubErrorCode,
  type PlatformId,
  type TaskWorkspaceBindingInput,
  type TaskWorkspaceBindingView,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import {
  ensureWorkspaceSchema,
  mapTaskWorkspaceBindingRow,
  parseStoredAllowedInputs,
  type StoredAllowedInputEntry,
  type TaskWorkspaceBindingRow,
} from "./schema.js";
import {
  assertNoSymlinkSegmentsUnderRoot,
  assertSafeLocalPathShape,
  fingerprintPath,
} from "./storage-manager.js";

function sanitizeTaskRefSegment(raw: string): string {
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
  return safe || `task_${crypto.randomBytes(4).toString("hex")}`;
}

export interface ValidatedTaskWorkspaceBindingDraft {
  workspaceAlias: string;
  workspaceFingerprint: string;
  workspaceRealPath: string;
  allowedInputs: StoredAllowedInputEntry[];
  outputSubdir: string;
  targetAccountAlias: string | null;
  targetPlatform: PlatformId | "multi" | null;
}

export function validateTaskWorkspaceBindingInput(params: {
  input: TaskWorkspaceBindingInput;
  taskRef?: string;
  targetAccountAlias?: string | null;
  targetPlatform?: PlatformId | "multi" | null;
}): ValidatedTaskWorkspaceBindingDraft {
  const { input } = params;
  const parsedWs = normalizeAndValidateWorkspacePath(input.workspacePath);
  const trimmedWs = input.workspacePath.trim();

  const rawSensitiveWs = isSensitiveFilePath(trimmedWs);
  if (rawSensitiveWs.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `拒绝将敏感目录绑定为任务工作区：${rawSensitiveWs.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择独立的非敏感项目工作区目录。",
    });
  }

  let wsLstat: fs.Stats;
  try {
    wsLstat = fs.lstatSync(trimmedWs);
  } catch {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "指定的工作区目录不存在或无法访问。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请确认工作区目录路径真实存在且可读。",
    });
  }

  if (wsLstat.isSymbolicLink() || !wsLstat.isDirectory()) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "拒绝将软链接或非目录路径绑定为任务工作区。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请直接绑定真实的本地实体工作区目录。",
    });
  }

  const wsRealPath = fs.realpathSync(trimmedWs);
  const realSensitiveWs = isSensitiveFilePath(wsRealPath);
  if (realSensitiveWs.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `工作区真实路径命中敏感规则：${realSensitiveWs.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择非敏感的工作区目录。",
    });
  }

  const defaultTaskRef = sanitizeTaskRefSegment(
    params.taskRef ?? `task_${crypto.randomBytes(4).toString("hex")}`,
  );
  const rawOutputSubdir = input.outputSubdir?.trim()
    ? input.outputSubdir.trim()
    : `AIHub/outputs/${defaultTaskRef}`;
  const normalizedOutput = normalizeAndValidateOutputDirScope(rawOutputSubdir, wsRealPath);
  const outputSubdir = normalizedOutput.endsWith("/") ? normalizedOutput : `${normalizedOutput}/`;

  // Also ensure full resolved output dir has zero symlink escapes inside workspace
  const fullOutputTarget = path.join(wsRealPath, ...normalizedOutput.split("/"));
  assertNoSymlinkSegmentsUnderRoot(wsRealPath, fullOutputTarget, "任务输出子目录");

  const allowedInputs: StoredAllowedInputEntry[] = [];
  const rawInputs = input.allowedInputPaths ?? [];
  for (const rawInput of rawInputs) {
    const trimmed = rawInput.trim();
    if (!trimmed) continue;

    if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "任务输入范围包含非法控制字符，已拒绝。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请提供合法的文件或子目录路径。",
      });
    }
    if (!/^[A-Za-z]:[\\/]/.test(trimmed) && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "任务输入范围不接受 URL 或协议链接。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅传入工作区内的本地文件或目录。",
      });
    }
    if (trimmed.split(/[\\/]+/).includes("..")) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "任务输入范围包含上级目录穿越（..），已拦截。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅选择工作区内部的安全路径。",
      });
    }

    const isAbs = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("/");
    const candidatePath = isAbs
      ? assertSafeLocalPathShape(trimmed, "任务允许输入路径")
      : path.resolve(wsRealPath, ...trimmed.split(/[\\/]+/).filter(Boolean));

    const sensitiveCheck = isSensitiveFilePath(candidatePath);
    if (sensitiveCheck.sensitive) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: `任务输入范围命中敏感文件规则，已拦截：${sensitiveCheck.reason}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "严禁将凭据、私钥、Cookie 或 .env 文件加入任务外发范围。",
      });
    }

    // Strict segment-by-segment symlink escape check inside workspace boundary
    assertNoSymlinkSegmentsUnderRoot(wsRealPath, candidatePath, "任务允许输入路径");

    let itemLstat: fs.Stats;
    try {
      itemLstat = fs.lstatSync(candidatePath);
    } catch {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `任务输入路径不存在或无法访问（${sanitizeDisplayText(path.basename(candidatePath), 48)}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认输入文件或目录真实存在于绑定工作区内。",
      });
    }

    if (itemLstat.isSymbolicLink()) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "拒绝将软链接/联接（symlink/junction）加入任务允许输入范围。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请直接指向工作区内的真实文件或目录。",
      });
    }

    const itemReal = fs.realpathSync(candidatePath);
    if (!isPathInsideRealDir(itemReal, wsRealPath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "任务输入路径经 realpath 解析后越界指向工作区之外，已拦截。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅授权真正位于当前绑定工作区内的文件或目录。",
      });
    }

    const realSensitive = isSensitiveFilePath(itemReal);
    if (realSensitive.sensitive) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: `任务输入真实路径命中敏感规则，已拦截：${realSensitive.reason}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除敏感文件或目录。",
      });
    }

    const rel = path.relative(wsRealPath, itemReal).split(path.sep).join("/");
    const label = sanitizeDisplayText(rel ? `<workspace>/${rel}` : "<workspace>", 120);
    allowedInputs.push({
      realPath: itemReal,
      label,
      kind: itemLstat.isDirectory() ? "dir" : "file",
      fingerprint: fingerprintPath(itemReal),
    });
  }

  const targetAccountAlias =
    input.targetAccountAlias?.trim() || params.targetAccountAlias?.trim() || null;
  const targetPlatform = input.targetPlatform ?? params.targetPlatform ?? null;

  return {
    workspaceAlias: parsedWs.defaultAlias,
    workspaceFingerprint: parsedWs.workspaceFingerprint,
    workspaceRealPath: wsRealPath,
    allowedInputs,
    outputSubdir,
    targetAccountAlias: targetAccountAlias ? sanitizeDisplayText(targetAccountAlias, 64) : null,
    targetPlatform,
  };
}

export function validateStepInputAgainstDraft(
  draft: ValidatedTaskWorkspaceBindingDraft,
  rawFilePath: string,
): { allowed: boolean; code?: HubErrorCode; label: string; reason: string } {
  const fallbackLabel = sanitizeDisplayText(
    path.basename(rawFilePath.trim().replace(/[\\/]+$/, "")) || "input",
    64,
  );
  const trimmed = rawFilePath.trim();
  if (!trimmed) {
    return {
      allowed: false,
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      label: fallbackLabel,
      reason: "输入路径为空，已拦截。",
    };
  }
  const sensitiveRaw = isSensitiveFilePath(trimmed);
  if (sensitiveRaw.sensitive) {
    return {
      allowed: false,
      code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      label: fallbackLabel,
      reason: `敏感文件禁止外发：${sensitiveRaw.reason}。`,
    };
  }

  if (trimmed.split(/[\\/]+/).includes("..")) {
    return {
      allowed: false,
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      label: fallbackLabel,
      reason: "输入路径包含上级目录穿越（..），已拦截。",
    };
  }

  const isAbs = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("/");
  const candidate = isAbs
    ? trimmed
    : path.resolve(draft.workspaceRealPath, ...trimmed.split(/[\\/]+/).filter(Boolean));

  // Verify candidate stays inside workspace without symlink escape
  try {
    assertNoSymlinkSegmentsUnderRoot(draft.workspaceRealPath, candidate, "步骤输入文件");
  } catch (err) {
    return {
      allowed: false,
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      label: fallbackLabel,
      reason: err instanceof Error ? err.message : "输入文件越界或经软链接逃逸，已拦截。",
    };
  }

  let realPath: string;
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      return {
        allowed: false,
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        label: fallbackLabel,
        reason: "拒绝外发软链接文件（防止链接逃逸）。",
      };
    }
    realPath = fs.realpathSync(candidate);
  } catch {
    return {
      allowed: false,
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      label: fallbackLabel,
      reason: "输入文件不存在或无法读取真实路径。",
    };
  }

  const sensitiveReal = isSensitiveFilePath(realPath);
  if (sensitiveReal.sensitive) {
    return {
      allowed: false,
      code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      label: fallbackLabel,
      reason: `真实路径命中敏感规则，已拦截：${sensitiveReal.reason}。`,
    };
  }

  if (!isPathInsideRealDir(realPath, draft.workspaceRealPath)) {
    return {
      allowed: false,
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      label: fallbackLabel,
      reason: "输入文件超出绑定工作区范围，禁止未经授权外发。",
    };
  }

  if (draft.allowedInputs.length === 0) {
    return {
      allowed: false,
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      label: fallbackLabel,
      reason: "当前任务关联未显式授权任何输入文件或目录，禁止外发工作区文件。",
    };
  }

  for (const allowed of draft.allowedInputs) {
    if (isPathInsideRealDir(realPath, allowed.realPath)) {
      const rel = path.relative(draft.workspaceRealPath, realPath).split(path.sep).join("/");
      return {
        allowed: true,
        label: sanitizeDisplayText(`<workspace>/${rel}`, 120),
        reason: `位于本任务显式授权范围「${allowed.label}」内。`,
      };
    }
  }

  return {
    allowed: false,
    code: HUB_ERROR_CODES.PATH_FORBIDDEN,
    label: fallbackLabel,
    reason: "输入文件不在本任务显式授权的输入清单内，已拦截未经授权外发。",
  };
}

export function buildPreviewTaskWorkspaceBindingView(params: {
  projectId: string;
  planId?: string | null;
  jobId?: string | null;
  draft: ValidatedTaskWorkspaceBindingDraft;
  nowIso?: string;
}): TaskWorkspaceBindingView {
  const projectId = validateProjectId(params.projectId);
  const nowIso = params.nowIso ?? new Date().toISOString();
  return mapTaskWorkspaceBindingRow({
    binding_id: `twb_prev_${crypto.randomBytes(6).toString("hex")}`,
    project_id: projectId,
    plan_id: params.planId ?? null,
    job_id: params.jobId ?? null,
    workspace_alias: params.draft.workspaceAlias,
    workspace_fingerprint: params.draft.workspaceFingerprint,
    workspace_real_path: params.draft.workspaceRealPath,
    allowed_input_paths_json: JSON.stringify(params.draft.allowedInputs),
    output_subdir: params.draft.outputSubdir,
    target_account_alias: params.draft.targetAccountAlias,
    target_platform: params.draft.targetPlatform,
    status: "active",
    revoked_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  });
}

export function persistTaskWorkspaceBinding(params: {
  db: HubDatabase;
  projectId: string;
  planId?: string | null;
  jobId?: string | null;
  draft: ValidatedTaskWorkspaceBindingDraft;
  nowIso?: string;
}): TaskWorkspaceBindingView {
  ensureWorkspaceSchema(params.db);
  const projectId = validateProjectId(params.projectId);
  const bindingId = `twb_${crypto.randomBytes(6).toString("hex")}`;
  const nowIso = params.nowIso ?? new Date().toISOString();

  return params.db.runInTransaction((conn) => {
    conn
      .prepare(
        `INSERT INTO task_workspace_bindings (
          binding_id, project_id, plan_id, job_id, workspace_alias, workspace_fingerprint,
          workspace_real_path, allowed_input_paths_json, output_subdir, target_account_alias,
          target_platform, status, revoked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`,
      )
      .run(
        bindingId,
        projectId,
        params.planId ?? null,
        params.jobId ?? null,
        params.draft.workspaceAlias,
        params.draft.workspaceFingerprint,
        params.draft.workspaceRealPath,
        JSON.stringify(params.draft.allowedInputs),
        params.draft.outputSubdir,
        params.draft.targetAccountAlias,
        params.draft.targetPlatform,
        nowIso,
        nowIso,
      );

    // If linked to a plan, stamp taskWorkspaceBinding into task_plans.plan_json so snapshots display it immediately
    const row = conn
      .prepare("SELECT * FROM task_workspace_bindings WHERE binding_id = ?")
      .get(bindingId) as unknown as TaskWorkspaceBindingRow;
    const view = mapTaskWorkspaceBindingRow(row);

    if (params.planId) {
      const planRow = conn
        .prepare("SELECT plan_json FROM task_plans WHERE plan_id = ? AND project_id = ?")
        .get(params.planId, projectId) as { plan_json: string } | undefined;
      if (planRow) {
        try {
          const parsedPlan = JSON.parse(planRow.plan_json) as Record<string, unknown>;
          parsedPlan.taskWorkspaceBinding = view;
          conn
            .prepare("UPDATE task_plans SET plan_json = ? WHERE plan_id = ? AND project_id = ?")
            .run(JSON.stringify(parsedPlan), params.planId, projectId);
        } catch {
          // ignore malformed legacy json
        }
      }
    }

    params.db.bumpStateVersionInTx();
    return view;
  });
}

export function attachBindingToJob(
  db: HubDatabase,
  projectId: string,
  planId: string,
  jobId: string,
): TaskWorkspaceBindingView | null {
  ensureWorkspaceSchema(db);
  const validProj = validateProjectId(projectId);
  const nowIso = new Date().toISOString();
  return db.runInTransaction((conn) => {
    const existing = conn
      .prepare(
        `SELECT * FROM task_workspace_bindings
         WHERE project_id = ? AND plan_id = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(validProj, planId) as TaskWorkspaceBindingRow | undefined;
    if (!existing) return null;
    conn
      .prepare(
        "UPDATE task_workspace_bindings SET job_id = ?, updated_at = ? WHERE binding_id = ?",
      )
      .run(jobId, nowIso, existing.binding_id);
    db.bumpStateVersionInTx();
    const updated = conn
      .prepare("SELECT * FROM task_workspace_bindings WHERE binding_id = ?")
      .get(existing.binding_id) as unknown as TaskWorkspaceBindingRow;
    return mapTaskWorkspaceBindingRow(updated);
  });
}

export function getTaskWorkspaceBinding(
  db: HubDatabase,
  projectId: string,
  lookup: { bindingId?: string; planId?: string; jobId?: string },
): TaskWorkspaceBindingView | null {
  ensureWorkspaceSchema(db);
  const validProj = validateProjectId(projectId);
  const conn = db.getConnection();
  let row: TaskWorkspaceBindingRow | undefined;
  if (lookup.bindingId) {
    row = conn
      .prepare(
        "SELECT * FROM task_workspace_bindings WHERE project_id = ? AND binding_id = ?",
      )
      .get(validProj, lookup.bindingId) as TaskWorkspaceBindingRow | undefined;
  } else if (lookup.jobId) {
    row = conn
      .prepare(
        "SELECT * FROM task_workspace_bindings WHERE project_id = ? AND job_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(validProj, lookup.jobId) as TaskWorkspaceBindingRow | undefined;
  } else if (lookup.planId) {
    row = conn
      .prepare(
        "SELECT * FROM task_workspace_bindings WHERE project_id = ? AND plan_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(validProj, lookup.planId) as TaskWorkspaceBindingRow | undefined;
  }
  return row ? mapTaskWorkspaceBindingRow(row) : null;
}

export function getTaskWorkspaceBindingRealPath(
  db: HubDatabase,
  projectId: string,
  lookup: { bindingId?: string; planId?: string; jobId?: string },
): { bindingId: string; realPath: string; outputSubdir: string; status: string } | null {
  ensureWorkspaceSchema(db);
  const validProj = validateProjectId(projectId);
  const conn = db.getConnection();
  const row = lookup.bindingId
    ? (conn
        .prepare(
          "SELECT binding_id, workspace_real_path, output_subdir, status FROM task_workspace_bindings WHERE project_id = ? AND binding_id = ?",
        )
        .get(validProj, lookup.bindingId) as
        | { binding_id: string; workspace_real_path: string; output_subdir: string; status: string }
        | undefined)
    : lookup.jobId
      ? (conn
          .prepare(
            "SELECT binding_id, workspace_real_path, output_subdir, status FROM task_workspace_bindings WHERE project_id = ? AND job_id = ? ORDER BY updated_at DESC LIMIT 1",
          )
          .get(validProj, lookup.jobId) as
          | { binding_id: string; workspace_real_path: string; output_subdir: string; status: string }
          | undefined)
      : lookup.planId
        ? (conn
            .prepare(
              "SELECT binding_id, workspace_real_path, output_subdir, status FROM task_workspace_bindings WHERE project_id = ? AND plan_id = ? ORDER BY updated_at DESC LIMIT 1",
            )
            .get(validProj, lookup.planId) as
            | { binding_id: string; workspace_real_path: string; output_subdir: string; status: string }
            | undefined)
        : undefined;
  if (!row) return null;
  return {
    bindingId: row.binding_id,
    realPath: row.workspace_real_path,
    outputSubdir: row.output_subdir,
    status: row.status,
  };
}

export function validateInputAgainstTaskBinding(
  db: HubDatabase,
  projectId: string,
  bindingId: string,
  rawFilePath: string,
): { allowed: boolean; code?: HubErrorCode; label: string; reason: string } {
  ensureWorkspaceSchema(db);
  const validProj = validateProjectId(projectId);
  const row = db
    .getConnection()
    .prepare("SELECT * FROM task_workspace_bindings WHERE project_id = ? AND binding_id = ?")
    .get(validProj, bindingId) as TaskWorkspaceBindingRow | undefined;

  if (!row) {
    return {
      allowed: false,
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      label: "unknown",
      reason: "未找到指定的任务工作区关联记录。",
    };
  }
  if (row.status === "revoked") {
    return {
      allowed: false,
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      label: sanitizeDisplayText(path.basename(rawFilePath.trim()) || "input", 64),
      reason: "该任务的工作区关联授权已被撤销，已停止新增外发操作。",
    };
  }

  const draft: ValidatedTaskWorkspaceBindingDraft = {
    workspaceAlias: row.workspace_alias,
    workspaceFingerprint: row.workspace_fingerprint,
    workspaceRealPath: row.workspace_real_path,
    allowedInputs: parseStoredAllowedInputs(row.allowed_input_paths_json),
    outputSubdir: row.output_subdir,
    targetAccountAlias: row.target_account_alias,
    targetPlatform:
      row.target_platform === "colab" ||
      row.target_platform === "flow" ||
      row.target_platform === "aistudio" ||
      row.target_platform === "multi"
        ? row.target_platform
        : null,
  };
  return validateStepInputAgainstDraft(draft, rawFilePath);
}

export function revokeTaskWorkspaceBinding(
  db: HubDatabase,
  projectId: string,
  bindingId: string,
): TaskWorkspaceBindingView | null {
  ensureWorkspaceSchema(db);
  const validProj = validateProjectId(projectId);
  const nowIso = new Date().toISOString();
  return db.runInTransaction((conn) => {
    const existing = conn
      .prepare("SELECT * FROM task_workspace_bindings WHERE project_id = ? AND binding_id = ?")
      .get(validProj, bindingId) as TaskWorkspaceBindingRow | undefined;
    if (!existing) return null;
    conn
      .prepare(
        "UPDATE task_workspace_bindings SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE binding_id = ?",
      )
      .run(nowIso, nowIso, bindingId);
    db.bumpStateVersionInTx();
    const updated = conn
      .prepare("SELECT * FROM task_workspace_bindings WHERE binding_id = ?")
      .get(bindingId) as unknown as TaskWorkspaceBindingRow;
    return mapTaskWorkspaceBindingRow(updated);
  });
}

export function listTaskWorkspaceBindings(
  db: HubDatabase,
  projectId: string,
  limit = 20,
): TaskWorkspaceBindingView[] {
  ensureWorkspaceSchema(db);
  const validProj = validateProjectId(projectId);
  const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const rows = db
    .getConnection()
    .prepare(
      `SELECT * FROM task_workspace_bindings
       WHERE project_id = ?
       ORDER BY updated_at DESC, binding_id DESC LIMIT ?`,
    )
    .all(validProj, boundedLimit) as unknown as TaskWorkspaceBindingRow[];
  return rows.map(mapTaskWorkspaceBindingRow);
}
