import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPathInsideRealDir, isSensitiveFilePath } from "../policy/security.js";
import {
  HUB_ERROR_CODES,
  HubError,
  deriveSafeWorkspaceName,
  sanitizeDisplayText,
  validateProjectId,
  type ArtifactCopyConflictStrategy,
  type ArtifactCopyKind,
  type ArtifactCopyRecordView,
  type ArtifactCopyResultView,
  type JobArtifactView,
  type ToolboxStorageConfigView,
  type WorkspaceStorageSnapshotSummary,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import {
  ensureWorkspaceSchema,
  mapArtifactCopyRecordRow,
  type ArtifactCopyRecordRow,
} from "./schema.js";

export const TOOLBOX_DEFAULT_DIR_META_KEY = "toolbox_default_save_dir";

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/)/;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function normalizeForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function fingerprintPath(realPath: string): string {
  return crypto
    .createHash("sha256")
    .update(`path:${normalizeForCompare(realPath)}`)
    .digest("hex")
    .slice(0, 16);
}

export function assertSafeLocalPathShape(rawPath: string, kindLabel: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}路径为空或超出允许长度。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供有效的本地绝对路径。",
    });
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}包含非法控制字符，已拒绝。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供合法的本地文件系统路径。",
    });
  }
  if (!WINDOWS_ABS_RE.test(trimmed) && URL_SCHEME_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}不接受 URL 或协议链接，仅接受本地安全路径。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请传入本地磁盘上的普通目录路径。",
    });
  }
  if (UNC_OR_DEVICE_PATH_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}不接受网络共享路径（UNC）或设备路径。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用本机磁盘上的普通目录路径。",
    });
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes("..")) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}包含上级目录穿越（..），已拒绝。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用规范化的不含 .. 的路径。",
    });
  }
  const isAbs = WINDOWS_ABS_RE.test(trimmed) || trimmed.startsWith("/");
  if (!isAbs) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}必须是本地绝对路径。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供完整的本地目录绝对路径。",
    });
  }
  return trimmed;
}

