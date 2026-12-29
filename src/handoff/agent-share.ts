import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPathInsideRealDir, isSensitiveFilePath } from "../policy/security.js";
import {
  AGENT_SHARE_AUTH_BOUNDARY_NOTICE,
  AGENT_SHARE_STATUS_LABELS,
  HUB_ERROR_CODES,
  HubError,
  detectSensitivePatterns,
  sanitizeDisplayText,
  validateProjectId,
  type AgentShareBundleView,
  type AgentShareItemKind,
  type AgentShareItemView,
  type AgentShareMessageInput,
  type AgentShareReceiveResult,
  type AgentShareSnapshotSummary,
  type AgentShareStatus,
  type JobArtifactView,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import { ensureWorkspaceSchema, resolveDefaultSaveDir } from "../workspace/index.js";

const DEFAULT_SHARE_TTL_SECONDS = 24 * 60 * 60;
const MIN_SHARE_TTL_SECONDS = 1;
const MAX_SHARE_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_MESSAGE_EXCERPT_CHARS = 4000;
const MAX_SHARE_ITEMS = 50;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

const initializedDbs = new WeakSet<HubDatabase>();

interface AgentShareBundleRow {
  share_id: string;
  share_ref: string;
  project_id: string;
  source_job_id: string | null;
  workspace_fingerprint: string | null;
  purpose: string;
  target_summary: string;
  grants_new_spend_auth: number;
  status: AgentShareStatus;
  expires_at: string;
  receive_count: number;
  created_at: string;
  updated_at: string;
}

interface AgentShareItemRow {
  item_id: string;
  share_id: string;
  item_kind: AgentShareItemKind;
  artifact_id: string | null;
  message_id: string | null;
  title: string;
  relative_path: string | null;
  real_path: string | null;
  content_excerpt: string | null;
  sha256: string;
  origin_label: string;
}

export function ensureAgentShareSchema(db: HubDatabase): void {
  if (initializedDbs.has(db)) {
    return;
  }
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS agent_share_bundles (
      share_id TEXT PRIMARY KEY,
      share_ref TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      source_job_id TEXT,
      workspace_fingerprint TEXT,
      purpose TEXT NOT NULL,
      target_summary TEXT NOT NULL,
      grants_new_spend_auth INTEGER NOT NULL DEFAULT 0 CHECK (grants_new_spend_auth = 0),
      status TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      receive_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agent_share_bundles_project_status
      ON agent_share_bundles (project_id, status, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_agent_share_bundles_job
      ON agent_share_bundles (project_id, source_job_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS agent_share_items (
      item_id TEXT PRIMARY KEY,
      share_id TEXT NOT NULL,
      item_kind TEXT NOT NULL,
      artifact_id TEXT,
      message_id TEXT,
      title TEXT NOT NULL,
      relative_path TEXT,
      real_path TEXT,
      content_excerpt TEXT,
      sha256 TEXT NOT NULL,
      origin_label TEXT NOT NULL,
      FOREIGN KEY (share_id) REFERENCES agent_share_bundles(share_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_agent_share_items_share
      ON agent_share_items (share_id);
  `);
  initializedDbs.add(db);
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function mapItemRow(row: AgentShareItemRow): AgentShareItemView {
  return {
    itemId: row.item_id,
    itemKind: row.item_kind,
    artifactId: row.artifact_id,
    messageId: row.message_id,
    title: row.title,
    relativePath: row.relative_path,
    contentExcerpt: row.content_excerpt,
    sha256: row.sha256,
    originLabel: row.origin_label,
  };
}

function mapBundleRow(
  row: AgentShareBundleRow,
  items: AgentShareItemRow[],
): AgentShareBundleView {
  return {
    shareId: row.share_id,
    shareRef: row.share_ref,
    projectId: row.project_id,
    sourceJobId: row.source_job_id,
    workspaceFingerprint: row.workspace_fingerprint,
    purpose: row.purpose,
    targetSummary: row.target_summary,
    grantsNewSpendAuth: false,
    authBoundaryNotice: AGENT_SHARE_AUTH_BOUNDARY_NOTICE,
    status: row.status,
    statusLabel: AGENT_SHARE_STATUS_LABELS[row.status] ?? row.status,
    expiresAt: row.expires_at,
    receiveCount: row.receive_count,
    items: items.map(mapItemRow),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function loadItemsForShare(db: HubDatabase, shareId: string): AgentShareItemRow[] {
  return db
    .getConnection()
    .prepare("SELECT * FROM agent_share_items WHERE share_id = ? ORDER BY rowid ASC")
    .all(shareId) as unknown as AgentShareItemRow[];
}

function expireStaleBundles(db: HubDatabase, nowIso: string, projectId?: string): void {
  const conn = db.getConnection();
  const stmt = projectId
    ? conn.prepare(
        `UPDATE agent_share_bundles
         SET status = 'expired', updated_at = ?
         WHERE project_id = ? AND status IN ('active', 'received') AND expires_at <= ?`,
      )
    : conn.prepare(
        `UPDATE agent_share_bundles
         SET status = 'expired', updated_at = ?
         WHERE status IN ('active', 'received') AND expires_at <= ?`,
      );
  if (projectId) {
    stmt.run(nowIso, projectId, nowIso);
  } else {
    stmt.run(nowIso, nowIso);
  }
}

function resolveArtifactRealFileForShare(
  db: HubDatabase,
  projectId: string,
  artifact: JobArtifactView,
): { realPath: string; sha256: string } {
  const relClean = artifact.relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!relClean || relClean.split("/").some((s) => !s || s === ".." || s.includes(":"))) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "产物相对路径异常，拒绝共享。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请核对产物归档记录后再试。",
    });
  }

  const sensitiveRel = isSensitiveFilePath(relClean);
  if (sensitiveRel.sensitive) {
    throw new HubError({
      code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
      message: `产物路径命中敏感规则，禁止共享：${sensitiveRel.reason}。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "严禁将敏感凭据、私钥或 .env 文件交给 Agent。",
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
    try {
      ensureWorkspaceSchema(db);
      const defDir = resolveDefaultSaveDir(db);
      if (defDir.absolutePath && fs.existsSync(defDir.absolutePath)) {
        candidateRoots.push(defDir.absolutePath);
      }
    } catch {
      // Optional default save dir lookup
    }
  }

  // Also check task_workspace_bindings for this artifact's job
  try {
    ensureWorkspaceSchema(db);
    const bindingRow = db
      .getConnection()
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
    // Ignore when table not yet populated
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
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `拒绝共享软链接或非普通文件产物（${sanitizeDisplayText(artifact.title, 48)}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅选择真实归档的普通文件。",
      });
    }
    const candReal = fs.realpathSync(candidate);
    if (!isPathInsideRealDir(candReal, rootReal)) {
      continue;
    }
    const sensitiveReal = isSensitiveFilePath(candReal);
    if (sensitiveReal.sensitive) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: `产物真实路径命中敏感规则，禁止共享：${sensitiveReal.reason}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除敏感文件后重试。",
      });
    }
    const bytes = fs.readFileSync(candReal);
    return { realPath: candReal, sha256: sha256Buffer(bytes) };
  }

  throw new HubError({
    code: HUB_ERROR_CODES.PATH_FORBIDDEN,
    message: `未在安全归档目录中找到产物「${sanitizeDisplayText(artifact.title, 48)}」的实体文件，无法生成交接。`,
    retryable: false,
    possibleCharge: false,
    nextAction: "请先确认产物文件仍存在于本地归档目录中。",
  });
}

function getBoundWorkspaceFingerprintForJob(
  db: HubDatabase,
  projectId: string,
  jobId: string | null,
): string | null {
  if (!jobId) return null;
  try {
    ensureWorkspaceSchema(db);
    const row = db
      .getConnection()
      .prepare(
        `SELECT workspace_fingerprint FROM task_workspace_bindings
         WHERE project_id = ? AND job_id = ? AND status = 'active'
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(projectId, jobId) as { workspace_fingerprint: string } | undefined;
    return row?.workspace_fingerprint ?? null;
  } catch {
    return null;
  }
}

export interface CreateAgentShareParams {
  db: HubDatabase;
  projectId: string;
  callerRole: "panel" | "agent";
  sourceJobId?: string | null;
  artifactIds?: string[];
  availableArtifacts?: JobArtifactView[];
  messages?: AgentShareMessageInput[];
  workspaceFingerprint?: string | null;
  purpose?: string;
  targetSummary?: string;
  expiresInSeconds?: number;
  clock?: () => Date;
}

export function createAgentShare(params: CreateAgentShareParams): AgentShareBundleView {
  if (params.callerRole !== "panel") {
    throw new HubError({
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      message: "仅限用户在右侧栏主动创建受限交接，Agent 无权自行扩大共享范围。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请在任务中心勾选具体文件或消息后点击「交给 Agent」。",
    });
  }

  ensureAgentShareSchema(params.db);
  const projectId = validateProjectId(params.projectId);
  const now = (params.clock ?? (() => new Date()))();
  const nowIso = now.toISOString();

  const rawArtifactIds = Array.from(
    new Set((params.artifactIds ?? []).map((id) => id.trim()).filter(Boolean)),
  );
  const rawMessages = (params.messages ?? []).filter(
    (m) => m && typeof m.messageId === "string" && m.messageId.trim().length > 0,
  );

  if (rawArtifactIds.length === 0 && rawMessages.length === 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "请至少选中 1 个产物文件或 1 条消息后再交给 Agent。",
      retryable: false,
      possibleCharge: false,
      nextAction: "勾选需要共享的具体对象后重试。",
    });
  }

  if (rawArtifactIds.length + rawMessages.length > MAX_SHARE_ITEMS) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `单次受限交接最多包含 ${MAX_SHARE_ITEMS} 项对象。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请缩小选择范围，仅共享本次所需对象。",
    });
  }

  const purpose = sanitizeDisplayText(
    params.purpose?.trim() || "仅分析当前所选对象",
    200,
  );
  const targetSummary = sanitizeDisplayText(
    params.targetSummary?.trim() || "当前对话 Agent（受限只读引用）",
    120,
  );

  const ttlSeconds = Math.max(
    MIN_SHARE_TTL_SECONDS,
    Math.min(
      MAX_SHARE_TTL_SECONDS,
      Math.floor(params.expiresInSeconds ?? DEFAULT_SHARE_TTL_SECONDS),
    ),
  );
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

  const sourceJobId = params.sourceJobId?.trim() || null;
  const availableArtifacts = params.availableArtifacts ?? [];
  const artifactById = new Map<string, JobArtifactView>(
    availableArtifacts.map((a) => [a.artifactId, a]),
  );

  const preparedItems: Array<{
    itemId: string;
    itemKind: AgentShareItemKind;
    artifactId: string | null;
    messageId: string | null;
    title: string;
    relativePath: string | null;
    realPath: string | null;
    contentExcerpt: string | null;
    sha256: string;
    originLabel: string;
  }> = [];

  for (const artId of rawArtifactIds) {
    const artifact = artifactById.get(artId);
    if (!artifact) {
      throw new HubError({
        code: HUB_ERROR_CODES.JOB_NOT_FOUND,
        message: `未在当前上下文中找到所选产物（${sanitizeDisplayText(artId, 48)}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请刷新任务列表后重新勾选有效产物。",
      });
    }
    if (artifact.projectId !== projectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "禁止跨项目/跨范围共享产物。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅从当前上下文中勾选产物。",
      });
    }
    if (sourceJobId && artifact.jobId !== sourceJobId) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
        message: `所选产物（${sanitizeDisplayText(artId, 48)}）不属于来源任务 ${sanitizeDisplayText(sourceJobId, 48)}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请仅勾选同一任务下的目标产物。",
      });
    }

    const { realPath, sha256 } = resolveArtifactRealFileForShare(params.db, projectId, artifact);
    preparedItems.push({
      itemId: `asi_${crypto.randomBytes(6).toString("hex")}`,
      itemKind: "artifact",
      artifactId: artifact.artifactId,
      messageId: null,
      title: sanitizeDisplayText(artifact.title, 120),
      relativePath: artifact.relativePath.replace(/\\/g, "/"),
      realPath,
      contentExcerpt: null,
      sha256,
      originLabel: sanitizeDisplayText(
        artifact.executionOriginLabel || `${artifact.platform}:${artifact.kind}`,
        64,
      ),
    });
  }

  for (const msg of rawMessages) {
    const messageId = msg.messageId.trim();
    const contentText = typeof msg.contentText === "string" ? msg.contentText.trim() : "";
    if (!contentText) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `所选消息（${sanitizeDisplayText(messageId, 48)}）内容为空，无法共享。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择包含有效正文的消息。",
      });
    }
    const leakageHits = detectSensitivePatterns(contentText);
    if (leakageHits.length > 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
        message: "所选消息内容疑似包含敏感凭据，已阻止共享给 Agent。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先移除凭据、令牌或密钥信息后再共享。",
      });
    }
    const excerpt = contentText.slice(0, MAX_MESSAGE_EXCERPT_CHARS);
    preparedItems.push({
      itemId: `asi_${crypto.randomBytes(6).toString("hex")}`,
      itemKind: "message",
      artifactId: null,
      messageId: sanitizeDisplayText(messageId, 64),
      title: sanitizeDisplayText(msg.title?.trim() || `消息 ${messageId}`, 120),
      relativePath: null,
      realPath: null,
      contentExcerpt: excerpt,
      sha256: sha256Text(contentText),
      originLabel: sanitizeDisplayText(msg.originLabel?.trim() || "单条选定消息", 64),
    });
  }

  const resolvedWsFingerprint =
    params.workspaceFingerprint?.trim() ||
    getBoundWorkspaceFingerprintForJob(params.db, projectId, sourceJobId);

  const shareId = `ash_${crypto.randomBytes(6).toString("hex")}`;
  const shareRef = `share_${crypto.randomBytes(4).toString("hex")}`;

  return params.db.runInTransaction((conn) => {
    conn
      .prepare(
        `INSERT INTO agent_share_bundles (
          share_id, share_ref, project_id, source_job_id, workspace_fingerprint,
          purpose, target_summary, grants_new_spend_auth, status, expires_at,
          receive_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, 0, ?, ?)`,
      )
      .run(
        shareId,
        shareRef,
        projectId,
        sourceJobId,
        resolvedWsFingerprint,
        purpose,
        targetSummary,
        expiresAt,
        nowIso,
        nowIso,
      );

    const insertItem = conn.prepare(
      `INSERT INTO agent_share_items (
        item_id, share_id, item_kind, artifact_id, message_id,
        title, relative_path, real_path, content_excerpt, sha256, origin_label
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const item of preparedItems) {
      insertItem.run(
        item.itemId,
        shareId,
        item.itemKind,
        item.artifactId,
        item.messageId,
        item.title,
        item.relativePath,
        item.realPath,
        item.contentExcerpt,
        item.sha256,
        item.originLabel,
      );
    }

    params.db.bumpStateVersionInTx();

    const bundleRow = conn
      .prepare("SELECT * FROM agent_share_bundles WHERE share_id = ?")
      .get(shareId) as unknown as AgentShareBundleRow;
    const itemRows = conn
      .prepare("SELECT * FROM agent_share_items WHERE share_id = ? ORDER BY rowid ASC")
      .all(shareId) as unknown as AgentShareItemRow[];
    return mapBundleRow(bundleRow, itemRows);
  });
}

