import { isProjectDispatchPaused } from "../storage/dispatch-state.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  evaluateAiStudioFeasibility,
  canUnlockR20ProductionGate,
} from "../adapters/aistudio/feasibility.js";
import {
  PROHIBITED_MEMBER_CHANNELS,
  type AiStudioMemberConnector,
} from "../adapters/aistudio/member-connector.js";
import { HUMAN_LISTENING_NOT_RUN_DEFAULT } from "../adapters/aistudio/speech-member-channel.js";
import { inspectAudioContainer } from "../adapters/aistudio/speech-studio.js";
import { inspectAndValidateScriptFileR11 } from "../adapters/colab/script-notebook-runner.js";
import { inspectFlowImageBytes } from "../adapters/flow/image-inspector.js";
import { FLOW_IMAGE_MODEL_QUOTA_RULES } from "../adapters/flow/image-quota.js";
import { inspectFlowVideoBytes } from "../adapters/flow/video-inspector.js";
import { isPathInsideRealDir, isSensitiveFilePath } from "../policy/index.js";
import {
  CROSS_PLATFORM_R31_DISPOSITION_LABELS,
  CROSS_PLATFORM_R31_STAGE_LABELS,
  CROSS_PLATFORM_R31_STATUS_LABELS,
  GLOBAL_TOOLBOX_PROJECT_ID,
  HUB_ERROR_CODES,
  R31_TICKET_ID,
  detectSensitivePatterns,
  isGlobalToolboxId,
  sanitizeAccountAlias,
  sanitizeDisplayText,
  sanitizeMultilineText,
  validateProjectId,
  type AiStudioFeasibilityAssessment,
  type CrossPlatformVideoR31ActionRequest,
  type CrossPlatformVideoR31ActionResult,
  type CrossPlatformVideoR31ColabOwnership,
  type CrossPlatformVideoR31DispositionPolicy,
  type CrossPlatformVideoR31DispositionStatus,
  type CrossPlatformVideoR31ExecutionTier,
  type CrossPlatformVideoR31PipelineStatus,
  type CrossPlatformVideoR31PipelineView,
  type CrossPlatformVideoR31ProvenanceManifest,
  type CrossPlatformVideoR31ReclaimReceipt,
  type CrossPlatformVideoR31SelectedImage,
  type CrossPlatformVideoR31StageAuditRecord,
  type CrossPlatformVideoR31StageId,
  type CrossPlatformVideoR31StageStatus,
  type CrossPlatformVideoR31Summary,
  type CrossPlatformVideoR31UsageSummary,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";

// ============================================================
// R31 (#79): 跨平台受控成片流水线（Spec #48 用户故事 12、13、20、54）
//
// 职责与不变量：
// 1. 严格 4 阶段：Flow 选图选择性移交 -> AI Studio 写旁白 -> AI Studio 配音 -> Colab 合成与回收。
// 2. 移交不扩权：grantsNewSpendAuth 恒为 false，拒绝未授权路径/通配符/全量扫盘/跨账号混用。
// 3. 生产默认模式强制执行 R04/R20 门禁，保持 blocked，绝不伪造在线成功或回退付费 API/回环桥。
// 4. 受控隔离模式必须显式标注 executionTier: "isolated_controlled" 与 liveOnlineExecution: "NOT_RUN"。
// 5. 断点恢复（disconnected / quota_exhausted）严格跳过已完成阶段，上游零重复提交。
// 6. Colab 外部用户实例绝不误释放；hub_owned 释放后必须二次核验 sessions，未确认上浮 RELEASE_PENDING。
// 7. 幂等建表，绝不修改 src/storage/migrations.ts（保持 schemaVersion = 5）。
// ============================================================

const initializedR31Dbs = new WeakSet<DatabaseSync>();

const STAGE_ORDER: readonly CrossPlatformVideoR31StageId[] = [
  "stage1_flow_handoff",
  "stage2_aistudio_narration",
  "stage3_aistudio_tts",
  "stage4_colab_assembly",
] as const;

const DEFAULT_RECLAIM_MARGIN_SECONDS = 120;
const DEFAULT_ESTIMATED_RUN_SECONDS = 180;
const DEFAULT_BUDGET_LIMIT_MINOR = 100;
const DEFAULT_NARRATION_COST_MINOR = 10;
const DEFAULT_TTS_COST_MINOR = 20;
const DEFAULT_COLAB_COST_MINOR = 30;

export interface R31ControlledNarrationResult {
  narrationText: string;
  modelId: string;
  channel: string;
  remoteRef?: string;
}

export interface R31ControlledTtsResult {
  audioBytes: Buffer;
  format: "wav" | "mp3" | "ogg";
  fileName?: string;
  modelId: string;
  channel: string;
  remoteRef?: string;
}

export interface R31ControlledColabAssemblyResult {
  videoBytes: Buffer;
  fileName?: string;
  remoteRef?: string;
  stopCommandIssued?: boolean;
  sessionsVerifiedAfterStop?: boolean;
}

export interface R31ControlledExecutors {
  generateNarration?: (ctx: {
    pipelineId: string;
    projectId: string;
    accountAlias: string;
    prompt: string;
    modelId: string;
    selectedImages: CrossPlatformVideoR31SelectedImage[];
    channel: string;
  }) => Promise<R31ControlledNarrationResult>;
  synthesizeSpeech?: (ctx: {
    pipelineId: string;
    projectId: string;
    accountAlias: string;
    narrationText: string;
    modelId: string;
    voiceId: string;
    stylePrompt: string;
    channel: string;
  }) => Promise<R31ControlledTtsResult>;
  assembleVideoOnColab?: (ctx: {
    pipelineId: string;
    projectId: string;
    runtimeId: string;
    sessionName: string;
    accountAlias: string;
    hardware: string;
    ownership: CrossPlatformVideoR31ColabOwnership;
    disposition: CrossPlatformVideoR31DispositionPolicy;
    selectedImages: CrossPlatformVideoR31SelectedImage[];
    audioPath: string;
    audioSha256: string;
    scriptPath: string;
    scriptSha256: string;
  }) => Promise<R31ControlledColabAssemblyResult>;
}

export interface CrossPlatformVideoR31ServiceOptions {
  db: HubDatabase;
  currentScope?: (projectId: string) => { account: string | null; revoked: boolean };
  artifactRootDir?: string;
  memberConnector?: AiStudioMemberConnector;
  feasibilityProvider?: () => AiStudioFeasibilityAssessment;
  controlledExecutors?: R31ControlledExecutors;
  authorizedInputRoots?: readonly string[];
  authorizedExportRoots?: readonly string[];
  clock?: () => Date;
}

interface PipelineRow {
  pipeline_id: string;
  project_id: string;
  title: string;
  account_alias: string;
  execution_tier: CrossPlatformVideoR31ExecutionTier;
  status: CrossPlatformVideoR31PipelineStatus;
  current_stage_id: CrossPlatformVideoR31StageId;
  created_by: "panel" | "agent";
  last_actor: "panel" | "agent";
  actors_used_json: string;
  r04_gate_verdict: "adoptable" | "blocked";
  r04_blocking_reasons_json: string;
  selected_images_json: string;
  narration_prompt: string;
  narration_model_id: string;
  narration_text: string | null;
  narration_sha256: string | null;
  speech_model_id: string;
  speech_voice_id: string;
  speech_style_prompt: string;
  execution_channel: string;
  audio_file_path: string | null;
  audio_file_name: string | null;
  audio_sha256: string | null;
  audio_format: string | null;
  audio_duration_ms: number | null;
  audio_file_validity: string;
  colab_runtime_id: string | null;
  colab_session_name: string | null;
  colab_account_alias: string | null;
  colab_hardware: string | null;
  colab_ownership: CrossPlatformVideoR31ColabOwnership | null;
  colab_remaining_seconds: number | null;
  estimated_run_seconds: number;
  reclaim_margin_seconds: number;
  approved_script_path: string | null;
  approved_script_sha256: string | null;
  requested_disposition: CrossPlatformVideoR31DispositionPolicy | null;
  final_video_path: string | null;
  final_video_file_name: string | null;
  final_video_sha256: string | null;
  final_video_size_bytes: number | null;
  final_video_format: string | null;
  final_video_openable: number;
  output_dir: string;
  usage_json: string;
  reclaim_json: string;
  authorized_input_roots_json: string;
  authorized_export_roots_json: string;
  last_error_code: string | null;
  last_error_message: string | null;
  created_at: string;
  updated_at: string;
}

interface StageAuditRow {
  pipeline_id: string;
  stage_id: CrossPlatformVideoR31StageId;
  stage_order: number;
  label: string;
  status: CrossPlatformVideoR31StageStatus;
  executed_by: "panel" | "agent" | null;
  account_alias: string;
  channel: string;
  authorized_file_scope_json: string;
  usage_delta: number;
  usage_unit: string;
  ownership: string;
  artifact_sha256: string | null;
  artifact_label: string | null;
  artifact_size_bytes: number | null;
  provenance_chain_json: string;
  submission_count: number;
  error_code: string | null;
  error_message: string | null;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
}

export function ensureCrossPlatformVideoR31Schema(db: HubDatabase): void {
  const conn = db.getConnection();
  if (initializedR31Dbs.has(conn)) {
    return;
  }
  conn.exec(`
    CREATE TABLE IF NOT EXISTS r31_video_pipelines (
      pipeline_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      execution_tier TEXT NOT NULL,
      status TEXT NOT NULL,
      current_stage_id TEXT NOT NULL,
      created_by TEXT NOT NULL,
      last_actor TEXT NOT NULL,
      actors_used_json TEXT NOT NULL,
      r04_gate_verdict TEXT NOT NULL,
      r04_blocking_reasons_json TEXT NOT NULL,
      selected_images_json TEXT NOT NULL,
      narration_prompt TEXT NOT NULL DEFAULT '',
      narration_model_id TEXT NOT NULL DEFAULT 'gemini-2.5-flash',
      narration_text TEXT NULL,
      narration_sha256 TEXT NULL,
      speech_model_id TEXT NOT NULL DEFAULT 'gemini-2.5-flash-preview-tts',
      speech_voice_id TEXT NOT NULL DEFAULT 'Kore',
      speech_style_prompt TEXT NOT NULL DEFAULT '',
      execution_channel TEXT NOT NULL DEFAULT 'native_messaging_ipc',
      audio_file_path TEXT NULL,
      audio_file_name TEXT NULL,
      audio_sha256 TEXT NULL,
      audio_format TEXT NULL,
      audio_duration_ms INTEGER NULL,
      audio_file_validity TEXT NOT NULL DEFAULT 'not_generated',
      colab_runtime_id TEXT NULL,
      colab_session_name TEXT NULL,
      colab_account_alias TEXT NULL,
      colab_hardware TEXT NULL,
      colab_ownership TEXT NULL,
      colab_remaining_seconds INTEGER NULL,
      estimated_run_seconds INTEGER NOT NULL DEFAULT 180,
      reclaim_margin_seconds INTEGER NOT NULL DEFAULT 120,
      approved_script_path TEXT NULL,
      approved_script_sha256 TEXT NULL,
      requested_disposition TEXT NULL,
      final_video_path TEXT NULL,
      final_video_file_name TEXT NULL,
      final_video_sha256 TEXT NULL,
      final_video_size_bytes INTEGER NULL,
      final_video_format TEXT NULL,
      final_video_openable INTEGER NOT NULL DEFAULT 0,
      output_dir TEXT NOT NULL,
      usage_json TEXT NOT NULL,
      reclaim_json TEXT NOT NULL,
      authorized_input_roots_json TEXT NOT NULL DEFAULT '[]',
      authorized_export_roots_json TEXT NOT NULL DEFAULT '[]',
      last_error_code TEXT NULL,
      last_error_message TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_r31_video_pipelines_project
      ON r31_video_pipelines (project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS r31_video_stage_audits (
      pipeline_id TEXT NOT NULL,
      stage_id TEXT NOT NULL,
      stage_order INTEGER NOT NULL,
      label TEXT NOT NULL,
      status TEXT NOT NULL,
      executed_by TEXT NULL,
      account_alias TEXT NOT NULL,
      channel TEXT NOT NULL,
      authorized_file_scope_json TEXT NOT NULL DEFAULT '[]',
      usage_delta REAL NOT NULL DEFAULT 0,
      usage_unit TEXT NOT NULL DEFAULT 'units',
      ownership TEXT NOT NULL DEFAULT 'unknown',
      artifact_sha256 TEXT NULL,
      artifact_label TEXT NULL,
      artifact_size_bytes INTEGER NULL,
      provenance_chain_json TEXT NOT NULL DEFAULT '[]',
      submission_count INTEGER NOT NULL DEFAULT 0,
      error_code TEXT NULL,
      error_message TEXT NULL,
      started_at TEXT NULL,
      completed_at TEXT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (pipeline_id, stage_id)
    );
  `);
  initializedR31Dbs.add(conn);
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function normalizeR31ProjectId(raw?: string | null): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || isGlobalToolboxId(trimmed)) {
    return GLOBAL_TOOLBOX_PROJECT_ID;
  }
  return validateProjectId(trimmed);
}