export function assertNoSymlinkSegmentsUnderRoot(
  rootRealPath: string,
  targetPath: string,
  kindLabel: string,
): string {
  const resolvedRoot = fs.realpathSync(rootRealPath);
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, absTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}超出允许目录边界，已拦截。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择位于允许根目录内的实体路径。",
    });
  }
  if (rel === "") {
    return resolvedRoot;
  }
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const segment of segments) {
    if (segment === "..") {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `${kindLabel}包含越界路径段，已拦截。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除路径中的 .. 并使用真实目录。",
      });
    }
    cursor = path.join(cursor, segment);
    if (!fs.existsSync(cursor)) {
      break;
    }
    const lstat = fs.lstatSync(cursor);
    if (lstat.isSymbolicLink()) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `${kindLabel}经过软链接/目录联接，可能造成链接逃逸，已拦截。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除软链接并直接指向真实实体文件或目录。",
      });
    }
    const cursorReal = fs.realpathSync(cursor);
    if (!isPathInsideRealDir(cursorReal, resolvedRoot)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `${kindLabel}经真实路径解析后越界指向根目录之外，已拦截。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择真实位于工作区内的实体路径。",
      });
    }
  }
  return absTarget;
}

export function deriveSafeDirLabel(realPath: string, prefix: string): string {
  const base = deriveSafeWorkspaceName(realPath);
  const label = `${prefix}/${base}`;
  return sanitizeDisplayText(label, 96);
}

export function validateAndPrepareTargetDirectory(
  rawDirPath: string,
  kindLabel: string,
  options: {
    createIfMissing?: boolean;
    boundaryRealPath?: string | null;
    verifyWritable?: boolean;
  } = {},
): { realPath: string; fingerprint: string; displayLabel: string } {
  const trimmed = assertSafeLocalPathShape(rawDirPath, kindLabel);

  const rawSensitive = isSensitiveFilePath(trimmed);
  if (rawSensitive.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `拒绝将敏感路径用作${kindLabel}：${rawSensitive.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择非敏感的本地实体目录。",
    });
  }

  // If target already exists, inspect lstat directly before following any symlink.
  let existed = false;
  try {
    const lstat = fs.lstatSync(trimmed);
    existed = true;
    if (lstat.isSymbolicLink()) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `拒绝将软链接或目录联接（symlink/junction）用作${kindLabel}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请直接选择真实的本地实体目录。",
      });
    }
    if (!lstat.isDirectory()) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `${kindLabel}必须是目录，不能是普通文件。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择一个可写的文件夹路径。",
      });
    }
  } catch (error) {
    if (error instanceof HubError) {
      throw error;
    }
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code && code !== "ENOENT") {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `无法访问${kindLabel}（${sanitizeDisplayText(code, 24)}），原件已完整保留。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请检查目录权限或选择其他可写目录。",
      });
    }
  }

  if (options.boundaryRealPath) {
    assertNoSymlinkSegmentsUnderRoot(options.boundaryRealPath, trimmed, kindLabel);
  }

  if (!existed) {
    if (!options.createIfMissing) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `${kindLabel}不存在或无法访问。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先确认目录存在或允许自动创建。",
      });
    }
    // Check nearest existing ancestor is not a symlink to a sensitive dir before mkdirSync
    let ancestor = path.dirname(trimmed);
    while (ancestor && ancestor !== path.dirname(ancestor)) {
      try {
        const ancLstat = fs.lstatSync(ancestor);
        if (ancLstat.isSymbolicLink() && options.boundaryRealPath) {
          throw new HubError({
            code: HUB_ERROR_CODES.PATH_FORBIDDEN,
            message: `${kindLabel}的父路径包含软链接，已拒绝创建。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请使用真实的本地目录路径。",
          });
        }
        if (ancLstat.isDirectory()) {
          const ancReal = fs.realpathSync(ancestor);
          const ancSensitive = isSensitiveFilePath(ancReal);
          if (ancSensitive.sensitive) {
            throw new HubError({
              code: HUB_ERROR_CODES.PATH_FORBIDDEN,
              message: `${kindLabel}的父目录命中敏感路径规则：${ancSensitive.reason}。`,
              retryable: false,
              possibleCharge: false,
              nextAction: "请选择独立的非敏感目录。",
            });
          }
          break;
        }
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `${kindLabel}的父路径不是目录，无法创建目标文件夹。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请检查路径拼写并选择有效目录。",
        });
      } catch (err) {
        if (err instanceof HubError) throw err;
        const c = (err as NodeJS.ErrnoException | undefined)?.code;
        if (c === "ENOENT") {
          ancestor = path.dirname(ancestor);
          continue;
        }
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `无法检查${kindLabel}父目录（${sanitizeDisplayText(c ?? "ACCESS_ERROR", 24)}）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请选择有写入权限的本地目录。",
        });
      }
    }

    try {
      fs.mkdirSync(trimmed, { recursive: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "WRITE_ERROR";
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `无法创建${kindLabel}（${sanitizeDisplayText(code, 24)}），原件已完整保留。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认目标位置可写且磁盘未满。",
      });
    }
  }

  const finalLstat = fs.lstatSync(trimmed);
  if (finalLstat.isSymbolicLink() || !finalLstat.isDirectory()) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}校验未通过（非真实实体目录）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请直接选择真实实体目录。",
    });
  }

  const realPath = fs.realpathSync(trimmed);
  const realSensitive = isSensitiveFilePath(realPath);
  if (realSensitive.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `${kindLabel}真实路径命中敏感目录规则：${realSensitive.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择独立的非敏感目录。",
    });
  }

  if (options.boundaryRealPath) {
    const boundaryReal = fs.realpathSync(options.boundaryRealPath);
    if (!isPathInsideRealDir(realPath, boundaryReal)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `${kindLabel}经真实路径解析后越界指向工作区之外，已拦截。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请将目标目录限定在工作区内部。",
      });
    }
  }

  if (options.verifyWritable) {
    const probePath = path.join(realPath, `.ai-hub-write-probe-${crypto.randomBytes(6).toString("hex")}`);
    try {
      const fd = fs.openSync(probePath, "wx");
      fs.closeSync(fd);
      fs.unlinkSync(probePath);
    } catch (error) {
      try {
        if (fs.existsSync(probePath)) fs.unlinkSync(probePath);
      } catch {
        // ignore cleanup failure
      }
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "EACCES";
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `${kindLabel}不可写（${sanitizeDisplayText(code, 24)}），原件已完整保留。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请检查目录权限或另选可写目录。",
      });
    }
  }

  return {
    realPath,
    fingerprint: fingerprintPath(realPath),
    displayLabel: deriveSafeDirLabel(realPath, options.boundaryRealPath ? "<workspace>" : "<custom-dir>"),
  };
}

export function resolveDefaultSaveDir(db: HubDatabase): {
  absolutePath: string | null;
  label: string;
  configuredCustomDir: boolean;
  fingerprint: string | null;
} {
  const configured = db.getMetaValue(TOOLBOX_DEFAULT_DIR_META_KEY)?.trim();
  if (configured) {
    return {
      absolutePath: configured,
      label: deriveSafeDirLabel(configured, "<custom-dir>"),
      configuredCustomDir: true,
      fingerprint: fingerprintPath(configured),
    };
  }
  const dataDir = db.getDataDir();
  if (dataDir) {
    const fallback = path.join(dataDir, "toolbox-outputs");
    return {
      absolutePath: fallback,
      label: "<toolbox-default>/toolbox-outputs",
      configuredCustomDir: false,
      fingerprint: fingerprintPath(fallback),
    };
  }
  return {
    absolutePath: null,
    label: "<toolbox-default>/toolbox-outputs",
    configuredCustomDir: false,
    fingerprint: null,
  };
}

export function getToolboxStorageConfig(db: HubDatabase): ToolboxStorageConfigView {
  ensureWorkspaceSchema(db);
  const conn = db.getConnection();
  const def = resolveDefaultSaveDir(db);
  const copiesRow = conn
    .prepare("SELECT COUNT(*) AS cnt FROM artifact_copy_records")
    .get() as { cnt: number };
  const bindingsRow = conn
    .prepare("SELECT COUNT(*) AS cnt FROM task_workspace_bindings WHERE status = 'active'")
    .get() as { cnt: number };

  return {
    defaultSaveDirLabel: def.label,
    configuredCustomDir: def.configuredCustomDir,
    defaultDirFingerprint: def.fingerprint,
    recentCopiesCount: Number(copiesRow.cnt),
    recentBindingsCount: Number(bindingsRow.cnt),
  };
}

export function getWorkspaceStorageSnapshotSummary(
  db: HubDatabase,
): WorkspaceStorageSnapshotSummary {
  const cfg = getToolboxStorageConfig(db);
  return {
    defaultSaveDirLabel: cfg.defaultSaveDirLabel,
    configuredCustomDir: cfg.configuredCustomDir,
    recentBindingsCount: cfg.recentBindingsCount,
    recentCopiesCount: cfg.recentCopiesCount,
  };
}

export function setDefaultSaveDir(
  db: HubDatabase,
  rawDirPath: string,
): ToolboxStorageConfigView {
  ensureWorkspaceSchema(db);
  const validated = validateAndPrepareTargetDirectory(rawDirPath, "工具箱默认保存目录", {
    createIfMissing: true,
    verifyWritable: true,
  });

  db.runInTransaction((conn) => {
    conn
      .prepare(
        "INSERT INTO hub_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(TOOLBOX_DEFAULT_DIR_META_KEY, validated.realPath);
    db.bumpStateVersionInTx();
  });

  return getToolboxStorageConfig(db);
}

function sanitizeTargetFileName(rawFileName: string): string {
  const trimmed = rawFileName.trim();
  if (
    !trimmed ||
    trimmed.length > 160 ||
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    trimmed === "." ||
    trimmed === ".."
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "目标文件名非法（禁止路径分隔符、控制字符或 ..），原件已完整保留。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供不含路径分隔符的普通文件名。",
    });
  }
  if (WINDOWS_RESERVED_NAME_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "目标文件名命中系统保留设备名，已拒绝。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请更换为常规文件名。",
    });
  }
  const sensitive = isSensitiveFilePath(trimmed);
  if (sensitive.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `拒绝使用敏感文件名保存副本：${sensitive.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用普通非敏感文件名。",
    });
  }
  return trimmed;
}