export interface ListAgentSharesParams {
  db: HubDatabase;
  projectId: string;
  callerRole: "panel" | "agent";
  sourceJobId?: string | null;
  status?: AgentShareStatus;
  limit?: number;
  clock?: () => Date;
}

export function listAgentShares(params: ListAgentSharesParams): AgentShareBundleView[] {
  ensureAgentShareSchema(params.db);
  const projectId = validateProjectId(params.projectId);
  const nowIso = (params.clock ?? (() => new Date()))().toISOString();
  expireStaleBundles(params.db, nowIso, projectId);

  const boundedLimit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 20)));
  const clauses = ["project_id = ?"];
  const args: Array<string | number> = [projectId];

  if (params.sourceJobId?.trim()) {
    clauses.push("source_job_id = ?");
    args.push(params.sourceJobId.trim());
  }

  if (params.callerRole === "agent") {
    // Agent strictly sees ONLY active or already-received shares (never reclaimed/revoked/expired)
    clauses.push("status IN ('active', 'received')");
    if (params.status) {
      if (params.status !== "active" && params.status !== "received") {
        return [];
      }
      clauses.push("status = ?");
      args.push(params.status);
    }
  } else if (params.status) {
    clauses.push("status = ?");
    args.push(params.status);
  }

  args.push(boundedLimit);
  const rows = params.db
    .getConnection()
    .prepare(
      `SELECT * FROM agent_share_bundles
       WHERE ${clauses.join(" AND ")}
       ORDER BY updated_at DESC, share_id DESC
       LIMIT ?`,
    )
    .all(...args) as unknown as AgentShareBundleRow[];

  return rows.map((row) => mapBundleRow(row, loadItemsForShare(params.db, row.share_id)));
}

