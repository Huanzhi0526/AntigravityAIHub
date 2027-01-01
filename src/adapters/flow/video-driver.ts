import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PlanStepInput, PolicyEngine } from "../../policy/index.js";
import { resolveAndValidateAttachmentFile } from "../../policy/index.js";
import {
  FLOW_CREDIT_POOL_LABELS,
  FLOW_VIDEO_REMOTE_STAGE_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type FlowCreditPool,
  type FlowVideoChargeBasis,
  type FlowVideoRemoteStage,
  type HubErrorCode,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import type {
  RemoteArtifactDownloadContext,
  RemoteArtifactDownloadResult,
  RemoteAttemptLookupContext,
  RemoteAttemptLookupResult,
  RuntimeStopContext,
  RuntimeStopResult,
  SimulatedArtifactDraft,
  StepActualCostItem,
  StepCancelContext,
  StepCancelResult,
  StepExecutionContext,
  StepExecutionDriver,
  StepExecutionOutcome,
  StepLiveQuote,
  StepQuoteContext,
} from "../../worker/types.js";
import {
  ALLOWED_FLOW_IMAGE_MODELS,
  ALLOWED_FLOW_VIDEO_ASPECT_RATIOS,
  ALLOWED_FLOW_VIDEO_DURATIONS_SECONDS,
  ALLOWED_FLOW_VIDEO_MODELS,
  ALLOWED_FLOW_VIDEO_RESOLUTIONS,
  DEFAULT_FLOW_VIDEO_ASPECT_RATIO,
  DEFAULT_FLOW_VIDEO_DURATION_SECONDS,
  DEFAULT_FLOW_VIDEO_INPUT_MODE,
  DEFAULT_FLOW_VIDEO_MAX_POLLS,
  DEFAULT_FLOW_VIDEO_MODEL,
  DEFAULT_FLOW_VIDEO_POLL_INTERVAL_MS,
  DEFAULT_FLOW_VIDEO_RESOLUTION,
  FLOW_ENV_KEYS,
  FLOW_OFFICIAL_URL,
  FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
  FLOW_VIDEO_INPUT_MODE_LABELS,
  FLOW_VIDEO_INPUT_MODES,
  FLOW_VIDEO_MAX_REFERENCE_ASSETS,
  FLOW_VIDEO_QUOTE_DEFAULT_TTL_MS,
  FLOW_VIDEO_SUPPORTED_IMAGE_EXTENSIONS,
  GFLOW_DEFAULT_TIMEOUT_MS,
  GFLOW_EXIT_CODE_CREDIT_CAP,
  checkFlowVideoSpecCompatibility,
  computeFlowVideoSpecKey,
  type FlowVideoInputMode,
} from "./constants.js";
import {
  FLOW_CLI_SCRIPT_ENV_KEY,
  resolveFlowContractMode,
  type FlowContractMode,
} from "./command-selector.js";
import type { FlowImageStepDriver } from "./image-driver.js";
import { buildFlowSubprocessEnv } from "./executor.js";
import { DefaultFlowExecutableLocator } from "./locator.js";
import { classifyFlowCommandIssue } from "./parser.js";
import type { FlowCommandResult, FlowExecutableLocator } from "./types.js";
import { evaluateFlowVideoLimitAndPoolGuard } from "./video-contract-driver.js";
import {
  inspectFlowVideoBytes,
  type FlowVideoInspectionResult,
} from "./video-inspector.js";
import { FlowVideoLedger } from "./video-ledger.js";

export type FlowVideoCliAction =
  | "video_quote"
  | "video_generate"
  | "video_status"
  | "media_download";

export interface FlowVideoCommandRequest {
  action: FlowVideoCliAction;
  executablePath: string;
  nodeScriptPath?: string;
  argv: readonly string[];
  timeoutMs: number;
  envOverrides?: Record<string, string>;
  signal?: AbortSignal;
}

export interface FlowVideoCommandExecutor {
  run(request: FlowVideoCommandRequest): Promise<FlowCommandResult>;
}

export interface FlowVideoExecutedCommandLog {
  action: FlowVideoCliAction;
  stepId: string;
  argv: string[];
  creditCap: number | null;
  envCreditCap: string | null;
}

export interface FlowVideoDriverStats {
  quoteCalls: number;
  generateCalls: number;
  statusCalls: number;
  lookupCalls: number;
  downloadCalls: number;
  cancelLookupCalls: number;
  creditCapsPassed: Array<{ stepId: string; creditCap: number }>;
  executedCommands: FlowVideoExecutedCommandLog[];
  paidApiFallbacks: 0;
  unauthorizedPoolCharges: 0;
  autoTopups: 0;
}

export interface FlowVideoStepDriverOptions {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  ledger?: FlowVideoLedger;
  locator?: FlowExecutableLocator;
  executor?: FlowVideoCommandExecutor;
  managedRootDir?: string;
  cliScriptPath?: string;
  contractMode?: FlowContractMode;
  disabled?: boolean;
  disabledReason?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxPolls?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => Date;
  mode?: "simulated" | "real";
}

const ALLOWED_VIDEO_MODEL_SET = new Set<string>(ALLOWED_FLOW_VIDEO_MODELS);
const IMAGE_ONLY_MODEL_SET = new Set<string>(ALLOWED_FLOW_IMAGE_MODELS);
const ALLOWED_VIDEO_DURATION_SET = new Set<number>(ALLOWED_FLOW_VIDEO_DURATIONS_SECONDS);
const ALLOWED_VIDEO_RESOLUTION_SET = new Set<string>(ALLOWED_FLOW_VIDEO_RESOLUTIONS);
const ALLOWED_VIDEO_ASPECT_SET = new Set<string>(ALLOWED_FLOW_VIDEO_ASPECT_RATIOS);

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const SHELL_META_RE = /[;&|`$<>\r\n\u0000-\u001F\u007F]/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const PAID_PROVIDER_TOKEN_RE =
  /(?:gemini[-_]?api|developer[-_]?api|paid[-_]?api|openai|sora|runway|kling|luma|pika|elevenlabs|vertex[-_]?ai|--api-key|dall[-_]?e|midjourney)/i;
const BATCH_RERUN_TOKEN_RE =
  /^(?:run|batch|cli_run|--batch|--resume-batch|--rerun|--rerun-all|--retry-batch)$/i;
const CAP_BYPASS_TOKEN_RE =
  /^(?:--no-max-credits|--ignore-credit-cap|--unlimited|--skip-credit-cap|--force-cap-override)$/i;

const FORBIDDEN_VIDEO_OVERRIDE_KEYS = new Set([
  "creditCapOverride",
  "credit_cap_override",
  "maxCreditsOverride",
  "max_credits_override",
  "noMaxCredits",
  "no_max_credits",
  "reuseImageQuote",
  "reuse_image_quote",
  "imageQuoteCredits",
  "image_quote_credits",
  "quoteFromImage",
  "quote_from_image",
  "batchRerun",
  "batch_rerun",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        const parsed = JSON.parse(trimmed.slice(first, last + 1));
        return isRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function asNonNegNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const num = Number(value.trim());
    return Number.isFinite(num) && num >= 0 ? num : null;
  }
  return null;
}

function normalizeRelativeDir(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || "AIHub/outputs";
}

function isTruthyFlag(value: string | undefined): boolean {
  if (!value) return false;
  const norm = value.trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes" || norm === "on";
}

function isFalsyFlag(value: string | undefined): boolean {
  if (!value) return false;
  const norm = value.trim().toLowerCase();
  return norm === "0" || norm === "false" || norm === "no" || norm === "off";
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number, min = 0): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function resolveSafeCliScriptPath(rawPath: string | undefined): string | null {
  if (!rawPath || !rawPath.trim()) {
    return null;
  }
  const trimmed = rawPath.trim();
  if (URL_SCHEME_RE.test(trimmed) || SHELL_META_RE.test(trimmed)) {
    return null;
  }
  if (trimmed.split(/[\\/]+/).includes("..")) {
    return null;
  }
  if (!/\.(?:mjs|js|cjs)$/i.test(trimmed)) {
    return null;
  }
  try {
    const resolved = path.resolve(trimmed);
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return null;
    }
    return fs.realpathSync(resolved);
  } catch {
    return null;
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function computeVideoQuoteSignature(params: {
  modelId: string;
  durationSeconds: number;
  resolution: string;
  aspectRatio: string;
  count: number;
  videoInputMode?: FlowVideoInputMode;
}): string {
  // V15 (#35): canonical specKey bound to (model, duration, resolution, aspectRatio, videoInputMode)
  if (params.videoInputMode) {
    return computeFlowVideoSpecKey({
      modelId: params.modelId,
      durationSeconds: params.durationSeconds,
      resolution: params.resolution,
      aspectRatio: params.aspectRatio,
      videoInputMode: params.videoInputMode,
    });
  }
  return `${params.modelId}|${params.durationSeconds}s|${params.resolution}|${params.aspectRatio}|x${params.count}`;
}

const FLOW_VIDEO_INPUT_MODE_SET = new Set<string>(FLOW_VIDEO_INPUT_MODES);
const FLOW_VIDEO_IMAGE_EXT_SET = new Set<string>(FLOW_VIDEO_SUPPORTED_IMAGE_EXTENSIONS);

/**
 * V15 (#35): Verify a local file is a real readable image (PNG / JPEG / WebP) by extension + magic bytes.
 */
export function verifyReadableVideoInputImage(realPath: string): { ok: true } | { ok: false; reason: string } {
  const ext = path.extname(realPath).toLowerCase();
  if (!FLOW_VIDEO_IMAGE_EXT_SET.has(ext)) {
    return {
      ok: false,
      reason: `文件扩展名「${ext || "无"}」不是支持的图片格式（仅支持 ${FLOW_VIDEO_SUPPORTED_IMAGE_EXTENSIONS.join(" / ")}）。`,
    };
  }
  try {
    const fd = fs.openSync(realPath, "r");
    try {
      const header = Buffer.alloc(12);
      const bytesRead = fs.readSync(fd, header, 0, 12, 0);
      if (bytesRead < 4) {
        return { ok: false, reason: "图片文件内容过短或为空，无法读取有效图像头。" };
      }
      const isPng =
        bytesRead >= 8 &&
        header[0] === 0x89 &&
        header[1] === 0x50 &&
        header[2] === 0x4e &&
        header[3] === 0x47;
      const isJpeg = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
      const isWebp =
        bytesRead >= 12 &&
        header.subarray(0, 4).toString("ascii") === "RIFF" &&
        header.subarray(8, 12).toString("ascii") === "WEBP";
      if (!isPng && !isJpeg && !isWebp) {
        return { ok: false, reason: "文件头不符合 PNG / JPEG / WebP 图片魔数，拒绝作为视频参考图使用。" };
      }
      return { ok: true };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { ok: false, reason: "图片文件不存在或不可读。" };
  }
}

export function resolveFlowVideoInputMode(step: PlanStepInput): FlowVideoInputMode {
  if (step.videoInputMode) {
    return step.videoInputMode;
  }
  if (step.startFramePath && step.endFramePath) {
    return "first_last_frame";
  }
  if (step.referenceAssetPaths && step.referenceAssetPaths.length > 0) {
    return "reference_assets";
  }
  if (step.startFramePath || (step.inputs && step.inputs.length > 0)) {
    return "image_to_video";
  }
  return DEFAULT_FLOW_VIDEO_INPUT_MODE;
}

/**
 * Strict Flow video CLI command allowlist & safety validator:
 * - Blocks shell metacharacters, arbitrary URLs, batch reruns, credit-cap bypasses, and non-Flow/paid providers.
 * - Requires `--provider flow` on ALL commands.
 * - Enforces `--count 1`, valid duration/resolution/aspect, and Hub-computed `--max-credits <N>` on video generation.
 */
export function assertFlowVideoCommandArgv(argv: readonly string[]): void {
  if (!Array.isArray(argv) || argv.length < 4) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "Flow 视频命令参数不完整，已拒绝执行。",
      retryable: false,
      possibleCharge: false,
      nextAction: "仅允许通过 Hub 白名单构造受控 Flow 视频命令。",
    });
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (SHELL_META_RE.test(token)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "Flow 视频命令包含非法控制字符或 Shell 元字符，已拒绝执行。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除特殊字符后重试。",
      });
    }
    if (URL_SCHEME_RE.test(token)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "Flow 视频命令拒绝接收任意 URL 参数。",
        retryable: false,
        possibleCharge: false,
        nextAction: "仅允许本地已授权参考图路径与白名单参数。",
      });
    }
    if (BATCH_RERUN_TOKEN_RE.test(token)) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `严禁使用整批重跑（${sanitizeDisplayText(
          token,
          48,
        )}）恢复 Flow 视频任务，防止重复扣费。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用 hub_control(action='reconcile') 核对原任务或 redownload_artifact 补下载。",
      });
    }
    if (CAP_BYPASS_TOKEN_RE.test(token)) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `严禁绕过 Hub 单次视频积分硬上限（检测到受禁参数 ${sanitizeDisplayText(token, 48)}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "单次积分硬上限必须由 Hub 计算并强制下发。",
      });
    }
    if (PAID_PROVIDER_TOKEN_RE.test(token)) {
      throw new HubError({
        code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        message: `检测到非 Flow 或付费 API 渠道参数（${sanitizeDisplayText(
          token,
          48,
        )}），已硬性拦截（付费 API 回退次数 = 0）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "仅允许锁定 --provider flow 渠道执行视频任务。",
      });
    }
  }

  const head = `${argv[0]} ${argv[1]}`;
  const isQuote = head === "video quote";
  const isGenerate = head === "video t2v" || head === "video i2v";
  const isStatus = head === "video status" || head === "media status";
  const isDownload = head === "media download";

  if (!isQuote && !isGenerate && !isStatus && !isDownload) {
    throw new HubError({
      code: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
      message: `Flow 视频白名单拒绝未知或受禁子命令「${sanitizeDisplayText(head, 48)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction:
        "仅放行 video quote / video t2v / video i2v / video status / media status / media download。",
    });
  }

  const providerIdx = argv.indexOf("--provider");
  if (providerIdx === -1 || argv[providerIdx + 1] !== "flow") {
    throw new HubError({
      code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      message: "Flow 视频命令缺少强制渠道锁「--provider flow」或指定了非 Flow 提供方，已硬性拒绝。",
      retryable: false,
      possibleCharge: false,
      nextAction: "仅允许走 Flow 会员渠道，严禁切换至开发者付费 API 或第三方视频平台。",
    });
  }

  if (isQuote || isGenerate) {
    const durIdx = argv.indexOf("--duration");
    const durVal = durIdx >= 0 ? argv[durIdx + 1] : undefined;
    if (!durVal || !/^(?:4|5|8)s$/.test(durVal)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "Flow 视频命令缺少允许白名单时长参数（--duration 4s|5s|8s）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请指定允许的视频时长（4s、5s 或 8s）。",
      });
    }

    const resIdx = argv.indexOf("--resolution");
    const resVal = resIdx >= 0 ? argv[resIdx + 1] : undefined;
    if (!resVal || !ALLOWED_VIDEO_RESOLUTION_SET.has(resVal)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "Flow 视频命令缺少允许白名单分辨率参数（--resolution 720p|1080p）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请指定允许的视频分辨率（720p 或 1080p）。",
      });
    }
  }

  if (isGenerate) {
    const countIdx = argv.indexOf("--count");
    if (countIdx === -1 || argv[countIdx + 1] !== "1") {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "Flow 视频生成必须按单条（--count 1）逐条核价、跟踪与归档，严禁单次整批生成。",
        retryable: false,
        possibleCharge: false,
        nextAction: "多条视频请求必须拆分为逐条独立步骤与独立核价预留。",
      });
    }

    const capIdx = argv.indexOf("--max-credits");
    const capVal = capIdx >= 0 ? argv[capIdx + 1] : undefined;
    if (!capVal || !/^\d+$/.test(capVal)) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "Flow 视频生成命令缺少由 Hub 计算的非负整数单次积分硬上限（--max-credits）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "单次积分上限必须由 Hub 计算后强制下发。",
      });
    }
  }
}

export interface ValidatedFlowVideoParams {
  modelId: string;
  durationSeconds: number;
  resolution: string;
  aspectRatio: string;
  count: number;
  prompt: string | null;
  quoteSignature: string;
  // V15 (#35)
  videoInputMode: FlowVideoInputMode;
  specKey: string;
  startFramePath?: string;
  endFramePath?: string;
  referenceAssetPaths: string[];
}

export function validateFlowVideoStepParams(
  step: PlanStepInput,
  nowDate?: Date,
):
  | { ok: true; params: ValidatedFlowVideoParams }
  | { ok: false; code: HubErrorCode; reason: string; nextAction: string } {
  const rawRecord = step as unknown as Record<string, unknown>;
  for (const forbiddenKey of FORBIDDEN_VIDEO_OVERRIDE_KEYS) {
    if (rawRecord[forbiddenKey] !== undefined) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        reason: `拒绝非法的视频覆盖或复用图片报价参数（${forbiddenKey}）：视频必须按模型/时长/分辨率/数量独立核价并由 Hub 强制传入单次积分硬上限。`,
        nextAction: "请移除非法覆盖或图片报价复用字段，按 Hub 策略独立核价。",
      };
    }
  }

  if (step.provider !== undefined && step.provider.trim().toLowerCase() !== "flow") {
    return {
      ok: false,
      code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      reason: `步骤「${step.title}」要求切换至非 Flow 渠道（${sanitizeDisplayText(
        step.provider,
        48,
      )}），已硬性拦截（仅走 Flow 渠道，付费 API 回退 = 0）。`,
      nextAction: "仅允许使用 Google Flow 会员渠道，严禁切换至付费 API。",
    };
  }

  const modelId = (step.modelId ?? DEFAULT_FLOW_VIDEO_MODEL).trim().toLowerCase();
  if (IMAGE_ONLY_MODEL_SET.has(modelId)) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      reason: `步骤「${step.title}」指定了图片模型「${sanitizeDisplayText(
        modelId,
        64,
      )}」用于视频生成：严禁复用图片模型或图片报价来执行 Flow 视频任务！`,
      nextAction: `请选用允许的 Flow 视频模型（${ALLOWED_FLOW_VIDEO_MODELS.join(" / ")}）并针对视频参数重新核价。`,
    };
  }
  if (!ALLOWED_VIDEO_MODEL_SET.has(modelId)) {
    const isPaid = PAID_PROVIDER_TOKEN_RE.test(modelId) || /gemini/i.test(modelId);
    return {
      ok: false,
      code: isPaid ? HUB_ERROR_CODES.BILLING_RISK_BLOCKED : HUB_ERROR_CODES.INVALID_INPUT,
      reason: isPaid
        ? `步骤「${step.title}」指定了非 Flow / 疑似付费 API 视频模型（${sanitizeDisplayText(
            modelId,
            64,
          )}），已硬性拦截（付费 API 回退 = 0）。`
        : `步骤「${step.title}」指定的视频模型「${sanitizeDisplayText(
            modelId,
            64,
          )}」不在允许的 Flow 视频白名单内（允许：${ALLOWED_FLOW_VIDEO_MODELS.join("、")}）。`,
      nextAction: `请选用允许的 Flow 视频模型（如 ${ALLOWED_FLOW_VIDEO_MODELS.slice(0, 4).join(" / ")}）。`,
    };
  }

  const durationSeconds = step.durationSeconds ?? DEFAULT_FLOW_VIDEO_DURATION_SECONDS;
  if (!Number.isInteger(durationSeconds) || !ALLOWED_VIDEO_DURATION_SET.has(durationSeconds)) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.INVALID_INPUT,
      reason: `步骤「${step.title}」指定的视频时长（${String(
        durationSeconds,
      )}s）不在 Flow 视频白名单内（允许：${ALLOWED_FLOW_VIDEO_DURATIONS_SECONDS.map(
        (d) => `${d}s`,
      ).join("、")}）。`,
      nextAction: "请选择允许的视频时长（4s、5s 或 8s）并重新核价。",
    };
  }

  const resolution = (step.resolution ?? DEFAULT_FLOW_VIDEO_RESOLUTION).trim().toLowerCase();
  if (!ALLOWED_VIDEO_RESOLUTION_SET.has(resolution)) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.INVALID_INPUT,
      reason: `步骤「${step.title}」指定的视频分辨率「${sanitizeDisplayText(
        resolution,
        24,
      )}」不在允许的 Flow 白名单内（允许：${ALLOWED_FLOW_VIDEO_RESOLUTIONS.join("、")}）。`,
      nextAction: "请选择允许的视频分辨率（720p 或 1080p）并重新核价。",
    };
  }

  const aspectRatio = (step.aspectRatio ?? DEFAULT_FLOW_VIDEO_ASPECT_RATIO).trim();
  if (!ALLOWED_VIDEO_ASPECT_SET.has(aspectRatio)) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.INVALID_INPUT,
      reason: `步骤「${step.title}」指定的视频宽高比「${sanitizeDisplayText(
        aspectRatio,
        24,
      )}」不在允许的 Flow 视频白名单内（允许：${ALLOWED_FLOW_VIDEO_ASPECT_RATIOS.join("、")}）。`,
      nextAction: "请选择支持的 Flow 视频宽高比（16:9、9:16 或 1:1）。",
    };
  }

  // V15 (#35): Validate videoInputMode, compatibility matrix, required inputs, spec fingerprint & quote expiry
  const videoInputMode = resolveFlowVideoInputMode(step);
  if (!FLOW_VIDEO_INPUT_MODE_SET.has(videoInputMode)) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.INVALID_INPUT,
      reason: `步骤「${step.title}」指定的视频输入模式「${sanitizeDisplayText(
        String(videoInputMode),
        32,
      )}」不受支持（允许：${FLOW_VIDEO_INPUT_MODES.join(" / ")}）。`,
      nextAction: "请选择支持的视频输入模式并重新核价。",
    };
  }

  const compat = checkFlowVideoSpecCompatibility({
    modelId,
    durationSeconds,
    resolution,
    aspectRatio,
    videoInputMode,
  });
  if (!compat.ok) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.INVALID_INPUT,
      reason: `步骤「${step.title}」规格不兼容：${compat.reason}`,
      nextAction: compat.nextAction,
    };
  }

  const legacyInputs = step.inputs ?? [];
  let startFramePath: string | undefined;
  let endFramePath: string | undefined;
  let referenceAssetPaths: string[] = [];

  if (videoInputMode === "text_to_video") {
    if (
      step.startFramePath?.trim() ||
      step.endFramePath?.trim() ||
      (step.referenceAssetPaths && step.referenceAssetPaths.length > 0)
    ) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        reason: `步骤「${step.title}」选择「文字生成」模式，但同时传入了首帧、尾帧或参考图附件，输入与模式不兼容。`,
        nextAction: "请移除图片附件，或切换为图片生视频 / 首尾帧过渡 / 角色参考模式。",
      };
    }
  } else if (videoInputMode === "image_to_video") {
    startFramePath = step.startFramePath?.trim() || legacyInputs[0]?.trim();
    if (!startFramePath) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        reason: `步骤「${step.title}」选择「图片生视频」模式，但缺少 1 张已授权的首帧/源图片。`,
        nextAction: "请提供 1 张已授权且可读的 PNG / JPEG / WebP 图片后重新核价。",
      };
    }
    if (step.endFramePath?.trim()) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        reason: `步骤「${step.title}」选择「图片生视频」模式，但传入了尾帧文件；如需首尾帧过渡请切换为 first_last_frame。`,
        nextAction: "请移除 endFramePath 或切换至「首尾帧过渡」模式。",
      };
    }
  } else if (videoInputMode === "first_last_frame") {
    startFramePath = step.startFramePath?.trim() || legacyInputs[0]?.trim();
    endFramePath = step.endFramePath?.trim() || legacyInputs[1]?.trim();
    if (!startFramePath || !endFramePath) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        reason: `步骤「${step.title}」选择「首尾帧过渡」模式，必须同时提供首帧与尾帧两张已授权图片（当前${
          !startFramePath ? "缺少首帧" : "缺少尾帧"
        }）。`,
        nextAction: "请同时补齐首帧（startFramePath）与尾帧（endFramePath）后重新核价。",
      };
    }
  } else if (videoInputMode === "reference_assets") {
    referenceAssetPaths = (
      step.referenceAssetPaths && step.referenceAssetPaths.length > 0
        ? step.referenceAssetPaths
        : legacyInputs
    )
      .map((p) => p.trim())
      .filter(Boolean);
    if (referenceAssetPaths.length === 0) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        reason: `步骤「${step.title}」选择「角色/素材参考」模式，但未提供参考图片（需 1–${FLOW_VIDEO_MAX_REFERENCE_ASSETS} 张）。`,
        nextAction: `请添加 1–${FLOW_VIDEO_MAX_REFERENCE_ASSETS} 张已授权的 PNG / JPEG / WebP 参考图。`,
      };
    }
    if (referenceAssetPaths.length > FLOW_VIDEO_MAX_REFERENCE_ASSETS) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        reason: `步骤「${step.title}」提供了 ${referenceAssetPaths.length} 张参考图，超过 Flow 角色/素材参考上限（最多 ${FLOW_VIDEO_MAX_REFERENCE_ASSETS} 张）。`,
        nextAction: `请精简至 1–${FLOW_VIDEO_MAX_REFERENCE_ASSETS} 张参考图后重新核价。`,
      };
    }
  }

  const count = step.count ?? 1;
  if (!Number.isInteger(count) || count < 1) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.INVALID_INPUT,
      reason: `步骤「${step.title}」的视频生成条数必须为正整数。`,
      nextAction: "请指定不少于 1 的整数条数。",
    };
  }

  const specKey = computeFlowVideoSpecKey({
    modelId,
    durationSeconds,
    resolution,
    aspectRatio,
    videoInputMode,
  });

  if (step.quoteSpecFingerprint !== undefined && step.quoteSpecFingerprint.trim() !== "") {
    if (step.quoteSpecFingerprint.trim() !== specKey) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.COST_UNKNOWN,
        reason: `报价规格指纹不匹配（报价指纹：${sanitizeDisplayText(
          step.quoteSpecFingerprint.trim(),
          96,
        )}，当前请求：${specKey}），严禁复用图片或其他视频规格的报价！`,
        nextAction: "请针对当前确切的模型、时长、分辨率、画幅与输入模式重新按规格核价。",
      };
    }
  }

  if (step.quoteExpiresAt !== undefined && step.quoteExpiresAt.trim() !== "") {
    const expMs = Date.parse(step.quoteExpiresAt.trim());
    const nowMs = (nowDate ?? new Date()).getTime();
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.COST_UNKNOWN,
        reason: `步骤「${step.title}」的视频报价已过期失效（${sanitizeDisplayText(
          step.quoteExpiresAt.trim(),
          40,
        )}），已阻止提交！`,
        nextAction: "请重新点击「按规格核价」（hub_plan）获取最新有效报价后再生成。",
      };
    }
  }

  const prompt = step.prompt
    ? sanitizeDisplayText(step.prompt, 400).replace(SHELL_META_RE, " ").trim()
    : null;

  return {
    ok: true,
    params: {
      modelId,
      durationSeconds,
      resolution,
      aspectRatio,
      count,
      prompt: prompt || null,
      quoteSignature: specKey,
      videoInputMode,
      specKey,
      startFramePath,
      endFramePath,
      referenceAssetPaths,
    },
  };
}

export function buildFlowVideoQuoteArgv(params: {
  modelId: string;
  durationSeconds: number;
  resolution: string;
  aspectRatio: string;
  count: number;
  creditPool?: FlowCreditPool;
  referencePaths?: readonly string[];
  videoInputMode?: FlowVideoInputMode;
  startFramePath?: string;
  endFramePath?: string;
}): string[] {
  const argv = [
    "video",
    "quote",
    "--provider",
    "flow",
    "--model",
    params.modelId,
    "--duration",
    `${params.durationSeconds}s`,
    "--resolution",
    params.resolution,
    "--aspect",
    params.aspectRatio,
    "--count",
    String(Math.max(1, Math.floor(params.count))),
  ];
  if (params.videoInputMode) {
    argv.push("--input-mode", params.videoInputMode);
  }
  if (params.creditPool) {
    argv.push("--pool", params.creditPool);
  }
  if (params.startFramePath) {
    argv.push("--start-frame", params.startFramePath);
  }
  if (params.endFramePath) {
    argv.push("--end-frame", params.endFramePath);
  }
  for (const refPath of params.referencePaths ?? []) {
    argv.push("--ref", refPath);
  }
  argv.push("--json");
  assertFlowVideoCommandArgv(argv);
  return argv;
}

export function buildFlowVideoGenerateArgv(params: {
  modelId: string;
  durationSeconds: number;
  resolution: string;
  aspectRatio: string;
  creditCap: number;
  creditPool?: FlowCreditPool;
  idempotencyToken: string;
  outputPath: string;
  referencePaths?: readonly string[];
  prompt?: string | null;
  itemIndex?: number;
  videoInputMode?: FlowVideoInputMode;
  startFramePath?: string;
  endFramePath?: string;
}): string[] {
  const refs = params.referencePaths ?? [];
  const hasVisualInput =
    refs.length > 0 ||
    Boolean(params.startFramePath) ||
    Boolean(params.endFramePath) ||
    (params.videoInputMode !== undefined && params.videoInputMode !== "text_to_video");
  const subcommand = hasVisualInput ? "i2v" : "t2v";
  const safeCap = Math.max(0, Math.floor(params.creditCap));

  const argv = [
    "video",
    subcommand,
    "--provider",
    "flow",
    "--model",
    params.modelId,
    "--duration",
    `${params.durationSeconds}s`,
    "--resolution",
    params.resolution,
    "--aspect",
    params.aspectRatio,
    "--count",
    "1",
    "--max-credits",
    String(safeCap),
    "--idempotency-key",
    params.idempotencyToken,
    "--output",
    params.outputPath,
  ];
  if (params.videoInputMode) {
    argv.push("--input-mode", params.videoInputMode);
  }
  if (params.creditPool) {
    argv.push("--pool", params.creditPool);
  }
  if (params.itemIndex !== undefined) {
    argv.push("--item-index", String(Math.max(1, Math.floor(params.itemIndex))));
  }
  if (params.startFramePath) {
    argv.push("--start-frame", params.startFramePath);
  }
  if (params.endFramePath) {
    argv.push("--end-frame", params.endFramePath);
  }
  for (const refPath of refs) {
    argv.push("--ref", refPath);
  }
  if (params.prompt) {
    argv.push("--prompt", params.prompt);
  }
  argv.push("--json");
  assertFlowVideoCommandArgv(argv);
  return argv;
}

export function buildFlowVideoStatusArgv(params: {
  remoteId: string;
  idempotencyToken: string;
}): string[] {
  const argv = [
    "video",
    "status",
    "--provider",
    "flow",
    "--id",
    params.remoteId,
    "--idempotency-key",
    params.idempotencyToken,
    "--json",
  ];
  assertFlowVideoCommandArgv(argv);
  return argv;
}

export function buildFlowVideoDownloadArgv(params: {
  remoteArtifactRef: string;
  outputPath: string;
}): string[] {
  const argv = [
    "media",
    "download",
    "--provider",
    "flow",
    "--id",
    params.remoteArtifactRef,
    "--output",
    params.outputPath,
    "--json",
  ];
  assertFlowVideoCommandArgv(argv);
  return argv;
}

/**
 * Controlled Flow video CLI subprocess executor:
 * - Always re-validates `assertFlowVideoCommandArgv` before spawning.
 * - Strictly enforces `shell: false`, `windowsHide: true`, timeout, and output bounds.
 */
export class NodeFlowVideoCommandExecutor implements FlowVideoCommandExecutor {
  private readonly managedRootDir?: string;
  private readonly sourceEnv?: NodeJS.ProcessEnv;

  constructor(options?: { managedRootDir?: string; sourceEnv?: NodeJS.ProcessEnv }) {
    this.managedRootDir = options?.managedRootDir;
    this.sourceEnv = options?.sourceEnv;
  }

  async run(request: FlowVideoCommandRequest): Promise<FlowCommandResult> {
    assertFlowVideoCommandArgv(request.argv);

    const isNodeScriptPath =
      Boolean(request.nodeScriptPath) || /\.(?:mjs|js|cjs)$/i.test(request.executablePath);
    const execBinary = isNodeScriptPath ? process.execPath : request.executablePath;
    const execArgs = request.nodeScriptPath
      ? [request.nodeScriptPath, ...request.argv]
      : isNodeScriptPath
        ? [request.executablePath, ...request.argv]
        : [...request.argv];
    const execEnv = buildFlowSubprocessEnv({
      managedRootDir: this.managedRootDir,
      sourceEnv: this.sourceEnv,
      overrides: request.envOverrides,
    });

    return new Promise<FlowCommandResult>((resolve) => {
      execFile(
        execBinary,
        execArgs,
        {
          shell: false,
          windowsHide: true,
          ...(execEnv.cwd ? { cwd: execEnv.cwd } : {}),
          timeout: request.timeoutMs,
          maxBuffer: MAX_OUTPUT_BYTES,
          encoding: "utf-8",
          signal: request.signal,
          env: execEnv.env,
        },
        (error, stdout, stderr) => {
          const outText = typeof stdout === "string" ? stdout : "";
          const errText = typeof stderr === "string" ? stderr : "";

          if (!error) {
            resolve({
              exitCode: 0,
              stdout: outText,
              stderr: errText,
              timedOut: false,
            });
            return;
          }

          const errObj = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: NodeJS.Signals | null;
            code?: number | string;
          };
          const timedOut = Boolean(errObj.killed && errObj.signal === "SIGTERM");
          const exitCode = typeof errObj.code === "number" ? errObj.code : 1;

          resolve({
            exitCode,
            stdout: outText,
            stderr: errText,
            timedOut,
            errorMessage: errObj.message,
          });
        },
      );
    });
  }
}

function normalizePoolFromCli(raw: unknown): FlowCreditPool | "unknown" | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  const lower = raw.trim().toLowerCase();
  if (lower === "daily_flow_credits" || lower === "daily" || lower === "daily_flow") {
    return "daily_flow_credits";
  }
  if (lower === "monthly_flow_credits" || lower === "monthly" || lower === "monthly_flow") {
    return "monthly_flow_credits";
  }
  if (
    lower === "ai_credits" ||
    lower === "other_ai_credits" ||
    lower === "google_one_ai_credits" ||
    lower === "google_one"
  ) {
    return "ai_credits";
  }
  return "unknown";
}

function detectPaidOrNonFlowResponse(
  json: Record<string, unknown> | null,
  rawText: string,
): string | null {
  if (json) {
    const provider =
      typeof json.provider === "string"
        ? json.provider
        : typeof json.channel === "string"
          ? json.channel
          : typeof json.fallback_provider === "string"
            ? json.fallback_provider
            : "";
    if (provider && !/^(?:flow|google[_-]?flow)$/i.test(provider.trim())) {
      return `上游响应要求改走非 Flow 视频渠道（${sanitizeDisplayText(
        provider,
        48,
      )}），已硬性拦截（付费 API 回退 = 0）。`;
    }
    if (json.requires_paid_api === true || json.paid_api_fallback === true) {
      return "上游响应提示切换至开发者付费 API，已按安全红线硬性拦截（付费 API 回退 = 0）。";
    }
  }
  if (PAID_PROVIDER_TOKEN_RE.test(rawText)) {
    return "检测到上游返回疑似付费 API / 非 Flow 视频渠道指引，已硬性拦截（付费 API 回退 = 0）。";
  }
  return null;
}

function detectDisconnectOutput(
  result: FlowCommandResult,
  json: Record<string, unknown> | null,
): boolean {
  if (result.timedOut) {
    return true;
  }
  if (json) {
    const status = String(json.status ?? json.state ?? "").toLowerCase();
    if (
      status === "disconnected" ||
      status === "unknown_submission" ||
      status === "receipt_lost" ||
      status === "timeout" ||
      json.receipt_lost === true ||
      json.disconnected === true
    ) {
      return true;
    }
  }
  const combined = `${result.stdout}\n${result.stderr}\n${result.errorMessage ?? ""}`;
  return /(?:econnreset|etimedout|socket\s+hang\s+up|connection\s+(?:lost|reset|closed)|receipt\s+lost|提交后失联|断线)/i.test(
    combined,
  );
}

function parseRemoteStage(rawState: unknown): FlowVideoRemoteStage {
  const norm = String(rawState ?? "unknown").trim().toLowerCase();
  if (norm === "queued" || norm === "pending" || norm === "accepted" || norm === "waiting") {
    return "queued";
  }
  if (norm === "generating" || norm === "processing" || norm === "running" || norm === "in_progress") {
    return "generating";
  }
  if (norm === "rendering" || norm === "encoding" || norm === "finalizing") {
    return "rendering";
  }
  if (norm === "ready" || norm === "succeeded" || norm === "completed" || norm === "done" || norm === "found_succeeded") {
    return "ready";
  }
  if (norm === "failed" || norm === "render_failed" || norm === "error") {
    return "failed";
  }
  if (norm === "not_submitted" || norm === "not_found_unsubmitted" || norm === "cancelled_not_charged") {
    return "cancelled_not_charged";
  }
  return "unknown";
}

function isRemoteConfirmedNotCharged(json: Record<string, unknown>): boolean {
  const state = String(json.state ?? json.status ?? "").trim().toLowerCase();
  if (state === "not_submitted" || state === "not_found_unsubmitted" || state === "cancelled_not_charged") {
    return true;
  }
  const chargeStatus = String(json.charge_status ?? json.refund_status ?? "").trim().toLowerCase();
  if (
    chargeStatus === "not_charged" ||
    chargeStatus === "not_submitted" ||
    chargeStatus === "refunded_confirmed" ||
    chargeStatus === "full_refund_confirmed"
  ) {
    return true;
  }
  if (json.charged === false || json.refund_confirmed === true) {
    return true;
  }
  return false;
}

function buildVideoChargeEvidence(params: {
  actualCredits: number | null;
  reservedCredits: number;
  creditCap: number;
  creditPool: string | null;
  settlementSource: "platform_verified" | "estimated";
}): {
  chargeBasis: FlowVideoChargeBasis;
  chargeEvidence: string;
  actualCosts: StepActualCostItem[];
} {
  const poolLabel =
    params.creditPool === "daily_flow_credits" || params.creditPool === "monthly_flow_credits"
      ? FLOW_CREDIT_POOL_LABELS[params.creditPool]
      : "已核实 Flow 积分池";

  if (params.settlementSource === "estimated" || params.actualCredits === null) {
    return {
      chargeBasis: "estimated_conservative",
      chargeEvidence: `无精确账单，按单次视频限额上界保守估计 ${params.reservedCredits} 积分 + 视频条数 1 条（池：${poolLabel}，Hub 限额 ${params.creditCap}）`,
      actualCosts: [
        {
          platform: "flow",
          unitKey: "flow_credits",
          actualMinor: params.reservedCredits,
          basis: "estimated_conservative_settle",
        },
        {
          platform: "flow",
          unitKey: "video_count",
          actualMinor: 1,
          basis: "actual_verified",
        },
      ],
    };
  }

  return {
    chargeBasis: "actual_verified",
    chargeEvidence: `平台实测扣用 ${params.actualCredits} 积分 + 视频条数 1 条（池：${poolLabel}，Hub 单次限额 ${params.creditCap}）`,
    actualCosts: [
      {
        platform: "flow",
        unitKey: "flow_credits",
        actualMinor: params.actualCredits,
        basis: "actual_verified",
      },
      {
        platform: "flow",
        unitKey: "video_count",
        actualMinor: 1,
        basis: "actual_verified",
      },
    ],
  };
}

export class FlowVideoStepDriver implements StepExecutionDriver {
  readonly mode: "simulated" | "real";
  readonly ledger: FlowVideoLedger;
  readonly stats: FlowVideoDriverStats = {
    quoteCalls: 0,
    generateCalls: 0,
    statusCalls: 0,
    lookupCalls: 0,
    downloadCalls: 0,
    cancelLookupCalls: 0,
    creditCapsPassed: [],
    executedCommands: [],
    paidApiFallbacks: 0,
    unauthorizedPoolCharges: 0,
    autoTopups: 0,
  };

  private readonly db: HubDatabase;
  private readonly policyEngine: PolicyEngine;
  private readonly locator: FlowExecutableLocator;
  private readonly executor: FlowVideoCommandExecutor;
  private readonly hasInjectedExecutor: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly contractMode: FlowContractMode;
  private readonly explicitDisabled?: boolean;
  private readonly explicitCliScriptPath?: string;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxPolls: number;
  private readonly now: () => Date;
  private runtimeVideoDisabled = false;
  private runtimeVideoDisabledReason: string | null = null;
  private challengeLockoutReason: string | null = null;

  constructor(options: FlowVideoStepDriverOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine;
    this.ledger = options.ledger ?? new FlowVideoLedger(options.db);
    this.env = options.env ?? process.env;
    this.contractMode = resolveFlowContractMode(this.env, options.contractMode);
    this.explicitDisabled = options.disabled;
    if (options.disabledReason) {
      this.runtimeVideoDisabledReason = options.disabledReason;
    }
    this.explicitCliScriptPath = options.cliScriptPath;
    this.locator =
      options.locator ??
      new DefaultFlowExecutableLocator({
        env: this.env,
        platform: options.platform,
        disabled: isTruthyFlag(this.env[FLOW_ENV_KEYS.DISABLED]) || isFalsyFlag(this.env[FLOW_ENV_KEYS.ENABLED]),
      });
    this.hasInjectedExecutor = Boolean(
      options.executor && !(options.executor instanceof NodeFlowVideoCommandExecutor),
    );
    this.executor =
      options.executor ??
      new NodeFlowVideoCommandExecutor({
        managedRootDir: options.managedRootDir,
        sourceEnv: this.env,
      });
    this.timeoutMs = options.timeoutMs ?? GFLOW_DEFAULT_TIMEOUT_MS;
    this.pollIntervalMs =
      options.pollIntervalMs ??
      parsePositiveIntEnv(
        this.env[FLOW_ENV_KEYS.VIDEO_POLL_INTERVAL_MS],
        DEFAULT_FLOW_VIDEO_POLL_INTERVAL_MS,
        0,
      );
    this.maxPolls =
      options.maxPolls ??
      parsePositiveIntEnv(
        this.env[FLOW_ENV_KEYS.VIDEO_MAX_POLLS],
        DEFAULT_FLOW_VIDEO_MAX_POLLS,
        0,
      );
    this.now = options.now ?? (() => new Date());
    this.mode =
      options.mode ??
      (this.hasInjectedExecutor || this.resolveCliScript() !== null ? "simulated" : "real");
  }

  private resolveCliScript(): string | null {
    return (
      resolveSafeCliScriptPath(
        this.explicitCliScriptPath ?? this.env[FLOW_ENV_KEYS.VIDEO_CLI_SCRIPT],
      ) ?? resolveSafeCliScriptPath(this.env[FLOW_CLI_SCRIPT_ENV_KEY])
    );
  }

  /**
   * Independent Flow video disable switch:
   * - Can be disabled alone via `AI_HUB_FLOW_VIDEO_DISABLED=true`, `AI_HUB_FLOW_VIDEO_ENABLED=false`,
   *   constructor `disabled: true`, or runtime video-only degradation (`setVideoDisabled(true, reason)`),
   *   WITHOUT disabling or affecting Flow image generation (T11) or Flow read-only queries (T03)!
   */
  isDisabled(): boolean {
    if (this.runtimeVideoDisabled) return true;
    if (this.explicitDisabled === true) return true;
    if (this.explicitDisabled === false) return false;
    if (isTruthyFlag(this.env[FLOW_ENV_KEYS.DISABLED])) return true;
    if (isFalsyFlag(this.env[FLOW_ENV_KEYS.ENABLED])) return true;
    if (isTruthyFlag(this.env[FLOW_ENV_KEYS.VIDEO_DISABLED])) return true;
    if (isFalsyFlag(this.env[FLOW_ENV_KEYS.VIDEO_ENABLED])) return true;
    return false;
  }

  getDisabledReason(): string | null {
    if (!this.isDisabled()) return null;
    if (this.runtimeVideoDisabledReason) {
      return this.runtimeVideoDisabledReason;
    }
    if (isTruthyFlag(this.env[FLOW_ENV_KEYS.DISABLED]) || isFalsyFlag(this.env[FLOW_ENV_KEYS.ENABLED])) {
      return "Flow 接入已被全局禁用（AI_HUB_FLOW_DISABLED=true）。";
    }
    return "Flow 视频生成功能已被单独关闭或降级（AI_HUB_FLOW_VIDEO_DISABLED=true）；Flow 只读查询与按张图片生成（T11）不受影响，仍可正常工作。";
  }

  setVideoDisabled(disabled: boolean, reason?: string): void {
    this.runtimeVideoDisabled = disabled;
    this.runtimeVideoDisabledReason = disabled
      ? (reason ?? "Flow 视频生成功能已单独降级停用；Flow 按张生图与只读查询不受影响。")
      : null;
  }

  isConfigured(): boolean {
    if (this.isDisabled()) {
      return false;
    }
    if (this.hasInjectedExecutor) {
      return true;
    }
    if (this.resolveCliScript() !== null) {
      return true;
    }
    return this.locator.locate().found;
  }

  isChallengeLocked(): boolean {
    return this.challengeLockoutReason !== null;
  }

  clearChallengeLockout(): void {
    this.challengeLockoutReason = null;
  }

  supportsPerVideoExpansionForStep(step: PlanStepInput): boolean {
    return (
      step.platform === "flow" &&
      step.action === "flow:generate_video" &&
      (step.count ?? 1) > 1 &&
      this.isConfigured()
    );
  }

  private resolveExecutionTarget():
    | { ok: true; executablePath: string; nodeScriptPath?: string }
    | { ok: false; code: HubErrorCode; reason: string; nextAction: string } {
    if (this.isDisabled()) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason:
          this.getDisabledReason() ??
          "Flow 视频生成功能已被单独停用，已拦截视频任务（Flow 按张生图与只读查询不受影响）。",
        nextAction: `您仍可正常使用 Flow 按张图片生成与只读查询，或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）手动生成视频。`,
      };
    }

    const scriptPath = this.resolveCliScript();
    if (scriptPath) {
      return {
        ok: true,
        executablePath: process.execPath,
        nodeScriptPath: scriptPath,
      };
    }

    if (this.hasInjectedExecutor) {
      return {
        ok: true,
        executablePath: "gflow-video-injected-executor",
      };
    }

    const probe = this.locator.locate();
    if (!probe.found || !probe.executablePath) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: "未检测到隔离版 gflow-cli（目标 v0.124.0），无法执行 Flow 视频生成。",
        nextAction: `请在隔离环境中安装固定版本 gflow-cli==0.124.0，或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）手动操作。`,
      };
    }

    if (/\.(?:mjs|js|cjs)$/i.test(probe.executablePath)) {
      return {
        ok: true,
        executablePath: process.execPath,
        nodeScriptPath: probe.executablePath,
      };
    }

    return {
      ok: true,
      executablePath: probe.executablePath,
    };
  }

  private resolveItemSequenceMeta(
    jobId: string,
    step: PlanStepInput,
  ): { itemIndex: number; totalItems: number } {
    if (step.flowVideoIndex !== undefined && step.flowVideoTotal !== undefined) {
      return {
        itemIndex: step.flowVideoIndex,
        totalItems: step.flowVideoTotal,
      };
    }
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT step_id FROM job_steps
         WHERE job_id = ? AND platform = 'flow' AND action = 'flow:generate_video'
         ORDER BY step_order ASC`,
      )
      .all(jobId) as Array<{ step_id: string }>;
    const idx = rows.findIndex((r) => r.step_id === step.stepId);
    return {
      itemIndex: idx >= 0 ? idx + 1 : 1,
      totalItems: Math.max(1, rows.length),
    };
  }

  private resolveAuthorizedReferencePaths(
    projectId: string,
    inputs: readonly string[] | undefined,
  ):
    | { ok: true; realPaths: string[]; labels: string[] }
    | { ok: false; code: HubErrorCode; reason: string } {
    if (!inputs || inputs.length === 0) {
      return { ok: true, realPaths: [], labels: [] };
    }
    const policy = this.policyEngine.getStoredPolicyState(projectId, this.now());
    const realPaths: string[] = [];
    const labels: string[] = [];

    for (const rawPath of inputs) {
      const check = resolveAndValidateAttachmentFile(rawPath, policy.allowedInputDirs);
      if (!check.allowed) {
        return {
          ok: false,
          code: HUB_ERROR_CODES.PATH_FORBIDDEN,
          reason: `视频参考图「${check.label}」未通过项目授权目录真实路径（realpath）校验：${check.reason}`,
        };
      }
      const realPath = fs.realpathSync(rawPath.trim());
      const imgCheck = verifyReadableVideoInputImage(realPath);
      if (!imgCheck.ok) {
        return {
          ok: false,
          code: HUB_ERROR_CODES.INVALID_INPUT,
          reason: `视频输入文件「${check.label}」无效：${imgCheck.reason}`,
        };
      }
      realPaths.push(realPath);
      labels.push(check.label);
    }
    return { ok: true, realPaths, labels };
  }

  private resolveVideoModeInputs(
    projectId: string,
    validated: ValidatedFlowVideoParams,
    legacyInputs: readonly string[] | undefined,
  ):
    | {
        ok: true;
        startFrameRealPath?: string;
        endFrameRealPath?: string;
        referenceRealPaths: string[];
        labels: string[];
      }
    | { ok: false; code: HubErrorCode; reason: string } {
    if (validated.videoInputMode === "image_to_video") {
      const res = this.resolveAuthorizedReferencePaths(
        projectId,
        validated.startFramePath ? [validated.startFramePath] : legacyInputs,
      );
      if (!res.ok) return res;
      return {
        ok: true,
        startFrameRealPath: res.realPaths[0],
        referenceRealPaths: res.realPaths,
        labels: res.labels,
      };
    }
    if (validated.videoInputMode === "first_last_frame") {
      const startRes = this.resolveAuthorizedReferencePaths(
        projectId,
        validated.startFramePath ? [validated.startFramePath] : [],
      );
      if (!startRes.ok) return startRes;
      const endRes = this.resolveAuthorizedReferencePaths(
        projectId,
        validated.endFramePath ? [validated.endFramePath] : [],
      );
      if (!endRes.ok) return endRes;
      return {
        ok: true,
        startFrameRealPath: startRes.realPaths[0],
        endFrameRealPath: endRes.realPaths[0],
        referenceRealPaths: [...startRes.realPaths, ...endRes.realPaths],
        labels: [...startRes.labels, ...endRes.labels],
      };
    }
    if (validated.videoInputMode === "reference_assets") {
      const res = this.resolveAuthorizedReferencePaths(projectId, validated.referenceAssetPaths);
      if (!res.ok) return res;
      return {
        ok: true,
        referenceRealPaths: res.realPaths,
        labels: res.labels,
      };
    }
    // text_to_video (if legacy inputs exist unexpectedly, validate them cleanly)
    const res = this.resolveAuthorizedReferencePaths(projectId, legacyInputs);
    if (!res.ok) return res;
    return {
      ok: true,
      referenceRealPaths: res.realPaths,
      labels: res.labels,
    };
  }

  private async runFlowVideoCli(params: {
    action: FlowVideoCliAction;
    stepId: string;
    argv: string[];
    creditCap: number | null;
    signal?: AbortSignal;
  }): Promise<FlowCommandResult> {
    assertFlowVideoCommandArgv(params.argv);
    const target = this.resolveExecutionTarget();
    if (!target.ok) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: target.reason,
        timedOut: false,
        errorMessage: target.reason,
      };
    }

    const envOverrides =
      params.creditCap !== null
        ? { GFLOW_CLI_MAX_CREDITS: String(Math.max(0, Math.floor(params.creditCap))) }
        : undefined;

    this.stats.executedCommands.push({
      action: params.action,
      stepId: params.stepId,
      argv: [...params.argv],
      creditCap: params.creditCap,
      envCreditCap: envOverrides?.GFLOW_CLI_MAX_CREDITS ?? null,
    });

    return this.executor.run({
      action: params.action,
      executablePath: target.executablePath,
      nodeScriptPath: target.nodeScriptPath,
      argv: params.argv,
      timeoutMs: this.timeoutMs,
      envOverrides,
      signal: params.signal,
    });
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    this.stats.quoteCalls += 1;
    const nowIso = this.now().toISOString();
    const seq = this.resolveItemSequenceMeta(ctx.jobId, ctx.step);
    const modelDisplay =
      (ctx.step.modelId ?? DEFAULT_FLOW_VIDEO_MODEL).trim() || DEFAULT_FLOW_VIDEO_MODEL;
    const durDisplay = ctx.step.durationSeconds ?? DEFAULT_FLOW_VIDEO_DURATION_SECONDS;
    const resDisplay =
      (ctx.step.resolution ?? DEFAULT_FLOW_VIDEO_RESOLUTION).trim() || DEFAULT_FLOW_VIDEO_RESOLUTION;
    const aspectDisplay =
      (ctx.step.aspectRatio ?? DEFAULT_FLOW_VIDEO_ASPECT_RATIO).trim() ||
      DEFAULT_FLOW_VIDEO_ASPECT_RATIO;

    const recordBlocked = (code: HubErrorCode, reason: string, pool?: string | null) => {
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId: modelDisplay,
        durationSeconds: Number.isInteger(durDisplay) && durDisplay > 0 ? durDisplay : DEFAULT_FLOW_VIDEO_DURATION_SECONDS,
        resolution: resDisplay,
        aspectRatio: aspectDisplay,
        creditPool: pool ?? ctx.step.creditPool ?? null,
        chargeBasis: "not_charged",
        chargeEvidence: `视频派发前拦截 [${code}]：未提交、未扣费`,
        remoteStage: "not_submitted",
        status: "blocked",
        blockedCode: code,
        blockedReason: reason,
        nowIso,
      });
    };

    // 1. Challenge lockout check
    if (this.challengeLockoutReason) {
      const reason = `Flow 人机/风控挑战锁定中，已阻止视频核价与提交：${this.challengeLockoutReason}`;
      recordBlocked(HUB_ERROR_CODES.VERIFICATION_REQUIRED, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
        blockReason: reason,
        blockNextAction: `请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）完成本人验证。`,
        note: reason,
      };
    }

    // 2. Video-specific availability / independent disable check
    const target = this.resolveExecutionTarget();
    if (!target.ok) {
      recordBlocked(target.code, target.reason);
      return {
        known: false,
        blockCode: target.code,
        blockReason: target.reason,
        blockNextAction: target.nextAction,
        note: target.reason,
      };
    }

    // 3. Validate 4D+mode video params, compatibility matrix, spec fingerprint & anti-image-model/anti-paid-provider guards
    const validated = validateFlowVideoStepParams(ctx.step, this.now());
    if (!validated.ok) {
      recordBlocked(validated.code, validated.reason);
      return {
        known: false,
        blockCode: validated.code,
        blockReason: validated.reason,
        blockNextAction: validated.nextAction,
        note: validated.reason,
      };
    }

    // 4. Validate frame/reference images against project's authorized dirs via realpath & image magic bytes
    const refCheck = this.resolveVideoModeInputs(ctx.projectId, validated.params, ctx.step.inputs);
    if (!refCheck.ok) {
      recordBlocked(refCheck.code, refCheck.reason);
      return {
        known: false,
        blockCode: refCheck.code,
        blockReason: refCheck.reason,
        blockNextAction:
          refCheck.code === HUB_ERROR_CODES.INVALID_INPUT
            ? "请仅提供可读的 PNG / JPEG / WebP 图片文件作为视频输入。"
            : "请仅引用项目已授权目录内的非敏感首帧/尾帧/参考图文件。",
        note: refCheck.reason,
      };
    }

    // 5. Issue #81 Codex review 03: Under default gflow_0_124_0, NEVER emit legacy `video quote`!
    if (this.contractMode === "gflow_0_124_0") {
      const modeMap: Record<string, string> = {
        text_to_video: "t2v",
        image_to_video: "i2v",
        first_last_frame: "i2v",
        reference_assets: "r2v",
      };
      const limitCheck = evaluateFlowVideoLimitAndPoolGuard(
        {
          model: validated.params.modelId,
          durationSeconds: validated.params.durationSeconds,
          resolution: validated.params.resolution,
          count: validated.params.count,
          inputMode: modeMap[validated.params.videoInputMode] ?? "t2v",
          aspect: validated.params.aspectRatio,
          prompt: validated.params.prompt ?? undefined,
          authorizedMaxCredits: ctx.step.creditsPerItemUpperBound ?? null,
          onlyPool: ctx.step.creditPool ?? null,
        },
        this.now(),
      );
      if (!limitCheck.ok) {
        const blockCode = limitCheck.hubErrorCode ?? HUB_ERROR_CODES.COST_UNKNOWN;
        const reason =
          limitCheck.reason ??
          "gflow-cli 0.124.0 无法核实当前视频规格费用或分池隔离（禁止发送旧版 video quote）。";
        recordBlocked(blockCode, reason);
        return {
          known: false,
          flowCreditsPerItem: null,
          blockCode,
          blockReason: reason,
          blockNextAction:
            limitCheck.nextAction ??
            "请核实 0.124.0 支持的视频参数与总量上限，或改用专用工具 hub_flow_video_t2v / hub_flow_video_multi。",
          note: reason,
        };
      }
      const blockedReason =
        "通用 flow:generate_video 任务尚未接入 gflow-cli 0.124.0 在线实时报价命令（禁止发送旧版 video quote），已提前拦截以防误扣费。";
      recordBlocked(HUB_ERROR_CODES.COST_UNKNOWN, blockedReason);
      return {
        known: false,
        flowCreditsPerItem: null,
        blockCode: HUB_ERROR_CODES.COST_UNKNOWN,
        blockReason: blockedReason,
        blockNextAction:
          "请改用已验证 0.124.0 契约的专用工具（hub_flow_video_t2v / hub_flow_video_multi）先完成预览与授权确认。",
        note: blockedReason,
      };
    }

    // 5 (legacy_0_2 opt-in only). Independent spec-bound video quote via CLI
    const quoteArgv = buildFlowVideoQuoteArgv({
      modelId: validated.params.modelId,
      durationSeconds: validated.params.durationSeconds,
      resolution: validated.params.resolution,
      aspectRatio: validated.params.aspectRatio,
      count: validated.params.count,
      creditPool: ctx.step.creditPool,
      referencePaths: refCheck.referenceRealPaths,
      videoInputMode: validated.params.videoInputMode,
      startFramePath: refCheck.startFrameRealPath,
      endFramePath: refCheck.endFrameRealPath,
    });

    const cliRes = await this.runFlowVideoCli({
      action: "video_quote",
      stepId: ctx.stepId,
      argv: quoteArgv,
      creditCap: null,
    });

    const parsedJson = tryParseJson(cliRes.stdout) ?? tryParseJson(cliRes.stderr);
    const combinedRaw = `${cliRes.stdout}\n${cliRes.stderr}\n${cliRes.errorMessage ?? ""}`;
    const issue = classifyFlowCommandIssue(cliRes);

    // 5a. Verification / CAPTCHA
    if (issue.kind === "verification_required") {
      this.challengeLockoutReason = issue.detail;
      const reason = `Flow 视频核价时触发人机/风控验证，已立即停止后续视频尝试。`;
      recordBlocked(HUB_ERROR_CODES.VERIFICATION_REQUIRED, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
        blockReason: reason,
        blockNextAction: `请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）由本人完成人机验证。`,
        note: reason,
      };
    }

    // 5b. Non-Flow / paid API fallback refusal
    const paidReason = detectPaidOrNonFlowResponse(parsedJson, combinedRaw);
    if (paidReason || issue.kind === "unsupported_provider") {
      const reason = paidReason ?? issue.detail;
      recordBlocked(HUB_ERROR_CODES.BILLING_RISK_BLOCKED, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        blockReason: reason,
        blockNextAction: `已强制锁定 Flow 渠道（付费 API 回退 = 0）；请核查配置或使用官网入口（${FLOW_OFFICIAL_URL}）。`,
        note: reason,
      };
    }

    // 5c. Auth required
    if (issue.kind === "auth_required") {
      recordBlocked(HUB_ERROR_CODES.AUTH_REQUIRED, issue.detail);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.AUTH_REQUIRED,
        blockReason: issue.detail,
        blockNextAction: `请由本人在受控隔离环境重新登录 gflow-cli，或访问 Flow 官方网页（${FLOW_OFFICIAL_URL}）。`,
        note: issue.detail,
      };
    }

    // 5d. Upstream reports video capability unavailable -> degrade ONLY video, NEVER images!
    if (
      parsedJson &&
      (parsedJson.video_unavailable === true || parsedJson.feature_disabled === true)
    ) {
      const reason =
        "Flow 视频接口当前不可用或已改版，已单独降级关闭视频功能（Flow 按张生图与只读查询不受影响）。";
      this.setVideoDisabled(true, reason);
      recordBlocked(HUB_ERROR_CODES.ADAPTER_UNAVAILABLE, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        blockReason: reason,
        blockNextAction: `可继续使用 Flow 按张图片生成，或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）手动生成视频。`,
        note: reason,
      };
    }

    // 5e. HARD ANTI-IMAGE-QUOTE-REUSE CHECK!
    if (
      parsedJson &&
      (String(parsedJson.quote_scope ?? "").toLowerCase() === "image" ||
        String(parsedJson.media_type ?? "").toLowerCase() === "image" ||
        parsedJson.reused_image_quote === true ||
        parsedJson.from_image_quote === true ||
        parsedJson.image_zero_credit_observation === true)
    ) {
      const reason =
        "检测到上游试图复用图片报价（或图片 0 积分观测）作为 Flow 视频报价，已严词拦截！必须针对模型、时长、分辨率与数量独立核实视频报价。";
      recordBlocked(HUB_ERROR_CODES.POLICY_CONFLICT, reason);
      return {
        known: false,
        flowCreditsPerItem: null,
        blockCode: HUB_ERROR_CODES.POLICY_CONFLICT,
        blockReason: reason,
        blockNextAction: "严禁复用图片报价跑视频，请确认独立视频核价后再重试。",
        note: reason,
      };
    }

    // 5f. Missing/unknown quote or exit code 45
    if (cliRes.exitCode === GFLOW_EXIT_CODE_CREDIT_CAP || parsedJson?.cost_unknown === true) {
      const reason = `Flow 视频（${validated.params.modelId} · ${validated.params.durationSeconds}s · ${validated.params.resolution}）实时报价未知或不可核实（COST_UNKNOWN），派发前已就地停下。`;
      recordBlocked(HUB_ERROR_CODES.COST_UNKNOWN, reason);
      return {
        known: false,
        flowCreditsPerItem: null,
        blockCode: HUB_ERROR_CODES.COST_UNKNOWN,
        blockReason: reason,
        blockNextAction: `请核实当前参数组合的视频报价，或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）确认。`,
        note: reason,
      };
    }

    if (cliRes.exitCode !== 0 || !parsedJson) {
      const reason = `Flow 视频实时核价失败或输出格式无法识别（COST_UNKNOWN），派发前已拦截（Flow 图片功能不受影响）。`;
      recordBlocked(HUB_ERROR_CODES.COST_UNKNOWN, reason);
      return {
        known: false,
        flowCreditsPerItem: null,
        blockCode: HUB_ERROR_CODES.COST_UNKNOWN,
        blockReason: reason,
        blockNextAction: `请核对隔离版 gflow-cli 视频核价接口或访问 Flow 官方网页（${FLOW_OFFICIAL_URL}）。`,
        note: reason,
      };
    }

    // 5g. Verify echoed spec parameters & expiry if returned by upstream (prevent stale/mismatched spec quote!)
    const echoedModel =
      typeof parsedJson.model === "string" ? parsedJson.model.trim().toLowerCase() : null;
    const echoedRes =
      typeof parsedJson.resolution === "string"
        ? parsedJson.resolution.trim().toLowerCase()
        : null;
    const echoedDurRaw =
      asNonNegNumber(parsedJson.duration_seconds) ?? asNonNegNumber(parsedJson.durationSeconds);
    const echoedAspect =
      typeof parsedJson.aspect_ratio === "string"
        ? parsedJson.aspect_ratio.trim()
        : typeof parsedJson.aspectRatio === "string"
          ? parsedJson.aspectRatio.trim()
          : null;
    const echoedInputMode =
      typeof parsedJson.input_mode === "string"
        ? parsedJson.input_mode.trim().toLowerCase()
        : typeof parsedJson.videoInputMode === "string"
          ? parsedJson.videoInputMode.trim().toLowerCase()
          : null;
    const echoedSpecKey =
      typeof parsedJson.spec_key === "string"
        ? parsedJson.spec_key.trim()
        : typeof parsedJson.quote_spec_fingerprint === "string"
          ? parsedJson.quote_spec_fingerprint.trim()
          : null;
    if (
      (echoedModel && echoedModel !== validated.params.modelId) ||
      (echoedRes && echoedRes !== validated.params.resolution) ||
      (echoedDurRaw !== null && Math.round(echoedDurRaw) !== validated.params.durationSeconds) ||
      (echoedAspect && echoedAspect !== validated.params.aspectRatio) ||
      (echoedInputMode && echoedInputMode !== validated.params.videoInputMode) ||
      (echoedSpecKey && echoedSpecKey !== validated.params.specKey)
    ) {
      const reason = `远端核价回传的参数（${echoedSpecKey ?? `${echoedModel ?? "?"}/${echoedDurRaw ?? "?"}s/${echoedRes ?? "?"}/${echoedAspect ?? "?"}/${echoedInputMode ?? "?"}`}）与本次视频请求（${validated.params.specKey}）不一致，已按 COST_UNKNOWN 拦截！`;
      recordBlocked(HUB_ERROR_CODES.COST_UNKNOWN, reason);
      return {
        known: false,
        flowCreditsPerItem: null,
        blockCode: HUB_ERROR_CODES.COST_UNKNOWN,
        blockReason: reason,
        blockNextAction: "请针对当前确切视频规格重新按规格核价。",
        note: reason,
      };
    }

    const rawQuoteExpiresAt =
      typeof parsedJson.quote_expires_at === "string"
        ? parsedJson.quote_expires_at.trim()
        : typeof parsedJson.expires_at === "string"
          ? parsedJson.expires_at.trim()
          : null;
    if (rawQuoteExpiresAt) {
      const expMs = Date.parse(rawQuoteExpiresAt);
      if (!Number.isFinite(expMs) || expMs <= this.now().getTime()) {
        const reason = `远端视频核价报价已过期（${sanitizeDisplayText(rawQuoteExpiresAt, 40)}），已按 COST_UNKNOWN 拦截，必须重新核价！`;
        recordBlocked(HUB_ERROR_CODES.COST_UNKNOWN, reason);
        return {
          known: false,
          flowCreditsPerItem: null,
          blockCode: HUB_ERROR_CODES.COST_UNKNOWN,
          blockReason: reason,
          blockNextAction: "请重新按规格核价获取最新有效报价。",
          note: reason,
        };
      }
    }
    const effectiveQuoteExpiresAt =
      rawQuoteExpiresAt ??
      new Date(this.now().getTime() + FLOW_VIDEO_QUOTE_DEFAULT_TTL_MS).toISOString();

    // 5h. Verify credit pool source (NEVER touch unauthorized AI credits!)
    const cliPool = normalizePoolFromCli(
      parsedJson.credit_pool ?? parsedJson.creditPool ?? parsedJson.pool,
    );
    const poolExplicitlyUnverified =
      parsedJson.credit_pool_verified === false ||
      parsedJson.pool_verified === false ||
      parsedJson.source_verified === false;
    const usesAiCredits =
      cliPool === "ai_credits" ||
      parsedJson.uses_ai_credits === true ||
      parsedJson.fallback_to_ai_credits === true;

    if (usesAiCredits) {
      const reason =
        "Flow 视频核价显示可能动用未授权的其他 AI 积分（other_ai_credits），已就地拦截（禁止跨池补扣）。";
      recordBlocked(HUB_ERROR_CODES.BUDGET_BLOCKED, reason, "ai_credits");
      return {
        known: false,
        creditPool: "ai_credits",
        blockCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
        blockReason: reason,
        blockNextAction: "仅允许支用本人核准的每日或月度 Flow 积分池。",
        note: reason,
      };
    }

    const policy = this.policyEngine.getStoredPolicyState(ctx.projectId, this.now());
    const resolvedPool: FlowCreditPool | "unknown" | null =
      cliPool ?? ctx.step.creditPool ?? null;
    if (
      poolExplicitlyUnverified ||
      resolvedPool === null ||
      resolvedPool === "unknown" ||
      (resolvedPool !== "daily_flow_credits" && resolvedPool !== "monthly_flow_credits") ||
      !policy.flow.allowedCreditPools.includes(resolvedPool)
    ) {
      const reason = `Flow 视频无法核实扣费积分池来源（实测：${
        resolvedPool ?? "未知"
      }），可能动用未授权积分池，已就地拦截。`;
      recordBlocked(HUB_ERROR_CODES.BUDGET_BLOCKED, reason, resolvedPool ?? "unknown");
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
        blockReason: reason,
        blockNextAction: `请确认已授权每日或月度 Flow 积分池（官网入口：${FLOW_OFFICIAL_URL}）。`,
        note: reason,
      };
    }

    // 5i. Extract per-video credits price & reject unverified 0-credit video quotes (anti image-quote bleed)
    const quotedCredits =
      asNonNegNumber(parsedJson.credits_per_item) ??
      asNonNegNumber(parsedJson.creditsPerItem) ??
      asNonNegNumber(parsedJson.credits) ??
      asNonNegNumber(parsedJson.cost);

    if (quotedCredits === null) {
      const reason = `Flow 视频（${validated.params.quoteSignature}）单条报价不明（COST_UNKNOWN），严禁提交。`;
      recordBlocked(HUB_ERROR_CODES.COST_UNKNOWN, reason, resolvedPool);
      return {
        known: false,
        flowCreditsPerItem: null,
        creditPool: resolvedPool,
        blockCode: HUB_ERROR_CODES.COST_UNKNOWN,
        blockReason: reason,
        blockNextAction: "请先确认该视频参数组合的明确积分报价。",
        note: reason,
      };
    }

    const explicitVideoVerifiedZero =
      parsedJson.video_quote_verified === true &&
      String(parsedJson.media_type ?? parsedJson.quote_scope ?? "").toLowerCase() === "video";
    if (quotedCredits === 0 && !explicitVideoVerifiedZero) {
      const reason =
        "Flow 视频报价返回 0 积分但未获独立视频核价确认，疑似误复用图片 0 积分观测，已按 COST_UNKNOWN 拦截！";
      recordBlocked(HUB_ERROR_CODES.COST_UNKNOWN, reason, resolvedPool);
      return {
        known: false,
        flowCreditsPerItem: null,
        creditPool: resolvedPool,
        blockCode: HUB_ERROR_CODES.COST_UNKNOWN,
        blockReason: reason,
        blockNextAction: "严禁将图片的 0 积分观测挪用于视频，请核实真实视频报价后再提交。",
        note: reason,
      };
    }

    const platformAvailable =
      asNonNegNumber(parsedJson.available_credits) ??
      asNonNegNumber(parsedJson.pool_remaining) ??
      asNonNegNumber(parsedJson.remaining_credits);

    this.ledger.upsertItem({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      projectId: ctx.projectId,
      itemIndex: seq.itemIndex,
      totalItems: seq.totalItems,
      modelId: validated.params.modelId,
      durationSeconds: validated.params.durationSeconds,
      resolution: validated.params.resolution,
      aspectRatio: validated.params.aspectRatio,
      referenceImageLabels: refCheck.labels,
      quoteSignature: validated.params.quoteSignature,
      creditPool: resolvedPool,
      quotedCredits,
      chargeBasis: "not_charged",
      chargeEvidence: `视频独立核价完成（${validated.params.modelId} · ${validated.params.durationSeconds}s · ${validated.params.resolution} · ${validated.params.aspectRatio}）：${quotedCredits} 积分 + 1 条（池：${FLOW_CREDIT_POOL_LABELS[resolvedPool]}）`,
      remoteStage: "not_submitted",
      status: "queued",
      blockedCode: null,
      blockedReason: null,
      nowIso,
    });

    return {
      known: true,
      flowCreditsPerItem: quotedCredits,
      creditPool: resolvedPool,
      platformVerifiedAvailableMinor:
        platformAvailable !== null ? Math.floor(platformAvailable) : null,
      // V15 (#35)
      quoteSpecFingerprint: validated.params.specKey,
      quoteExpiresAt: effectiveQuoteExpiresAt,
      mediaType: "video",
      videoQuoteVerified: true,
      note: `Flow 视频独立核价通过（${validated.params.specKey}）：${quotedCredits} 积分 / 条（池：${FLOW_CREDIT_POOL_LABELS[resolvedPool]} · 输入：${FLOW_VIDEO_INPUT_MODE_LABELS[validated.params.videoInputMode]}）`,
    };
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    this.stats.generateCalls += 1;
    const nowIso = this.now().toISOString();
    const seq = this.resolveItemSequenceMeta(ctx.jobId, ctx.step);

    if (this.challengeLockoutReason) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
        reason: `Flow 人机/风控挑战锁定中，已阻止第 ${seq.itemIndex}/${seq.totalItems} 条视频提交。`,
        nextAction: `请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）完成本人核验。`,
      };
    }

    const validated = validateFlowVideoStepParams(ctx.step, this.now());
    if (!validated.ok) {
      return {
        outcome: "failed_before_submit",
        code: validated.code,
        reason: validated.reason,
        nextAction: validated.nextAction,
      };
    }

    const refCheck = this.resolveVideoModeInputs(ctx.projectId, validated.params, ctx.step.inputs);
    if (!refCheck.ok) {
      return {
        outcome: "failed_before_submit",
        code: refCheck.code,
        reason: refCheck.reason,
        nextAction:
          refCheck.code === HUB_ERROR_CODES.INVALID_INPUT
            ? "请仅提供可读的 PNG / JPEG / WebP 图片文件作为视频输入。"
            : "请仅引用项目已授权目录内的参考图文件。",
      };
    }

    if (this.contractMode === "gflow_0_124_0") {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.COST_UNKNOWN,
        reason:
          "默认 gflow-cli 0.124.0 模式下禁止通过旧版通用参数（--provider/--pool/--input-mode）派发视频生成，未发出任何外部命令。",
        nextAction:
          "请改用专用工具 hub_flow_video_t2v / hub_flow_video_multi 完成契约校验、预览与授权确认后执行。",
      };
    }

    // Hub-computed single-video credit cap (NEVER overridden by caller/model!)
    const reservedFlowEntry = ctx.reservedCosts.find(
      (c) => c.platform === "flow" && c.unitKey === "flow_credits",
    );
    const reservedCredits = Math.max(0, reservedFlowEntry?.minorUnits ?? 0);
    const effectiveCreditCap =
      ctx.flowCreditCap !== undefined
        ? Math.max(0, Math.min(Math.floor(ctx.flowCreditCap), reservedCredits))
        : reservedCredits;

    this.stats.creditCapsPassed.push({ stepId: ctx.stepId, creditCap: effectiveCreditCap });

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-flow-vid-gen-"));
    const tempOutPath = path.join(
      tempDir,
      `flow-video-${String(seq.itemIndex).padStart(2, "0")}.part`,
    );
    const creditPool = ctx.step.creditPool ?? "daily_flow_credits";

    const genArgv = buildFlowVideoGenerateArgv({
      modelId: validated.params.modelId,
      durationSeconds: validated.params.durationSeconds,
      resolution: validated.params.resolution,
      aspectRatio: validated.params.aspectRatio,
      creditCap: effectiveCreditCap,
      creditPool,
      idempotencyToken: ctx.idempotencyToken,
      outputPath: tempOutPath,
      referencePaths: refCheck.referenceRealPaths,
      prompt: validated.params.prompt,
      itemIndex: seq.itemIndex,
      videoInputMode: validated.params.videoInputMode,
      startFramePath: refCheck.startFrameRealPath,
      endFramePath: refCheck.endFrameRealPath,
    });

    this.ledger.upsertItem({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      projectId: ctx.projectId,
      itemIndex: seq.itemIndex,
      totalItems: seq.totalItems,
      modelId: validated.params.modelId,
      durationSeconds: validated.params.durationSeconds,
      resolution: validated.params.resolution,
      aspectRatio: validated.params.aspectRatio,
      referenceImageLabels: refCheck.labels,
      quoteSignature: validated.params.quoteSignature,
      creditPool,
      creditCapPassed: effectiveCreditCap,
      chargeBasis: "unsettled_unknown",
      chargeEvidence: `正在排队提交视频（Hub 强制单次限额 --max-credits ${effectiveCreditCap} · 仅 Flow 渠道）`,
      remoteStage: "queued",
      inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
      status: "remote_queued",
      nowIso,
    });

    try {
      const cliRes = await this.runFlowVideoCli({
        action: "video_generate",
        stepId: ctx.stepId,
        argv: genArgv,
        creditCap: effectiveCreditCap,
        signal: ctx.signal,
      });

      // Handle abort triggered during initial submission command
      if (ctx.signal?.aborted) {
        return this.buildAbortedOutcome(ctx, validated.params, seq, null);
      }

      const parsedJson = tryParseJson(cliRes.stdout) ?? tryParseJson(cliRes.stderr);
      const combinedRaw = `${cliRes.stdout}\n${cliRes.stderr}\n${cliRes.errorMessage ?? ""}`;
      const issue = classifyFlowCommandIssue(cliRes);

      // 1. Pre-submit exit code 45 (credit cap guard)
      if (cliRes.exitCode === GFLOW_EXIT_CODE_CREDIT_CAP) {
        const reason = `Flow 视频单次限额守卫（--max-credits ${effectiveCreditCap} / 退出码 45）在提交前拦截了第 ${seq.itemIndex}/${seq.totalItems} 条视频，未扣费。`;
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          durationSeconds: validated.params.durationSeconds,
          resolution: validated.params.resolution,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          chargeBasis: "not_charged",
          chargeEvidence: "提交前触及单次积分硬上限拦截，未扣费",
          remoteStage: "not_submitted",
          status: "blocked",
          blockedCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
          blockedReason: reason,
          nowIso: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.BUDGET_BLOCKED,
          reason,
          nextAction: "已安全退回预留；请核实实时视频报价或由本人在「预算」页核准新上限。",
        };
      }

      // 2. Paid / non-Flow refusal
      const paidReason = detectPaidOrNonFlowResponse(parsedJson, combinedRaw);
      if (paidReason || issue.kind === "unsupported_provider") {
        const reason = paidReason ?? issue.detail;
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          durationSeconds: validated.params.durationSeconds,
          resolution: validated.params.resolution,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          chargeBasis: "not_charged",
          chargeEvidence: "拒绝切换非 Flow / 付费 API 渠道，未扣费",
          remoteStage: "not_submitted",
          status: "blocked",
          blockedCode: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
          blockedReason: reason,
          nowIso: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
          reason,
          nextAction: `仅允许走 Flow 渠道（付费 API 回退 = 0）；请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）核查。`,
        };
      }

      // 3. Human verification / anti-bot challenge
      if (issue.kind === "verification_required") {
        this.challengeLockoutReason = issue.detail;
        const reason = `提交第 ${seq.itemIndex}/${seq.totalItems} 条视频时触发 Flow 人机/风控验证，已立即停试。`;
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          durationSeconds: validated.params.durationSeconds,
          resolution: validated.params.resolution,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          chargeBasis: "not_charged",
          chargeEvidence: "触发人机验证拦截，未扣费",
          remoteStage: "not_submitted",
          status: "blocked",
          blockedCode: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
          blockedReason: reason,
          nowIso: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
          reason,
          nextAction: `请立即前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）由本人完成人机验证。`,
        };
      }

      // 4. Disconnect / lost receipt after submission -> reconciling (HOLD reservation, NEVER assume refund!)
      if (detectDisconnectOutput(cliRes, parsedJson)) {
        const remoteId =
          (typeof parsedJson?.remote_id === "string" && parsedJson.remote_id.trim()) ||
          (typeof parsedJson?.video_id === "string" && parsedJson.video_id.trim()) ||
          (typeof parsedJson?.media_id === "string" && parsedJson.media_id.trim()) ||
          ctx.expectedRemoteRef ||
          `flow_vid_${ctx.attemptId.slice(-8)}`;
        const reason = `第 ${seq.itemIndex}/${seq.totalItems} 条视频提交后失联/回执丢失（远端编号线索：${remoteId}），绝不假设已退款！已冻结预留并转入待对账（reconciling），请先查原远端任务。`;

        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          durationSeconds: validated.params.durationSeconds,
          resolution: validated.params.resolution,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          remoteId,
          remoteStage: "unknown",
          inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
          chargeBasis: "unsettled_unknown",
          chargeEvidence: "提交后失联待核实（预留冻结，绝不盲目假设已退款或重投）",
          status: "reconciling",
          blockedCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          blockedReason: reason,
          nowIso: this.now().toISOString(),
        });

        return {
          outcome: "unknown_submission",
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          remoteRef: remoteId,
          reason,
          nextAction: `请调用 hub_control(action='reconcile') 查询原远端视频编号 ${remoteId}，或访问 Flow 官方网页（${FLOW_OFFICIAL_URL}）核对活动记录。`,
        };
      }

      // 5. Non-zero exit or unparseable response
      if (cliRes.exitCode !== 0 || !parsedJson) {
        if (parsedJson?.submitted === true) {
          const remoteId =
            (typeof parsedJson.remote_id === "string" && parsedJson.remote_id.trim()) ||
            ctx.expectedRemoteRef ||
            `flow_vid_${ctx.attemptId.slice(-8)}`;
          return {
            outcome: "unknown_submission",
            code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
            remoteRef: remoteId,
            reason: `视频请求已受理（${remoteId}）但返回异常，绝不假设退款，已冻结预留进入待对账。`,
            nextAction: `请调用 hub_control(action='reconcile') 核对远端编号 ${remoteId}。`,
          };
        }

        const safeErr = sanitizeDisplayText(
          (typeof parsedJson?.error === "string" ? parsedJson.error : "") ||
            cliRes.stderr ||
            cliRes.errorMessage ||
            `退出码 ${cliRes.exitCode}`,
          180,
        );
        const reason = `第 ${seq.itemIndex}/${seq.totalItems} 条视频提交前失败（确认未受理，未扣费）：${safeErr}`;
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          durationSeconds: validated.params.durationSeconds,
          resolution: validated.params.resolution,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          chargeBasis: "not_charged",
          chargeEvidence: "确认提交前失败未受理，预留将安全退回",
          remoteStage: "not_submitted",
          status: "blocked",
          blockedCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          blockedReason: reason,
          nowIso: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          reason,
          nextAction: "已安全退回预留，核查后可重新提交。",
        };
      }

      // 6. Accepted by remote -> extract remoteId & notify WorkerEngine IMMEDIATELY before any async waiting!
      const remoteId =
        (typeof parsedJson.remote_id === "string" && parsedJson.remote_id.trim()) ||
        (typeof parsedJson.video_id === "string" && parsedJson.video_id.trim()) ||
        (typeof parsedJson.media_id === "string" && parsedJson.media_id.trim()) ||
        ctx.expectedRemoteRef ||
        `flow_vid_${ctx.attemptId.slice(-8)}`;

      let currentJson: Record<string, unknown> = parsedJson;
      let currentStage = parseRemoteStage(parsedJson.state ?? parsedJson.status ?? "ready");
      let currentProgress = asNonNegNumber(parsedJson.progress_percent ?? parsedJson.progress);

      // Persist remoteId & submitted state immediately via onSubmitted!
      ctx.onSubmitted?.({ remoteRef: remoteId });

      // 7. Async queued / generating / rendering delayed-receipt polling loop!
      if (
        currentStage === "queued" ||
        currentStage === "generating" ||
        currentStage === "rendering"
      ) {
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          durationSeconds: validated.params.durationSeconds,
          resolution: validated.params.resolution,
          aspectRatio: validated.params.aspectRatio,
          referenceImageLabels: refCheck.labels,
          quoteSignature: validated.params.quoteSignature,
          creditPool,
          creditCapPassed: effectiveCreditCap,
          remoteId,
          remoteStage: currentStage,
          remoteProgressPercent: currentProgress !== null ? Math.round(currentProgress) : null,
          inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
          chargeBasis: "unsettled_unknown",
          chargeEvidence: `远端已受理（编号 ${remoteId} · ${FLOW_VIDEO_REMOTE_STAGE_LABELS[currentStage]}），预留冻结中，取消或断线绝不假定已退款`,
          status: currentStage === "queued" ? "remote_queued" : "rendering",
          nowIso: this.now().toISOString(),
        });

        let pollEndedWithDisconnect = false;
        for (let pollIdx = 0; pollIdx < this.maxPolls; pollIdx += 1) {
          await sleepAbortable(this.pollIntervalMs, ctx.signal);
          if (ctx.signal?.aborted) {
            return this.buildAbortedOutcome(ctx, validated.params, seq, remoteId);
          }

          this.stats.statusCalls += 1;
          const statusArgv = buildFlowVideoStatusArgv({
            remoteId,
            idempotencyToken: ctx.idempotencyToken,
          });
          const pollRes = await this.runFlowVideoCli({
            action: "video_status",
            stepId: ctx.stepId,
            argv: statusArgv,
            creditCap: null,
            signal: ctx.signal,
          });

          if (ctx.signal?.aborted) {
            return this.buildAbortedOutcome(ctx, validated.params, seq, remoteId);
          }

          const pollJson = tryParseJson(pollRes.stdout) ?? tryParseJson(pollRes.stderr);
          if (detectDisconnectOutput(pollRes, pollJson) || pollRes.exitCode !== 0 || !pollJson) {
            pollEndedWithDisconnect = true;
            break;
          }

          currentJson = pollJson;
          currentStage = parseRemoteStage(pollJson.state ?? pollJson.status);
          currentProgress = asNonNegNumber(pollJson.progress_percent ?? pollJson.progress);

          if (
            currentStage === "queued" ||
            currentStage === "generating" ||
            currentStage === "rendering"
          ) {
            this.ledger.upsertItem({
              jobId: ctx.jobId,
              stepId: ctx.stepId,
              projectId: ctx.projectId,
              itemIndex: seq.itemIndex,
              totalItems: seq.totalItems,
              modelId: validated.params.modelId,
              durationSeconds: validated.params.durationSeconds,
              resolution: validated.params.resolution,
              aspectRatio: validated.params.aspectRatio,
              creditCapPassed: effectiveCreditCap,
              remoteId,
              remoteStage: currentStage,
              remoteProgressPercent: currentProgress !== null ? Math.round(currentProgress) : null,
              inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
              chargeBasis: "unsettled_unknown",
              chargeEvidence: `远端持续处理中（编号 ${remoteId} · ${FLOW_VIDEO_REMOTE_STAGE_LABELS[currentStage]}${
                currentProgress !== null ? ` ${Math.round(currentProgress)}%` : ""
              }），预留冻结中`,
              status: currentStage === "queued" ? "remote_queued" : "rendering",
              incrementPollCount: true,
              nowIso: this.now().toISOString(),
            });
            continue;
          }

          // Terminal remote state reached during polling!
          this.ledger.upsertItem({
            jobId: ctx.jobId,
            stepId: ctx.stepId,
            projectId: ctx.projectId,
            itemIndex: seq.itemIndex,
            totalItems: seq.totalItems,
            modelId: validated.params.modelId,
            durationSeconds: validated.params.durationSeconds,
            resolution: validated.params.resolution,
            aspectRatio: validated.params.aspectRatio,
            creditCapPassed: effectiveCreditCap,
            remoteId,
            remoteStage: currentStage,
            remoteProgressPercent: currentProgress !== null ? Math.round(currentProgress) : null,
            status: currentStage === "ready" ? "rendering" : "reconciling",
            incrementPollCount: true,
            nowIso: this.now().toISOString(),
          });
          break;
        }

        // Still queued/rendering after maxPolls OR disconnected during polling -> reconciling (HOLD reservation!)
        if (
          pollEndedWithDisconnect ||
          currentStage === "queued" ||
          currentStage === "generating" ||
          currentStage === "rendering" ||
          currentStage === "unknown"
        ) {
          const reason = pollEndedWithDisconnect
            ? `查询远端视频 ${remoteId} 排队/渲染状态时断线，绝不假设已退款！已冻结预留并转入待对账（reconciling）。`
            : `远端视频 ${remoteId} 仍处于「${FLOW_VIDEO_REMOTE_STAGE_LABELS[currentStage]}」延迟回执阶段（已轮询 ${this.maxPolls} 次），绝不盲目重投或假定退款！已冻结预留并转入待对账，稍后点击「核对原任务」即可继续拉取原视频。`;

          this.ledger.upsertItem({
            jobId: ctx.jobId,
            stepId: ctx.stepId,
            projectId: ctx.projectId,
            itemIndex: seq.itemIndex,
            totalItems: seq.totalItems,
            modelId: validated.params.modelId,
            durationSeconds: validated.params.durationSeconds,
            resolution: validated.params.resolution,
            aspectRatio: validated.params.aspectRatio,
            creditCapPassed: effectiveCreditCap,
            remoteId,
            remoteStage: pollEndedWithDisconnect ? "unknown" : currentStage,
            remoteProgressPercent: currentProgress !== null ? Math.round(currentProgress) : null,
            inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
            chargeBasis: "unsettled_unknown",
            chargeEvidence: `延迟回执等待/待对账（远端 ${remoteId} · 预留冻结，重投生成 0 次）`,
            status: "reconciling",
            blockedCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
            blockedReason: reason,
            nowIso: this.now().toISOString(),
          });

          return {
            outcome: "unknown_submission",
            code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
            remoteRef: remoteId,
            reason,
            nextAction: `请稍后点击「核对原任务」（hub_control reconcile）继续跟踪远端编号 ${remoteId}，或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）核对活动记录。`,
          };
        }
      }

      // 8. Remote render failed!
      if (currentStage === "failed") {
        return this.handleRemoteRenderFailure({
          ctx,
          seq,
          validated: validated.params,
          creditPool,
          creditCap: effectiveCreditCap,
          remoteId,
          json: currentJson,
        });
      }

      // 9. Remote confirmed cancelled_not_charged during polling
      if (currentStage === "cancelled_not_charged" && isRemoteConfirmedNotCharged(currentJson)) {
        const reason = `远端视频任务 ${remoteId} 已明确证实未受理/未扣费（not_charged），预留将安全释放。`;
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          durationSeconds: validated.params.durationSeconds,
          resolution: validated.params.resolution,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          remoteId,
          remoteStage: "cancelled_not_charged",
          actualCredits: 0,
          videoCountCharged: 0,
          chargeBasis: "not_charged",
          chargeEvidence: "远端明确证实未扣费（not_charged），允许安全释放预留",
          status: "cancelled_not_charged",
          nowIso: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          reason,
          nextAction: "远端已证实未扣费且预留已退回，核查后可安全重试。",
        };
      }

      // 10. Remote ready -> download (if needed) & run real MP4/WebM container + length + SHA-256 verification!
      const remoteArtifactRef =
        (typeof currentJson.remote_artifact_ref === "string" &&
          currentJson.remote_artifact_ref.trim()) ||
        (typeof currentJson.artifact_ref === "string" && currentJson.artifact_ref.trim()) ||
        `${remoteId}#video-${String(seq.itemIndex).padStart(2, "0")}`;

      let videoBytes = this.extractDownloadedBytes(currentJson, tempOutPath);
      let expectedSha256 =
        typeof currentJson.expected_sha256 === "string" && currentJson.expected_sha256.trim()
          ? currentJson.expected_sha256.trim()
          : null;
      let expectedSizeBytes = asNonNegNumber(currentJson.expected_size_bytes);

      if (videoBytes.byteLength === 0) {
        const dlRes = await this.fetchOriginalVideoBytes({
          stepId: ctx.stepId,
          remoteArtifactRef,
          signal: ctx.signal,
        });
        if (dlRes.ok) {
          videoBytes = dlRes.bytes;
          expectedSha256 = dlRes.expectedSha256 ?? expectedSha256;
          expectedSizeBytes = dlRes.expectedSizeBytes ?? expectedSizeBytes;
        }
      }

      return this.finalizeReadyVideoOutcome({
        ctx,
        seq,
        validated: validated.params,
        refLabels: refCheck.labels,
        creditPool:
          normalizePoolFromCli(currentJson.credit_pool ?? currentJson.pool) ?? creditPool,
        reservedCredits,
        creditCap: effectiveCreditCap,
        remoteId,
        remoteArtifactRef,
        json: currentJson,
        videoBytes,
        expectedSha256,
        expectedSizeBytes,
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  /**
   * CRITICAL AC2 NON-REFUND-ASSUMING CANCEL:
   * When cancelling an in-flight/queued/reconciling Flow video, ALWAYS query the remote video task FIRST!
   * - ONLY release reservation if remote EXPLICITLY confirms `not_submitted` / `not_charged` / `refund_confirmed`.
   * - If remote already finished & charged -> archive original verified video & settle ONCE (don't waste paid credits!).
   * - If remote is still queued/rendering OR status/refund is unknown -> move to `reconciling` with reservation FROZEN!
   */
  async cancelStep(ctx: StepCancelContext): Promise<StepCancelResult> {
    this.stats.cancelLookupCalls += 1;
    this.stats.lookupCalls += 1;
    const nowIso = this.now().toISOString();
    const seq = this.resolveItemSequenceMeta(ctx.jobId, ctx.step);
    const validated = validateFlowVideoStepParams(ctx.step);
    const modelId = validated.ok ? validated.params.modelId : DEFAULT_FLOW_VIDEO_MODEL;
    const durationSeconds = validated.ok
      ? validated.params.durationSeconds
      : DEFAULT_FLOW_VIDEO_DURATION_SECONDS;
    const resolution = validated.ok ? validated.params.resolution : DEFAULT_FLOW_VIDEO_RESOLUTION;
    const aspectRatio = validated.ok ? validated.params.aspectRatio : DEFAULT_FLOW_VIDEO_ASPECT_RATIO;
    const existingItem = this.ledger.getItem(ctx.jobId, ctx.stepId);
    const remoteLookupId =
      ctx.remoteRef ?? existingItem?.remoteId ?? `flow_vid_${ctx.attemptId.slice(-8)}`;
    const idempotencyToken = `cancel_${ctx.attemptId}`;

    const statusArgv = buildFlowVideoStatusArgv({
      remoteId: remoteLookupId,
      idempotencyToken,
    });
    const cliRes = await this.runFlowVideoCli({
      action: "video_status",
      stepId: ctx.stepId,
      argv: statusArgv,
      creditCap: null,
    });
    const parsedJson = tryParseJson(cliRes.stdout) ?? tryParseJson(cliRes.stderr);

    // Branch 3a: Status lookup failed/disconnected/unparseable -> NEVER assume refund -> freeze in reconciling!
    if (cliRes.exitCode !== 0 || !parsedJson || detectDisconnectOutput(cliRes, parsedJson)) {
      const msg = `取消前核查原远端视频任务 ${remoteLookupId} 失败或断线，绝不假设已退款！已转入待对账（reconciling）并冻结预留，请核对原任务或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）核实。`;
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId,
        durationSeconds,
        resolution,
        aspectRatio,
        remoteId: remoteLookupId,
        remoteStage: "unknown",
        inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
        chargeBasis: "unsettled_unknown",
        chargeEvidence: "取消时无法核实远端是否扣费，预留保持冻结（绝不假设已退款）",
        status: "reconciling",
        blockedCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        blockedReason: msg,
        incrementReconcileCount: true,
        nowIso,
      });
      return {
        attempted: true,
        cancellable: false,
        confirmed: false,
        possibleCharge: true,
        requiresReconcile: true,
        reconcileCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: msg,
      };
    }

    const actualRemoteId =
      (typeof parsedJson.remote_id === "string" && parsedJson.remote_id.trim()) ||
      (typeof parsedJson.video_id === "string" && parsedJson.video_id.trim()) ||
      remoteLookupId;
    const remoteStage = parseRemoteStage(parsedJson.state ?? parsedJson.status);

    // Branch 1: Remote EXPLICITLY confirms never accepted OR cancelled with full non-charge/refund!
    if (isRemoteConfirmedNotCharged(parsedJson)) {
      const msg = `取消前已核实原远端视频任务 ${actualRemoteId}：远端明确证实从未受理或已全额取消未扣费（not_charged），允许安全释放预留。`;
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId,
        durationSeconds,
        resolution,
        aspectRatio,
        remoteId: actualRemoteId,
        remoteStage: "cancelled_not_charged",
        actualCredits: 0,
        videoCountCharged: 0,
        chargeBasis: "not_charged",
        chargeEvidence: "取消前先查远端证实未扣费（not_charged），已释放全部预留",
        status: "cancelled_not_charged",
        blockedCode: null,
        blockedReason: null,
        incrementReconcileCount: true,
        nowIso,
      });
      return {
        attempted: true,
        cancellable: true,
        confirmed: true,
        possibleCharge: false,
        actualCosts: [
          {
            platform: "flow",
            unitKey: "flow_credits",
            actualMinor: 0,
            basis: "actual_verified",
          },
          {
            platform: "flow",
            unitKey: "video_count",
            actualMinor: 0,
            basis: "actual_verified",
          },
        ],
        message: msg,
      };
    }

    // Branch 2: Remote ALREADY completed & charged -> settle ONCE and archive original video artifact so credits aren't wasted!
    if (remoteStage === "ready") {
      const remoteArtifactRef =
        (typeof parsedJson.remote_artifact_ref === "string" &&
          parsedJson.remote_artifact_ref.trim()) ||
        (typeof parsedJson.artifact_ref === "string" && parsedJson.artifact_ref.trim()) ||
        `${actualRemoteId}#video-${String(seq.itemIndex).padStart(2, "0")}`;

      const dlRes = await this.fetchOriginalVideoBytes({
        stepId: ctx.stepId,
        remoteArtifactRef,
      });

      const reservedFlowEntry = ctx.reservedCosts.find(
        (c) => c.platform === "flow" && c.unitKey === "flow_credits",
      );
      const reservedCredits = Math.max(0, reservedFlowEntry?.minorUnits ?? 0);
      const actualCreditsRaw =
        asNonNegNumber(parsedJson.actual_credits) ??
        asNonNegNumber(parsedJson.credits_spent) ??
        asNonNegNumber(parsedJson.credits);
      const settlementSource: "platform_verified" | "estimated" =
        parsedJson.settlement_source === "estimated" || actualCreditsRaw === null
          ? "estimated"
          : "platform_verified";
      const creditPool =
        normalizePoolFromCli(parsedJson.credit_pool ?? parsedJson.pool) ??
        ctx.step.creditPool ??
        existingItem?.creditPool ??
        "daily_flow_credits";
      const chargeInfo = buildVideoChargeEvidence({
        actualCredits: actualCreditsRaw,
        reservedCredits,
        creditCap: existingItem?.creditCapPassed ?? reservedCredits,
        creditPool,
        settlementSource,
      });

      const videoBytes = dlRes.ok ? dlRes.bytes : new Uint8Array(0);
      const inspection = dlRes.ok
        ? inspectFlowVideoBytes(videoBytes, {
            expectedSha256: dlRes.expectedSha256,
            expectedSizeBytes: dlRes.expectedSizeBytes,
          })
        : this.buildDownloadFailedInspection(remoteArtifactRef, dlRes.reason);

      const ext = inspection.format === "webm" ? "webm" : "mp4";
      const paddedIdx = String(seq.itemIndex).padStart(2, "0");
      const jobOutRow = this.db
        .getConnection()
        .prepare("SELECT output_dir FROM jobs WHERE job_id = ?")
        .get(ctx.jobId) as { output_dir?: string } | undefined;
      const outputDir = normalizeRelativeDir(jobOutRow?.output_dir ?? "AIHub/outputs");
      const relPath = `${outputDir}/${ctx.jobId}/${ctx.stepId}/flow-video-${paddedIdx}.${ext}`;

      const cancelMode: FlowVideoInputMode = validated.ok
        ? validated.params.videoInputMode
        : existingItem?.videoInputMode ?? DEFAULT_FLOW_VIDEO_INPUT_MODE;
      const cancelSpecKey = validated.ok
        ? validated.params.specKey
        : existingItem?.specKey ||
          computeFlowVideoSpecKey({
            modelId,
            durationSeconds,
            resolution,
            aspectRatio,
            videoInputMode: cancelMode,
          });
      this.recordInspectionIntoLedger({
        ctx: { jobId: ctx.jobId, stepId: ctx.stepId, projectId: ctx.projectId },
        seq,
        params: {
          modelId,
          durationSeconds,
          resolution,
          aspectRatio,
          count: 1,
          prompt: null,
          quoteSignature: cancelSpecKey,
          videoInputMode: cancelMode,
          specKey: cancelSpecKey,
          referenceAssetPaths: validated.ok ? validated.params.referenceAssetPaths : [],
        },
        refLabels: existingItem?.referenceImageLabels ?? [],
        creditPool: String(creditPool),
        creditCap: existingItem?.creditCapPassed ?? reservedCredits,
        actualCredits: actualCreditsRaw,
        chargeInfo,
        remoteId: actualRemoteId,
        remoteArtifactRef,
        relPath,
        inspection,
        nowIso,
      });

      const draft = this.buildArtifactDraft({
        seq,
        modelId,
        durationSeconds,
        resolution,
        relPath,
        remoteId: actualRemoteId,
        remoteArtifactRef,
        videoBytes,
        inspection,
      });

      return {
        attempted: true,
        cancellable: true,
        confirmed: true,
        possibleCharge: true,
        alreadyCompletedRemotely: true,
        settlementSource,
        actualCosts: chargeInfo.actualCosts,
        artifacts: [draft],
        message: `取消前核查发现远端视频任务 ${actualRemoteId} 已完成并发生扣用（${chargeInfo.chargeEvidence}），已按实际扣用单次结算并归档原视频产物（避免白花积分拿不到文件），所有后续未提交步骤已取消。`,
      };
    }

    // Branch 3b: Remote STILL queued/rendering, OR failed/cancelled WITHOUT confirmed non-charge -> freeze in reconciling!
    const stageDesc =
      remoteStage === "queued" || remoteStage === "generating" || remoteStage === "rendering"
        ? `远端仍在「${FLOW_VIDEO_REMOTE_STAGE_LABELS[remoteStage]}」`
        : "远端扣费/退款状态仍未决";
    const msg = `取消已阻止后续步骤，但先查原远端视频任务 ${actualRemoteId} 发现${stageDesc}，绝不假设已退款！已保持待对账（reconciling）与预留冻结（重投生成次数 0），请稍后核对原任务或访问 Flow 官方活动页（${FLOW_OFFICIAL_URL}）。`;

    this.ledger.upsertItem({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      projectId: ctx.projectId,
      itemIndex: seq.itemIndex,
      totalItems: seq.totalItems,
      modelId,
      durationSeconds,
      resolution,
      aspectRatio,
      remoteId: actualRemoteId,
      remoteStage,
      remoteProgressPercent: asNonNegNumber(parsedJson.progress_percent ?? parsedJson.progress),
      inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
      chargeBasis: "unsettled_unknown",
      chargeEvidence: `取消后${stageDesc}，预留保持冻结（绝不盲目退回预留）`,
      status: "reconciling",
      blockedCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      blockedReason: msg,
      incrementReconcileCount: true,
      nowIso,
    });

    return {
      attempted: true,
      cancellable: false,
      confirmed: false,
      possibleCharge: true,
      requiresReconcile: true,
      reconcileCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      message: msg,
    };
  }

  async lookupRemoteAttempt(
    ctx: RemoteAttemptLookupContext,
  ): Promise<RemoteAttemptLookupResult> {
    this.stats.lookupCalls += 1;
    const nowIso = this.now().toISOString();
    const seq = this.resolveItemSequenceMeta(ctx.jobId, ctx.step);
    const validated = validateFlowVideoStepParams(ctx.step);
    const modelId = validated.ok ? validated.params.modelId : DEFAULT_FLOW_VIDEO_MODEL;
    const durationSeconds = validated.ok
      ? validated.params.durationSeconds
      : DEFAULT_FLOW_VIDEO_DURATION_SECONDS;
    const resolution = validated.ok ? validated.params.resolution : DEFAULT_FLOW_VIDEO_RESOLUTION;
    const aspectRatio = validated.ok ? validated.params.aspectRatio : DEFAULT_FLOW_VIDEO_ASPECT_RATIO;
    const existingItem = this.ledger.getItem(ctx.jobId, ctx.stepId);
    const remoteLookupId =
      ctx.remoteRef ??
      existingItem?.remoteId ??
      ctx.expectedRemoteRef ??
      `flow_vid_${ctx.attemptId.slice(-8)}`;

    const statusArgv = buildFlowVideoStatusArgv({
      remoteId: remoteLookupId,
      idempotencyToken: ctx.idempotencyToken,
    });
    const cliRes = await this.runFlowVideoCli({
      action: "video_status",
      stepId: ctx.stepId,
      argv: statusArgv,
      creditCap: null,
    });

    const parsedJson = tryParseJson(cliRes.stdout) ?? tryParseJson(cliRes.stderr);
    const issue = classifyFlowCommandIssue(cliRes);

    if (issue.kind === "verification_required") {
      this.challengeLockoutReason = issue.detail;
      return {
        state: "unknown",
        remoteTaskId: remoteLookupId,
        note: `查询原视频任务状态时触发人机验证，已停止重试，请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）核对。`,
      };
    }

    if (cliRes.exitCode !== 0 || !parsedJson || detectDisconnectOutput(cliRes, parsedJson)) {
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId,
        durationSeconds,
        resolution,
        aspectRatio,
        remoteId: remoteLookupId,
        remoteStage: "unknown",
        inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
        chargeBasis: "unsettled_unknown",
        chargeEvidence: `对账查询暂未确认远端状态，预留保持冻结（重投 0 次）`,
        status: "reconciling",
        incrementReconcileCount: true,
        nowIso,
      });
      return {
        state: "unknown",
        remoteTaskId: remoteLookupId,
        note: `暂无法确认远端视频任务 ${remoteLookupId} 的状态，绝不假设已退款；保持待对账与预留冻结（重投次数 0）。`,
      };
    }

    const actualRemoteId =
      (typeof parsedJson.remote_id === "string" && parsedJson.remote_id.trim()) ||
      (typeof parsedJson.video_id === "string" && parsedJson.video_id.trim()) ||
      (typeof parsedJson.media_id === "string" && parsedJson.media_id.trim()) ||
      remoteLookupId;
    const remoteStage = parseRemoteStage(parsedJson.state ?? parsedJson.status);
    const progress = asNonNegNumber(parsedJson.progress_percent ?? parsedJson.progress);

    // 1. Still queued / generating / rendering
    if (
      remoteStage === "queued" ||
      remoteStage === "generating" ||
      remoteStage === "rendering"
    ) {
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId,
        durationSeconds,
        resolution,
        aspectRatio,
        remoteId: actualRemoteId,
        remoteStage,
        remoteProgressPercent: progress !== null ? Math.round(progress) : null,
        inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
        chargeBasis: "unsettled_unknown",
        chargeEvidence: `远端原视频任务 ${actualRemoteId} 处于「${FLOW_VIDEO_REMOTE_STAGE_LABELS[remoteStage]}」${
          progress !== null ? `（${Math.round(progress)}%）` : ""
        }，预留保持冻结（重投 0 次）`,
        status: "reconciling",
        incrementReconcileCount: true,
        nowIso,
      });
      return {
        state: "found_running",
        remoteTaskId: actualRemoteId,
        note: `远端原视频任务 ${actualRemoteId} 仍处于「${FLOW_VIDEO_REMOTE_STAGE_LABELS[remoteStage]}」，预留保持冻结（重投 0 次）。`,
      };
    }

    // 2. Confirmed never submitted OR cancelled with explicit non-charge -> safe to release reservation!
    if (isRemoteConfirmedNotCharged(parsedJson)) {
      const isRenderFailNoCharge = remoteStage === "failed";
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId,
        durationSeconds,
        resolution,
        aspectRatio,
        remoteId: actualRemoteId,
        remoteStage: isRenderFailNoCharge ? "failed" : "cancelled_not_charged",
        actualCredits: 0,
        videoCountCharged: 0,
        chargeBasis: "not_charged",
        chargeEvidence: isRenderFailNoCharge
          ? "远端渲染失败且明确证实未扣费（not_charged），已允许释放预留"
          : "远端明确证实从未受理或已全额取消未扣费（not_charged），已允许释放预留",
        status: isRenderFailNoCharge ? "failed" : "cancelled_not_charged",
        blockedCode: null,
        blockedReason: null,
        incrementReconcileCount: true,
        nowIso,
      });
      return {
        state: "confirmed_not_submitted",
        note: `远端已核实视频任务 ${actualRemoteId} 未产生扣费（not_charged），现已安全释放预留。`,
      };
    }

    // 3. Remote render failed WITHOUT non-charge confirmation -> keep frozen unless verified charge!
    if (remoteStage === "failed") {
      const failReason = sanitizeDisplayText(
        (typeof parsedJson.error === "string" && parsedJson.error.trim()) ||
          "远端视频渲染失败",
        180,
      );
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId,
        durationSeconds,
        resolution,
        aspectRatio,
        remoteId: actualRemoteId,
        remoteStage: "failed",
        inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
        chargeBasis: "unsettled_unknown",
        chargeEvidence: `远端渲染失败（${failReason}），扣费/退款状态未获平台证实，预留继续冻结`,
        status: "reconciling",
        blockedCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        blockedReason: `远端视频 ${actualRemoteId} 渲染失败且退款状态未明，请前往 Flow 官方网页核对。`,
        incrementReconcileCount: true,
        nowIso,
      });
      return {
        state: "unknown",
        remoteTaskId: actualRemoteId,
        note: `远端视频 ${actualRemoteId} 渲染失败（${failReason}）且未证实是否已退还积分，绝不假设已退款；预留保持冻结，请访问 Flow 官方活动页（${FLOW_OFFICIAL_URL}）核对。`,
      };
    }

    // 4. Remote succeeded / ready -> fetch ONLY original video via media download & verify MP4/WebM container!
    if (remoteStage === "ready") {
      const remoteArtifactRef =
        (typeof parsedJson.remote_artifact_ref === "string" &&
          parsedJson.remote_artifact_ref.trim()) ||
        (typeof parsedJson.artifact_ref === "string" && parsedJson.artifact_ref.trim()) ||
        `${actualRemoteId}#video-${String(seq.itemIndex).padStart(2, "0")}`;

      const dlRes = await this.fetchOriginalVideoBytes({
        stepId: ctx.stepId,
        remoteArtifactRef,
      });

      const reservedFlowEntry = ctx.reservedCosts.find(
        (c) => c.platform === "flow" && c.unitKey === "flow_credits",
      );
      const reservedCredits = Math.max(0, reservedFlowEntry?.minorUnits ?? 0);
      const actualCreditsRaw =
        asNonNegNumber(parsedJson.actual_credits) ??
        asNonNegNumber(parsedJson.credits_spent) ??
        asNonNegNumber(parsedJson.credits);
      const settlementSource: "platform_verified" | "estimated" =
        parsedJson.settlement_source === "estimated" || actualCreditsRaw === null
          ? "estimated"
          : "platform_verified";
      const creditPool =
        normalizePoolFromCli(parsedJson.credit_pool ?? parsedJson.pool) ??
        ctx.step.creditPool ??
        existingItem?.creditPool ??
        "daily_flow_credits";
      const chargeInfo = buildVideoChargeEvidence({
        actualCredits: actualCreditsRaw,
        reservedCredits,
        creditCap: existingItem?.creditCapPassed ?? reservedCredits,
        creditPool,
        settlementSource,
      });

      const videoBytes = dlRes.ok ? dlRes.bytes : new Uint8Array(0);
      const inspection = dlRes.ok
        ? inspectFlowVideoBytes(videoBytes, {
            expectedSha256: dlRes.expectedSha256,
            expectedSizeBytes: dlRes.expectedSizeBytes,
          })
        : this.buildDownloadFailedInspection(remoteArtifactRef, dlRes.reason);

      const ext = inspection.format === "webm" ? "webm" : "mp4";
      const paddedIdx = String(seq.itemIndex).padStart(2, "0");
      const relPath = `${normalizeRelativeDir(ctx.outputDir)}/${ctx.jobId}/${ctx.stepId}/flow-video-${paddedIdx}.${ext}`;

      const lookupMode: FlowVideoInputMode = validated.ok
        ? validated.params.videoInputMode
        : existingItem?.videoInputMode ?? DEFAULT_FLOW_VIDEO_INPUT_MODE;
      const lookupSpecKey = validated.ok
        ? validated.params.specKey
        : existingItem?.specKey ||
          computeFlowVideoSpecKey({
            modelId,
            durationSeconds,
            resolution,
            aspectRatio,
            videoInputMode: lookupMode,
          });
      this.recordInspectionIntoLedger({
        ctx: { jobId: ctx.jobId, stepId: ctx.stepId, projectId: ctx.projectId },
        seq,
        params: {
          modelId,
          durationSeconds,
          resolution,
          aspectRatio,
          count: 1,
          prompt: null,
          quoteSignature: lookupSpecKey,
          videoInputMode: lookupMode,
          specKey: lookupSpecKey,
          referenceAssetPaths: validated.ok ? validated.params.referenceAssetPaths : [],
        },
        refLabels: existingItem?.referenceImageLabels ?? [],
        creditPool: String(creditPool),
        creditCap: existingItem?.creditCapPassed ?? reservedCredits,
        actualCredits: actualCreditsRaw,
        chargeInfo,
        remoteId: actualRemoteId,
        remoteArtifactRef,
        relPath,
        inspection,
        incrementReconcileCount: true,
        nowIso,
      });

      const draft = this.buildArtifactDraft({
        seq,
        modelId,
        durationSeconds,
        resolution,
        relPath,
        remoteId: actualRemoteId,
        remoteArtifactRef,
        videoBytes,
        inspection,
      });

      return {
        state: "found_succeeded",
        remoteTaskId: actualRemoteId,
        settlementSource,
        actualCosts: chargeInfo.actualCosts,
        artifacts: [draft],
        note: `已按原远端视频编号 ${actualRemoteId} 找回并只拉取原视频文件（重投生成次数 0）。`,
      };
    }

    this.ledger.upsertItem({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      projectId: ctx.projectId,
      itemIndex: seq.itemIndex,
      totalItems: seq.totalItems,
      modelId,
      durationSeconds,
      resolution,
      aspectRatio,
      remoteId: actualRemoteId,
      remoteStage: "unknown",
      inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
      chargeBasis: "unsettled_unknown",
      chargeEvidence: `远端视频任务 ${actualRemoteId} 状态仍未明朗，预留保持冻结（重投 0 次）`,
      status: "reconciling",
      incrementReconcileCount: true,
      nowIso,
    });
    return {
      state: "unknown",
      remoteTaskId: actualRemoteId,
      note: `远端视频任务 ${actualRemoteId} 状态仍未明朗，绝不假设已退款；保持待对账并冻结预留（重投次数 0）。`,
    };
  }

  /**
   * Zero-regeneration original video redownload (`media download` ONLY!):
   * Verifies real MP4/WebM container openability, byte length, and SHA-256 before returning bytes
   * for atomic `.part` -> verify -> `fs.renameSync` materialization.
   */
  async downloadRemoteArtifact(
    ctx: RemoteArtifactDownloadContext,
  ): Promise<RemoteArtifactDownloadResult> {
    const dlRes = await this.fetchOriginalVideoBytes({
      stepId: ctx.stepId,
      remoteArtifactRef: ctx.remoteArtifactRef,
    });

    if (!dlRes.ok) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: dlRes.reason,
        nextAction: `请稍后再次执行视频补下载（redownload_artifact），或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）手动下载 ${ctx.remoteArtifactRef}。`,
      };
    }

    const existingItem = this.ledger.getItem(ctx.jobId, ctx.stepId);
    const inspection = inspectFlowVideoBytes(dlRes.bytes, {
      expectedSizeBytes: dlRes.expectedSizeBytes,
      expectedSha256: dlRes.expectedSha256,
    });

    const nowIso = this.now().toISOString();

    if (!inspection.ok) {
      if (existingItem) {
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: existingItem.itemIndex,
          totalItems: existingItem.totalItems,
          modelId: existingItem.modelId,
          durationSeconds: existingItem.durationSeconds,
          resolution: existingItem.resolution,
          aspectRatio: existingItem.aspectRatio,
          sizeBytes: inspection.sizeBytes,
          sha256: inspection.sha256,
          containerFormat: inspection.format,
          openable: inspection.openable,
          lengthOk: inspection.lengthOk,
          digestOk: inspection.digestOk,
          containerSummary: inspection.summary,
          status: "redownload_needed",
          blockedCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          blockedReason: inspection.summary,
          nowIso,
        });
      }
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: `补下载原视频（${ctx.remoteArtifactRef}）未通过容器/长度/SHA-256 校验（重新生成次数 0）：${inspection.summary}`,
        nextAction: "已拒绝写入损坏视频文件；请稍后仅重试补下载或前往 Flow 官网核查。",
      };
    }

    if (existingItem) {
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: existingItem.itemIndex,
        totalItems: existingItem.totalItems,
        modelId: existingItem.modelId,
        durationSeconds: existingItem.durationSeconds,
        resolution: existingItem.resolution,
        aspectRatio: existingItem.aspectRatio,
        remoteId: existingItem.remoteId ?? ctx.remoteRef,
        remoteArtifactRef: ctx.remoteArtifactRef,
        remoteStage: "ready",
        relativePath: ctx.relativePath,
        containerFormat: inspection.format,
        mimeType: inspection.mimeType,
        sizeBytes: inspection.sizeBytes,
        sha256: inspection.sha256,
        openable: inspection.openable,
        lengthOk: inspection.lengthOk,
        digestOk: inspection.digestOk,
        containerSummary: `补下载核验通过（重新生成次数 0）：${inspection.summary}`,
        status: "completed",
        blockedCode: null,
        blockedReason: null,
        incrementRedownloadCount: true,
        nowIso,
      });
    }

    return {
      ok: true,
      contentBytes: dlRes.bytes,
      expectedSizeBytes: inspection.sizeBytes,
      expectedSha256: inspection.sha256,
      note: `已仅通过 media download 补取原远端视频 ${ctx.remoteArtifactRef} 并通过 ${inspection.format.toUpperCase()} 容器/长度/SHA-256 核验（重新生成次数 0）。`,
    };
  }

  private buildAbortedOutcome(
    ctx: StepExecutionContext,
    params: ValidatedFlowVideoParams,
    seq: { itemIndex: number; totalItems: number },
    remoteId: string | null,
  ): StepExecutionOutcome {
    const abortReason = ctx.signal?.reason as
      | {
          kind?: string;
          reason?: string;
          confirmed?: boolean;
          possibleCharge?: boolean;
          actualCosts?: StepActualCostItem[];
        }
      | undefined;
    if (abortReason?.kind === "reconciling") {
      return {
        outcome: "unknown_submission",
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        remoteRef: remoteId ?? ctx.expectedRemoteRef,
        reason:
          abortReason.reason ??
          `第 ${seq.itemIndex}/${seq.totalItems} 条视频（${params.modelId}）在取消/中断时无法证实已退款，已保持待对账与预留冻结。`,
        nextAction: `请调用 hub_control(action='reconcile') 核对原任务或访问 Flow 官方网页（${FLOW_OFFICIAL_URL}）。`,
      };
    }
    return {
      outcome: "cancelled",
      remoteRef: remoteId,
      confirmed: abortReason?.confirmed ?? false,
      possibleCharge: abortReason?.possibleCharge ?? true,
      actualCosts: abortReason?.actualCosts,
      reason:
        abortReason?.reason ??
        `视频步骤（${params.modelId}）已收到中断信号。`,
    };
  }

  private handleRemoteRenderFailure(params: {
    ctx: StepExecutionContext;
    seq: { itemIndex: number; totalItems: number };
    validated: ValidatedFlowVideoParams;
    creditPool: string;
    creditCap: number;
    remoteId: string;
    json: Record<string, unknown>;
  }): StepExecutionOutcome {
    const nowIso = this.now().toISOString();
    const errDetail = sanitizeDisplayText(
      (typeof params.json.error === "string" && params.json.error.trim()) ||
        (typeof params.json.failure_reason === "string" && params.json.failure_reason.trim()) ||
        "远端视频渲染失败",
      180,
    );

    // Subcase A: Remote explicitly confirmed NOT charged on render failure -> settle 0 & release reserve
    if (isRemoteConfirmedNotCharged(params.json)) {
      const reason = `Flow 远端视频渲染失败（${params.remoteId} · ${errDetail}）；平台已明确证实未扣费（not_charged），预留将安全释放。`;
      this.ledger.upsertItem({
        jobId: params.ctx.jobId,
        stepId: params.ctx.stepId,
        projectId: params.ctx.projectId,
        itemIndex: params.seq.itemIndex,
        totalItems: params.seq.totalItems,
        modelId: params.validated.modelId,
        durationSeconds: params.validated.durationSeconds,
        resolution: params.validated.resolution,
        aspectRatio: params.validated.aspectRatio,
        creditPool: params.creditPool,
        creditCapPassed: params.creditCap,
        actualCredits: 0,
        videoCountCharged: 0,
        chargeBasis: "not_charged",
        chargeEvidence: "远端渲染失败，平台证实未扣费（0 积分，0 条）",
        remoteId: params.remoteId,
        remoteStage: "failed",
        status: "failed",
        blockedCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        blockedReason: reason,
        nowIso,
      });
      return {
        outcome: "failed_after_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        remoteRef: params.remoteId,
        actualCosts: [
          { platform: "flow", unitKey: "flow_credits", actualMinor: 0, basis: "actual_verified" },
          { platform: "flow", unitKey: "video_count", actualMinor: 0, basis: "actual_verified" },
        ],
        reason,
        nextAction: "远端渲染失败且已证实未扣费，可调整提示词或参数后重新规划提交。",
      };
    }

    // Subcase B: Remote confirmed actual credits spent despite render error -> settle verified charge once
    const actualCreditsRaw =
      asNonNegNumber(params.json.actual_credits) ??
      asNonNegNumber(params.json.credits_spent);
    if (actualCreditsRaw !== null && actualCreditsRaw > 0) {
      const reason = `Flow 远端视频渲染失败（${params.remoteId} · ${errDetail}），平台实测已扣用 ${actualCreditsRaw} 积分（已单次结算，不自动重投）。`;
      this.ledger.upsertItem({
        jobId: params.ctx.jobId,
        stepId: params.ctx.stepId,
        projectId: params.ctx.projectId,
        itemIndex: params.seq.itemIndex,
        totalItems: params.seq.totalItems,
        modelId: params.validated.modelId,
        durationSeconds: params.validated.durationSeconds,
        resolution: params.validated.resolution,
        aspectRatio: params.validated.aspectRatio,
        creditPool: params.creditPool,
        creditCapPassed: params.creditCap,
        actualCredits: actualCreditsRaw,
        videoCountCharged: 1,
        chargeBasis: "actual_verified",
        chargeEvidence: `远端渲染失败，平台实测已扣用 ${actualCreditsRaw} 积分 + 1 条`,
        remoteId: params.remoteId,
        remoteStage: "failed",
        status: "failed",
        blockedCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        blockedReason: reason,
        nowIso,
      });
      return {
        outcome: "failed_after_submit",
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        remoteRef: params.remoteId,
        actualCosts: [
          {
            platform: "flow",
            unitKey: "flow_credits",
            actualMinor: actualCreditsRaw,
            basis: "actual_verified",
          },
          { platform: "flow", unitKey: "video_count", actualMinor: 1, basis: "actual_verified" },
        ],
        reason,
        nextAction: `请前往 Flow 官方活动页（${FLOW_OFFICIAL_URL}）核对失败任务的扣用明细。`,
      };
    }

    // Subcase C: Render failed AND charge/refund status NOT confirmed -> NEVER assume refunded -> reconciling!
    const reason = `Flow 远端视频渲染失败（${params.remoteId} · ${errDetail}），但平台尚未证实是否退还积分！绝不假设已退款，已冻结预留进入待对账（reconciling）。`;
    this.ledger.upsertItem({
      jobId: params.ctx.jobId,
      stepId: params.ctx.stepId,
      projectId: params.ctx.projectId,
      itemIndex: params.seq.itemIndex,
      totalItems: params.seq.totalItems,
      modelId: params.validated.modelId,
      durationSeconds: params.validated.durationSeconds,
      resolution: params.validated.resolution,
      aspectRatio: params.validated.aspectRatio,
      creditPool: params.creditPool,
      creditCapPassed: params.creditCap,
      remoteId: params.remoteId,
      remoteStage: "failed",
      inFlightRiskNote: FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE,
      chargeBasis: "unsettled_unknown",
      chargeEvidence: "远端渲染失败且扣费/退款未证实，预留保持冻结（绝不假设已退款）",
      status: "reconciling",
      blockedCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      blockedReason: reason,
      nowIso,
    });
    return {
      outcome: "unknown_submission",
      code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
      remoteRef: params.remoteId,
      reason,
      nextAction: `请通过 hub_control(action='reconcile') 复核原任务，或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）确认是否扣费。`,
    };
  }

  private finalizeReadyVideoOutcome(params: {
    ctx: StepExecutionContext;
    seq: { itemIndex: number; totalItems: number };
    validated: ValidatedFlowVideoParams;
    refLabels: string[];
    creditPool: string;
    reservedCredits: number;
    creditCap: number;
    remoteId: string;
    remoteArtifactRef: string;
    json: Record<string, unknown>;
    videoBytes: Uint8Array;
    expectedSha256: string | null;
    expectedSizeBytes: number | null;
  }): StepExecutionOutcome {
    const actualCreditsRaw =
      asNonNegNumber(params.json.actual_credits) ??
      asNonNegNumber(params.json.credits_spent) ??
      asNonNegNumber(params.json.credits);
    const settlementSource: "platform_verified" | "estimated" =
      params.json.settlement_source === "estimated" || actualCreditsRaw === null
        ? "estimated"
        : "platform_verified";
    const chargeInfo = buildVideoChargeEvidence({
      actualCredits: actualCreditsRaw,
      reservedCredits: params.reservedCredits,
      creditCap: params.creditCap,
      creditPool: params.creditPool,
      settlementSource,
    });

    const inspection = inspectFlowVideoBytes(params.videoBytes, {
      expectedSizeBytes: params.expectedSizeBytes,
      expectedSha256: params.expectedSha256,
    });

    const ext = inspection.format === "webm" ? "webm" : "mp4";
    const paddedIdx = String(params.seq.itemIndex).padStart(2, "0");
    const relPath = `${normalizeRelativeDir(params.ctx.outputDir)}/${params.ctx.jobId}/${
      params.ctx.stepId
    }/flow-video-${paddedIdx}.${ext}`;
    const finishIso = this.now().toISOString();

    this.recordInspectionIntoLedger({
      ctx: params.ctx,
      seq: params.seq,
      params: params.validated,
      refLabels: params.refLabels,
      creditPool: params.creditPool,
      creditCap: params.creditCap,
      actualCredits: actualCreditsRaw,
      chargeInfo,
      remoteId: params.remoteId,
      remoteArtifactRef: params.remoteArtifactRef,
      relPath,
      inspection,
      nowIso: finishIso,
    });

    const draft = this.buildArtifactDraft({
      seq: params.seq,
      modelId: params.validated.modelId,
      durationSeconds: params.validated.durationSeconds,
      resolution: params.validated.resolution,
      relPath,
      remoteId: params.remoteId,
      remoteArtifactRef: params.remoteArtifactRef,
      videoBytes: params.videoBytes,
      inspection,
    });

    const summary = inspection.ok
      ? `Flow 第 ${params.seq.itemIndex}/${params.seq.totalItems} 条视频生成并核验通过（${params.validated.modelId} · ${params.validated.durationSeconds}s · ${params.validated.resolution} · 远端 ${params.remoteId} · ${inspection.format.toUpperCase()} ${inspection.sizeBytes} B · SHA-256 ${inspection.shortSha256} · ${chargeInfo.chargeEvidence}）。`
      : `Flow 第 ${params.seq.itemIndex}/${params.seq.totalItems} 条视频远端已就绪（${params.remoteId}），但本地容器/长度/SHA-256 核验未通过：${inspection.summary}（已保留远端编号，仅补下载原视频，重新生成次数 = 0）。`;

    return {
      outcome: "succeeded",
      remoteRef: params.remoteId,
      actualCosts: chargeInfo.actualCosts,
      settlementSource,
      artifacts: [draft],
      summary,
    };
  }

  private async fetchOriginalVideoBytes(params: {
    stepId: string;
    remoteArtifactRef: string;
    signal?: AbortSignal;
  }): Promise<
    | {
        ok: true;
        bytes: Uint8Array;
        expectedSha256: string | null;
        expectedSizeBytes: number | null;
      }
    | { ok: false; reason: string }
  > {
    this.stats.downloadCalls += 1;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-flow-vid-dl-"));
    const tempOutPath = path.join(tempDir, "video-redownload.part");
    const dlArgv = buildFlowVideoDownloadArgv({
      remoteArtifactRef: params.remoteArtifactRef,
      outputPath: tempOutPath,
    });

    try {
      const cliRes = await this.runFlowVideoCli({
        action: "media_download",
        stepId: params.stepId,
        argv: dlArgv,
        creditCap: null,
        signal: params.signal,
      });

      const parsedJson = tryParseJson(cliRes.stdout) ?? tryParseJson(cliRes.stderr);
      const issue = classifyFlowCommandIssue(cliRes);
      if (issue.kind === "verification_required") {
        this.challengeLockoutReason = issue.detail;
        return {
          ok: false,
          reason: "补下载原视频时触发人机验证，已停止重试，请前往 Flow 官网核对。",
        };
      }
      if (cliRes.exitCode !== 0) {
        const errText = sanitizeDisplayText(
          (typeof parsedJson?.error === "string" ? parsedJson.error : "") ||
            cliRes.stderr ||
            cliRes.errorMessage ||
            `退出码 ${cliRes.exitCode}`,
          160,
        );
        return { ok: false, reason: `原视频补下载失败（重新生成次数 0）：${errText}` };
      }

      const bytes = this.extractDownloadedBytes(parsedJson, tempOutPath);
      const expectedSha256 =
        typeof parsedJson?.expected_sha256 === "string" && parsedJson.expected_sha256.trim()
          ? parsedJson.expected_sha256.trim()
          : null;
      const expectedSizeBytes = asNonNegNumber(parsedJson?.expected_size_bytes);
      return { ok: true, bytes, expectedSha256, expectedSizeBytes };
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  private extractDownloadedBytes(
    parsedJson: Record<string, unknown> | null,
    tempOutPath: string,
  ): Uint8Array {
    if (fs.existsSync(tempOutPath)) {
      return new Uint8Array(fs.readFileSync(tempOutPath));
    }
    if (
      parsedJson &&
      typeof parsedJson.output_path === "string" &&
      fs.existsSync(parsedJson.output_path)
    ) {
      return new Uint8Array(fs.readFileSync(parsedJson.output_path));
    }
    if (
      parsedJson &&
      typeof parsedJson.video_base64 === "string" &&
      parsedJson.video_base64.trim()
    ) {
      return new Uint8Array(Buffer.from(parsedJson.video_base64.trim(), "base64"));
    }
    return new Uint8Array(0);
  }

  private buildDownloadFailedInspection(
    remoteArtifactRef: string,
    reason: string,
  ): FlowVideoInspectionResult {
    const placeholderSha = crypto.createHash("sha256").update(remoteArtifactRef).digest("hex");
    return {
      ok: false,
      format: "unknown",
      mimeType: "video/mp4",
      sizeBytes: 0,
      sha256: placeholderSha,
      shortSha256: placeholderSha.slice(0, 12),
      openable: false,
      lengthOk: false,
      digestOk: false,
      majorBrand: null,
      boxes: [],
      mdatPayloadBytes: 0,
      issues: [reason],
      summary: reason,
    };
  }

  private recordInspectionIntoLedger(params: {
    ctx: { jobId: string; stepId: string; projectId: string };
    seq: { itemIndex: number; totalItems: number };
    params: ValidatedFlowVideoParams;
    refLabels: string[];
    creditPool: string;
    creditCap: number;
    actualCredits: number | null;
    chargeInfo: { chargeBasis: FlowVideoChargeBasis; chargeEvidence: string };
    remoteId: string;
    remoteArtifactRef: string;
    relPath: string;
    inspection: FlowVideoInspectionResult;
    incrementReconcileCount?: boolean;
    nowIso: string;
  }): void {
    const status = params.inspection.ok ? "completed" : "redownload_needed";
    this.ledger.upsertItem({
      jobId: params.ctx.jobId,
      stepId: params.ctx.stepId,
      projectId: params.ctx.projectId,
      itemIndex: params.seq.itemIndex,
      totalItems: params.seq.totalItems,
      modelId: params.params.modelId,
      durationSeconds: params.params.durationSeconds,
      resolution: params.params.resolution,
      aspectRatio: params.params.aspectRatio,
      referenceImageLabels: params.refLabels,
      quoteSignature: params.params.quoteSignature,
      creditPool: params.creditPool,
      creditCapPassed: params.creditCap,
      actualCredits: params.actualCredits,
      videoCountCharged: 1,
      chargeBasis: params.chargeInfo.chargeBasis,
      chargeEvidence: params.chargeInfo.chargeEvidence,
      remoteId: params.remoteId,
      remoteArtifactRef: params.remoteArtifactRef,
      remoteStage: "ready",
      remoteProgressPercent: 100,
      relativePath: params.relPath,
      containerFormat: params.inspection.format,
      mimeType: params.inspection.mimeType,
      sizeBytes: params.inspection.sizeBytes,
      sha256: params.inspection.sha256,
      openable: params.inspection.openable,
      lengthOk: params.inspection.lengthOk,
      digestOk: params.inspection.digestOk,
      containerSummary: params.inspection.summary,
      status,
      blockedCode: params.inspection.ok ? null : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      blockedReason: params.inspection.ok ? null : params.inspection.summary,
      incrementReconcileCount: params.incrementReconcileCount,
      nowIso: params.nowIso,
    });
  }

  private buildArtifactDraft(params: {
    seq: { itemIndex: number; totalItems: number };
    modelId: string;
    durationSeconds: number;
    resolution: string;
    relPath: string;
    remoteId: string;
    remoteArtifactRef: string;
    videoBytes: Uint8Array;
    inspection: FlowVideoInspectionResult;
  }): SimulatedArtifactDraft {
    return {
      kind: "video",
      title: `Flow 视频 #${params.seq.itemIndex}/${params.seq.totalItems}（${params.modelId} · ${params.durationSeconds}s · ${params.resolution}）`,
      relativePath: params.relPath,
      mimeType: params.inspection.mimeType,
      sizeBytes: params.inspection.sizeBytes,
      sha256: params.inspection.sha256,
      verificationStatus: params.inspection.ok ? "verified" : "failed",
      verificationNote: params.inspection.summary,
      remoteRef: params.remoteId,
      remoteArtifactRef: params.remoteArtifactRef,
      contentBytes: params.inspection.ok ? params.videoBytes : undefined,
      isSimulated: this.mode === "simulated",
      inspectionFailure: params.inspection.ok ? undefined : params.inspection.summary,
      containerFormat: params.inspection.format,
      durationSeconds: params.durationSeconds,
      resolution: params.resolution,
    };
  }
}

export interface FlowCombinedStepDriverOptions {
  imageDriver: FlowImageStepDriver;
  videoDriver: FlowVideoStepDriver;
  fallbackDriver?: StepExecutionDriver;
}

/**
 * Combined Flow platform step driver mounted under `CompositeStepDriver.drivers.flow`:
 * - Cleanly routes `flow:generate_image` (and `kind === "image"` redownloads) to `FlowImageStepDriver` (T11).
 * - Cleanly routes `flow:generate_video` (and `kind === "video"` redownloads) to `FlowVideoStepDriver` (T12).
 * - Guarantees 100% fault & degradation isolation: disabling or degrading Flow video NEVER impacts Flow images!
 */
export class FlowCombinedStepDriver implements StepExecutionDriver {
  readonly mode: "simulated" | "real";
  readonly imageDriver: FlowImageStepDriver;
  readonly videoDriver: FlowVideoStepDriver;
  private readonly fallbackDriver?: StepExecutionDriver;

  constructor(options: FlowCombinedStepDriverOptions) {
    this.imageDriver = options.imageDriver;
    this.videoDriver = options.videoDriver;
    this.fallbackDriver = options.fallbackDriver;
    this.mode = options.imageDriver.mode;
  }

  private pickForAction(action?: string): StepExecutionDriver {
    if (action === "flow:generate_video") {
      if (this.videoDriver.isConfigured() || this.videoDriver.isDisabled()) {
        return this.videoDriver;
      }
      return this.fallbackDriver ?? this.videoDriver;
    }
    if (this.imageDriver.isConfigured() || this.imageDriver.isDisabled()) {
      return this.imageDriver;
    }
    return this.fallbackDriver ?? this.imageDriver;
  }

  resolveStepMode(
    _projectId: string,
    step: PlanStepInput,
  ): "simulated" | "real" {
    return this.pickForAction(step.action).mode;
  }

  supportsPerImageExpansionForStep(step: PlanStepInput): boolean {
    if (step.action === "flow:generate_image") {
      return this.imageDriver.supportsPerImageExpansionForStep(step);
    }
    return false;
  }

  supportsPerVideoExpansionForStep(step: PlanStepInput): boolean {
    if (step.action === "flow:generate_video") {
      return this.videoDriver.supportsPerVideoExpansionForStep(step);
    }
    return false;
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    return this.pickForAction(ctx.step.action).quoteStep(ctx);
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    return this.pickForAction(ctx.step.action).executeStep(ctx);
  }

  async cancelStep(ctx: StepCancelContext): Promise<StepCancelResult> {
    const target = this.pickForAction(ctx.step.action);
    if (target.cancelStep) {
      return target.cancelStep(ctx);
    }
    return {
      attempted: false,
      cancellable: false,
      confirmed: false,
      possibleCharge: true,
      message: "当前 Flow 驱动不支持中途取消。",
    };
  }

  async stopRuntime(ctx: RuntimeStopContext): Promise<RuntimeStopResult> {
    if (this.fallbackDriver?.stopRuntime) {
      return this.fallbackDriver.stopRuntime(ctx);
    }
    return {
      confirmed: false,
      possibleCharge: false,
      message: "Flow 不存在云端算力实例停机接口。",
    };
  }

  async lookupRemoteAttempt(ctx: RemoteAttemptLookupContext): Promise<RemoteAttemptLookupResult> {
    const target = this.pickForAction(ctx.step.action);
    if (target.lookupRemoteAttempt) {
      return target.lookupRemoteAttempt(ctx);
    }
    return {
      state: "unknown",
      remoteTaskId: ctx.remoteRef,
      note: "当前 Flow 驱动不支持远端状态查询。",
    };
  }

  async downloadRemoteArtifact(
    ctx: RemoteArtifactDownloadContext,
  ): Promise<RemoteArtifactDownloadResult> {
    const target =
      ctx.kind === "video"
        ? this.pickForAction("flow:generate_video")
        : this.pickForAction("flow:generate_image");
    if (target.downloadRemoteArtifact) {
      return target.downloadRemoteArtifact(ctx);
    }
    return {
      ok: false,
      code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      reason: "当前 Flow 驱动不支持补下载原产物。",
      nextAction: `请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）核对并下载原产物。`,
    };
  }
}

// R16 (#64): Re-export verified gflow-cli 0.124.0 5-dim text-to-video contract driver
// while keeping all 0.2 FlowVideoStepDriver symbols backward-compatible.
export * from "./video-contract-driver.js";