function scrubSensitive(raw: string, maxLen = 320): string {
  let text = sanitizeDisplayText(raw, maxLen);
  let guard = 0;
  while (detectSensitivePatterns(text).length > 0 && guard < 3) {
    text = text
      .replace(/[A-Za-z]:[\\/]Users[\\/][^\s"'`]+/gi, "<redacted-user-path>")
      .replace(/\/(?:Users|home)\/[^\s"'`]+/gi, "<redacted-user-path>")
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<redacted-email>")
      .replace(/\b(?:AIza|ya29\.|sk-|ghp_|eyJ)[A-Za-z0-9._~+/=-]+/g, "<redacted-token>")
      .replace(
        /\b(?:api_key|api-key|x-api-key|x-goog-api-key|access_token|refresh_token|session_token|auth_token|id_token|oauth_token|client_secret|cookie|set-cookie|authorization)\s*[:=]\s*[^\s;]+/gi,
        "<redacted-secret>",
      );
    guard += 1;
  }
  return detectSensitivePatterns(text).length > 0 ? "<redacted>" : text;
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function lookupFlowImageRule(modelId: string) {
  const normalized = modelId.trim().toLowerCase();
  return (
    FLOW_IMAGE_MODEL_QUOTA_RULES.find(
      (r) =>
        r.modelId.toLowerCase() === normalized ||
        r.cliModelArg?.toLowerCase() === normalized ||
        r.aliases.some((a) => a.toLowerCase() === normalized),
    ) ?? FLOW_IMAGE_MODEL_QUOTA_RULES[0]!
  );
}

function writeFileAtomically(targetPath: string, bytes: Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const partPath = `${targetPath}.${crypto.randomBytes(4).toString("hex")}.part`;
  try {
    fs.writeFileSync(partPath, bytes);
    fs.renameSync(partPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(partPath)) {
        fs.unlinkSync(partPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function resolveSafeFileIfAllowed(
  rawPath: string,
  allowedRoots: readonly string[],
): { ok: true; realPath: string; fileName: string } | { ok: false; code: string; message: string } {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("*") || trimmed.includes("?") || trimmed.includes("\0")) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "拒绝通配符、空路径或全量扫盘输入，仅允许显式指定单个文件。",
    };
  }
  if (isSensitiveFilePath(trimmed).sensitive) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "拒绝读取敏感系统或凭据路径。",
    };
  }
  if (!fs.existsSync(trimmed)) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "所选文件不存在。",
    };
  }
  const lstat = fs.lstatSync(trimmed);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.PATH_FORBIDDEN,
      message: "拒绝目录、符号链接或非普通文件（仅接受单个普通文件）。",
    };
  }
  const realPath = fs.realpathSync(trimmed);
  if (allowedRoots.length > 0) {
    const inside = allowedRoots.some((root) => {
      try {
        if (!root || !fs.existsSync(root)) return false;
        return isPathInsideRealDir(realPath, fs.realpathSync(root));
      } catch {
        return false;
      }
    });
    if (!inside) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "文件路径不在本次显式授权目录范围内，已拒绝读取。",
      };
    }
  }
  return { ok: true, realPath, fileName: path.basename(realPath) };
}

function buildInitialUsage(budgetLimitMinor: number): CrossPlatformVideoR31UsageSummary {
  const limit = Math.max(0, Math.floor(budgetLimitMinor));
  return {
    flowImageSubmissions: 0,
    narrationSubmissions: 0,
    ttsSubmissions: 0,
    colabRunAttempts: 0,
    colabReclaimCalls: 0,
    totalBudgetLimitMinor: limit,
    consumedBudgetMinor: 0,
    remainingBudgetMinor: limit,
    paidApiFallbackCount: 0,
    loopbackBridgeFallbackCount: 0,
    manualWebHandoffCount: 0,
  };
}

function buildInitialReclaim(): CrossPlatformVideoR31ReclaimReceipt {
  return {
    runtimeId: null,
    sessionName: null,
    hardware: null,
    ownership: null,
    requestedDisposition: null,
    dispositionStatus: "pending",
    stopCommandIssued: false,
    sessionsVerifiedAfterStop: false,
    releasePendingAlert: false,
    reclaimedAt: null,
    note: CROSS_PLATFORM_R31_DISPOSITION_LABELS.pending,
  };
}

/**
 * 仅用于显式受控隔离测试场景构造合规 16-bit PCM WAV 字节（自动通过 inspectAudioContainer 校验）。
 */
export function buildControlledWavBytes(durationSeconds = 2, sampleRate = 8000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = Math.max(byteRate, Math.round(byteRate * Math.max(1, durationSeconds)));
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  // Subtle non-zero deterministic waveform payload
  for (let i = 0; i < dataSize / 2; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 4000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function makeIsoBox(type: string, payload: Buffer): Buffer {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 4, "ascii");
  payload.copy(out, 8);
  return out;
}

/**
 * 仅用于显式受控隔离测试场景构造合规 ISO BMFF MP4 容器字节（自动通过 inspectFlowVideoBytes 校验）。
 */
export function buildControlledMp4Bytes(seedText: string, durationSeconds = 3): Buffer {
  const ftypPayload = Buffer.alloc(16);
  ftypPayload.write("isom", 0, 4, "ascii");
  ftypPayload.writeUInt32BE(0x200, 4);
  ftypPayload.write("isom", 8, 4, "ascii");
  ftypPayload.write("mp42", 12, 4, "ascii");
  const ftyp = makeIsoBox("ftyp", ftypPayload);

  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt32BE(1000, 12);
  mvhdPayload.writeUInt32BE(Math.max(1, Math.round(durationSeconds)) * 1000, 16);
  const mvhd = makeIsoBox("mvhd", mvhdPayload);

  const tkhdPayload = Buffer.alloc(84);
  tkhdPayload.writeUInt32BE(1, 12);
  const trak = makeIsoBox("trak", makeIsoBox("tkhd", tkhdPayload));
  const moov = makeIsoBox("moov", Buffer.concat([mvhd, trak]));

  const digest = crypto.createHash("sha256").update(seedText).digest();
  const payload = Buffer.alloc(2048);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (digest[i % digest.length]! ^ ((i * 29) & 0xff)) & 0xff;
  }
  const mdat = makeIsoBox("mdat", payload);
  return Buffer.concat([ftyp, moov, mdat]);
}

function assertAllowedMemberChannel(rawChannel: string): { ok: true; channel: string } | { ok: false; message: string } {
  const trimmed = rawChannel.trim().toLowerCase();
  if (!trimmed) {
    return { ok: true, channel: "native_messaging_ipc" };
  }
  if ((PROHIBITED_MEMBER_CHANNELS as readonly string[]).includes(trimmed)) {
    return {
      ok: false,
      message: `已硬性拒绝非会员受管通道「${scrubSensitive(trimmed, 48)}」：严禁回退开发者付费 API、回环测试桥或人工搬运。`,
    };
  }
  if (trimmed !== "native_messaging_ipc") {
    return {
      ok: false,
      message: `仅允许 native_messaging_ipc 会员通道，已拒绝未知通道「${scrubSensitive(trimmed, 48)}」。`,
    };
  }
  return { ok: true, channel: "native_messaging_ipc" };
}

function buildDefaultArtifactRoot(): string {
  return path.join(os.tmpdir(), "antigravity-ai-hub-r31-outputs");
}

function safeDirLabel(dirPath: string): string {
  const base = path.basename(dirPath);
  return scrubSensitive(base || "r31-outputs", 64);
}

/**
 * R31 (#79): 跨平台受控成片流水线服务（面板与 Agent MCP 共用）。
 */
export class CrossPlatformVideoR31Service {
  private readonly db: HubDatabase;
  private readonly currentScope?: CrossPlatformVideoR31ServiceOptions["currentScope"];
  private readonly artifactRootDir: string;
  private readonly memberConnector?: AiStudioMemberConnector;
  private readonly feasibilityProvider: () => AiStudioFeasibilityAssessment;
  private readonly controlledExecutors?: R31ControlledExecutors;
  private readonly authorizedInputRoots: readonly string[];
  private readonly authorizedExportRoots: readonly string[];
  private readonly clock: () => Date;

  constructor(options: CrossPlatformVideoR31ServiceOptions) {
    this.db = options.db;
    this.currentScope = options.currentScope;
    this.artifactRootDir = options.artifactRootDir ?? buildDefaultArtifactRoot();
    this.memberConnector = options.memberConnector;
    this.feasibilityProvider = options.feasibilityProvider ?? (() => evaluateAiStudioFeasibility());
    this.controlledExecutors = options.controlledExecutors;
    this.authorizedInputRoots = options.authorizedInputRoots ?? [];
    this.authorizedExportRoots = options.authorizedExportRoots ?? [];
    this.clock = options.clock ?? (() => new Date());
    ensureCrossPlatformVideoR31Schema(this.db);
  }

  private getR04GateState(): { verdict: "adoptable" | "blocked"; blockingReasons: string[] } {
    if (this.memberConnector) {
      const status = this.memberConnector.getStatus(null);
      return {
        verdict: status.r04Verdict,
        blockingReasons: status.r04BlockingReasons.map((r) => scrubSensitive(r, 200)),
      };
    }
    const assessment = this.feasibilityProvider();
    const decision = canUnlockR20ProductionGate(assessment);
    return {
      verdict: decision.unlocked ? "adoptable" : "blocked",
      blockingReasons: decision.blockingReasons.map((r) => scrubSensitive(r, 200)),
    };
  }

  private getPipelineRow(pipelineId: string): PipelineRow | null {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM r31_video_pipelines WHERE pipeline_id = ?")
      .get(pipelineId) as PipelineRow | undefined;
    return row ?? null;
  }

  private getStageAuditRows(pipelineId: string): StageAuditRow[] {
    return this.db
      .getConnection()
      .prepare(
        "SELECT * FROM r31_video_stage_audits WHERE pipeline_id = ? ORDER BY stage_order ASC",
      )
      .all(pipelineId) as unknown as StageAuditRow[];
  }

  private mapStageAudit(row: StageAuditRow): CrossPlatformVideoR31StageAuditRecord {
    return {
      stageId: row.stage_id,
      stageOrder: row.stage_order as 1 | 2 | 3 | 4,
      label: row.label,
      status: row.status,
      executedBy: row.executed_by,
      accountAlias: row.account_alias,
      channel: row.channel,
      authorizedFileScope: safeJsonParse<string[]>(row.authorized_file_scope_json, []),
      usageDelta: Number(row.usage_delta) || 0,
      usageUnit: row.usage_unit,
      ownership: row.ownership,
      artifactSha256: row.artifact_sha256,
      artifactLabel: row.artifact_label,
      artifactSizeBytes: row.artifact_size_bytes,
      provenanceChain: safeJsonParse<string[]>(row.provenance_chain_json, []),
      submissionCount: Number(row.submission_count) || 0,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      updatedAt: row.updated_at,
    };
  }