export function getAgentShareSummary(
  db: HubDatabase,
  projectId: string,
  options: { callerRole: "panel" | "agent"; limit?: number; clock?: () => Date },
): AgentShareSnapshotSummary {
  ensureAgentShareSchema(db);
  const validProj = validateProjectId(projectId);
  const nowIso = (options.clock ?? (() => new Date()))().toISOString();
  expireStaleBundles(db, nowIso, validProj);

  const bundles = listAgentShares({
    db,
    projectId: validProj,
    callerRole: options.callerRole,
    limit: options.limit ?? 20,
    clock: options.clock,
  });

  const counts = db
    .getConnection()
    .prepare(
      `SELECT status, COUNT(*) as cnt
       FROM agent_share_bundles
       WHERE project_id = ?
       GROUP BY status`,
    )
    .all(validProj) as Array<{ status: AgentShareStatus; cnt: number }>;

  let activeCount = 0;
  let receivedCount = 0;
  let reclaimedCount = 0;
  for (const c of counts) {
    if (c.status === "active") activeCount = c.cnt;
    else if (c.status === "received") receivedCount = c.cnt;
    else if (c.status === "reclaimed" || c.status === "revoked") reclaimedCount += c.cnt;
  }

  return {
    activeCount,
    receivedCount,
    reclaimedCount,
    bundles,
  };
}