function resolveCollisionSafeTarget(
  targetDirReal: string,
  baseFileName: string,
  strategy: ArtifactCopyConflictStrategy,
): { targetPath: string; finalFileName: string; renamedOnConflict: boolean } {
  const initialPath = path.join(targetDirReal, baseFileName);
  if (!fs.existsSync(initialPath)) {
    return { targetPath: initialPath, finalFileName: baseFileName, renamedOnConflict: false };
  }
  if (strategy === "fail") {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `目标目录已存在同名文件「${sanitizeDisplayText(baseFileName, 64)}」，未覆盖原文件。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请改用 conflictStrategy='rename' 自动追加序号或更换文件名/目录。",
    });
  }
  const parsed = path.parse(baseFileName);
  for (let i = 1; i <= 1000; i += 1) {
    const candidateName = `${parsed.name} (${i})${parsed.ext}`;
    const candidatePath = path.join(targetDirReal, candidateName);
    if (!fs.existsSync(candidatePath)) {
      return { targetPath: candidatePath, finalFileName: candidateName, renamedOnConflict: true };
    }
  }
  throw new HubError({
    code: HUB_ERROR_CODES.INTERNAL_ERROR,
    message: "目标目录同名文件过多（超过 1000 份），无法自动重命名，原件已完整保留。",
    retryable: false,
    possibleCharge: false,
    nextAction: "请选择新的目标目录或指定独立文件名。",
  });
}

function findArtifactSourceOnDisk(
  db: HubDatabase,
  projectId: string,
  artifact: JobArtifactView,
): { sourcePath: string; sourceBytes: Buffer; actualSha256: string } {
  const relClean = artifact.relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!relClean || relClean.split("/").some((s) => !s || s === ".." || s.includes(":"))) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "产物相对路径异常，无法安全读取源文件。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请核对产物归档记录。",
    });
  }

  const candidateRoots: string[] = [];
  const wsReal = db.getProjectWorkspaceRealPath(projectId);
  if (wsReal && fs.existsSync(wsReal)) {
    candidateRoots.push(wsReal);
  }
  const dataDir = db.getDataDir();
  if (dataDir) {
    candidateRoots.push(path.join(dataDir, "artifacts", projectId));
    const defDir = resolveDefaultSaveDir(db);
    if (defDir.absolutePath) {
      candidateRoots.push(defDir.absolutePath);
    }
  }

  // Also check if this job has an active task_workspace_binding pointing to a real workspace
  const conn = db.getConnection();
  try {
    const bindingRow = conn
      .prepare(
        `SELECT workspace_real_path FROM task_workspace_bindings
         WHERE project_id = ? AND job_id = ? AND status = 'active'
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(projectId, artifact.jobId) as { workspace_real_path: string } | undefined;
    if (bindingRow?.workspace_real_path && fs.existsSync(bindingRow.workspace_real_path)) {
      candidateRoots.push(bindingRow.workspace_real_path);
    }
  } catch {
    // Table may not exist yet in edge cases; ensureWorkspaceSchema handles creation upstream.
  }

  for (const root of candidateRoots) {
    let rootReal: string;
    try {
      rootReal = fs.realpathSync(root);
    } catch {
      continue;
    }
    const candidate = path.resolve(rootReal, ...relClean.split("/"));
    if (!fs.existsSync(candidate)) {
      continue;
    }
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(candidate);
    } catch {
      continue;
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      continue;
    }
    let candReal: string;
    try {
      candReal = fs.realpathSync(candidate);
    } catch {
      continue;
    }
    if (!isPathInsideRealDir(candReal, rootReal)) {
      continue;
    }
    const sourceBytes = fs.readFileSync(candReal);
    const actualSha256 = crypto.createHash("sha256").update(sourceBytes).digest("hex");
    return { sourcePath: candReal, sourceBytes, actualSha256 };
  }

  throw new HubError({
    code: HUB_ERROR_CODES.INVALID_INPUT,
    message: `未在本地安全归档目录中找到产物「${sanitizeDisplayText(artifact.title, 48)}」的实体文件。`,
    retryable: false,
    possibleCharge: false,
    nextAction: "若产物仅存在于远端，请先执行补下载后再复制或另存。",
  });
}