  private mapPipelineView(row: PipelineRow): CrossPlatformVideoR31PipelineView {
    const stages = this.getStageAuditRows(row.pipeline_id).map((s) => this.mapStageAudit(s));
    const completedStageCount = stages.filter((s) => s.status === "completed").length;
    const usage = safeJsonParse<CrossPlatformVideoR31UsageSummary>(
      row.usage_json,
      buildInitialUsage(DEFAULT_BUDGET_LIMIT_MINOR),
    );
    const reclaim = safeJsonParse<CrossPlatformVideoR31ReclaimReceipt>(
      row.reclaim_json,
      buildInitialReclaim(),
    );
    const selectedImages = safeJsonParse<CrossPlatformVideoR31SelectedImage[]>(
      row.selected_images_json,
      [],
    ).map((img) => ({
      ...img,
      // 严禁把个人磁盘完整路径暴露到快照/报告中，保留脱敏文件名标签
      filePath: img.fileName,
    }));

    return {
      pipelineId: row.pipeline_id,
      projectId: row.project_id,
      title: scrubSensitive(row.title, 120),
      accountAlias: row.account_alias,
      executionTier: row.execution_tier,
      status: row.status,
      statusLabel: row.status === "running" && !this.activeRuns.has(row.pipeline_id)
        ? "等待接续" : CROSS_PLATFORM_R31_STATUS_LABELS[row.status] ?? row.status,
      currentStageId: row.current_stage_id,
      completedStageCount,
      totalStageCount: 4,
      createdBy: row.created_by,
      lastActor: row.last_actor,
      actorsUsed: safeJsonParse<Array<"panel" | "agent">>(row.actors_used_json, [row.created_by]),
      grantsNewSpendAuth: false,
      liveOnlineExecution: "NOT_RUN",
      r04GateVerdict: row.r04_gate_verdict,
      r04BlockingReasons: safeJsonParse<string[]>(row.r04_blocking_reasons_json, []),
      selectedImages,
      narrationText: row.narration_text ? sanitizeMultilineText(row.narration_text, 4000) : null,
      narrationSha256: row.narration_sha256,
      audioFileName: row.audio_file_name,
      audioSha256: row.audio_sha256,
      audioFormat: row.audio_format,
      audioDurationMs: row.audio_duration_ms,
      audioFileValidity: row.audio_file_validity,
      humanListeningStatus: "NOT_RUN",
      finalVideoFileName: row.final_video_file_name,
      finalVideoSha256: row.final_video_sha256,
      finalVideoSizeBytes: row.final_video_size_bytes,
      finalVideoFormat: row.final_video_format,
      finalVideoOpenable: row.final_video_openable === 1,
      outputDirLabel: safeDirLabel(row.output_dir),
      usageSummary: {
        ...usage,
        paidApiFallbackCount: 0,
        loopbackBridgeFallbackCount: 0,
        manualWebHandoffCount: 0,
      },
      reclaimReceipt: reclaim,
      stages,
      lastErrorCode: row.last_error_code,
      lastErrorMessage: row.last_error_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getSummary(projectId?: string | null, limit = 10): CrossPlatformVideoR31Summary {
    const conn = this.db.getConnection();
    const account = projectId ? this.currentScope?.(projectId).account ?? null : null;
    const rows = !projectId || limit <= 0 ? [] : conn.prepare(
      `SELECT * FROM r31_video_pipelines WHERE project_id = ? AND (? IS NULL OR account_alias = ?)
       ORDER BY updated_at DESC, pipeline_id DESC LIMIT ?`,
    ).all(projectId, account, account, limit) as unknown as PipelineRow[];

    const pipelines = rows.map((r) => this.mapPipelineView(r));
    return {
      ticketId: R31_TICKET_ID,
      totalPipelines: pipelines.length,
      activePipelines: pipelines.filter((p) => p.status === "running" || p.status === "draft").length,
      completedPipelines: pipelines.filter((p) => p.status === "completed").length,
      pausedPipelines: pipelines.filter((p) => p.status.startsWith("paused_")).length,
      releasePendingCount: pipelines.filter((p) => p.reclaimReceipt.releasePendingAlert).length,
      latestPipeline: pipelines[0] ?? null,
      pipelines,
    };
  }

  getPipeline(pipelineId: string): CrossPlatformVideoR31PipelineView | null {
    const row = this.getPipelineRow(pipelineId);
    return row ? this.mapPipelineView(row) : null;
  }

  private updatePipelineActor(row: PipelineRow, actor: "panel" | "agent", nowIso: string): string {
    const actors = safeJsonParse<Array<"panel" | "agent">>(row.actors_used_json, [row.created_by]);
    if (!actors.includes(actor)) {
      actors.push(actor);
    }
    const actorsJson = JSON.stringify(actors);
    this.db
      .getConnection()
      .prepare(
        "UPDATE r31_video_pipelines SET last_actor = ?, actors_used_json = ?, updated_at = ? WHERE pipeline_id = ?",
      )
      .run(actor, actorsJson, nowIso, row.pipeline_id);
    return actorsJson;
  }

  private updateStageAudit(
    pipelineId: string,
    stageId: CrossPlatformVideoR31StageId,
    patch: Partial<{
      status: CrossPlatformVideoR31StageStatus;
      executedBy: "panel" | "agent" | null;
      accountAlias: string;
      channel: string;
      authorizedFileScope: string[];
      usageDelta: number;
      usageUnit: string;
      ownership: string;
      artifactSha256: string | null;
      artifactLabel: string | null;
      artifactSizeBytes: number | null;
      provenanceChain: string[];
      submissionCount: number;
      errorCode: string | null;
      errorMessage: string | null;
      startedAt: string | null;
      completedAt: string | null;
    }>,
    nowIso: string,
  ): void {
    const current = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM r31_video_stage_audits WHERE pipeline_id = ? AND stage_id = ?",
      )
      .get(pipelineId, stageId) as StageAuditRow | undefined;
    if (!current) return;

    this.db
      .getConnection()
      .prepare(
        `UPDATE r31_video_stage_audits SET
           status = ?,
           executed_by = ?,
           account_alias = ?,
           channel = ?,
           authorized_file_scope_json = ?,
           usage_delta = ?,
           usage_unit = ?,
           ownership = ?,
           artifact_sha256 = ?,
           artifact_label = ?,
           artifact_size_bytes = ?,
           provenance_chain_json = ?,
           submission_count = ?,
           error_code = ?,
           error_message = ?,
           started_at = ?,
           completed_at = ?,
           updated_at = ?
         WHERE pipeline_id = ? AND stage_id = ?`,
      )
      .run(
        patch.status ?? current.status,
        patch.executedBy !== undefined ? patch.executedBy : current.executed_by,
        patch.accountAlias ?? current.account_alias,
        patch.channel ?? current.channel,
        patch.authorizedFileScope !== undefined
          ? JSON.stringify(patch.authorizedFileScope.map((s) => scrubSensitive(s, 120)))
          : current.authorized_file_scope_json,
        patch.usageDelta !== undefined ? patch.usageDelta : current.usage_delta,
        patch.usageUnit ?? current.usage_unit,
        patch.ownership ?? current.ownership,
        patch.artifactSha256 !== undefined ? patch.artifactSha256 : current.artifact_sha256,
        patch.artifactLabel !== undefined
          ? patch.artifactLabel
            ? scrubSensitive(patch.artifactLabel, 120)
            : null
          : current.artifact_label,
        patch.artifactSizeBytes !== undefined ? patch.artifactSizeBytes : current.artifact_size_bytes,
        patch.provenanceChain !== undefined
          ? JSON.stringify(patch.provenanceChain.map((s) => scrubSensitive(s, 180)))
          : current.provenance_chain_json,
        patch.submissionCount !== undefined ? patch.submissionCount : current.submission_count,
        patch.errorCode !== undefined ? patch.errorCode : current.error_code,
        patch.errorMessage !== undefined
          ? patch.errorMessage
            ? scrubSensitive(patch.errorMessage, 280)
            : null
          : current.error_message,
        patch.startedAt !== undefined ? patch.startedAt : current.started_at,
        patch.completedAt !== undefined ? patch.completedAt : current.completed_at,
        nowIso,
        pipelineId,
        stageId,
      );
  }

  private setPipelineState(
    pipelineId: string,
    patch: Partial<{
      status: CrossPlatformVideoR31PipelineStatus;
      currentStageId: CrossPlatformVideoR31StageId;
      usage: CrossPlatformVideoR31UsageSummary;
      reclaim: CrossPlatformVideoR31ReclaimReceipt;
      lastErrorCode: string | null;
      lastErrorMessage: string | null;
      narrationText: string | null;
      narrationSha256: string | null;
      audioFilePath: string | null;
      audioFileName: string | null;
      audioSha256: string | null;
      audioFormat: string | null;
      audioDurationMs: number | null;
      audioFileValidity: string;
      finalVideoPath: string | null;
      finalVideoFileName: string | null;
      finalVideoSha256: string | null;
      finalVideoSizeBytes: number | null;
      finalVideoFormat: string | null;
      finalVideoOpenable: boolean;
      selectedImages: CrossPlatformVideoR31SelectedImage[];
    }>,
    nowIso: string,
  ): void {
    const cur = this.getPipelineRow(pipelineId);
    if (!cur) return;
    this.db
      .getConnection()
      .prepare(
        `UPDATE r31_video_pipelines SET
           status = ?,
           current_stage_id = ?,
           usage_json = ?,
           reclaim_json = ?,
           last_error_code = ?,
           last_error_message = ?,
           narration_text = ?,
           narration_sha256 = ?,
           audio_file_path = ?,
           audio_file_name = ?,
           audio_sha256 = ?,
           audio_format = ?,
           audio_duration_ms = ?,
           audio_file_validity = ?,
           final_video_path = ?,
           final_video_file_name = ?,
           final_video_sha256 = ?,
           final_video_size_bytes = ?,
           final_video_format = ?,
           final_video_openable = ?,
           selected_images_json = ?,
           updated_at = ?
         WHERE pipeline_id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.currentStageId ?? cur.current_stage_id,
        patch.usage ? JSON.stringify(patch.usage) : cur.usage_json,
        patch.reclaim ? JSON.stringify(patch.reclaim) : cur.reclaim_json,
        patch.lastErrorCode !== undefined ? patch.lastErrorCode : cur.last_error_code,
        patch.lastErrorMessage !== undefined
          ? patch.lastErrorMessage
            ? scrubSensitive(patch.lastErrorMessage, 280)
            : null
          : cur.last_error_message,
        patch.narrationText !== undefined ? patch.narrationText : cur.narration_text,
        patch.narrationSha256 !== undefined ? patch.narrationSha256 : cur.narration_sha256,
        patch.audioFilePath !== undefined ? patch.audioFilePath : cur.audio_file_path,
        patch.audioFileName !== undefined ? patch.audioFileName : cur.audio_file_name,
        patch.audioSha256 !== undefined ? patch.audioSha256 : cur.audio_sha256,
        patch.audioFormat !== undefined ? patch.audioFormat : cur.audio_format,
        patch.audioDurationMs !== undefined ? patch.audioDurationMs : cur.audio_duration_ms,
        patch.audioFileValidity ?? cur.audio_file_validity,
        patch.finalVideoPath !== undefined ? patch.finalVideoPath : cur.final_video_path,
        patch.finalVideoFileName !== undefined ? patch.finalVideoFileName : cur.final_video_file_name,
        patch.finalVideoSha256 !== undefined ? patch.finalVideoSha256 : cur.final_video_sha256,
        patch.finalVideoSizeBytes !== undefined ? patch.finalVideoSizeBytes : cur.final_video_size_bytes,
        patch.finalVideoFormat !== undefined ? patch.finalVideoFormat : cur.final_video_format,
        patch.finalVideoOpenable !== undefined ? (patch.finalVideoOpenable ? 1 : 0) : cur.final_video_openable,
        patch.selectedImages ? JSON.stringify(patch.selectedImages) : cur.selected_images_json,
        nowIso,
        pipelineId,
      );
  }

  private buildResult(
    action: CrossPlatformVideoR31ActionRequest["action"],
    projectId: string | null,
    pipelineId: string | null,
    extra: Partial<CrossPlatformVideoR31ActionResult> & { ok: boolean; message: string },
  ): CrossPlatformVideoR31ActionResult {
    const candidate = pipelineId ? this.getPipeline(pipelineId) : null;
    const bound = projectId ? this.currentScope?.(projectId).account : null;
    const pipeline = candidate && candidate.projectId === projectId &&
      (!bound || candidate.accountAlias === bound) ? candidate : null;
    const summary = extra.summary ?? this.getSummary(projectId);
    return {
      ok: extra.ok,
      action,
      pipeline,
      summary,
      manifest: extra.manifest ?? null,
      manifestJson: extra.manifestJson ?? null,
      copiedFileName: extra.copiedFileName ?? null,
      copiedSha256: extra.copiedSha256 ?? null,
      resumedFromStage: extra.resumedFromStage ?? null,
      skippedCompletedStages: extra.skippedCompletedStages,
      errorCode: extra.errorCode ?? null,
      message: scrubSensitive(extra.message, 320),
      liveOnlineExecution: "NOT_RUN",
    };
  }

  private buildManifest(row: PipelineRow): CrossPlatformVideoR31ProvenanceManifest {
    const view = this.mapPipelineView(row);
    const provenanceChain: string[] = [];
    for (const s of view.stages) {
      if (s.artifactSha256) {
        provenanceChain.push(`${s.stageId}:${s.artifactSha256.slice(0, 12)}:${s.accountAlias}`);
      }
    }
    const manifest: CrossPlatformVideoR31ProvenanceManifest = {
      manifestVersion: 1,
      ticketId: R31_TICKET_ID,
      pipelineId: view.pipelineId,
      projectId: view.projectId,
      accountAlias: view.accountAlias,
      executionTier: view.executionTier,
      liveOnlineExecution: "NOT_RUN",
      humanListeningEvaluation: { ...HUMAN_LISTENING_NOT_RUN_DEFAULT },
      grantsNewSpendAuth: false,
      r04GateVerdict: view.r04GateVerdict,
      selectedImages: view.selectedImages.map((img) => ({
        assetId: img.assetId,
        fileName: img.fileName,
        sha256: img.sha256,
        accountAlias: img.accountAlias,
        modelId: img.modelId,
        zeroCreditVerified: img.zeroCreditVerified,
      })),
      narration: {
        sha256: view.narrationSha256,
        charCount: view.narrationText?.length ?? 0,
        channel: row.execution_channel,
        modelId: row.narration_model_id,
      },
      speechAudio: {
        fileName: view.audioFileName,
        sha256: view.audioSha256,
        format: view.audioFormat,
        durationMs: view.audioDurationMs,
        fileValidityStatus: view.audioFileValidity,
      },
      finalVideo: {
        fileName: view.finalVideoFileName,
        sha256: view.finalVideoSha256,
        sizeBytes: view.finalVideoSizeBytes,
        format: view.finalVideoFormat,
        openable: view.finalVideoOpenable,
      },
      provenanceChain,
      usageSummary: view.usageSummary,
      reclaimReceipt: view.reclaimReceipt,
      stageAudits: view.stages,
      exportedAt: this.clock().toISOString(),
    };
    return manifest;
  }

  private validateAndSelectImages(
    input: CrossPlatformVideoR31ActionRequest,
    projectId: string,
    accountAlias: string,
    allowedRoots: readonly string[],
    nowIso: string,
  ): { ok: true; images: CrossPlatformVideoR31SelectedImage[] } | { ok: false; code: string; message: string } {
    const rawItems = input.selectedImages ?? [];
    if (rawItems.length === 0) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "必须显式指定至少 1 张已选定的 Flow 图片（拒绝隐式全量扫盘）。",
      };
    }

    const selected: CrossPlatformVideoR31SelectedImage[] = [];
    const seenHashes = new Set<string>();

    for (let idx = 0; idx < rawItems.length; idx += 1) {
      const item = rawItems[idx]!;
      const itemAccount = sanitizeAccountAlias(item.accountAlias);
      if (!itemAccount || itemAccount !== accountAlias) {
        return {
          ok: false,
          code: HUB_ERROR_CODES.AUTH_REQUIRED,
          message: `第 ${idx + 1} 张图片归属账号与流水线账号不一致，已拒绝跨账号移交。`,
        };
      }
      if (item.projectId !== projectId) {
        return {
          ok: false,
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `第 ${idx + 1} 张图片归属项目与当前流水线项目不一致，已拒绝跨项目混用。`,
        };
      }

      const resolved = resolveSafeFileIfAllowed(item.filePath, allowedRoots);
      if (!resolved.ok) {
        return resolved;
      }

      const bytes = fs.readFileSync(resolved.realPath);
      const inspect = inspectFlowImageBytes(bytes);
      if (!inspect.ok || inspect.format === "unknown") {
        return {
          ok: false,
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `第 ${idx + 1} 张图片未通过真实容器格式校验：${inspect.summary}`,
        };
      }
      if (seenHashes.has(inspect.sha256)) {
        continue;
      }
      seenHashes.add(inspect.sha256);

      const rule = lookupFlowImageRule(item.modelId ?? "nano-banana");
      selected.push({
        assetId: item.assetId?.trim() || `flow_img_${inspect.shortSha256}`,
        filePath: resolved.realPath,
        fileName: resolved.fileName,
        accountAlias: itemAccount,
        projectId,
        modelId: rule.modelId,
        format: inspect.format,
        sizeBytes: inspect.sizeBytes,
        sha256: inspect.sha256,
        width: inspect.width,
        height: inspect.height,
        zeroCreditVerified: rule.zeroCreditVerified,
        sharedPoolId: rule.sharedPoolId,
        selectedAt: nowIso,
      });
    }

    if (selected.length === 0) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "没有可用的已校验 Flow 选定图片。",
      };
    }
    return { ok: true, images: selected };
  }

  private async runStage1(
    row: PipelineRow,
    actor: "panel" | "agent",
    nowIso: string,
  ): Promise<{ ok: boolean; errorCode?: string; message: string }> {
    const stageRow = this.getStageAuditRows(row.pipeline_id).find(
      (s) => s.stage_id === "stage1_flow_handoff",
    );
    if (stageRow?.status === "completed") {
      return { ok: true, message: "阶段 1 已完成，已跳过重复移交。" };
    }

    const images = safeJsonParse<CrossPlatformVideoR31SelectedImage[]>(row.selected_images_json, []);
    if (images.length === 0) {
      this.updateStageAudit(
        row.pipeline_id,
        "stage1_flow_handoff",
        {
          status: "failed",
          executedBy: actor,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT,
          errorMessage: "缺少显式选定的 Flow 图片资产。",
          startedAt: nowIso,
        },
        nowIso,
      );
      return {
        ok: false,
        errorCode: HUB_ERROR_CODES.INVALID_INPUT,
        message: "缺少显式选定的 Flow 图片资产。",
      };
    }

    // 再次核对文件完整性、SHA-256 与归属（防止移交期间被篡改）
    for (const img of images) {
      if (img.accountAlias !== row.account_alias || img.projectId !== row.project_id) {
        return {
          ok: false,
          errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
          message: "选定图片归属校验失败，已阻断跨账号/跨项目移交。",
        };
      }
      if (!fs.existsSync(img.filePath)) {
        return {
          ok: false,
          errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: `选定图片已丢失：${img.fileName}`,
        };
      }
      const actualHash = sha256Hex(fs.readFileSync(img.filePath));
      if (actualHash !== img.sha256) {
        return {
          ok: false,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT,
          message: `选定图片内容摘要已变动（拒绝未授权替换）：${img.fileName}`,
        };
      }
    }

    const manifestHash = sha256Hex(images.map((i) => i.sha256).join("|"));
    const usage = safeJsonParse<CrossPlatformVideoR31UsageSummary>(
      row.usage_json,
      buildInitialUsage(DEFAULT_BUDGET_LIMIT_MINOR),
    );
    // 选图复用：仅登记 1 次移交凭据（零新增生图消费，grantsNewSpendAuth = false）
    usage.flowImageSubmissions = Math.max(1, usage.flowImageSubmissions);

    const provenance = images.map((i) => `flow:${i.modelId}:${i.sha256.slice(0, 12)}:${i.accountAlias}`);
    this.updateStageAudit(
      row.pipeline_id,
      "stage1_flow_handoff",
      {
        status: "completed",
        executedBy: actor,
        accountAlias: row.account_alias,
        channel: "selective_handoff_no_new_spend",
        authorizedFileScope: images.map((i) => i.fileName),
        usageDelta: 0,
        usageUnit: "credits (reuse, zero new spend)",
        ownership: "user_selected_flow_asset",
        artifactSha256: manifestHash,
        artifactLabel: `${images.length} 张 Flow 选定图片`,
        artifactSizeBytes: images.reduce((acc, i) => acc + i.sizeBytes, 0),
        provenanceChain: provenance,
        submissionCount: 1,
        errorCode: null,
        errorMessage: null,
        startedAt: nowIso,
        completedAt: nowIso,
      },
      nowIso,
    );
    this.setPipelineState(
      row.pipeline_id,
      {
        status: "running",
        currentStageId: "stage2_aistudio_narration",
        usage,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
      nowIso,
    );
    return { ok: true, message: `已完成阶段 1：选择性移交 ${images.length} 张 Flow 图片（零扩权）。` };
  }

  private async runStage2(
    row: PipelineRow,
    actor: "panel" | "agent",
    input: CrossPlatformVideoR31ActionRequest,
    nowIso: string,
  ): Promise<{ ok: boolean; errorCode?: string; status?: CrossPlatformVideoR31PipelineStatus; message: string }> {
    const stageRow = this.getStageAuditRows(row.pipeline_id).find(
      (s) => s.stage_id === "stage2_aistudio_narration",
    );
    if (stageRow?.status === "completed" && row.narration_sha256 && row.narration_text) {
      return { ok: true, message: "阶段 2 已完成，已跳过重复撰写旁白。" };
    }

    const chCheck = assertAllowedMemberChannel(row.execution_channel);
    if (!chCheck.ok) {
      this.updateStageAudit(
        row.pipeline_id,
        "stage2_aistudio_narration",
        {
          status: "blocked",
          executedBy: actor,
          errorCode: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
          errorMessage: chCheck.message,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_error",
          currentStageId: "stage2_aistudio_narration",
          lastErrorCode: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
          lastErrorMessage: chCheck.message,
        },
        nowIso,
      );
      return { ok: false, errorCode: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE, status: "paused_error", message: chCheck.message };
    }

    // 生产默认模式强制执行 R04/R20 门禁
    if (row.execution_tier === "production_default") {
      const gate = this.getR04GateState();
      if (gate.verdict !== "adoptable") {
        const msg = `受 R04 门禁阻塞：生产默认模式尚未解锁 AI Studio 会员在线执行（零付费 API 回退、零回环桥替代）。`;
        this.updateStageAudit(
          row.pipeline_id,
          "stage2_aistudio_narration",
          {
            status: "blocked",
            executedBy: actor,
            accountAlias: row.account_alias,
            channel: chCheck.channel,
            ownership: "aistudio_member_gate",
            errorCode: "R04_GATE_BLOCKED",
            errorMessage: msg,
            startedAt: nowIso,
          },
          nowIso,
        );
        this.setPipelineState(
          row.pipeline_id,
          {
            status: "paused_r04_blocked",
            currentStageId: "stage2_aistudio_narration",
            lastErrorCode: "R04_GATE_BLOCKED",
            lastErrorMessage: msg,
          },
          nowIso,
        );
        return { ok: false, errorCode: "R04_GATE_BLOCKED", status: "paused_r04_blocked", message: msg };
      }
    }

    // 受控隔离模式检查预算
    const costMinor = Math.max(0, Math.floor(input.narrationCostMinor ?? DEFAULT_NARRATION_COST_MINOR));
    const usage = safeJsonParse<CrossPlatformVideoR31UsageSummary>(
      row.usage_json,
      buildInitialUsage(DEFAULT_BUDGET_LIMIT_MINOR),
    );
    if (usage.remainingBudgetMinor < costMinor) {
      const msg = `阶段 2 额度不足：需要 ${costMinor}，当前剩余 ${usage.remainingBudgetMinor}。已保留阶段 1 选图成果，请补充预算后继续。`;
      this.updateStageAudit(
        row.pipeline_id,
        "stage2_aistudio_narration",
        {
          status: "paused_quota_exhausted",
          executedBy: actor,
          errorCode: "QUOTA_EXHAUSTED",
          errorMessage: msg,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_quota_exhausted",
          currentStageId: "stage2_aistudio_narration",
          lastErrorCode: "QUOTA_EXHAUSTED",
          lastErrorMessage: msg,
        },
        nowIso,
      );
      return { ok: false, errorCode: "QUOTA_EXHAUSTED", status: "paused_quota_exhausted", message: msg };
    }

    const images = safeJsonParse<CrossPlatformVideoR31SelectedImage[]>(row.selected_images_json, []);
    let narrationText: string;
    let modelId = row.narration_model_id;
    let remoteRef = `r31_narr_${row.pipeline_id}`;

    if (this.controlledExecutors?.generateNarration) {
      const out = await this.controlledExecutors.generateNarration({
        pipelineId: row.pipeline_id,
        projectId: row.project_id,
        accountAlias: row.account_alias,
        prompt: row.narration_prompt,
        modelId: row.narration_model_id,
        selectedImages: images,
        channel: chCheck.channel,
      });
      const outChannelCheck = assertAllowedMemberChannel(out.channel);
      if (!outChannelCheck.ok) {
        return { ok: false, errorCode: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE, status: "paused_error", message: outChannelCheck.message };
      }
      narrationText = out.narrationText;
      modelId = out.modelId;
      remoteRef = out.remoteRef ?? remoteRef;
    } else if (row.execution_tier === "isolated_controlled") {
      const imgSummary = images.map((i) => `${i.fileName}（${i.width ?? "?"}x${i.height ?? "?"}）`).join("、");
      const basePrompt = row.narration_prompt.trim() || "请为选定画面撰写一段自然流畅的中文短片旁白。";
      narrationText = `【受控隔离演练旁白】基于已选定素材 ${imgSummary} 与创作要求「${scrubSensitive(basePrompt, 120)}」：画面徐徐展开，光影交错之间呈现主题脉络，节奏明快而富有层次。`;
    } else {
      const msg = "未配置已通过 R04 核验的生产级 AI Studio 会员连接执行器。";
      return { ok: false, errorCode: "R04_GATE_BLOCKED", status: "paused_r04_blocked", message: msg };
    }

    const cleanNarration = sanitizeMultilineText(narrationText, 4000);
    const narrationSha = sha256Hex(cleanNarration);
    usage.narrationSubmissions += 1;
    usage.consumedBudgetMinor += costMinor;
    usage.remainingBudgetMinor = Math.max(0, usage.totalBudgetLimitMinor - usage.consumedBudgetMinor);

    const prevStage1 = this.getStageAuditRows(row.pipeline_id).find(
      (s) => s.stage_id === "stage1_flow_handoff",
    );
    const chain = [
      ...safeJsonParse<string[]>(prevStage1?.provenance_chain_json ?? "[]", []),
      `aistudio_chat:${modelId}:${narrationSha.slice(0, 12)}:${scrubSensitive(remoteRef, 40)}`,
    ];

    this.updateStageAudit(
      row.pipeline_id,
      "stage2_aistudio_narration",
      {
        status: "completed",
        executedBy: actor,
        accountAlias: row.account_alias,
        channel: chCheck.channel,
        authorizedFileScope: images.map((i) => i.fileName),
        usageDelta: costMinor,
        usageUnit: "budget_minor",
        ownership: "aistudio_member_session",
        artifactSha256: narrationSha,
        artifactLabel: `旁白稿（${cleanNarration.length} 字）`,
        artifactSizeBytes: Buffer.byteLength(cleanNarration, "utf8"),
        provenanceChain: chain,
        submissionCount: usage.narrationSubmissions,
        errorCode: null,
        errorMessage: null,
        startedAt: nowIso,
        completedAt: nowIso,
      },
      nowIso,
    );
    this.setPipelineState(
      row.pipeline_id,
      {
        status: "running",
        currentStageId: "stage3_aistudio_tts",
        narrationText: cleanNarration,
        narrationSha256: narrationSha,
        usage,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
      nowIso,
    );
    return { ok: true, message: `已完成阶段 2：生成旁白稿（${cleanNarration.length} 字，SHA-256 ${narrationSha.slice(0, 12)}）。` };
  }

  private async runStage3(
    row: PipelineRow,
    actor: "panel" | "agent",
    input: CrossPlatformVideoR31ActionRequest,
    nowIso: string,
  ): Promise<{ ok: boolean; errorCode?: string; status?: CrossPlatformVideoR31PipelineStatus; message: string }> {
    const stageRow = this.getStageAuditRows(row.pipeline_id).find(
      (s) => s.stage_id === "stage3_aistudio_tts",
    );
    if (
      stageRow?.status === "completed" &&
      row.audio_sha256 &&
      row.audio_file_path &&
      fs.existsSync(row.audio_file_path)
    ) {
      return { ok: true, message: "阶段 3 已完成，已跳过重复配音提交。" };
    }
    if (!row.narration_text || !row.narration_sha256) {
      const msg = "阶段 2 旁白尚未完成，无法启动阶段 3 配音。";
      return { ok: false, errorCode: HUB_ERROR_CODES.INVALID_INPUT, status: "paused_error", message: msg };
    }

    if (row.execution_tier === "production_default") {
      const gate = this.getR04GateState();
      if (gate.verdict !== "adoptable") {
        const msg = "受 R04 门禁阻塞：生产默认模式尚未解锁 AI Studio 配音在线执行。";
        this.updateStageAudit(
          row.pipeline_id,
          "stage3_aistudio_tts",
          {
            status: "blocked",
            executedBy: actor,
            errorCode: "R04_GATE_BLOCKED",
            errorMessage: msg,
            startedAt: nowIso,
          },
          nowIso,
        );
        this.setPipelineState(
          row.pipeline_id,
          {
            status: "paused_r04_blocked",
            currentStageId: "stage3_aistudio_tts",
            lastErrorCode: "R04_GATE_BLOCKED",
            lastErrorMessage: msg,
          },
          nowIso,
        );
        return { ok: false, errorCode: "R04_GATE_BLOCKED", status: "paused_r04_blocked", message: msg };
      }
    }

    // 显式受控故障演练：额度不足 / 中途断线
    if (input.simulateFault === "quota_exhausted_stage3") {
      const msg = "阶段 3 配音额度不足，已暂停并保留阶段 1 选图与阶段 2 旁白；补充预算后从阶段 3 续跑，上游零重复提交。";
      this.updateStageAudit(
        row.pipeline_id,
        "stage3_aistudio_tts",
        {
          status: "paused_quota_exhausted",
          executedBy: actor,
          errorCode: "QUOTA_EXHAUSTED",
          errorMessage: msg,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_quota_exhausted",
          currentStageId: "stage3_aistudio_tts",
          lastErrorCode: "QUOTA_EXHAUSTED",
          lastErrorMessage: msg,
        },
        nowIso,
      );
      return { ok: false, errorCode: "QUOTA_EXHAUSTED", status: "paused_quota_exhausted", message: msg };
    }
    if (input.simulateFault === "disconnected_stage3") {
      const msg = "阶段 3 配音途中发生断线，已暂停并保留前面已落盘成果；恢复后从阶段 3 续跑，不重投阶段 1/2。";
      this.updateStageAudit(
        row.pipeline_id,
        "stage3_aistudio_tts",
        {
          status: "paused_disconnected",
          executedBy: actor,
          errorCode: "DISCONNECTED",
          errorMessage: msg,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_disconnected",
          currentStageId: "stage3_aistudio_tts",
          lastErrorCode: "DISCONNECTED",
          lastErrorMessage: msg,
        },
        nowIso,
      );
      return { ok: false, errorCode: "DISCONNECTED", status: "paused_disconnected", message: msg };
    }

    const costMinor = Math.max(0, Math.floor(input.ttsCostMinor ?? DEFAULT_TTS_COST_MINOR));
    const usage = safeJsonParse<CrossPlatformVideoR31UsageSummary>(
      row.usage_json,
      buildInitialUsage(DEFAULT_BUDGET_LIMIT_MINOR),
    );
    if (usage.remainingBudgetMinor < costMinor) {
      const msg = `阶段 3 额度不足：需要 ${costMinor}，当前剩余 ${usage.remainingBudgetMinor}。已保留阶段 1 选图与阶段 2 旁白成果，请补充预算后继续。`;
      this.updateStageAudit(
        row.pipeline_id,
        "stage3_aistudio_tts",
        {
          status: "paused_quota_exhausted",
          executedBy: actor,
          errorCode: "QUOTA_EXHAUSTED",
          errorMessage: msg,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_quota_exhausted",
          currentStageId: "stage3_aistudio_tts",
          lastErrorCode: "QUOTA_EXHAUSTED",
          lastErrorMessage: msg,
        },
        nowIso,
      );
      return { ok: false, errorCode: "QUOTA_EXHAUSTED", status: "paused_quota_exhausted", message: msg };
    }

    let audioBytes: Buffer;
    let fileName = `narration_${row.pipeline_id}.wav`;
    let modelId = row.speech_model_id;
    let remoteRef = `r31_tts_${row.pipeline_id}`;

    if (this.controlledExecutors?.synthesizeSpeech) {
      const out = await this.controlledExecutors.synthesizeSpeech({
        pipelineId: row.pipeline_id,
        projectId: row.project_id,
        accountAlias: row.account_alias,
        narrationText: row.narration_text,
        modelId: row.speech_model_id,
        voiceId: row.speech_voice_id,
        stylePrompt: row.speech_style_prompt,
        channel: row.execution_channel,
      });
      const outChannelCheck = assertAllowedMemberChannel(out.channel);
      if (!outChannelCheck.ok) {
        return { ok: false, errorCode: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE, status: "paused_error", message: outChannelCheck.message };
      }
      audioBytes = out.audioBytes;
      fileName = out.fileName ? path.basename(out.fileName) : `narration_${row.pipeline_id}.${out.format}`;
      modelId = out.modelId;
      remoteRef = out.remoteRef ?? remoteRef;
    } else if (row.execution_tier === "isolated_controlled") {
      audioBytes = buildControlledWavBytes(2, 8000);
    } else {
      return {
        ok: false,
        errorCode: "R04_GATE_BLOCKED",
        status: "paused_r04_blocked",
        message: "未配置已通过 R04 核验的生产级 AI Studio 配音执行器。",
      };
    }

    const inspection = inspectAudioContainer(audioBytes);
    if (!inspection.playable || !inspection.format) {
      const msg = `配音音频容器校验失败：${inspection.reason}`;
      this.updateStageAudit(
        row.pipeline_id,
        "stage3_aistudio_tts",
        {
          status: "failed",
          executedBy: actor,
          errorCode: "INVALID_AUDIO_CONTAINER",
          errorMessage: msg,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_error",
          currentStageId: "stage3_aistudio_tts",
          audioFileValidity: "corrupted",
          lastErrorCode: "INVALID_AUDIO_CONTAINER",
          lastErrorMessage: msg,
        },
        nowIso,
      );
      return { ok: false, errorCode: "INVALID_AUDIO_CONTAINER", status: "paused_error", message: msg };
    }

    const audioPath = path.join(row.output_dir, fileName);
    writeFileAtomically(audioPath, audioBytes);
    const audioSha = sha256Hex(audioBytes);

    usage.ttsSubmissions += 1;
    usage.consumedBudgetMinor += costMinor;
    usage.remainingBudgetMinor = Math.max(0, usage.totalBudgetLimitMinor - usage.consumedBudgetMinor);

    const prevStage2 = this.getStageAuditRows(row.pipeline_id).find(
      (s) => s.stage_id === "stage2_aistudio_narration",
    );
    const chain = [
      ...safeJsonParse<string[]>(prevStage2?.provenance_chain_json ?? "[]", []),
      `aistudio_tts:${modelId}:${inspection.format}:${audioSha.slice(0, 12)}:${scrubSensitive(remoteRef, 40)}`,
    ];

    this.updateStageAudit(
      row.pipeline_id,
      "stage3_aistudio_tts",
      {
        status: "completed",
        executedBy: actor,
        accountAlias: row.account_alias,
        channel: row.execution_channel,
        authorizedFileScope: [fileName],
        usageDelta: costMinor,
        usageUnit: "budget_minor",
        ownership: "aistudio_member_session",
        artifactSha256: audioSha,
        artifactLabel: `${fileName} (${inspection.format.toUpperCase()} / ${inspection.durationMs ?? 0}ms)`,
        artifactSizeBytes: audioBytes.byteLength,
        provenanceChain: chain,
        submissionCount: usage.ttsSubmissions,
        errorCode: null,
        errorMessage: null,
        startedAt: nowIso,
        completedAt: nowIso,
      },
      nowIso,
    );
    this.setPipelineState(
      row.pipeline_id,
      {
        status: "running",
        currentStageId: "stage4_colab_assembly",
        audioFilePath: audioPath,
        audioFileName: fileName,
        audioSha256: audioSha,
        audioFormat: inspection.format,
        audioDurationMs: inspection.durationMs,
        audioFileValidity: "valid",
        usage,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
      nowIso,
    );
    return {
      ok: true,
      message: `已完成阶段 3：配音文件 ${fileName} 容器校验通过（SHA-256 ${audioSha.slice(0, 12)}，人工试听待测）。`,
    };
  }

  private async runStage4(
    row: PipelineRow,
    actor: "panel" | "agent",
    input: CrossPlatformVideoR31ActionRequest,
    nowIso: string,
  ): Promise<{ ok: boolean; errorCode?: string; status?: CrossPlatformVideoR31PipelineStatus; message: string }> {
    const stageRow = this.getStageAuditRows(row.pipeline_id).find(
      (s) => s.stage_id === "stage4_colab_assembly",
    );
    if (
      stageRow?.status === "completed" &&
      row.final_video_sha256 &&
      row.final_video_path &&
      fs.existsSync(row.final_video_path)
    ) {
      return { ok: true, message: "阶段 4 已完成，已跳过重复合成。" };
    }
    if (!row.audio_file_path || !row.audio_sha256 || !fs.existsSync(row.audio_file_path)) {
      const msg = "阶段 3 音频文件缺失，无法执行 Colab 合成。";
      return { ok: false, errorCode: HUB_ERROR_CODES.INVALID_INPUT, status: "paused_error", message: msg };
    }

    if ((input.disposition && input.disposition !== row.requested_disposition) ||
        (input.colabHardware && input.colabHardware !== row.colab_hardware) ||
        (input.colabOwnership && input.colabOwnership !== row.colab_ownership) ||
        (input.colabRuntimeId && input.colabRuntimeId !== row.colab_runtime_id) ||
        (input.colabSessionName && input.colabSessionName !== row.colab_session_name)) {
      return { ok: false, errorCode: HUB_ERROR_CODES.AUTH_REQUIRED, status: "paused_error",
        message: "不能在接续时替换实例、硬件、归属或回收方式。" };
    }
    const runtimeId = input.colabRuntimeId ?? row.colab_runtime_id ?? "rt_colab_r31";
    const sessionName = input.colabSessionName ?? row.colab_session_name ?? `hub-r31-${row.pipeline_id.slice(-6)}`;
    const colabAccount = sanitizeAccountAlias(input.colabAccountAlias ?? row.colab_account_alias ?? row.account_alias);
    const hardware = sanitizeDisplayText(input.colabHardware ?? row.colab_hardware ?? "T4", 40);
    const ownership: CrossPlatformVideoR31ColabOwnership =
      input.colabOwnership ?? row.colab_ownership ?? "hub_owned";
    const remainingSeconds = input.colabRemainingSeconds ?? row.colab_remaining_seconds ?? 1200;
    const estimatedRunSeconds = input.estimatedRunSeconds ?? row.estimated_run_seconds ?? DEFAULT_ESTIMATED_RUN_SECONDS;
    const reclaimMarginSeconds = input.reclaimMarginSeconds ?? row.reclaim_margin_seconds ?? DEFAULT_RECLAIM_MARGIN_SECONDS;
    const disposition: CrossPlatformVideoR31DispositionPolicy =
      input.disposition ?? row.requested_disposition ?? "release_after_run";

    // 核对 Colab 账号一致性
    if (!colabAccount || colabAccount !== row.account_alias) {
      const msg = `Colab 实例账号与流水线账号不一致，已拒绝跨账号挂载与上传。`;
      this.updateStageAudit(
        row.pipeline_id,
        "stage4_colab_assembly",
        {
          status: "failed",
          executedBy: actor,
          errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
          errorMessage: msg,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_error",
          currentStageId: "stage4_colab_assembly",
          lastErrorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
          lastErrorMessage: msg,
        },
        nowIso,
      );
      return { ok: false, errorCode: HUB_ERROR_CODES.AUTH_REQUIRED, status: "paused_error", message: msg };
    }

    // 核对剩余时长 >= 预估执行时长 + 回收余量
    if (remainingSeconds < estimatedRunSeconds + reclaimMarginSeconds) {
      const msg = `Colab 实例剩余时长不足：剩余 ${remainingSeconds}s < 需要 ${estimatedRunSeconds + reclaimMarginSeconds}s（含回收余量）。`;
      this.updateStageAudit(
        row.pipeline_id,
        "stage4_colab_assembly",
        {
          status: "paused_quota_exhausted",
          executedBy: actor,
          errorCode: "COLAB_DURATION_INSUFFICIENT",
          errorMessage: msg,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_quota_exhausted",
          currentStageId: "stage4_colab_assembly",
          lastErrorCode: "COLAB_DURATION_INSUFFICIENT",
          lastErrorMessage: msg,
        },
        nowIso,
      );
      return { ok: false, errorCode: "COLAB_DURATION_INSUFFICIENT", status: "paused_quota_exhausted", message: msg };
    }

    // 核验已批准合成脚本（如显式提供，则复用 R11 inspectAndValidateScriptFileR11）
    if ((input.approvedScriptPath && input.approvedScriptPath !== row.approved_script_path) ||
        (input.approvedScriptSha256 && input.approvedScriptSha256 !== row.approved_script_sha256)) {
      return { ok: false, errorCode: HUB_ERROR_CODES.AUTH_REQUIRED, status: "paused_error",
        message: "接续时不能新增或替换已选合成脚本。" };
    }
    const scriptPath = row.approved_script_path;
    let scriptSha256 = row.approved_script_sha256 ?? sha256Hex("r31-builtin-controlled-composer");
    if (scriptPath) {
      const safe = resolveSafeFileIfAllowed(scriptPath, safeJsonParse<string[]>(row.authorized_input_roots_json, []));
      if (!row.approved_script_sha256 || !safe.ok || safe.realPath !== scriptPath) {
        return { ok: false, errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN, status: "paused_error",
          message: "合成脚本缺少原批准指纹或路径已变化。" };
      }
      const scriptCheck = inspectAndValidateScriptFileR11(scriptPath);
      if (!scriptCheck.ok || !scriptCheck.sha256) {
        const msg = `Colab 合成脚本未通过批准前校验：${scriptCheck.message ?? "无效脚本"}`;
        return { ok: false, errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN, status: "paused_error", message: msg };
      }
      if (row.approved_script_sha256 && scriptCheck.sha256 !== row.approved_script_sha256) {
        const msg = "Colab 合成脚本 SHA-256 与已批准指纹不一致，已拒绝上传执行。";
        return { ok: false, errorCode: "SCRIPT_HASH_MISMATCH", status: "paused_error", message: msg };
      }
      scriptSha256 = scriptCheck.sha256;
    }

    // 显式受控故障演练：断线 / 额度不足（保持上游阶段 1/2/3 完成态不变，零重复提交）
    if (input.simulateFault === "disconnected_stage4") {
      const msg = "阶段 4 Colab 合成途中发生断线，已暂停并保留阶段 1~3 全部成果；按原流水线恢复后直接续跑合成，上游零重复提交。";
      this.updateStageAudit(
        row.pipeline_id,
        "stage4_colab_assembly",
        {
          status: "paused_disconnected",
          executedBy: actor,
          errorCode: "DISCONNECTED",
          errorMessage: msg,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_disconnected",
          currentStageId: "stage4_colab_assembly",
          lastErrorCode: "DISCONNECTED",
          lastErrorMessage: msg,
        },
        nowIso,
      );
      return { ok: false, errorCode: "DISCONNECTED", status: "paused_disconnected", message: msg };
    }
    if (input.simulateFault === "quota_exhausted_stage4") {
      const msg = "阶段 4 Colab 算力额度不足，已暂停并保留阶段 1~3 全部成果；补充预算后恢复续跑，上游零重复提交。";
      this.updateStageAudit(
        row.pipeline_id,
        "stage4_colab_assembly",
        {
          status: "paused_quota_exhausted",
          executedBy: actor,
          errorCode: "QUOTA_EXHAUSTED",
          errorMessage: msg,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_quota_exhausted",
          currentStageId: "stage4_colab_assembly",
          lastErrorCode: "QUOTA_EXHAUSTED",
          lastErrorMessage: msg,
        },
        nowIso,
      );
      return { ok: false, errorCode: "QUOTA_EXHAUSTED", status: "paused_quota_exhausted", message: msg };
    }

    const costMinor = Math.max(0, Math.floor(input.colabCostMinor ?? DEFAULT_COLAB_COST_MINOR));
    const usage = safeJsonParse<CrossPlatformVideoR31UsageSummary>(
      row.usage_json,
      buildInitialUsage(DEFAULT_BUDGET_LIMIT_MINOR),
    );
    if (usage.remainingBudgetMinor < costMinor) {
      const msg = `阶段 4 预算不足：需要 ${costMinor}，当前剩余 ${usage.remainingBudgetMinor}。已保留阶段 1~3 全部成果，请补充预算后继续。`;
      this.updateStageAudit(
        row.pipeline_id,
        "stage4_colab_assembly",
        {
          status: "paused_quota_exhausted",
          executedBy: actor,
          errorCode: "QUOTA_EXHAUSTED",
          errorMessage: msg,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_quota_exhausted",
          currentStageId: "stage4_colab_assembly",
          lastErrorCode: "QUOTA_EXHAUSTED",
          lastErrorMessage: msg,
        },
        nowIso,
      );
      return { ok: false, errorCode: "QUOTA_EXHAUSTED", status: "paused_quota_exhausted", message: msg };
    }

    const images = safeJsonParse<CrossPlatformVideoR31SelectedImage[]>(row.selected_images_json, []);
    let videoBytes: Buffer;
    let videoFileName = `assembled_${row.pipeline_id}.mp4`;
    let remoteRef = `colab:${sessionName}`;
    let executorStopIssued: boolean | undefined;
    let executorSessionsVerified: boolean | undefined;

    if (this.controlledExecutors?.assembleVideoOnColab) {
      const out = await this.controlledExecutors.assembleVideoOnColab({
        pipelineId: row.pipeline_id,
        projectId: row.project_id,
        runtimeId,
        sessionName,
        accountAlias: colabAccount,
        hardware,
        ownership,
        disposition,
        selectedImages: images,
        audioPath: row.audio_file_path,
        audioSha256: row.audio_sha256,
        scriptPath: scriptPath ?? "builtin:r31_controlled_composer",
        scriptSha256,
      });
      videoBytes = out.videoBytes;
      videoFileName = out.fileName ? path.basename(out.fileName) : videoFileName;
      remoteRef = out.remoteRef ?? remoteRef;
      executorStopIssued = out.stopCommandIssued;
      executorSessionsVerified = out.sessionsVerifiedAfterStop;
    } else if (row.execution_tier === "isolated_controlled") {
      const seed = `${row.pipeline_id}|${images.map((i) => i.sha256).join(",")}|${row.audio_sha256}|${scriptSha256}`;
      videoBytes = buildControlledMp4Bytes(seed, Math.max(2, Math.round((row.audio_duration_ms ?? 2000) / 1000)));
    } else {
      return {
        ok: false,
        errorCode: "R04_GATE_BLOCKED",
        status: "paused_r04_blocked",
        message: "生产默认模式尚未解锁在线合成链路。",
      };
    }

    // 严格 MP4 容器校验（复用 Flow video-inspector 的 ISO BMFF 盒结构校验）
    const videoInspect = inspectFlowVideoBytes(videoBytes, { allowedFormats: ["mp4"] });
    if (!videoInspect.ok || !videoInspect.openable) {
      const msg = `成片 MP4 容器校验失败：${videoInspect.summary}`;
      this.updateStageAudit(
        row.pipeline_id,
        "stage4_colab_assembly",
        {
          status: "failed",
          executedBy: actor,
          errorCode: "INVALID_MP4_CONTAINER",
          errorMessage: msg,
          startedAt: nowIso,
        },
        nowIso,
      );
      this.setPipelineState(
        row.pipeline_id,
        {
          status: "paused_error",
          currentStageId: "stage4_colab_assembly",
          lastErrorCode: "INVALID_MP4_CONTAINER",
          lastErrorMessage: msg,
        },
        nowIso,
      );
      return { ok: false, errorCode: "INVALID_MP4_CONTAINER", status: "paused_error", message: msg };
    }

    // .part 原子写入并回读核对 SHA-256
    const videoPath = path.join(row.output_dir, videoFileName);
    writeFileAtomically(videoPath, videoBytes);
    const writtenSha = sha256Hex(fs.readFileSync(videoPath));
    if (writtenSha !== videoInspect.sha256) {
      const msg = "原子下载后本地回读 SHA-256 不一致，已拒绝交付。";
      return { ok: false, errorCode: "SHA256_MISMATCH", status: "paused_error", message: msg };
    }

    // 资源归属与停机处置核验
    let dispositionStatus: CrossPlatformVideoR31DispositionStatus;
    let stopCommandIssued = false;
    let sessionsVerifiedAfterStop = false;
    let releasePendingAlert = false;
    let reclaimNote: string;

    if (ownership === "external_user_owned") {
      // 硬红线：外部用户自有机器绝不发出 stop 指令
      dispositionStatus = "kept_external_protected";
      stopCommandIssued = false;
      sessionsVerifiedAfterStop = false;
      releasePendingAlert = false;
      reclaimNote = "检测到外部用户自有实例，已严格保护未发出任何停机指令。";
    } else if (disposition === "keep_for_user") {
      dispositionStatus = "kept_for_user";
      stopCommandIssued = false;
      sessionsVerifiedAfterStop = false;
      releasePendingAlert = false;
      reclaimNote = "按用户授权保留 Hub 自建实例供继续使用，未发出停机指令。";
    } else {
      // hub_owned + release_after_run
      stopCommandIssued = executorStopIssued ?? true;
      usage.colabReclaimCalls += 1;
      const unconfirmed =
        input.simulateFault === "release_unconfirmed" ||
        executorSessionsVerified === false;
      if (unconfirmed) {
        dispositionStatus = "release_pending";
        sessionsVerifiedAfterStop = false;
        releasePendingAlert = true;
        reclaimNote = "已发出停机指令但尚未在会话列表中确认释放，已上浮待核对告警。";
      } else {
        dispositionStatus = "released_verified";
        sessionsVerifiedAfterStop = true;
        releasePendingAlert = false;
        reclaimNote = "已按授权停止 Hub 自建实例，并通过会话查询核验已释放。";
      }
    }

    const reclaim: CrossPlatformVideoR31ReclaimReceipt = {
      runtimeId,
      sessionName,
      hardware,
      ownership,
      requestedDisposition: disposition,
      dispositionStatus,
      stopCommandIssued,
      sessionsVerifiedAfterStop,
      releasePendingAlert,
      reclaimedAt: nowIso,
      note: reclaimNote,
    };

    usage.colabRunAttempts += 1;
    usage.consumedBudgetMinor += costMinor;
    usage.remainingBudgetMinor = Math.max(0, usage.totalBudgetLimitMinor - usage.consumedBudgetMinor);

    const prevStage3 = this.getStageAuditRows(row.pipeline_id).find(
      (s) => s.stage_id === "stage3_aistudio_tts",
    );
    const chain = [
      ...safeJsonParse<string[]>(prevStage3?.provenance_chain_json ?? "[]", []),
      `colab:${ownership}:${hardware}:${writtenSha.slice(0, 12)}:${dispositionStatus}`,
    ];

    this.updateStageAudit(
      row.pipeline_id,
      "stage4_colab_assembly",
      {
        status: "completed",
        executedBy: actor,
        accountAlias: colabAccount,
        channel: "colab_r10_r11_controlled",
        authorizedFileScope: [
          ...images.map((i) => i.fileName),
          row.audio_file_name ?? "narration.wav",
          scriptPath ? path.basename(scriptPath) : "r31_composer.py",
        ],
        usageDelta: costMinor,
        usageUnit: "budget_minor",
        ownership,
        artifactSha256: writtenSha,
        artifactLabel: `${videoFileName} (MP4 / ${videoBytes.byteLength} B)`,
        artifactSizeBytes: videoBytes.byteLength,
        provenanceChain: chain,
        submissionCount: usage.colabRunAttempts,
        errorCode: null,
        errorMessage: null,
        startedAt: nowIso,
        completedAt: nowIso,
      },
      nowIso,
    );
    this.setPipelineState(
      row.pipeline_id,
      {
        status: "completed",
        currentStageId: "stage4_colab_assembly",
        finalVideoPath: videoPath,
        finalVideoFileName: videoFileName,
        finalVideoSha256: writtenSha,
        finalVideoSizeBytes: videoBytes.byteLength,
        finalVideoFormat: "mp4",
        finalVideoOpenable: true,
        usage,
        reclaim,
        lastErrorCode: releasePendingAlert ? "RELEASE_PENDING" : null,
        lastErrorMessage: releasePendingAlert ? reclaimNote : null,
      },
      nowIso,
    );

    const extraMsg = releasePendingAlert ? "（释放状态待核对，已记录告警）" : "";
    return {
      ok: true,
      status: "completed",
      message: `已完成阶段 4：成片 ${videoFileName} 已校验并取回（MP4 SHA-256 ${writtenSha.slice(0, 12)}）${extraMsg}。`,
    };
  }

  private inputsIntact(row: PipelineRow, stage: CrossPlatformVideoR31StageId): boolean {
    if (stage === "stage1_flow_handoff") return true;
    const matches = (file: string, hash: string, roots: string[]) => {
      const safe = resolveSafeFileIfAllowed(file, roots);
      return safe.ok && safe.realPath === file && sha256Hex(fs.readFileSync(safe.realPath)) === hash;
    };
    try {
      const roots = safeJsonParse<string[]>(row.authorized_input_roots_json, []);
      const images = safeJsonParse<CrossPlatformVideoR31SelectedImage[]>(row.selected_images_json, []);
      if (!images.length || images.some(img => img.accountAlias !== row.account_alias ||
          img.projectId !== row.project_id || !matches(img.filePath, img.sha256, roots))) return false;
      if (stage === "stage2_aistudio_narration") return true;
      if (!row.narration_text || sha256Hex(row.narration_text) !== row.narration_sha256) return false;
      return stage !== "stage4_colab_assembly" || Boolean(row.audio_file_path && row.audio_sha256 &&
        matches(row.audio_file_path, row.audio_sha256, [row.output_dir]));
    } catch {
      return false;
    }
  }

  private readonly activeRuns = new Set<string>();

  private async runFromStage(
    pipelineId: string,
    actor: "panel" | "agent",
    input: CrossPlatformVideoR31ActionRequest,
    stopAfterStage?: CrossPlatformVideoR31StageId,
  ): Promise<CrossPlatformVideoR31ActionResult> {
    if (this.activeRuns.has(pipelineId)) {
      return this.buildResult(input.action, input.projectId ?? null, null, {
        ok: false, errorCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "成片任务仍在执行，请等待当前步骤回执，不重复启动。",
      });
    }
    this.activeRuns.add(pipelineId);
    try {
      return await this.advanceStages(pipelineId, actor, input, stopAfterStage);
    } finally {
      this.activeRuns.delete(pipelineId);
    }
  }

  private async advanceStages(
    pipelineId: string,
    actor: "panel" | "agent",
    input: CrossPlatformVideoR31ActionRequest,
    stopAfterStage?: CrossPlatformVideoR31StageId,
  ): Promise<CrossPlatformVideoR31ActionResult> {
    const nowIso = this.clock().toISOString();
    let row = this.getPipelineRow(pipelineId);
    if (!row) {
      return this.buildResult(input.action, input.projectId ?? null, null, {
        ok: false,
        errorCode: HUB_ERROR_CODES.JOB_NOT_FOUND,
        message: "未找到指定的跨平台成片流水线。",
      });
    }
    if (input.projectId && row.project_id !== normalizeR31ProjectId(input.projectId)) {
      return this.buildResult(input.action, normalizeR31ProjectId(input.projectId), null, {
        ok: false,
        errorCode: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "无权在当前项目执行或续接其他项目的跨平台成片流水线。",
      });
    }
    this.updatePipelineActor(row, actor, nowIso);

    const auditsBefore = this.getStageAuditRows(pipelineId);
    const skipped: CrossPlatformVideoR31StageId[] = [];
    let resumedFromStage: CrossPlatformVideoR31StageId | null = null;

    for (const stageId of STAGE_ORDER) {
      row = this.getPipelineRow(pipelineId)!;
      const audit = auditsBefore.find((a) => a.stage_id === stageId);
      if (audit?.status === "completed") {
        skipped.push(stageId);
        if (stopAfterStage && stageId === stopAfterStage) {
          return this.buildResult(input.action, row.project_id, pipelineId, {
            ok: true, skippedCompletedStages: skipped,
            message: "该步骤已完成，已保留原成果，未执行后续步骤。",
          });
        }
        continue;
      }
      if (!resumedFromStage) {
        resumedFromStage = stageId;
      }

      if (isProjectDispatchPaused(this.db.getConnection(), row.project_id)) {
        return this.buildResult(input.action, row.project_id, pipelineId, { ok: false,
          errorCode: HUB_ERROR_CODES.POLICY_CONFLICT, message: "项目已暂停派发，已保留前序成果。" });
      }
      const scope = this.currentScope?.(row.project_id);
      if (scope?.revoked || (scope?.account && scope.account !== row.account_alias)) {
        return this.buildResult(input.action, row.project_id, null, { ok: false,
          errorCode: HUB_ERROR_CODES.AUTH_REQUIRED, message: "账号或授权已变动，后续步骤暂停。" });
      }
      if (!this.inputsIntact(row, stageId)) {
        return this.buildResult(input.action, row.project_id, pipelineId, { ok: false,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT, skippedCompletedStages: skipped,
          message: "原素材缺失或已变化。请恢复原文件后接续，已完成步骤不会重跑。" });
      }
      let stepRes: { ok: boolean; errorCode?: string; status?: CrossPlatformVideoR31PipelineStatus; message: string };
      if (stageId === "stage1_flow_handoff") {
        stepRes = await this.runStage1(row, actor, this.clock().toISOString());
      } else if (stageId === "stage2_aistudio_narration") {
        stepRes = await this.runStage2(row, actor, input, this.clock().toISOString());
      } else if (stageId === "stage3_aistudio_tts") {
        stepRes = await this.runStage3(row, actor, input, this.clock().toISOString());
      } else {
        stepRes = await this.runStage4(row, actor, input, this.clock().toISOString());
      }

      if (!stepRes.ok) {
        return this.buildResult(input.action, row.project_id, pipelineId, {
          ok: false,
          errorCode: stepRes.errorCode ?? "STAGE_PAUSED",
          resumedFromStage,
          skippedCompletedStages: skipped,
          message: stepRes.message,
        });
      }

      if (stopAfterStage && stageId === stopAfterStage) {
        const updatedRow = this.getPipelineRow(pipelineId)!;
        const manifest = this.buildManifest(updatedRow);
        return this.buildResult(input.action, row.project_id, pipelineId, {
          ok: true,
          manifest,
          manifestJson: JSON.stringify(manifest, null, 2),
          resumedFromStage,
          skippedCompletedStages: skipped,
          message: stepRes.message,
        });
      }
    }

    const finalRow = this.getPipelineRow(pipelineId)!;
    const manifest = this.buildManifest(finalRow);
    const manifestJson = JSON.stringify(manifest, null, 2);
    if (detectSensitivePatterns(manifestJson).length > 0) {
      return this.buildResult(input.action, finalRow.project_id, pipelineId, {
        ok: false,
        errorCode: HUB_ERROR_CODES.INVALID_INPUT,
        message: "成果谱系清单未通过脱敏扫描，已拦截返回。",
      });
    }
    return this.buildResult(input.action, finalRow.project_id, pipelineId, {
      ok: true,
      manifest,
      manifestJson,
      resumedFromStage,
      skippedCompletedStages: skipped,
      message: "跨平台成片 4 阶段全部完成（真实线上实测状态：NOT_RUN，人工试听：NOT_RUN）。",
    });
  }

  async handleAction(
    input: CrossPlatformVideoR31ActionRequest,
    actor: "panel" | "agent",
  ): Promise<CrossPlatformVideoR31ActionResult> {
    const nowIso = this.clock().toISOString();

    const original = input.pipelineId ? this.getPipelineRow(input.pipelineId) : null;
    const project = input.projectId ? normalizeR31ProjectId(input.projectId) : original?.project_id ?? null;
    const scope = project ? this.currentScope?.(project) : undefined;
    const requested = input.accountAlias ? sanitizeAccountAlias(input.accountAlias) : null;
    if (project && original && original.project_id !== project) {
      return this.buildResult(input.action, project, null, { ok: false,
        errorCode: HUB_ERROR_CODES.PROJECT_NOT_FOUND, message: "无法跨项目读取或接续成片任务。" });
    }
    if ((scope?.account && ((requested && requested !== scope.account) ||
        (original && original.account_alias !== scope.account))) ||
        (original && requested && requested !== original.account_alias)) {
      return this.buildResult(input.action, project, null, { ok: false,
        errorCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH, message: "账号已变化，不能读取或接续原成片任务。",
        summary: this.getSummary(null, 0) });
    }
    if (scope?.revoked && input.action !== "status") {
      return this.buildResult(input.action, project, null, { ok: false,
        errorCode: HUB_ERROR_CODES.AUTH_REQUIRED, message: "授权已撤销，原成果保留，未执行新步骤。" });
    }
    if (input.action === "status") {
      const projectId = input.projectId ? normalizeR31ProjectId(input.projectId) : null;
      if (input.pipelineId) {
        const targetRow = this.getPipelineRow(input.pipelineId);
        if (targetRow && projectId && targetRow.project_id !== projectId) {
          return this.buildResult("status", projectId, null, {
            ok: false,
            errorCode: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
            message: "无权在当前项目查看其他项目的跨平台成片流水线。",
          });
        }
      }
      return this.buildResult("status", projectId, input.pipelineId ?? null, {
        ok: true,
        message: input.pipelineId
          ? "已读取指定跨平台成片流水线状态。"
          : "已读取跨平台成片流水线列表与汇总。",
      });
    }

    if (input.action === "start") {
      const projectId = normalizeR31ProjectId(input.projectId);
      const accountAlias = sanitizeAccountAlias(input.accountAlias ?? "");
      if (!accountAlias) {
        return this.buildResult("start", projectId, null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.AUTH_REQUIRED,
          message: "必须指定账号别名（accountAlias），拒绝无账号归属创建流水线。",
        });
      }

      if (input.pipelineId !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(input.pipelineId)) {
        return this.buildResult("start", projectId, null, { ok: false,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT, message: "成片编号只能使用字母、数字、下划线或短横线。" });
      }
      if (original) {
        return this.buildResult("start", projectId, null, { ok: false,
          errorCode: HUB_ERROR_CODES.POLICY_CONFLICT, message: "编号已存在，请核对原任务，不重复创建。" });
      }
      const executionTier: CrossPlatformVideoR31ExecutionTier =
        input.executionTier ?? "production_default";
      const chCheck = assertAllowedMemberChannel(input.executionChannel ?? "native_messaging_ipc");
      if (!chCheck.ok) {
        return this.buildResult("start", projectId, null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.AUTO_RUN_UNAVAILABLE,
          message: chCheck.message,
        });
      }

      const allowedInputRoots = [
        ...this.authorizedInputRoots,
        ...(input.authorizedInputRoots ?? []),
      ];
      const allowedExportRoots = [
        ...this.authorizedExportRoots,
        ...(input.authorizedExportRoots ?? []),
      ];
      if (actor === "agent" && !allowedInputRoots.length) {
        return this.buildResult("start", projectId, null, { ok: false,
          errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN, message: "没有可读取的已授权素材目录。" });
      }
      if (input.approvedScriptPath || input.approvedScriptSha256) {
        const script = input.approvedScriptPath && resolveSafeFileIfAllowed(input.approvedScriptPath, allowedInputRoots);
        if (!script || !script.ok || !input.approvedScriptSha256 ||
            script.realPath !== input.approvedScriptPath ||
            sha256Hex(fs.readFileSync(script.realPath)) !== input.approvedScriptSha256) {
          return this.buildResult("start", projectId, null, { ok: false,
            errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN, message: "脚本路径或指纹未通过核对，未创建任务。" });
        }
      }
      const imgValidation = this.validateAndSelectImages(
        input,
        projectId,
        accountAlias,
        allowedInputRoots,
        nowIso,
      );
      if (!imgValidation.ok) {
        return this.buildResult("start", projectId, null, {
          ok: false,
          errorCode: imgValidation.code,
          message: imgValidation.message,
        });
      }

      const pipelineId = input.pipelineId?.trim() || `r31_${crypto.randomBytes(5).toString("hex")}`;
      const outputDir = path.join(this.artifactRootDir, pipelineId);
      fs.mkdirSync(outputDir, { recursive: true });

      const r04 = this.getR04GateState();
      const budgetLimit = Math.max(0, Math.floor(input.budgetLimitMinor ?? DEFAULT_BUDGET_LIMIT_MINOR));
      const usage = buildInitialUsage(budgetLimit);
      const reclaim = buildInitialReclaim();

      this.db.runInTransaction((conn) => {
        conn
          .prepare(
            `INSERT INTO r31_video_pipelines (
              pipeline_id, project_id, title, account_alias, execution_tier,
              status, current_stage_id, created_by, last_actor, actors_used_json,
              r04_gate_verdict, r04_blocking_reasons_json, selected_images_json,
              narration_prompt, narration_model_id, speech_model_id, speech_voice_id,
              speech_style_prompt, execution_channel,
              colab_runtime_id, colab_session_name, colab_account_alias, colab_hardware,
              colab_ownership, colab_remaining_seconds, estimated_run_seconds, reclaim_margin_seconds,
              approved_script_path, approved_script_sha256, requested_disposition,
              output_dir, usage_json, reclaim_json,
              authorized_input_roots_json, authorized_export_roots_json,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            pipelineId,
            projectId,
            scrubSensitive(input.title || "跨平台受控成片", 120),
            accountAlias,
            executionTier,
            "draft",
            "stage1_flow_handoff",
            actor,
            actor,
            JSON.stringify([actor]),
            r04.verdict,
            JSON.stringify(r04.blockingReasons),
            JSON.stringify(imgValidation.images),
            sanitizeMultilineText(input.narrationPrompt ?? "", 2000),
            sanitizeDisplayText(input.narrationModelId ?? "gemini-2.5-flash", 80),
            sanitizeDisplayText(input.speechModelId ?? "gemini-2.5-flash-preview-tts", 80),
            sanitizeDisplayText(input.speechVoiceId ?? "Kore", 40),
            sanitizeDisplayText(input.speechStylePrompt ?? "", 240),
            chCheck.channel,
            input.colabRuntimeId ?? null,
            input.colabSessionName ?? null,
            input.colabAccountAlias ? sanitizeAccountAlias(input.colabAccountAlias) : null,
            input.colabHardware ? sanitizeDisplayText(input.colabHardware, 40) : null,
            input.colabOwnership ?? null,
            input.colabRemainingSeconds ?? null,
            Math.max(10, Math.floor(input.estimatedRunSeconds ?? DEFAULT_ESTIMATED_RUN_SECONDS)),
            Math.max(0, Math.floor(input.reclaimMarginSeconds ?? DEFAULT_RECLAIM_MARGIN_SECONDS)),
            input.approvedScriptPath ?? null,
            input.approvedScriptSha256 ?? null,
            input.disposition ?? "release_after_run",
            outputDir,
            JSON.stringify(usage),
            JSON.stringify(reclaim),
            JSON.stringify(allowedInputRoots),
            JSON.stringify(allowedExportRoots),
            nowIso,
            nowIso,
          );

        STAGE_ORDER.forEach((stageId, idx) => {
          conn
            .prepare(
              `INSERT INTO r31_video_stage_audits (
                pipeline_id, stage_id, stage_order, label, status,
                executed_by, account_alias, channel, authorized_file_scope_json,
                usage_delta, usage_unit, ownership, provenance_chain_json,
                submission_count, updated_at
              ) VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?, '[]', 0, 'units', 'pending', '[]', 0, ?)`,
            )
            .run(
              pipelineId,
              stageId,
              idx + 1,
              CROSS_PLATFORM_R31_STAGE_LABELS[stageId],
              accountAlias,
              stageId === "stage1_flow_handoff"
                ? "selective_handoff_no_new_spend"
                : stageId === "stage4_colab_assembly"
                  ? "colab_r10_r11_controlled"
                  : chCheck.channel,
              nowIso,
            );
        });
      });

      const created = this.getPipelineRow(pipelineId)!;
      const stage1Res = await this.runStage1(created, actor, nowIso);
      if (!stage1Res.ok) {
        return this.buildResult("start", projectId, pipelineId, {
          ok: false,
          errorCode: stage1Res.errorCode,
          message: stage1Res.message,
        });
      }
      return this.buildResult("start", projectId, pipelineId, {
        ok: true,
        message: `已创建跨平台成片流水线 ${pipelineId} 并完成阶段 1 选择性移交（${imgValidation.images.length} 张图片，零扩权）。`,
      });
    }

