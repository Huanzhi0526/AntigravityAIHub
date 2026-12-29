import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AdapterRegistry, AiStudioAdapter } from "../adapters/index.js";
import { PLATFORM_LABELS, type PolicyEngine } from "../policy/index.js";
import {
  HUB_ERROR_CODES,
  HubError,
  JOB_STATUS_LABELS,
  JOB_STEP_STATUS_LABELS,
  METRIC_SOURCE_LABELS,
  PLAN_ACTION_LABELS,
  SETTLEMENT_SOURCE_LABELS,
  detectSensitivePatterns,
  sanitizeDisplayText,
  validateProjectId,
  type DiagnosticsAiStudioDraftFingerprint,
  type DiagnosticsAiStudioSummary,
  type DiagnosticsBundle,
  type DiagnosticsExportResult,
  type DiagnosticsExportedFile,
  type DiagnosticsFailureEntry,
  type DiagnosticsJobEntry,
  type DiagnosticsPlatformSummary,
  type DiagnosticsStepEntry,
  type DiagnosticsUsageUnitEntry,
  type HostDiagnostics,
  type HubErrorCode,
  type JobStatus,
  type JobStepStatus,
  type MetricSource,
  type PlanAction,
  type PlatformId,
  type PlatformStatusSummary,
  type ProjectAuditEvent,
  type ReconcileAuditLogView,
  type SettlementSource,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import {
  PLATFORM_OFFICIAL_VERIFY_URLS,
  resolveArtifactTargetPath,
  type WorkerEngine,
} from "../worker/index.js";
import {
  countDiagnosticsProtectionRecords,
  ensureDiagnosticsSchema,
  listRemoteResourceOwnership,
} from "./schema.js";

const WINDOWS_DRIVE_PATH_RE = /[A-Za-z]:\\[^\s"'`),;\]}】]+/g;
const WINDOWS_SLASH_SENSITIVE_PATH_RE =
  /[A-Za-z]:\/(?:Users|Windows|Program Files|Temp|tmp|var|etc|home|opt|Documents)[^\s"'`),;\]}】]*/gi;
const POSIX_LOCAL_ABS_PATH_RE =
  /(?:^|(?<=[\s"'`(=,（【:]))\/(?:Users|home|private\/var|var\/folders|tmp)\/[^\s"'`),;\]}】]+/g;
const EXTRA_SESSION_ASSIGNMENT_RE =
  /\b(?:session_id|sessionId|challengeToken|challenge_token|sidcc|jsessionid|phpsessid)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{6,}["']?/gi;

const FORBIDDEN_COLUMNS_EXCLUDED = [
  "projects.workspace_real_path",
  "projects.workspace_fingerprint",
  "project_allowed_dirs.real_path",
  "project_approved_scripts.real_path",
  "policy_proposals.challenge_token",
  "aistudio_drafts.prompt_text",
  "aistudio_drafts.prompt_preview",
  "aistudio_drafts.title",
  "global_drafts.prompt_text",
  "global_drafts.title",
  "task_plans.plan_input_json",
  "job_steps.step_spec_json",
  "jobs.goal(raw)",
  "job_steps.title(raw)",
  "availableProjects(other_projects)",
];

const PROMPT_KEY_NAMES = new Set([
  "prompt",
  "prompttext",
  "prompt_text",
  "promptpreview",
  "prompt_preview",
  "systemprompt",
  "system_prompt",
  "systeminstruction",
  "system_instruction",
  "userprompt",
  "user_prompt",
  "rawprompt",
  "raw_prompt",
  "instructions",
  "goal",
]);

interface ForbiddenLeakDenylist {
  rawPrompts: string[];
  secretsAndTokens: string[];
  sensitivePaths: string[];
  otherProjectIdentifiers: string[];
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf-8").digest("hex");
}

const RESERVED_DIAGNOSTICS_TOKENS = new Set([
  "platform_verified",
  "local_counter",
  "estimated",
  "unknown",
  "not_settled",
  "completed",
  "reconciling",
  "blocked",
  "failed",
  "running",
  "queued",
  "paused",
  "cancelled",
  "waiting_handoff",
  "manual_handoff",
  "automated",
  "export_diagnostics",
  "preview_cleanup",
  "execute_cleanup",
  "aux_pane_capable",
  "mcp_ui_only",
  "text_only",
  "hub_owned",
  "external_owned",
  "ownership_unknown",
  "release_pending",
  "released_verified",
  "handed_back_to_user",
  "free_tier_verified",
  "paid_key_detected",
  "billing_unknown",
  "playground_normal",
  "aihub/outputs",
  "aihub/outputs/",
]);

function isSafeToBlockAsPrompt(candidate: string, currentProjectId: string, currentProjectAlias: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length < 6) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (RESERVED_DIAGNOSTICS_TOKENS.has(lower)) {
    return false;
  }
  if (trimmed === currentProjectId || trimmed === currentProjectAlias) {
    return false;
  }
  return true;
}

function collectPromptStringsFromUnknown(
  value: unknown,
  out: Set<string>,
  currentProjectId: string,
  currentProjectAlias: string,
): void {
  if (!value || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPromptStringsFromUnknown(item, out, currentProjectId, currentProjectAlias);
    }
    return;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (
        PROMPT_KEY_NAMES.has(key.toLowerCase()) &&
        isSafeToBlockAsPrompt(trimmed, currentProjectId, currentProjectAlias)
      ) {
        out.add(trimmed);
      }
    } else if (val && typeof val === "object") {
      collectPromptStringsFromUnknown(val, out, currentProjectId, currentProjectAlias);
    }
  }
}

function collectForbiddenLeakDenylist(
  db: HubDatabase,
  aiStudio: AiStudioAdapter,
  currentProjectId: string,
  currentProjectAlias: string,
): ForbiddenLeakDenylist {
  const conn = db.getConnection();
  const rawPrompts = new Set<string>();
  const secretsAndTokens = new Set<string>();
  const sensitivePaths = new Set<string>();
  const otherProjectIds = new Set<string>();

  // 1. All AI Studio raw prompts across all projects (NEVER allowed in diagnostics!)
  try {
    const promptSamples = aiStudio.store.listRawPromptLeakCheckSamples();
    for (const sample of promptSamples) {
      const trimmedPrompt = sample.promptText.trim();
      if (isSafeToBlockAsPrompt(trimmedPrompt, currentProjectId, currentProjectAlias)) {
        rawPrompts.add(trimmedPrompt);
        for (const line of trimmedPrompt.split(/\r?\n/)) {
          const cleanLine = line.trim();
          if (cleanLine.length >= 12 && isSafeToBlockAsPrompt(cleanLine, currentProjectId, currentProjectAlias)) {
            rawPrompts.add(cleanLine);
          }
        }
      }
      const trimmedPreview = sample.promptPreview.trim();
      if (trimmedPreview.length >= 10 && isSafeToBlockAsPrompt(trimmedPreview, currentProjectId, currentProjectAlias)) {
        rawPrompts.add(trimmedPreview);
      }
      if (sample.projectId !== currentProjectId) {
        otherProjectIds.add(sample.draftId);
      }
    }
  } catch {
    // Ignore if AI Studio store is unavailable
  }

  // 1b. All Global Toolbox raw draft prompts & titles (NEVER allowed in diagnostics!)
  try {
    const hasGlobalDrafts = conn
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'global_drafts' LIMIT 1")
      .get() as { ok: number } | undefined;
    if (hasGlobalDrafts) {
      const globalDraftRows = conn
        .prepare("SELECT draft_id, scope_id, title, prompt_text FROM global_drafts")
        .all() as Array<{
        draft_id: string;
        scope_id: string;
        title: string;
        prompt_text: string;
      }>;
      for (const gd of globalDraftRows) {
        const trimmedPrompt = (gd.prompt_text ?? "").trim();
        if (isSafeToBlockAsPrompt(trimmedPrompt, currentProjectId, currentProjectAlias)) {
          rawPrompts.add(trimmedPrompt);
          for (const line of trimmedPrompt.split(/\r?\n/)) {
            const cleanLine = line.trim();
            if (cleanLine.length >= 12 && isSafeToBlockAsPrompt(cleanLine, currentProjectId, currentProjectAlias)) {
              rawPrompts.add(cleanLine);
            }
          }
        }
        const trimmedTitle = (gd.title ?? "").trim();
        if (trimmedTitle.length >= 6 && isSafeToBlockAsPrompt(trimmedTitle, currentProjectId, currentProjectAlias)) {
          rawPrompts.add(trimmedTitle);
        }
        if (gd.scope_id !== currentProjectId) {
          otherProjectIds.add(gd.draft_id);
        }
      }
    }
  } catch {
    // Ignore if global_drafts table is absent on legacy schema
  }

  // 2. Any prompt-like fields inside task_plans.plan_input_json and job_steps.step_spec_json
  const planRows = conn
    .prepare("SELECT project_id, plan_id, goal, plan_input_json FROM task_plans")
    .all() as Array<{
    project_id: string;
    plan_id: string;
    goal: string;
    plan_input_json: string | null;
  }>;
  for (const row of planRows) {
    if (row.project_id !== currentProjectId) {
      otherProjectIds.add(row.plan_id);
    }
    if (row.goal && row.goal.trim().length >= 8 && isSafeToBlockAsPrompt(row.goal, currentProjectId, currentProjectAlias)) {
      rawPrompts.add(row.goal.trim());
    }
    if (row.plan_input_json) {
      try {
        collectPromptStringsFromUnknown(
          JSON.parse(row.plan_input_json),
          rawPrompts,
          currentProjectId,
          currentProjectAlias,
        );
      } catch {
        // Ignore malformed JSON
      }
    }
  }

  const stepSpecRows = conn
    .prepare(
      `SELECT js.step_spec_json, j.project_id
       FROM job_steps js
       JOIN jobs j ON j.job_id = js.job_id`,
    )
    .all() as Array<{ step_spec_json: string; project_id: string }>;
  for (const row of stepSpecRows) {
    if (row.step_spec_json) {
      try {
        collectPromptStringsFromUnknown(
          JSON.parse(row.step_spec_json),
          rawPrompts,
          currentProjectId,
          currentProjectAlias,
        );
      } catch {
        // Ignore malformed JSON
      }
    }
  }

  // 3. All policy_proposals.challenge_token values across all projects
  const proposalRows = conn
    .prepare("SELECT challenge_token FROM policy_proposals")
    .all() as Array<{ challenge_token: string }>;
  for (const row of proposalRows) {
    if (row.challenge_token && row.challenge_token.trim().length >= 6) {
      secretsAndTokens.add(row.challenge_token.trim());
    }
  }

  // 4. All workspace_real_path & real_path private columns across all projects
  const projRows = conn
    .prepare("SELECT project_id, alias, workspace_real_path FROM projects")
    .all() as Array<{
    project_id: string;
    alias: string;
    workspace_real_path: string | null;
  }>;
  for (const row of projRows) {
    if (row.workspace_real_path && row.workspace_real_path.trim().length >= 4) {
      sensitivePaths.add(row.workspace_real_path.trim());
    }
    if (row.project_id !== currentProjectId) {
      otherProjectIds.add(row.project_id);
      if (row.alias && row.alias !== currentProjectAlias && row.alias.trim().length >= 3) {
        otherProjectIds.add(row.alias.trim());
      }
    }
  }

  const dirRows = conn
    .prepare("SELECT real_path FROM project_allowed_dirs")
    .all() as Array<{ real_path: string }>;
  for (const row of dirRows) {
    if (row.real_path && row.real_path.trim().length >= 4) {
      sensitivePaths.add(row.real_path.trim());
    }
  }

  const scriptRows = conn
    .prepare("SELECT real_path FROM project_approved_scripts")
    .all() as Array<{ real_path: string }>;
  for (const row of scriptRows) {
    if (row.real_path && row.real_path.trim().length >= 4) {
      sensitivePaths.add(row.real_path.trim());
    }
  }

  // 5. Other projects' jobs, request keys, artifacts, tombstones
  const otherJobRows = conn
    .prepare("SELECT job_id, request_key FROM jobs WHERE project_id != ?")
    .all(currentProjectId) as Array<{ job_id: string; request_key: string }>;
  for (const row of otherJobRows) {
    otherProjectIds.add(row.job_id);
    if (row.request_key && row.request_key.trim().length >= 6) {
      otherProjectIds.add(row.request_key.trim());
    }
  }

  const otherArtRows = conn
    .prepare("SELECT artifact_id FROM job_artifacts WHERE project_id != ?")
    .all(currentProjectId) as Array<{ artifact_id: string }>;
  for (const row of otherArtRows) {
    otherProjectIds.add(row.artifact_id);
  }

  const otherTombRows = conn
    .prepare(
      "SELECT original_job_id, request_key FROM diagnostics_request_key_tombstones WHERE project_id != ?",
    )
    .all(currentProjectId) as Array<{ original_job_id: string; request_key: string }>;
  for (const row of otherTombRows) {
    otherProjectIds.add(row.original_job_id);
    if (row.request_key && row.request_key.trim().length >= 6) {
      otherProjectIds.add(row.request_key.trim());
    }
  }

  return {
    rawPrompts: Array.from(rawPrompts).sort((a, b) => b.length - a.length),
    secretsAndTokens: Array.from(secretsAndTokens).sort((a, b) => b.length - a.length),
    sensitivePaths: Array.from(sensitivePaths).sort((a, b) => b.length - a.length),
    otherProjectIdentifiers: Array.from(otherProjectIds).sort((a, b) => b.length - a.length),
  };
}

export function scrubDiagnosticsText(
  input: string,
  denylist?: ForbiddenLeakDenylist,
  maxLength = 320,
): string {
  let text = sanitizeDisplayText(input, Math.max(maxLength, input.length));

  if (denylist) {
    for (const secret of denylist.secretsAndTokens) {
      if (secret && text.includes(secret)) {
        text = text.split(secret).join("<redacted-secret>");
      }
    }
    for (const prompt of denylist.rawPrompts) {
      if (prompt && text.includes(prompt)) {
        text = text.split(prompt).join("<redacted-prompt>");
      }
    }
    for (const rawPath of denylist.sensitivePaths) {
      if (rawPath && text.includes(rawPath)) {
        text = text.split(rawPath).join("<redacted-path>");
      }
      const slashVariant = rawPath.replace(/\\/g, "/");
      if (slashVariant !== rawPath && text.includes(slashVariant)) {
        text = text.split(slashVariant).join("<redacted-path>");
      }
    }
  }

  text = text
    .replace(WINDOWS_DRIVE_PATH_RE, "<redacted-path>")
    .replace(WINDOWS_SLASH_SENSITIVE_PATH_RE, "<redacted-path>")
    .replace(POSIX_LOCAL_ABS_PATH_RE, "<redacted-path>")
    .replace(EXTRA_SESSION_ASSIGNMENT_RE, "<redacted-secret>");

  return sanitizeDisplayText(text, maxLength);
}

function deepRedactDiagnosticsValue<T>(value: T, denylist: ForbiddenLeakDenylist): T {
  if (typeof value === "string") {
    return scrubDiagnosticsText(value, denylist, 500) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepRedactDiagnosticsValue(item, denylist)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = deepRedactDiagnosticsValue(v, denylist);
    }
    return out as T;
  }
  return value;
}

function verifyDiagnosticsZeroLeakage(
  serialized: string,
  denylist: ForbiddenLeakDenylist,
): void {
  const sensitiveMatches = detectSensitivePatterns(serialized);
  if (sensitiveMatches.length > 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.INTERNAL_ERROR,
      message: `诊断导出脱敏门禁拦截到敏感凭据/路径模式（${sensitiveMatches.join(", ")}），已中止导出。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请联系维护者核查诊断脱敏规则。",
    });
  }

  WINDOWS_DRIVE_PATH_RE.lastIndex = 0;
  if (WINDOWS_DRIVE_PATH_RE.test(serialized)) {
    WINDOWS_DRIVE_PATH_RE.lastIndex = 0;
    throw new HubError({
      code: HUB_ERROR_CODES.INTERNAL_ERROR,
      message: "诊断导出脱敏门禁拦截到本机绝对路径，已中止导出。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请联系维护者核查路径脱敏规则。",
    });
  }
  WINDOWS_DRIVE_PATH_RE.lastIndex = 0;

  for (const token of denylist.secretsAndTokens) {
    if (serialized.includes(token)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: "诊断导出脱敏门禁拦截到提案挑战令牌（challengeToken），已中止导出。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请联系维护者核查诊断导出字段过滤。",
      });
    }
  }

  for (const rawPrompt of denylist.rawPrompts) {
    if (serialized.includes(rawPrompt)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: "诊断导出脱敏门禁拦截到提示词原文，已中止导出。",
        retryable: false,
        possibleCharge: false,
        nextAction: "提示词原文仅允许以长度和 SHA-256 指纹摘要形式导出。",
      });
    }
  }

  for (const sensitivePath of denylist.sensitivePaths) {
    if (
      serialized.includes(sensitivePath) ||
      serialized.includes(sensitivePath.replace(/\\/g, "/"))
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: "诊断导出脱敏门禁拦截到私有本机路径列，已中止导出。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确保仅导出相对路径。",
      });
    }
  }

  for (const foreignId of denylist.otherProjectIdentifiers) {
    if (serialized.includes(foreignId)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INTERNAL_ERROR,
        message: "诊断导出跨项目隔离门禁拦截到其他项目数据，已中止导出。",
        retryable: false,
        possibleCharge: false,
        nextAction: "诊断导出严格限定于当前已确认项目。",
      });
    }
  }
}

function mapSettlementSourceToMetricSource(source: SettlementSource): MetricSource {
  if (source === "platform_verified") {
    return "platform_verified";
  }
  if (source === "estimated") {
    return "estimated";
  }
  return "unknown";
}

function sanitizePlatformForDiagnostics(
  platform: PlatformStatusSummary,
  denylist: ForbiddenLeakDenylist,
): DiagnosticsPlatformSummary {
  return {
    id: platform.id,
    displayName: platform.displayName,
    connectionStatus: platform.connectionStatus,
    connectionStatusLabel: platform.connectionStatusLabel,
    capabilityLevel: platform.capabilityLevel,
    capabilityLevelLabel: platform.capabilityLevelLabel,
    accountAlias: scrubDiagnosticsText(platform.accountAlias, denylist, 64),
    sampledAt: platform.sampledAt,
    dataSourceLabel: scrubDiagnosticsText(platform.dataSourceLabel, denylist, 160),
    ...(platform.freshness ? { freshness: platform.freshness } : {}),
    ...(platform.staleReason
      ? { staleReason: scrubDiagnosticsText(platform.staleReason, denylist, 240) }
      : {}),
    ...(platform.guardState ? { guardState: platform.guardState } : {}),
    ...(platform.dependency
      ? {
          dependency: {
            ...platform.dependency,
            locationLabel: scrubDiagnosticsText(platform.dependency.locationLabel, denylist, 160),
            ...(platform.dependency.installGuide
              ? { installGuide: scrubDiagnosticsText(platform.dependency.installGuide, denylist, 240) }
              : {}),
            ...(platform.dependency.installHint
              ? { installHint: scrubDiagnosticsText(platform.dependency.installHint, denylist, 240) }
              : {}),
          },
        }
      : {}),
    metrics: platform.metrics.map((m) => ({
      ...m,
      label: scrubDiagnosticsText(m.label, denylist, 80),
      displayValue: scrubDiagnosticsText(m.displayValue, denylist, 120),
      ...(m.resetDisplay
        ? { resetDisplay: scrubDiagnosticsText(m.resetDisplay, denylist, 80) }
        : {}),
      ...(m.note ? { note: scrubDiagnosticsText(m.note, denylist, 200) } : {}),
    })),
    missingPreconditions: platform.missingPreconditions.map((item) =>
      scrubDiagnosticsText(item, denylist, 220),
    ),
    nextStep: scrubDiagnosticsText(platform.nextStep, denylist, 240),
    officialUrl: platform.officialUrl,
    ...(platform.error
      ? {
          error: {
            code: platform.error.code,
            message: scrubDiagnosticsText(platform.error.message, denylist, 240),
            retryable: platform.error.retryable,
            possibleCharge: platform.error.possibleCharge,
            nextAction: scrubDiagnosticsText(platform.error.nextAction, denylist, 220),
          },
        }
      : {}),
    runtimes: (platform.runtimes ?? []).map((rt) => ({
      id: scrubDiagnosticsText(rt.id, denylist, 96),
      sessionName: scrubDiagnosticsText(rt.sessionName, denylist, 80),
      hardware: scrubDiagnosticsText(rt.hardware, denylist, 48),
      status: scrubDiagnosticsText(rt.status, denylist, 80),
      ownership: rt.ownership,
      ownershipLabel: rt.ownershipLabel,
    })),
  };
}

function writeDiagnosticsFileAtomically(params: {
  db: HubDatabase;
  projectId: string;
  outputDirScope: string;
  serializedJson: string;
  now: Date;
}): DiagnosticsExportedFile | null {
  const compactTs = params.now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const normalizedScope = params.outputDirScope.replace(/\\/g, "/").replace(/\/+$/, "");
  const relativePath = `${normalizedScope}/diagnostics/hub-diagnostics-${compactTs}-${crypto
    .randomBytes(3)
    .toString("hex")}.json`;

  const resolved = resolveArtifactTargetPath(params.db, params.projectId, relativePath);
  if (!resolved) {
    return null;
  }

  const parentDir = path.dirname(resolved.targetPath);
  fs.mkdirSync(parentDir, { recursive: true });
  const realParent = fs.realpathSync(parentDir);
  const relCheck = path.relative(resolved.baseDir, realParent);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    throw new HubError({
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "诊断输出目录经符号链接解析后越出项目安全边界，已拒绝写入。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请检查当前项目输出目录配置后重试。",
    });
  }

  const payloadBuf = Buffer.from(params.serializedJson, "utf-8");
  const sha256 = crypto.createHash("sha256").update(payloadBuf).digest("hex");
  const partPath = `${resolved.targetPath}.${crypto.randomBytes(4).toString("hex")}.part`;
  let renamed = false;

  try {
    fs.writeFileSync(partPath, payloadBuf);
    fs.renameSync(partPath, resolved.targetPath);
    renamed = true;
  } finally {
    if (!renamed && fs.existsSync(partPath)) {
      try {
        fs.unlinkSync(partPath);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  return {
    relativePath,
    sizeBytes: payloadBuf.byteLength,
    sha256,
    createdAt: params.now.toISOString(),
  };
}

export interface ExportDiagnosticsParams {
  db: HubDatabase;
  adapters: AdapterRegistry;
  aiStudio: AiStudioAdapter;
  policyEngine: PolicyEngine;
  workerEngine: WorkerEngine;
  hubVersion: string;
  projectId: string;
  host: HostDiagnostics;
  clock: () => Date;
  writeFile?: boolean;
  maxEvents?: number;
  maxJobs?: number;
}

export async function exportProjectDiagnostics(
  params: ExportDiagnosticsParams,
): Promise<DiagnosticsExportResult> {
  ensureDiagnosticsSchema(params.db);
  const projectId = validateProjectId(params.projectId);
  const project = params.db.getProjectById(projectId);
  if (!project) {
    throw new HubError({
      code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
      message: "指定的项目不存在或尚未登记，无法导出脱敏诊断。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先选择或登记有效的当前项目。",
    });
  }

  const now = params.clock();
  const nowIso = now.toISOString();
  const maxEvents = Math.max(1, Math.min(100, Math.floor(params.maxEvents ?? 50)));
  const maxJobs = Math.max(1, Math.min(50, Math.floor(params.maxJobs ?? 20)));

  const denylist = collectForbiddenLeakDenylist(
    params.db,
    params.aiStudio,
    project.projectId,
    project.alias,
  );

  const rawPlatforms = await params.adapters.collectAllStatuses({
    projectId: project.projectId,
    refresh: false,
  });
  const sanitizedPlatforms = rawPlatforms.map((p) =>
    sanitizePlatformForDiagnostics(p, denylist),
  );

  const aiOverview = params.aiStudio.getOverviewDetail(project.projectId);
  const aiAllCounters = params.aiStudio.store.listAllLocalCounters(project.projectId);
  const draftFingerprints: DiagnosticsAiStudioDraftFingerprint[] = aiOverview.drafts.map((d) => ({
    draftId: d.draftId,
    targetModel: scrubDiagnosticsText(d.targetModel, denylist, 80),
    viewState: d.viewState,
    promptCharCount: d.promptCharCount,
    promptSha256: d.promptSha256,
    attachmentCount: d.attachmentCount,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  }));

  const aistudioSummary: DiagnosticsAiStudioSummary = {
    hasObservation: aiOverview.hasObservation,
    accountAlias: scrubDiagnosticsText(aiOverview.accountAlias, denylist, 64),
    selectedModelDisplay: scrubDiagnosticsText(aiOverview.selectedModelDisplay, denylist, 80),
    billingState: aiOverview.billingState,
    billingStateLabel: aiOverview.billingStateLabel,
    pageMode: aiOverview.pageMode,
    pageModeLabel: aiOverview.pageModeLabel,
    dataSourceLabel: scrubDiagnosticsText(aiOverview.dataSourceLabel, denylist, 160),
    sampledAt: aiOverview.sampledAt,
    webVisibleLimit: {
      ...aiOverview.webVisibleLimit,
      displayText: scrubDiagnosticsText(aiOverview.webVisibleLimit.displayText, denylist, 120),
      note: scrubDiagnosticsText(aiOverview.webVisibleLimit.note, denylist, 200),
    },
    localDailyCountsByModel:
      aiAllCounters.length > 0 ? aiAllCounters : aiOverview.localDailyCountsByModel,
    riskBlocks: aiOverview.riskBlocks.map((b) => ({
      ...b,
      title: scrubDiagnosticsText(b.title, denylist, 120),
      reason: scrubDiagnosticsText(b.reason, denylist, 240),
      nextAction: scrubDiagnosticsText(b.nextAction, denylist, 220),
    })),
    purePlaygroundUrl: aiOverview.purePlaygroundUrl,
    draftCount: draftFingerprints.length,
    drafts: draftFingerprints,
    counters: { ...aiOverview.counters },
  };

  const policyOverview = params.policyEngine.getOverview(project.projectId);
  const jobsPage = params.workerEngine.queryJobs({
    projectId: project.projectId,
    limit: maxJobs,
  });

  const conn = params.db.getConnection();
  const usageSourceCounts: Record<MetricSource, number> = {
    platform_verified: 0,
    local_counter: 0,
    estimated: 0,
    unknown: 0,
  };

  // Count metric sources from platforms
  const platformMetricSources = new Map<PlatformId, Set<MetricSource>>();
  for (const plat of sanitizedPlatforms) {
    const set = new Set<MetricSource>();
    for (const metric of plat.metrics) {
      set.add(metric.source);
      usageSourceCounts[metric.source] += 1;
    }
    platformMetricSources.set(plat.id, set);
  }

  // Count local counters for AI Studio
  for (const counter of aistudioSummary.localDailyCountsByModel) {
    if (counter.count > 0) {
      usageSourceCounts.local_counter += 1;
    }
  }

  // Build recentJobs (strictly excluding raw goal & raw step title; keeping charCount + sha256)
  // and collect recentFailuresAndBlocks & per-unit settlement sources.
  const unitSettlementSources = new Map<string, Set<MetricSource>>();
  const recentFailuresAndBlocks: DiagnosticsFailureEntry[] = [];
  const recentJobs: DiagnosticsJobEntry[] = [];

  for (const job of jobsPage.jobs) {
    const jobSettlementSources = new Set<SettlementSource>(
      job.reconcileSummary?.settlementSources ?? [],
    );

    const steps: DiagnosticsStepEntry[] = job.steps.map((step) => {
      const stepSource: SettlementSource = step.settlementSource ?? "unknown";
      if (step.settlementSource) {
        jobSettlementSources.add(step.settlementSource);
      }
      const mappedSource = mapSettlementSourceToMetricSource(stepSource);
      if (step.actualCosts.length > 0 || step.status === "completed" || step.status === "reconciling") {
        usageSourceCounts[mappedSource] += 1;
      }

      for (const cost of [...step.actualCosts, ...step.latestQuotedCosts]) {
        const key = `${cost.platform}:${cost.unitKey}`;
        const existing = unitSettlementSources.get(key) ?? new Set<MetricSource>();
        existing.add(
          cost.settlementSource
            ? mapSettlementSourceToMetricSource(cost.settlementSource)
            : mappedSource,
        );
        unitSettlementSources.set(key, existing);
      }

      const possibleCharge =
        step.status === "reconciling" ||
        step.blockedCode === HUB_ERROR_CODES.SUBMISSION_UNKNOWN ||
        step.blockedCode === HUB_ERROR_CODES.RELEASE_PENDING ||
        step.attempts.some(
          (a) =>
            a.submissionState === "submitted" ||
            a.submissionState === "unknown" ||
            a.status === "unknown_submission" ||
            a.status === "failed_after_submit",
        );

      if (
        step.status === "failed" ||
        step.status === "blocked" ||
        step.status === "reconciling" ||
        step.blockedCode !== null
      ) {
        recentFailuresAndBlocks.push({
          jobId: job.jobId,
          stepId: step.stepId,
          platform: step.platform,
          status: step.status,
          errorCode: step.blockedCode ?? (step.status === "failed" ? "INTERNAL_ERROR" : "BUDGET_BLOCKED"),
          reason: scrubDiagnosticsText(
            step.blockedReason ?? step.reconcileNote ?? `步骤处于 ${step.statusLabel} 状态。`,
            denylist,
            240,
          ),
          possibleCharge,
          nextAction: scrubDiagnosticsText(
            step.nextAction ?? "请结合官方核对入口与当前预算/授权状态核查后再决定下一步。",
            denylist,
            220,
          ),
          officialVerifyUrl: step.officialVerifyUrl ?? PLATFORM_OFFICIAL_VERIFY_URLS[step.platform],
          updatedAt: step.finishedAt ?? job.updatedAt,
        });
      }

      return {
        stepId: step.stepId,
        stepOrder: step.stepOrder,
        platform: step.platform,
        action: step.action as PlanAction,
        actionLabel: PLAN_ACTION_LABELS[step.action] ?? step.actionLabel,
        status: step.status as JobStepStatus,
        statusLabel: JOB_STEP_STATUS_LABELS[step.status] ?? step.statusLabel,
        titleCharCount: step.title.length,
        titleSha256: sha256Hex(step.title),
        attemptCount: step.attemptCount,
        remoteRef: step.remoteRef ? scrubDiagnosticsText(step.remoteRef, denylist, 96) : null,
        settlementSource: stepSource,
        settlementSourceLabel: SETTLEMENT_SOURCE_LABELS[stepSource],
        blockedCode: step.blockedCode,
        blockedReason: step.blockedReason
          ? scrubDiagnosticsText(step.blockedReason, denylist, 240)
          : null,
        possibleCharge,
        nextAction: step.nextAction
          ? scrubDiagnosticsText(step.nextAction, denylist, 220)
          : null,
        actualCosts: step.actualCosts.map((c) => ({
          ...c,
          displayValue: scrubDiagnosticsText(c.displayValue, denylist, 80),
          ...(c.basis ? { basis: scrubDiagnosticsText(c.basis, denylist, 80) } : {}),
        })),
        latestQuotedCosts: step.latestQuotedCosts.map((c) => ({
          ...c,
          displayValue: scrubDiagnosticsText(c.displayValue, denylist, 80),
          ...(c.basis ? { basis: scrubDiagnosticsText(c.basis, denylist, 80) } : {}),
        })),
      };
    });

    const jobPossibleCharge =
      job.status === "reconciling" ||
      job.blockedCode === HUB_ERROR_CODES.SUBMISSION_UNKNOWN ||
      job.blockedCode === HUB_ERROR_CODES.RELEASE_PENDING ||
      steps.some((s) => s.possibleCharge);

    if (
      (job.status === "failed" || job.status === "blocked" || job.status === "reconciling") &&
      !recentFailuresAndBlocks.some((f) => f.jobId === job.jobId)
    ) {
      recentFailuresAndBlocks.push({
        jobId: job.jobId,
        stepId: job.blockedStepId,
        platform: "hub",
        status: job.status,
        errorCode: job.blockedCode ?? "INTERNAL_ERROR",
        reason: scrubDiagnosticsText(
          job.blockedReason ?? `任务处于 ${job.statusLabel} 状态。`,
          denylist,
          240,
        ),
        possibleCharge: jobPossibleCharge,
        nextAction: scrubDiagnosticsText(
          job.nextAction ?? "请检查任务步骤与预算状态。",
          denylist,
          220,
        ),
        officialVerifyUrl: job.officialVerifyUrls?.[0]?.url ?? null,
        updatedAt: job.updatedAt,
      });
    }

    recentJobs.push({
      jobId: job.jobId,
      planId: job.planId,
      status: job.status as JobStatus,
      statusLabel: JOB_STATUS_LABELS[job.status] ?? job.statusLabel,
      executionMode: job.safetyAudit.executionMode,
      submittedPolicyVersion: job.submittedPolicyVersion,
      effectivePolicyVersion: job.effectivePolicyVersion,
      goalCharCount: job.goal.length,
      goalSha256: sha256Hex(job.goal),
      totalSteps: job.totalSteps,
      completedSteps: job.completedSteps,
      blockedSteps: job.blockedSteps,
      failedSteps: job.failedSteps,
      blockedCode: job.blockedCode,
      blockedReason: job.blockedReason
        ? scrubDiagnosticsText(job.blockedReason, denylist, 240)
        : null,
      blockedStepId: job.blockedStepId,
      possibleCharge: jobPossibleCharge,
      nextAction: job.nextAction ? scrubDiagnosticsText(job.nextAction, denylist, 220) : null,
      settlementSources: Array.from(jobSettlementSources),
      safetyAudit: { ...job.safetyAudit },
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      updatedAt: job.updatedAt,
      steps,
    });
  }

  // Also include platform adapter errors & AI Studio risk blocks in recentFailuresAndBlocks
  for (const plat of sanitizedPlatforms) {
    if (plat.error) {
      recentFailuresAndBlocks.push({
        jobId: "platform_status",
        stepId: null,
        platform: plat.id,
        status: plat.connectionStatus,
        errorCode: plat.error.code,
        reason: plat.error.message,
        possibleCharge: plat.error.possibleCharge,
        nextAction: plat.error.nextAction,
        officialVerifyUrl: plat.officialUrl,
        updatedAt: plat.sampledAt ?? nowIso,
      });
    }
  }
  for (const risk of aistudioSummary.riskBlocks) {
    recentFailuresAndBlocks.push({
      jobId: "aistudio_guard",
      stepId: null,
      platform: "aistudio",
      status: aistudioSummary.billingState,
      errorCode: risk.code,
      reason: risk.reason,
      possibleCharge: risk.possibleCharge,
      nextAction: risk.nextAction,
      officialVerifyUrl: aistudioSummary.purePlaygroundUrl,
      updatedAt: aistudioSummary.sampledAt ?? nowIso,
    });
  }

  // Build per-platform per-unit usage & source summary
  const usageByUnit: DiagnosticsUsageUnitEntry[] = policyOverview.budgets.map((unit) => {
    const sources = new Set<MetricSource>();
    const fromSettlement = unitSettlementSources.get(`${unit.platform}:${unit.unitKey}`);
    if (fromSettlement) {
      for (const s of fromSettlement) {
        sources.add(s);
      }
    }
    const fromPlatform = platformMetricSources.get(unit.platform);
    if (fromPlatform) {
      for (const s of fromPlatform) {
        sources.add(s);
      }
    }
    if (unit.platform === "aistudio") {
      sources.add("local_counter");
    }
    if (sources.size === 0) {
      sources.add("unknown");
    }
    const sourceList = Array.from(sources);
    return {
      platform: unit.platform,
      platformLabel: PLATFORM_LABELS[unit.platform],
      unitKey: unit.unitKey,
      unitLabel: unit.unitLabel,
      cycleKey: policyOverview.cycleKey,
      configured: unit.configured,
      accountCycleLimitDisplay: unit.accountCycleLimitDisplay,
      projectLimitDisplay: unit.projectLimitDisplay,
      taskLimitDisplay: unit.taskLimitDisplay,
      accountUsedDisplay: unit.accountUsedDisplay,
      accountReservedDisplay: unit.accountReservedDisplay,
      projectUsedDisplay: unit.projectUsedDisplay,
      projectReservedDisplay: unit.projectReservedDisplay,
      allocatableDisplay: unit.allocatableDisplay,
      usageSources: sourceList,
      usageSourceLabels: sourceList.map((s) => METRIC_SOURCE_LABELS[s]),
    };
  });

  // Load strictly current-project events & reconcile audit logs
  const rawEvents = params.db.listProjectEvents(project.projectId, maxEvents);
  const projectEvents: ProjectAuditEvent[] = rawEvents.map((ev) => ({
    id: ev.id,
    eventType: scrubDiagnosticsText(ev.eventType, denylist, 48),
    summary: scrubDiagnosticsText(ev.summary, denylist, 240),
    createdAt: ev.createdAt,
  }));

  const rawReconcileRows = conn
    .prepare(
      `SELECT log_id, job_id, step_id, attempt_id, action, outcome,
              resubmit_count, regenerate_count, settlement_source, note, created_at
       FROM reconcile_audit_log
       WHERE project_id = ?
       ORDER BY created_at DESC, log_id DESC
       LIMIT ?`,
    )
    .all(project.projectId, maxEvents) as Array<{
    log_id: string;
    job_id: string;
    step_id: string | null;
    attempt_id: string | null;
    action: ReconcileAuditLogView["action"];
    outcome: string;
    resubmit_count: number;
    regenerate_count: number;
    settlement_source: SettlementSource | null;
    note: string;
    created_at: string;
  }>;

  const reconcileEvents: ReconcileAuditLogView[] = rawReconcileRows.map((row) => ({
    logId: row.log_id,
    jobId: row.job_id,
    stepId: row.step_id,
    attemptId: row.attempt_id,
    action: row.action,
    outcome: scrubDiagnosticsText(row.outcome, denylist, 64),
    resubmitCount: Number(row.resubmit_count),
    regenerateCount: Number(row.regenerate_count),
    settlementSource: row.settlement_source,
    note: scrubDiagnosticsText(row.note, denylist, 240),
    createdAt: row.created_at,
  }));

  const policyChangeHistory = policyOverview.changeHistory.map((entry) => ({
    ...entry,
    summary: scrubDiagnosticsText(entry.summary, denylist, 240),
    diffs: entry.diffs.map((d) => ({
      ...d,
      label: scrubDiagnosticsText(d.label, denylist, 100),
      before: scrubDiagnosticsText(d.before, denylist, 120),
      after: scrubDiagnosticsText(d.after, denylist, 120),
    })),
  }));

  const unreleasedResources = listRemoteResourceOwnership(conn, project.projectId, {
    onlyUnreleased: true,
  }).map((r) => ({
    ...r,
    remoteRef: scrubDiagnosticsText(r.remoteRef, denylist, 128),
    sessionName: r.sessionName ? scrubDiagnosticsText(r.sessionName, denylist, 80) : null,
    note: r.note ? scrubDiagnosticsText(r.note, denylist, 240) : null,
  }));

  // Compute protection counts for diagnostics visibility
  const activeJobCount = Number(
    (
      conn
        .prepare(
          `SELECT COUNT(*) AS cnt FROM jobs
           WHERE project_id = ? AND status IN ('queued', 'running', 'paused', 'waiting_handoff')`,
        )
        .get(project.projectId) as { cnt: number }
    ).cnt,
  );
  const reconcilingJobCount = Number(
    (
      conn
        .prepare(
          `SELECT COUNT(*) AS cnt FROM jobs
           WHERE project_id = ? AND status = 'reconciling'`,
        )
        .get(project.projectId) as { cnt: number }
    ).cnt,
  );
  const unsettledReservationJobCount = Number(
    (
      conn
        .prepare(
          `SELECT COUNT(DISTINCT job_id) AS cnt FROM (
             SELECT job_id, platform, unit_key, SUM(reserved_delta_minor) AS net_res
             FROM budget_ledger_entries
             WHERE project_id = ?
             GROUP BY job_id, platform, unit_key
             HAVING SUM(reserved_delta_minor) > 0
           )`,
        )
        .get(project.projectId) as { cnt: number }
    ).cnt,
  );
  const protectionRecords = countDiagnosticsProtectionRecords(conn, project.projectId);

  const sanitizedHost: HostDiagnostics = {
    clientName: scrubDiagnosticsText(params.host.clientName, denylist, 64),
    clientVersion: scrubDiagnosticsText(params.host.clientVersion, denylist, 32),
    protocolVersion: scrubDiagnosticsText(params.host.protocolVersion, denylist, 32),
    supportsMcpUi: params.host.supportsMcpUi,
    supportsAntigravityAuxPane: params.host.supportsAntigravityAuxPane,
    uiRenderMode: params.host.uiRenderMode,
    uiRenderNote: scrubDiagnosticsText(params.host.uiRenderNote, denylist, 240),
  };

  const bundleDraft: DiagnosticsBundle = {
    diagnosticsSchemaVersion: 1,
    hubVersion: params.hubVersion,
    snapshotSchemaVersion: 1,
    databaseSchemaVersion: params.db.schemaVersion,
    stateVersion: params.db.getStateVersion(),
    generatedAt: nowIso,
    project: {
      projectId: project.projectId,
      alias: scrubDiagnosticsText(project.alias, denylist, 64),
      outputDirLabel: scrubDiagnosticsText(project.outputDirLabel, denylist, 128),
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    },
    host: sanitizedHost,
    platforms: sanitizedPlatforms,
    aistudio: aistudioSummary,
    usageByUnit,
    usageSourceCounts,
    recentFailuresAndBlocks,
    recentJobs,
    projectEvents,
    reconcileEvents,
    policyChangeHistory,
    unreleasedResources,
    protectionSummary: {
      activeJobCount,
      reconcilingJobCount,
      unsettledReservationJobCount,
      unreleasedResourceCount: unreleasedResources.length,
      preservedArtifactsCount: protectionRecords.preservedArtifactsCount,
      idempotencyTombstoneCount: protectionRecords.idempotencyTombstoneCount,
    },
    redactionAudit: {
      sensitiveLeakCount: 0,
      rawPromptLeakCount: 0,
      crossProjectLeakCount: 0,
      forbiddenColumnsExcluded: [...FORBIDDEN_COLUMNS_EXCLUDED],
      verifiedAt: nowIso,
    },
  };

  const finalBundle = deepRedactDiagnosticsValue(bundleDraft, denylist);
  const serialized = JSON.stringify(finalBundle, null, 2);

  // Zero-tolerance leakage & cross-project isolation gate
  verifyDiagnosticsZeroLeakage(serialized, denylist);

  const shouldWriteFile = params.writeFile !== false;
  let exportedFile: DiagnosticsExportedFile | null = null;
  if (shouldWriteFile) {
    exportedFile = writeDiagnosticsFileAtomically({
      db: params.db,
      projectId: project.projectId,
      outputDirScope: policyOverview.outputDirScope || "AIHub/outputs",
      serializedJson: serialized,
      now,
    });
  }

  params.db.appendProjectEvent(
    project.projectId,
    "diagnostics_exported",
    exportedFile
      ? `已导出当前项目脱敏排错诊断包（${exportedFile.relativePath} · 0 凭据 / 0 提示词原文 / 0 跨项目泄露）。`
      : "已导出当前项目脱敏排错诊断摘要（0 凭据 / 0 提示词原文 / 0 跨项目泄露）。",
  );

  const summary = exportedFile
    ? `已导出项目「${project.alias}」脱敏排错诊断（Hub v${params.hubVersion} · DB Schema v${params.db.schemaVersion} · 已落盘至 ${exportedFile.relativePath}；失败/阻塞 ${finalBundle.recentFailuresAndBlocks.length} 项；凭据/提示词原文/敏感路径/跨项目检出均为 0）。`
    : `已生成项目「${project.alias}」脱敏排错诊断（Hub v${params.hubVersion} · DB Schema v${params.db.schemaVersion}；失败/阻塞 ${finalBundle.recentFailuresAndBlocks.length} 项；凭据/提示词原文/敏感路径/跨项目检出均为 0）。`;

  return {
    action: "export_diagnostics",
    projectId: project.projectId,
    projectAlias: project.alias,
    diagnostics: finalBundle,
    exportedFile,
    summary,
  };
}