export interface CopyArtifactInput {
  db: HubDatabase;
  projectId: string;
  artifact: JobArtifactView;
  copyKind: ArtifactCopyKind;
  targetDir: string;
  targetFileName?: string;
  conflictStrategy?: ArtifactCopyConflictStrategy;
  targetScopeLabel?: string;
  workspaceBoundaryRealPath?: string | null;
  nowIso?: string;
}

export function copyArtifactToTarget(input: CopyArtifactInput): ArtifactCopyResultView {
  ensureWorkspaceSchema(input.db);
  const projectId = validateProjectId(input.projectId);
  const strategy: ArtifactCopyConflictStrategy = input.conflictStrategy ?? "rename";
  const nowIso = input.nowIso ?? new Date().toISOString();

  // Capture global default save dir before copy to prove invariance
  const defaultBefore = resolveDefaultSaveDir(input.db);

  // 1. Validate source artifact file exists inside safe root & is not a symlink
  const { sourceBytes, actualSha256 } = findArtifactSourceOnDisk(
    input.db,
    projectId,
    input.artifact,
  );

  // 2. Validate & prepare target directory safely
  const targetDirInfo = validateAndPrepareTargetDirectory(
    input.targetDir,
    input.copyKind === "copy_to_workspace" ? "工作区副本目录" : "另存副本目录",
    {
      createIfMissing: true,
      boundaryRealPath: input.workspaceBoundaryRealPath ?? null,
      verifyWritable: true,
    },
  );

  // 3. Determine collision-safe target filename (never overwrites!)
  const rawBaseName =
    input.targetFileName?.trim() || path.basename(input.artifact.relativePath.replace(/\\/g, "/"));
  const safeBaseName = sanitizeTargetFileName(rawBaseName);
  const { targetPath, finalFileName, renamedOnConflict } = resolveCollisionSafeTarget(
    targetDirInfo.realPath,
    safeBaseName,
    strategy,
  );

  // 4. Atomic write (.part exclusive create -> SHA-256 verify -> rename)
  const partPath = `${targetPath}.${crypto.randomBytes(6).toString("hex")}.part`;
  try {
    const fd = fs.openSync(partPath, "wx");
    try {
      fs.writeFileSync(fd, sourceBytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    const writtenBytes = fs.readFileSync(partPath);
    const writtenSha256 = crypto.createHash("sha256").update(writtenBytes).digest("hex");
    if (writtenBytes.byteLength !== sourceBytes.byteLength || writtenSha256 !== actualSha256) {
      throw new Error("SHA256_MISMATCH_AFTER_WRITE");
    }

    // Re-check right before rename so we never clobber an existing file
    if (fs.existsSync(targetPath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "写入期间目标路径出现同名文件，已中止覆盖并保留原件。",
        retryable: true,
        possibleCharge: false,
        nextAction: "请重试单次复制或另存。",
      });
    }

    fs.renameSync(partPath, targetPath);
  } catch (error) {
    try {
      if (fs.existsSync(partPath)) {
        fs.unlinkSync(partPath);
      }
    } catch {
      // ignore temp cleanup failure
    }
    if (error instanceof HubError) {
      throw error;
    }
    const errCode = (error as NodeJS.ErrnoException | undefined)?.code ?? "WRITE_ERROR";
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: `复制/另存失败（${sanitizeDisplayText(errCode, 32)}），原件与全局默认保存位置均未改变。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请检查目标目录写入权限与可用空间后重试。",
    });
  }

  const copyId = `cpy_${crypto.randomBytes(6).toString("hex")}`;
  const targetScope =
    input.targetScopeLabel?.trim()
      ? sanitizeDisplayText(input.targetScopeLabel.trim(), 64)
      : input.copyKind === "copy_to_workspace"
        ? `workspace:${deriveSafeWorkspaceName(input.workspaceBoundaryRealPath ?? targetDirInfo.realPath)}`
        : `save_as:${deriveSafeWorkspaceName(targetDirInfo.realPath)}`;
  const relativeLabel = sanitizeDisplayText(`${targetDirInfo.displayLabel}/${finalFileName}`, 160);

  const record = input.db.runInTransaction((conn) => {
    conn
      .prepare(
        `INSERT INTO artifact_copy_records (
          copy_id, artifact_id, project_id, job_id, copy_kind, target_scope,
          target_dir_fingerprint, target_file_name, relative_label, sha256,
          size_bytes, renamed_on_conflict, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        copyId,
        input.artifact.artifactId,
        projectId,
        input.artifact.jobId,
        input.copyKind,
        targetScope,
        targetDirInfo.fingerprint,
        finalFileName,
        relativeLabel,
        actualSha256,
        sourceBytes.byteLength,
        renamedOnConflict ? 1 : 0,
        nowIso,
      );
    input.db.bumpStateVersionInTx();
    const row = conn
      .prepare("SELECT * FROM artifact_copy_records WHERE copy_id = ?")
      .get(copyId) as unknown as ArtifactCopyRecordRow;
    return mapArtifactCopyRecordRow(row);
  });

  const storageConfig = getToolboxStorageConfig(input.db);
  const actionLabel = input.copyKind === "copy_to_workspace" ? "单次复制到工作区" : "另存副本";
  const conflictNote = renamedOnConflict ? "（检测到同名文件，已自动重命名未覆盖）" : "";
  const message = `已完成${actionLabel}：${relativeLabel}${conflictNote}；原件已保留，全局默认保存位置（${defaultBefore.label}）未变更。`;

  return {
    copyRecord: record,
    originalPreserved: true,
    globalDefaultDirUnchanged: true,
    defaultSaveDirLabel: defaultBefore.label,
    storageConfig,
    message,
  };
}

export function listArtifactCopyRecords(
  db: HubDatabase,
  projectId: string,
  artifactId?: string,
  limit = 20,
): ArtifactCopyRecordView[] {
  ensureWorkspaceSchema(db);
  const validProjId = validateProjectId(projectId);
  const boundedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const conn = db.getConnection();
  const rows = artifactId
    ? (conn
        .prepare(
          `SELECT * FROM artifact_copy_records
           WHERE project_id = ? AND artifact_id = ?
           ORDER BY created_at DESC, copy_id DESC LIMIT ?`,
        )
        .all(validProjId, artifactId, boundedLimit) as unknown as ArtifactCopyRecordRow[])
    : (conn
        .prepare(
          `SELECT * FROM artifact_copy_records
           WHERE project_id = ?
           ORDER BY created_at DESC, copy_id DESC LIMIT ?`,
        )
        .all(validProjId, boundedLimit) as unknown as ArtifactCopyRecordRow[]);
  return rows.map(mapArtifactCopyRecordRow);
}