    if (input.action === "run_stage") {
      if (!input.pipelineId || !input.stageId) {
        return this.buildResult("run_stage", input.projectId ?? null, input.pipelineId ?? null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT,
          message: "run_stage 必须提供 pipelineId 与 stageId。",
        });
      }
      return this.runFromStage(input.pipelineId, actor, input, input.stageId);
    }

    if (input.action === "run_all" || input.action === "resume") {
      if (!input.pipelineId) {
        return this.buildResult(input.action, input.projectId ?? null, null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT,
          message: `${input.action} 必须提供 pipelineId。`,
        });
      }
      return this.runFromStage(input.pipelineId, actor, input);
    }

    if (input.action === "grant_budget") {
      if (actor !== "panel") {
        return this.buildResult("grant_budget", input.projectId ?? null, input.pipelineId ?? null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
          message: "补充跨平台成片预算必须由本人在右侧栏确认发起，Agent 不得自行追加预算。",
        });
      }
      if (!input.pipelineId) {
        return this.buildResult("grant_budget", input.projectId ?? null, null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT,
          message: "grant_budget 必须提供 pipelineId。",
        });
      }
      const row = this.getPipelineRow(input.pipelineId);
      if (!row) {
        return this.buildResult("grant_budget", input.projectId ?? null, null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: "未找到指定的流水线。",
        });
      }
      if (input.projectId && row.project_id !== normalizeR31ProjectId(input.projectId)) {
        return this.buildResult("grant_budget", normalizeR31ProjectId(input.projectId), null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
          message: "无权在当前项目为其他项目的跨平台成片流水线补充预算。",
        });
      }
      const add = Math.max(0, Math.floor(input.addBudgetMinor ?? 0));
      if (add <= 0) {
        return this.buildResult("grant_budget", row.project_id, row.pipeline_id, {
          ok: false,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT,
          message: "补充预算金额必须为正整数。",
        });
      }
      const usage = safeJsonParse<CrossPlatformVideoR31UsageSummary>(
        row.usage_json,
        buildInitialUsage(DEFAULT_BUDGET_LIMIT_MINOR),
      );
      usage.totalBudgetLimitMinor += add;
      usage.remainingBudgetMinor = Math.max(0, usage.totalBudgetLimitMinor - usage.consumedBudgetMinor);
      this.updatePipelineActor(row, actor, nowIso);
      this.setPipelineState(row.pipeline_id, { usage }, nowIso);
      return this.buildResult("grant_budget", row.project_id, row.pipeline_id, {
        ok: true,
        message: `已补充预算 +${add}（当前剩余 ${usage.remainingBudgetMinor}），可按原流水线继续执行。`,
      });
    }

    if (input.action === "export_manifest") {
      if (!input.pipelineId) {
        return this.buildResult("export_manifest", input.projectId ?? null, null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT,
          message: "export_manifest 必须提供 pipelineId。",
        });
      }
      const row = this.getPipelineRow(input.pipelineId);
      if (!row) {
        return this.buildResult("export_manifest", input.projectId ?? null, null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: "未找到指定的流水线。",
        });
      }
      if (input.projectId && row.project_id !== normalizeR31ProjectId(input.projectId)) {
        return this.buildResult("export_manifest", normalizeR31ProjectId(input.projectId), null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
          message: "无权在当前项目导出其他项目的跨平台成片谱系清单。",
        });
      }
      const manifest = this.buildManifest(row);
      const manifestJson = JSON.stringify(manifest, null, 2);
      if (detectSensitivePatterns(manifestJson).length > 0) {
        return this.buildResult("export_manifest", row.project_id, row.pipeline_id, {
          ok: false,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT,
          message: "脱敏检查未通过，已拦截导出。",
        });
      }
      return this.buildResult("export_manifest", row.project_id, row.pipeline_id, {
        ok: true,
        manifest,
        manifestJson,
        message: "已导出脱敏成果谱系清单、用量扣减清单与资源回收记录。",
      });
    }

    if (input.action === "copy_to_workspace") {
      if (!input.pipelineId || !input.targetWorkspaceDir) {
        return this.buildResult("copy_to_workspace", input.projectId ?? null, input.pipelineId ?? null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT,
          message: "copy_to_workspace 必须提供 pipelineId 与 targetWorkspaceDir。",
        });
      }
      const row = this.getPipelineRow(input.pipelineId);
      if (!row || !row.final_video_path || !fs.existsSync(row.final_video_path)) {
        return this.buildResult("copy_to_workspace", input.projectId ?? null, input.pipelineId ?? null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.JOB_NOT_FOUND,
          message: "成片尚未生成或文件不存在，无法复制到工作区。",
        });
      }
      if (input.projectId && row.project_id !== normalizeR31ProjectId(input.projectId)) {
        return this.buildResult("copy_to_workspace", normalizeR31ProjectId(input.projectId), null, {
          ok: false,
          errorCode: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
          message: "无权在当前项目复制其他项目的跨平台成片。",
        });
      }
      const exportRoots =
        actor === "agent"
          ? [...this.authorizedExportRoots, ...(input.authorizedExportRoots ?? [])]
          : [
              ...this.authorizedExportRoots,
              ...safeJsonParse<string[]>(row.authorized_export_roots_json, []),
              ...(input.authorizedExportRoots ?? []),
            ];
      const targetDir = input.targetWorkspaceDir.trim();
      if (!targetDir || isSensitiveFilePath(targetDir).sensitive || targetDir.split(/[\\/]+/).includes("..")) {
        return this.buildResult("copy_to_workspace", row.project_id, row.pipeline_id, {
          ok: false,
          errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
          message: "拒绝复制到敏感或无效目录。",
        });
      }
      if (actor === "agent" || exportRoots.length > 0) {
        // Validate against exportRoots BEFORE creating any directory on disk!
        const resolvedCandidate = path.resolve(targetDir);
        let probeAncestor = resolvedCandidate;
        while (!fs.existsSync(probeAncestor)) {
          const parent = path.dirname(probeAncestor);
          if (parent === probeAncestor) break;
          probeAncestor = parent;
        }
        const ancestorReal = fs.existsSync(probeAncestor)
          ? fs.realpathSync(probeAncestor)
          : resolvedCandidate;
        const candidateEffective = path.join(
          ancestorReal,
          path.relative(probeAncestor, resolvedCandidate),
        );
        const inside = exportRoots.some((r) => {
          try {
            return r && fs.existsSync(r) && isPathInsideRealDir(candidateEffective, fs.realpathSync(r));
          } catch {
            return false;
          }
        });
        if (!inside) {
          return this.buildResult("copy_to_workspace", row.project_id, row.pipeline_id, {
            ok: false,
            errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
            message: "目标工作区目录不在已授权导出范围内，已拒绝单次复制。",
          });
        }
      }
      fs.mkdirSync(targetDir, { recursive: true });
      const targetRealDir = fs.realpathSync(targetDir);
      const safeName = path.basename(input.targetFileName || row.final_video_file_name || `r31_${row.pipeline_id}.mp4`);
      const destPath = path.join(targetRealDir, safeName);
      if (fs.existsSync(destPath)) {
        return this.buildResult("copy_to_workspace", row.project_id, row.pipeline_id, {
          ok: false,
          errorCode: HUB_ERROR_CODES.INVALID_INPUT,
          message: "目标工作区已存在同名文件，已拒绝静默覆盖。",
        });
      }
      const bytes = fs.readFileSync(row.final_video_path);
      if (sha256Hex(bytes) !== row.final_video_sha256) {
        return this.buildResult("copy_to_workspace", row.project_id, row.pipeline_id, {
          ok: false, errorCode: HUB_ERROR_CODES.INVALID_INPUT, message: "成片内容已变动，未写入工作区。",
        });
      }
      try {
        fs.writeFileSync(destPath, bytes, { flag: "wx" });
      } catch {
        return this.buildResult("copy_to_workspace", row.project_id, row.pipeline_id, {
          ok: false, errorCode: HUB_ERROR_CODES.PATH_FORBIDDEN, message: "无法独占创建目标文件，未覆盖已有文件。",
        });
      }
      const copiedSha = sha256Hex(fs.readFileSync(destPath));
      if (copiedSha !== row.final_video_sha256) {
        fs.unlinkSync(destPath);
        return this.buildResult("copy_to_workspace", row.project_id, row.pipeline_id, {
          ok: false,
          errorCode: "SHA256_MISMATCH",
          message: "复制到工作区后回读 SHA-256 不一致，已清理目标文件。",
        });
      }
      return this.buildResult("copy_to_workspace", row.project_id, row.pipeline_id, {
        ok: true,
        copiedFileName: safeName,
        copiedSha256: copiedSha,
        message: `已单次复制成片 ${safeName} 到已授权工作区目录（SHA-256 ${copiedSha.slice(0, 12)}）。`,
      });
    }

    return this.buildResult(input.action, input.projectId ?? null, input.pipelineId ?? null, {
      ok: false,
      errorCode: HUB_ERROR_CODES.INVALID_INPUT,
      message: "不支持的跨平台成片操作。",
    });
  }
}