export interface ReceiveAgentShareParams {
  db: HubDatabase;
  shareRef?: string;
  shareId?: string;
  projectId?: string;
  expectedSourceJobId?: string | null;
  expectedWorkspaceFingerprint?: string | null;
  clock?: () => Date;
}

export function receiveAgentShare(params: ReceiveAgentShareParams): AgentShareReceiveResult {
  ensureAgentShareSchema(params.db);
  const now = (params.clock ?? (() => new Date()))();
  const nowIso = now.toISOString();

  const ref = params.shareRef?.trim();
  const id = params.shareId?.trim();
  if (!ref && !id) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "请提供受限交接引用（shareRef）或交接标识（shareId）。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请向用户获取有效的 shareRef。",
    });
  }

  const conn = params.db.getConnection();
  const row = ref
    ? (conn
        .prepare("SELECT * FROM agent_share_bundles WHERE share_ref = ?")
        .get(ref) as AgentShareBundleRow | undefined)
    : (conn
        .prepare("SELECT * FROM agent_share_bundles WHERE share_id = ?")
        .get(id!) as AgentShareBundleRow | undefined);

  if (!row) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_NOT_FOUND,
      message: "未找到指定的受限交接引用。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请确认 shareRef 是否正确或是否已被清理。",
    });
  }

  if (params.projectId && validateProjectId(params.projectId) !== row.project_id) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
      message: "受限交接不属于当前项目/上下文，已阻止跨范围读取。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请切回原任务所属上下文后重试。",
    });
  }

  if (
    params.expectedSourceJobId &&
    params.expectedSourceJobId.trim() !== (row.source_job_id ?? "")
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
      message: "受限交接的原任务归属与请求不符，已阻止读取。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请核对 sourceJobId 与 shareRef 的对应关系。",
    });
  }

  if (row.status === "reclaimed" || row.status === "revoked") {
    throw new HubError({
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      message: `该受限交接已被用户${row.status === "reclaimed" ? "收回" : "撤销"}，已阻止 Agent 读取。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "如需继续分析，请由用户重新勾选对象并生成新的交接引用。",
    });
  }

  if (row.status === "expired" || Date.parse(row.expires_at) <= now.getTime()) {
    if (row.status !== "expired") {
      params.db.runInTransaction((txConn) => {
        txConn
          .prepare(
            "UPDATE agent_share_bundles SET status = 'expired', updated_at = ? WHERE share_id = ?",
          )
          .run(nowIso, row.share_id);
        params.db.bumpStateVersionInTx();
      });
    }
    throw new HubError({
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      message: "该受限交接已过期，已阻止 Agent 读取。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请由用户重新发起受限交接以生成新的有效引用。",
    });
  }

  if (
    row.workspace_fingerprint &&
    params.expectedWorkspaceFingerprint &&
    params.expectedWorkspaceFingerprint.trim() !== row.workspace_fingerprint
  ) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "当前工作区与该交接绑定的来源工作区不一致，已阻止错误读取。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请切回原绑定工作区，或由用户在当前工作区重新生成交接。",
    });
  }

  const items = loadItemsForShare(params.db, row.share_id);
  let verifiedFilesCount = 0;
  let verifiedMessagesCount = 0;

  for (const item of items) {
    if (item.item_kind === "artifact") {
      const realPath = item.real_path;
      if (!realPath) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `共享产物「${item.title}」缺少安全文件路径记录，无法核验可读性。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请由用户重新生成受限交接。",
        });
      }
      const sensitive = isSensitiveFilePath(realPath);
      if (sensitive.sensitive) {
        throw new HubError({
          code: HUB_ERROR_CODES.SENSITIVE_ATTACHMENT_BLOCKED,
          message: `共享产物命中敏感规则，已阻止读取：${sensitive.reason}。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请立即收回该交接。",
        });
      }
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(realPath);
      } catch {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `共享产物「${item.title}」在磁盘上已不存在或不可读取，已阻止过期读取。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请核对原文件是否被移动或删除，必要时重新生成交接。",
        });
      }
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `共享产物「${item.title}」已变为软链接或非普通文件，已阻止读取。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请立即收回该交接并核查本地文件。",
        });
      }
      let liveSha256: string;
      try {
        const bytes = fs.readFileSync(realPath);
        liveSha256 = sha256Buffer(bytes);
      } catch {
        throw new HubError({
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `无法读取共享产物「${item.title}」的磁盘内容。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请检查本地文件权限后重试。",
        });
      }
      if (liveSha256 !== item.sha256) {
        throw new HubError({
          code: HUB_ERROR_CODES.SCRIPT_CHANGED,
          message: `共享产物「${item.title}」的磁盘内容已发生变化（SHA-256 不一致），已阻止读取过期或被篡改的数据。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "如确需共享新版本，请由用户重新核对并生成新的交接引用。",
        });
      }
      verifiedFilesCount += 1;
    } else if (item.item_kind === "message") {
      if (!item.content_excerpt || !SHA256_HEX_RE.test(item.sha256)) {
        throw new HubError({
          code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
          message: `共享消息「${item.title}」摘要或哈希校验失败。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请由用户重新选择该消息并生成交接。",
        });
      }
      verifiedMessagesCount += 1;
    }
  }

  const idempotentReplay = row.status === "received";

  const updatedRow = params.db.runInTransaction((txConn) => {
    txConn
      .prepare(
        `UPDATE agent_share_bundles
         SET status = 'received', receive_count = receive_count + 1, updated_at = ?
         WHERE share_id = ?`,
      )
      .run(nowIso, row.share_id);
    if (!idempotentReplay) {
      params.db.bumpStateVersionInTx();
    }
    return txConn
      .prepare("SELECT * FROM agent_share_bundles WHERE share_id = ?")
      .get(row.share_id) as unknown as AgentShareBundleRow;
  });

  return {
    bundle: mapBundleRow(updatedRow, items),
    idempotentReplay,
    verifiedFilesCount,
    verifiedMessagesCount,
    sourceJobId: updatedRow.source_job_id,
    verifiedAt: nowIso,
  };
}

export interface ReclaimOrRevokeAgentShareParams {
  db: HubDatabase;
  callerRole: "panel" | "agent";
  targetStatus: "reclaimed" | "revoked";
  shareRef?: string;
  shareId?: string;
  projectId?: string;
  clock?: () => Date;
}

export function reclaimOrRevokeAgentShare(
  params: ReclaimOrRevokeAgentShareParams,
): AgentShareBundleView {
  if (params.callerRole !== "panel") {
    throw new HubError({
      code: HUB_ERROR_CODES.AUTH_REQUIRED,
      message: "仅限用户在右侧栏收回或撤销受限交接，Agent 无权代替用户变更授权状态。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请在任务中心点击「收回交接」。",
    });
  }

  ensureAgentShareSchema(params.db);
  const nowIso = (params.clock ?? (() => new Date()))().toISOString();
  const ref = params.shareRef?.trim();
  const id = params.shareId?.trim();
  if (!ref && !id) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "请提供要收回/撤销的 shareRef 或 shareId。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请在交接列表中选择具体项。",
    });
  }

  const conn = params.db.getConnection();
  const row = ref
    ? (conn
        .prepare("SELECT * FROM agent_share_bundles WHERE share_ref = ?")
        .get(ref) as AgentShareBundleRow | undefined)
    : (conn
        .prepare("SELECT * FROM agent_share_bundles WHERE share_id = ?")
        .get(id!) as AgentShareBundleRow | undefined);

  if (!row) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_NOT_FOUND,
      message: "未找到指定的受限交接记录。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请刷新任务中心后重试。",
    });
  }

  if (params.projectId && validateProjectId(params.projectId) !== row.project_id) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
      message: "无权操作其他项目/上下文的受限交接。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先切回原上下文。",
    });
  }

  const updated = params.db.runInTransaction((txConn) => {
    txConn
      .prepare(
        `UPDATE agent_share_bundles
         SET status = ?, updated_at = ?
         WHERE share_id = ?`,
      )
      .run(params.targetStatus, nowIso, row.share_id);
    params.db.bumpStateVersionInTx();
    return txConn
      .prepare("SELECT * FROM agent_share_bundles WHERE share_id = ?")
      .get(row.share_id) as unknown as AgentShareBundleRow;
  });

  return mapBundleRow(updated, loadItemsForShare(params.db, updated.share_id));
}
