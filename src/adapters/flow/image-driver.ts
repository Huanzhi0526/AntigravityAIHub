import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PlanStepInput, PolicyEngine } from "../../policy/index.js";
import { resolveAndValidateAttachmentFile } from "../../policy/index.js";
import {
  FLOW_CREDIT_POOL_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type FlowCommandContractSummary,
  type FlowCreditPool,
  type FlowImageChargeBasis,
  type FlowImageQuotaSummary,
  type HubErrorCode,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { SubmissionGuardLedger } from "../../worker/submission-guard.js";
import { assertFlowArgsMatchRealContract } from "./command-contract.js";
import { resolveFlowContractMode } from "./command-selector.js";
import {
  FlowImageQuotaManager,
  buildRealFlowImageArgv,
  getFlowImageModelQuotaRule,
  isFlowImageModelZeroCreditVerified,
  resolveRealGflowImageModelArg,
  verifySavedFlowImage,
} from "./image-quota.js";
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
  ALLOWED_FLOW_ASPECT_RATIOS,
  ALLOWED_FLOW_IMAGE_MODELS,
  DEFAULT_FLOW_ASPECT_RATIO,
  DEFAULT_FLOW_IMAGE_MODEL,
  FLOW_ENV_KEYS,
  FLOW_OFFICIAL_URL,
  GFLOW_DEFAULT_TIMEOUT_MS,
  GFLOW_EXIT_CODE_CREDIT_CAP,
  normalizeFlowImageModelAlias,
} from "./constants.js";
import {
  inspectFlowImageBytes,
  type FlowImageInspectionResult,
} from "./image-inspector.js";
import { FlowImageLedger } from "./image-ledger.js";
import { buildFlowSubprocessEnv } from "./executor.js";
import { DefaultFlowExecutableLocator } from "./locator.js";
import { classifyFlowCommandIssue } from "./parser.js";
import type { FlowCommandResult, FlowExecutableLocator } from "./types.js";

export type FlowImageCliAction =
  | "image_quote"
  | "image_generate"
  | "media_status"
  | "media_download";

export interface FlowImageCommandRequest {
  action: FlowImageCliAction;
  executablePath: string;
  nodeScriptPath?: string;
  argv: readonly string[];
  timeoutMs: number;
  envOverrides?: Record<string, string>;
  signal?: AbortSignal;
  // R14 (#62): When true, validates strictly against R03 real gflow-cli 0.124.0 contract
  realContract?: boolean;
}

export interface FlowImageCommandExecutor {
  run(request: FlowImageCommandRequest): Promise<FlowCommandResult>;
}

export interface FlowImageExecutedCommandLog {
  action: FlowImageCliAction;
  stepId: string;
  argv: string[];
  creditCap: number | null;
  envCreditCap: string | null;
}

export interface FlowImageDriverStats {
  quoteCalls: number;
  generateCalls: number;
  lookupCalls: number;
  downloadCalls: number;
  batchRerunBlockedCount: number;
  creditCapsPassed: Array<{ stepId: string; creditCap: number }>;
  executedCommands: FlowImageExecutedCommandLog[];
  paidApiFallbacks: 0;
  unauthorizedPoolCharges: 0;
  autoTopups: 0;
}

export interface FlowImageStepDriverOptions {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  ledger?: FlowImageLedger;
  locator?: FlowExecutableLocator;
  executor?: FlowImageCommandExecutor;
  managedRootDir?: string;
  cliScriptPath?: string;
  disabled?: boolean;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => Date;
  mode?: "simulated" | "real";
  /**
   * R14 (#62):
   * - `gflow_0_124_0`: Real 0.124.0 0-credit contract (positional prompt, `--out <dir>`, NO `image quote`, NO `--max-credits`/`--pool`/`--item-index`/`--idempotency-key`).
   * - `legacy_0_2` (default for backward-compatibility with existing 0.2 tests).
   */
  contractMode?: "legacy_0_2" | "gflow_0_124_0";
  quotaManager?: FlowImageQuotaManager;
  profile?: string;
  getCommandContract?: () => FlowCommandContractSummary | null;
  ensureCommandContract?: () => Promise<FlowCommandContractSummary | null>;
}

const ALLOWED_MODEL_SET = new Set<string>(ALLOWED_FLOW_IMAGE_MODELS);
const ALLOWED_ASPECT_SET = new Set<string>(ALLOWED_FLOW_ASPECT_RATIOS);
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const SHELL_META_RE = /[;&|`$<>\r\n\u0000-\u001F\u007F]/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const PAID_PROVIDER_TOKEN_RE =
  /(?:gemini[-_]?api|developer[-_]?api|paid[-_]?api|openai|elevenlabs|vertex[-_]?ai|--api-key|dall[-_]?e|midjourney)/i;
const BATCH_RERUN_TOKEN_RE =
  /^(?:run|batch|cli_run|--batch|--resume-batch|--rerun|--rerun-all|--retry-batch)$/i;
const CAP_BYPASS_TOKEN_RE =
  /^(?:--no-max-credits|--ignore-credit-cap|--unlimited|--skip-credit-cap|--force-cap-override)$/i;

const FORBIDDEN_STEP_OVERRIDE_KEYS = new Set([
  "creditCapOverride",
  "credit_cap_override",
  "maxCreditsOverride",
  "max_credits_override",
  "noMaxCredits",
  "no_max_credits",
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

/**
 * Hard anti-batch-rerun guard: explicitly rejects any attempt to invoke whole-batch recovery
 * (such as `gflow run` / `cli_run.py` / `--resume-batch`) to recover a single failed image.
 */
export function assertNoBatchRerunAllowed(attemptedAction: string): never {
  throw new HubError({
    code: HUB_ERROR_CODES.POLICY_CONFLICT,
    message: `严禁使用整批重跑（${sanitizeDisplayText(
      attemptedAction,
      64,
    )}）恢复单张图片失败或失联！已成功图片必须 100% 保留，防止重复生成扣费。`,
    retryable: false,
    possibleCharge: false,
    nextAction:
      "请对失联单张调用 hub_control(action='reconcile') 核对原远端编号，或对损坏单张调用 hub_control(action='redownload_artifact') 仅补下载原图。",
  });
}

/**
 * Strict Flow image CLI command allowlist & safety validator:
 * - Blocks shell metacharacters, URLs, batch reruns, credit-cap bypass flags, and non-Flow providers.
 * - Requires `--provider flow` on ALL commands.
 * - For generation (`image t2i` / `image i2i`), enforces `--count 1` and explicit Hub-computed `--max-credits <N>`.
 */
export function assertFlowImageCommandArgv(argv: readonly string[]): void {
  if (!Array.isArray(argv) || argv.length < 4) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "Flow 图片命令参数不完整，已拒绝执行。",
      retryable: false,
      possibleCharge: false,
      nextAction: "仅允许通过 Hub 白名单构造单张 Flow 图片命令。",
    });
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (SHELL_META_RE.test(token)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "Flow 图片命令包含非法控制字符或 Shell 元字符，已拒绝执行。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除特殊字符后重试。",
      });
    }
    if (URL_SCHEME_RE.test(token)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "Flow 图片命令拒绝接收任意 URL 参数。",
        retryable: false,
        possibleCharge: false,
        nextAction: "仅允许本地已授权素材路径与白名单参数。",
      });
    }
    if (BATCH_RERUN_TOKEN_RE.test(token)) {
      assertNoBatchRerunAllowed(token);
    }
    if (CAP_BYPASS_TOKEN_RE.test(token)) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `严禁绕过 Hub 单次积分硬上限（检测到受禁参数 ${sanitizeDisplayText(token, 48)}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "单次积分上限必须由 Hub 根据有效策略预算计算并强制传入。",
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
        nextAction: "仅允许锁定 --provider flow 渠道执行图片任务。",
      });
    }
  }

  const head = `${argv[0]} ${argv[1]}`;
  const isQuote = head === "image quote";
  const isGenerate = head === "image t2i" || head === "image i2i";
  const isMediaStatus = head === "media status";
  const isMediaDownload = head === "media download";

  if (!isQuote && !isGenerate && !isMediaStatus && !isMediaDownload) {
    throw new HubError({
      code: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
      message: `Flow 图片白名单拒绝未知或受禁子命令「${sanitizeDisplayText(head, 48)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "仅放行 image quote / image t2i / image i2i / media status / media download。",
    });
  }

  // Mandatory Flow-only provider lock
  const providerIdx = argv.indexOf("--provider");
  if (providerIdx === -1 || argv[providerIdx + 1] !== "flow") {
    throw new HubError({
      code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      message: "Flow 图片命令缺少强制渠道锁「--provider flow」或指定了非 Flow 提供方，已硬性拒绝。",
      retryable: false,
      possibleCharge: false,
      nextAction: "仅允许走 Flow 会员渠道，严禁切换至 Gemini API 或第三方付费提供方。",
    });
  }

  if (isGenerate) {
    const countIdx = argv.indexOf("--count");
    if (countIdx === -1 || argv[countIdx + 1] !== "1") {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "Flow 图片生成必须严格按单张（--count 1）逐项执行，严禁单次整批生成。",
        retryable: false,
        possibleCharge: false,
        nextAction: "多张请求必须拆分为逐张独立步骤与独立核价预留。",
      });
    }

    const capIdx = argv.indexOf("--max-credits");
    const capVal = capIdx >= 0 ? argv[capIdx + 1] : undefined;
    if (!capVal || !/^\d+$/.test(capVal)) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: "Flow 图片生成命令缺少由 Hub 计算的非负整数单次积分限额（--max-credits）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "单次积分上限必须由 Hub 计算后强制传入。",
      });
    }
  }
}

export interface ValidatedFlowImageParams {
  modelId: string;
  aspectRatio: string;
  outputWidth: number | null;
  outputHeight: number | null;
  prompt: string | null;
}

export function validateFlowImageStepParams(
  step: PlanStepInput,
): { ok: true; params: ValidatedFlowImageParams } | { ok: false; code: HubErrorCode; reason: string; nextAction: string } {
  // Reject any programmatic attempt to inject creditCapOverride / noMaxCredits / batchRerun
  const rawRecord = step as unknown as Record<string, unknown>;
  for (const forbiddenKey of FORBIDDEN_STEP_OVERRIDE_KEYS) {
    if (rawRecord[forbiddenKey] !== undefined) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        reason: `拒绝非法的覆盖或整批重跑参数（${forbiddenKey}）：单次积分限额仅能由 Hub 计算传入，严禁模型覆盖或整批重投。`,
        nextAction: "请移除覆盖参数，按 Hub 策略预算逐张核价执行。",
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
      nextAction: "仅允许使用 Google Flow 渠道，严禁切换至 Gemini API 或第三方付费服务。",
    };
  }

  // V13 (#33): Normalize UI & Agent model aliases (e.g. "Nano Banana" -> "nano-banana", "Nano Banana Pro" -> "nano-banana-pro")
  const modelId = normalizeFlowImageModelAlias(step.modelId ?? DEFAULT_FLOW_IMAGE_MODEL);
  if (!ALLOWED_MODEL_SET.has(modelId)) {
    const isPaid = PAID_PROVIDER_TOKEN_RE.test(modelId) || /gemini/i.test(modelId);
    return {
      ok: false,
      code: isPaid ? HUB_ERROR_CODES.BILLING_RISK_BLOCKED : HUB_ERROR_CODES.INVALID_INPUT,
      reason: isPaid
        ? `步骤「${step.title}」指定了非 Flow / 疑似付费 API 模型（${sanitizeDisplayText(
            modelId,
            64,
          )}），已硬性拦截（付费 API 回退 = 0）。`
        : `步骤「${step.title}」指定的图片模型「${sanitizeDisplayText(
            modelId,
            64,
          )}」不在 Flow 图片白名单内（允许：${ALLOWED_FLOW_IMAGE_MODELS.join("、")}）。`,
      nextAction: `请选用允许的 Flow 图片模型（如 ${ALLOWED_FLOW_IMAGE_MODELS.slice(0, 4).join(" / ")}）。`,
    };
  }

  const aspectRatio = (step.aspectRatio ?? DEFAULT_FLOW_ASPECT_RATIO).trim();
  if (!ALLOWED_ASPECT_SET.has(aspectRatio)) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.INVALID_INPUT,
      reason: `步骤「${step.title}」指定的输出宽高比「${sanitizeDisplayText(
        aspectRatio,
        24,
      )}」不在允许的 Flow 白名单内（允许：${ALLOWED_FLOW_ASPECT_RATIOS.join("、")}）。`,
      nextAction: "请选择受支持的 Flow 图片宽高比（如 1:1、3:4、16:9）。",
    };
  }

  const outputWidth = step.outputWidth ?? null;
  const outputHeight = step.outputHeight ?? null;
  if (
    (outputWidth !== null && (!Number.isInteger(outputWidth) || outputWidth < 16 || outputWidth > 4096)) ||
    (outputHeight !== null && (!Number.isInteger(outputHeight) || outputHeight < 16 || outputHeight > 4096))
  ) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.INVALID_INPUT,
      reason: `步骤「${step.title}」的输出像素宽高非法（允许整数范围 16–4096）。`,
      nextAction: "请调整输出尺寸参数后重试。",
    };
  }

  const prompt = step.prompt ? sanitizeDisplayText(step.prompt, 400).replace(SHELL_META_RE, " ").trim() : null;

  return {
    ok: true,
    params: {
      modelId,
      aspectRatio,
      outputWidth,
      outputHeight,
      prompt: prompt || null,
    },
  };
}

export function buildFlowImageQuoteArgv(params: {
  modelId: string;
  aspectRatio: string;
  outputWidth?: number | null;
  outputHeight?: number | null;
  creditPool?: FlowCreditPool;
  referencePaths?: readonly string[];
}): string[] {
  const argv = [
    "image",
    "quote",
    "--provider",
    "flow",
    "--model",
    params.modelId,
    "--aspect",
    params.aspectRatio,
    "--count",
    "1",
  ];
  if (params.outputWidth && params.outputHeight) {
    argv.push("--size", `${params.outputWidth}x${params.outputHeight}`);
  }
  if (params.creditPool) {
    argv.push("--pool", params.creditPool);
  }
  for (const refPath of params.referencePaths ?? []) {
    argv.push("--ref", refPath);
  }
  argv.push("--json");
  assertFlowImageCommandArgv(argv);
  return argv;
}

export function buildFlowImageGenerateArgv(params: {
  modelId: string;
  aspectRatio: string;
  outputWidth?: number | null;
  outputHeight?: number | null;
  creditCap: number;
  creditPool?: FlowCreditPool;
  idempotencyToken: string;
  outputPath: string;
  referencePaths?: readonly string[];
  prompt?: string | null;
  itemIndex?: number;
}): string[] {
  const refs = params.referencePaths ?? [];
  const subcommand = refs.length > 0 ? "i2i" : "t2i";
  const safeCap = Math.max(0, Math.floor(params.creditCap));

  const argv = [
    "image",
    subcommand,
    "--provider",
    "flow",
    "--model",
    params.modelId,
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
  if (params.outputWidth && params.outputHeight) {
    argv.push("--size", `${params.outputWidth}x${params.outputHeight}`);
  }
  if (params.creditPool) {
    argv.push("--pool", params.creditPool);
  }
  if (params.itemIndex !== undefined) {
    argv.push("--item-index", String(Math.max(1, Math.floor(params.itemIndex))));
  }
  for (const refPath of refs) {
    argv.push("--ref", refPath);
  }
  if (params.prompt) {
    argv.push("--prompt", params.prompt);
  }
  argv.push("--json");
  assertFlowImageCommandArgv(argv);
  return argv;
}

export function buildFlowMediaStatusArgv(params: {
  remoteId: string;
  idempotencyToken: string;
}): string[] {
  const argv = [
    "media",
    "status",
    "--provider",
    "flow",
    "--id",
    params.remoteId,
    "--idempotency-key",
    params.idempotencyToken,
    "--json",
  ];
  assertFlowImageCommandArgv(argv);
  return argv;
}

export function buildFlowMediaDownloadArgv(params: {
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
  assertFlowImageCommandArgv(argv);
  return argv;
}

/**
 * Controlled Flow image CLI subprocess executor:
 * - Always re-validates `assertFlowImageCommandArgv` before spawning.
 * - Strictly enforces `shell: false`, `windowsHide: true`, timeout, and output bounds.
 * - Supports either a native isolated `gflow` binary or an explicit local Node script harness
 *   configured for offline integration tests (executed via `process.execPath` with `shell: false`).
 */
export class NodeFlowImageCommandExecutor implements FlowImageCommandExecutor {
  private readonly managedRootDir?: string;
  private readonly sourceEnv?: NodeJS.ProcessEnv;

  constructor(options?: { managedRootDir?: string; sourceEnv?: NodeJS.ProcessEnv }) {
    this.managedRootDir = options?.managedRootDir;
    this.sourceEnv = options?.sourceEnv;
  }

  async run(request: FlowImageCommandRequest): Promise<FlowCommandResult> {
    if (request.realContract) {
      assertFlowArgsMatchRealContract(request.argv);
    } else {
      assertFlowImageCommandArgv(request.argv);
    }

    const execBinary = request.nodeScriptPath ? process.execPath : request.executablePath;
    const execArgs = request.nodeScriptPath
      ? [request.nodeScriptPath, ...request.argv]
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
  if (lower === "unknown" || lower === "unverified" || lower === "mixed") {
    return "unknown";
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
      return `上游响应要求改走非 Flow 提供方（${sanitizeDisplayText(provider, 48)}），已硬性拦截（付费 API 回退 = 0）。`;
    }
    if (json.requires_paid_api === true || json.paid_api_fallback === true) {
      return "上游响应提示需要切换至开发者付费 API，已按安全红线硬性拦截（付费 API 回退 = 0）。";
    }
  }
  if (PAID_PROVIDER_TOKEN_RE.test(rawText)) {
    return "检测到上游返回疑似付费 API / 非 Flow 渠道指引，已硬性拦截（付费 API 回退 = 0）。";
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
    const status = typeof json.status === "string" ? json.status.toLowerCase() : "";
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

function buildChargeEvidenceText(params: {
  actualCredits: number | null;
  reservedCredits: number;
  creditCap: number;
  creditPool: string | null;
  settlementSource: "platform_verified" | "estimated";
}): {
  chargeBasis: FlowImageChargeBasis;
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
      chargeEvidence: `无精确账单，按单次限额上界保守估计 ${params.reservedCredits} 积分 + 图片计数 1 张（池：${poolLabel}，限额 ${params.creditCap}）`,
      actualCosts: [
        {
          platform: "flow",
          unitKey: "flow_credits",
          actualMinor: params.reservedCredits,
          basis: "estimated_conservative_settle",
        },
        {
          platform: "flow",
          unitKey: "image_count",
          actualMinor: 1,
          basis: "actual_verified",
        },
      ],
    };
  }

  if (params.actualCredits === 0) {
    return {
      chargeBasis: "zero_credit_counted",
      chargeEvidence: `平台核实 0 积分，已精准扣减并记录图片张数 1 张（池：${poolLabel}，单次限额 ${params.creditCap}）`,
      actualCosts: [
        {
          platform: "flow",
          unitKey: "flow_credits",
          actualMinor: 0,
          basis: "actual_verified",
        },
        {
          platform: "flow",
          unitKey: "image_count",
          actualMinor: 1,
          basis: "actual_verified",
        },
      ],
    };
  }

  return {
    chargeBasis: "actual_verified",
    chargeEvidence: `平台实测扣用 ${params.actualCredits} 积分 + 图片张数 1 张（池：${poolLabel}，Hub 单次限额 ${params.creditCap}）`,
    actualCosts: [
      {
        platform: "flow",
        unitKey: "flow_credits",
        actualMinor: params.actualCredits,
        basis: "actual_verified",
      },
      {
        platform: "flow",
        unitKey: "image_count",
        actualMinor: 1,
        basis: "actual_verified",
      },
    ],
  };
}

export class FlowImageStepDriver implements StepExecutionDriver {
  readonly mode: "simulated" | "real";
  readonly contractMode: "legacy_0_2" | "gflow_0_124_0";
  readonly ledger: FlowImageLedger;
  readonly quotaManager: FlowImageQuotaManager;
  readonly submissionGuard: SubmissionGuardLedger;
  readonly stats: FlowImageDriverStats = {
    quoteCalls: 0,
    generateCalls: 0,
    lookupCalls: 0,
    downloadCalls: 0,
    batchRerunBlockedCount: 0,
    creditCapsPassed: [],
    executedCommands: [],
    paidApiFallbacks: 0,
    unauthorizedPoolCharges: 0,
    autoTopups: 0,
  };

  private readonly db: HubDatabase;
  private readonly policyEngine: PolicyEngine;
  private readonly locator: FlowExecutableLocator;
  private readonly executor: FlowImageCommandExecutor;
  private readonly hasInjectedExecutor: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly explicitDisabled?: boolean;
  private readonly explicitCliScriptPath?: string;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly profile?: string;
  private readonly getCommandContract?: () => FlowCommandContractSummary | null;
  private readonly ensureCommandContract?: () => Promise<FlowCommandContractSummary | null>;
  private challengeLockoutReason: string | null = null;

  constructor(options: FlowImageStepDriverOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine;
    this.ledger = options.ledger ?? new FlowImageLedger(options.db);
    this.now = options.now ?? (() => new Date());
    this.quotaManager =
      options.quotaManager ?? new FlowImageQuotaManager({ db: options.db, now: this.now });
    this.submissionGuard = new SubmissionGuardLedger(options.db);
    this.env = options.env ?? process.env;
    this.explicitDisabled = options.disabled;
    this.explicitCliScriptPath = options.cliScriptPath;
    this.profile = options.profile;
    this.getCommandContract = options.getCommandContract;
    this.ensureCommandContract = options.ensureCommandContract;
    this.locator =
      options.locator ??
      new DefaultFlowExecutableLocator({
        env: this.env,
        platform: options.platform,
        disabled: options.disabled,
      });
    this.hasInjectedExecutor = Boolean(
      options.executor && !(options.executor instanceof NodeFlowImageCommandExecutor),
    );
    this.executor =
      options.executor ??
      new NodeFlowImageCommandExecutor({
        managedRootDir: options.managedRootDir,
        sourceEnv: this.env,
      });
    this.timeoutMs = options.timeoutMs ?? GFLOW_DEFAULT_TIMEOUT_MS;
    this.contractMode = resolveFlowContractMode(this.env, options.contractMode);
    this.mode =
      options.mode ??
      (this.hasInjectedExecutor || this.resolveCliScript() !== null ? "simulated" : "real");
  }

  getQuotaSummary(): FlowImageQuotaSummary {
    return this.quotaManager.getSummary(this.now());
  }

  private resolveCliScript(): string | null {
    return resolveSafeCliScriptPath(
      this.explicitCliScriptPath ??
        this.env[FLOW_ENV_KEYS.IMAGE_CLI_SCRIPT] ??
        this.env[FLOW_ENV_KEYS.CLI_SCRIPT],
    );
  }

  isDisabled(): boolean {
    if (this.explicitDisabled === true) return true;
    if (this.explicitDisabled === false) return false;
    if (isTruthyFlag(this.env[FLOW_ENV_KEYS.DISABLED])) return true;
    if (isFalsyFlag(this.env[FLOW_ENV_KEYS.ENABLED])) return true;
    return false;
  }

  /**
   * Returns true when Flow image generation has a configured executable, local fake CLI harness,
   * or injected test executor (and is not disabled).
   */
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

  supportsPerImageExpansionForStep(step: PlanStepInput): boolean {
    return (
      step.platform === "flow" &&
      step.action === "flow:generate_image" &&
      (step.count ?? 1) > 1 &&
      this.isConfigured()
    );
  }

  /**
   * Explicit guard callable by tests/callers proving whole-batch rerun recovery is hard-blocked.
   */
  rejectWholeBatchRerun(jobId: string, stepId: string, attemptedCommand = "gflow run --resume-batch"): never {
    this.stats.batchRerunBlockedCount += 1;
    const existing = this.ledger.getItem(jobId, stepId);
    if (existing) {
      this.ledger.upsertItem({
        jobId,
        stepId,
        projectId: existing.projectId,
        itemIndex: existing.itemIndex,
        totalItems: existing.totalItems,
        modelId: existing.modelId,
        aspectRatio: existing.aspectRatio,
        status: existing.status,
        incrementBatchRerunBlocked: true,
        nowIso: this.now().toISOString(),
      });
    }
    assertNoBatchRerunAllowed(attemptedCommand);
  }

  private resolveExecutionTarget():
    | { ok: true; executablePath: string; nodeScriptPath?: string }
    | { ok: false; code: HubErrorCode; reason: string; nextAction: string } {
    if (this.isDisabled()) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: "Flow 接入已被单独禁用（AI_HUB_FLOW_DISABLED=true），已阻止派发图片生成（其他平台不受影响）。",
        nextAction: `如需使用请取消禁用，或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）手动生成。`,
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
        executablePath: "gflow-injected-executor",
      };
    }

    const probe = this.locator.locate();
    if (!probe.found || !probe.executablePath) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: "未检测到隔离版 gflow-cli（目标 v0.124.0），无法执行 Flow 图片生成。",
        nextAction: `请在隔离环境中安装固定版本 gflow-cli==0.124.0 并通过环境变量指定路径，或访问 Flow 官方网页（${FLOW_OFFICIAL_URL}）。`,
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

  private resolveItemSequenceMeta(jobId: string, step: PlanStepInput): {
    itemIndex: number;
    totalItems: number;
  } {
    if (step.flowImageIndex !== undefined && step.flowImageTotal !== undefined) {
      return {
        itemIndex: step.flowImageIndex,
        totalItems: step.flowImageTotal,
      };
    }
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT step_id FROM job_steps
         WHERE job_id = ? AND platform = 'flow' AND action = 'flow:generate_image'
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
  ): {
    ok: true;
    realPaths: string[];
    labels: string[];
  } | {
    ok: false;
    reason: string;
  } {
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
          reason: `参考图「${check.label}」未通过项目授权目录真实路径（realpath）校验：${check.reason}`,
        };
      }
      realPaths.push(fs.realpathSync(rawPath.trim()));
      labels.push(check.label);
    }
    return { ok: true, realPaths, labels };
  }

  private async runFlowCli(params: {
    action: FlowImageCliAction;
    stepId: string;
    argv: string[];
    creditCap: number | null;
    signal?: AbortSignal;
    realContract?: boolean;
  }): Promise<FlowCommandResult> {
    if (params.realContract) {
      assertFlowArgsMatchRealContract(params.argv);
    } else {
      assertFlowImageCommandArgv(params.argv);
    }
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
      !params.realContract && params.creditCap !== null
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
      realContract: params.realContract,
    });
  }

  private async evaluateReal0124ContractGate(
    mode: "t2i" | "i2i",
  ): Promise<
    | { ok: true }
    | { ok: false; code: HubErrorCode; reason: string; nextAction: string }
  > {
    const contract =
      (await this.ensureCommandContract?.()) ?? this.getCommandContract?.() ?? null;
    if (!contract) {
      return { ok: true };
    }
    if (contract.status === "drifted") {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: `Flow 命令契约与基线 0.124.0 存在漂移（${contract.driftDetails[0] ?? "命令缺失或参数不一致"}），已阻止图片派发（生成=0）。`,
        nextAction: "请核对隔离版 gflow-cli==0.124.0 版本并重新检查命令契约。",
      };
    }
    const requiredActionId = mode === "i2i" ? "image.i2i" : "image.t2i";
    if (
      contract.unsupportedActions.some((a) => a.actionId === requiredActionId) ||
      (contract.actions.length > 0 &&
        !contract.actions.some((a) => a.actionId === requiredActionId && a.status === "supported"))
    ) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: `Flow 命令契约不支持所需子命令 ${requiredActionId}，已阻止图片派发（生成=0）。`,
        nextAction: "请核对隔离版 gflow-cli==0.124.0 安装完整性并重新检查契约。",
      };
    }
    return { ok: true };
  }

  private async quoteStepReal0124(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const seq = this.resolveItemSequenceMeta(ctx.jobId, ctx.step);
    const rawModel = (ctx.step.modelId ?? "nano-banana").trim() || "nano-banana";
    const aspectDisplay = (ctx.step.aspectRatio ?? DEFAULT_FLOW_ASPECT_RATIO).trim() || DEFAULT_FLOW_ASPECT_RATIO;
    const mode: "t2i" | "i2i" = ctx.step.inputs && ctx.step.inputs.length > 0 ? "i2i" : "t2i";

    const recordBlocked = (code: HubErrorCode, reason: string) => {
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId: rawModel,
        aspectRatio: aspectDisplay,
        expectedWidth: ctx.step.outputWidth ?? null,
        expectedHeight: ctx.step.outputHeight ?? null,
        creditPool: null,
        chargeBasis: "not_charged",
        chargeEvidence: `0.124.0 零积分预检拦截 [${code}]：未调用 image quote、未提交`,
        status: "blocked",
        blockedCode: code,
        blockedReason: reason,
        nowIso,
      });
    };

    if (this.challengeLockoutReason) {
      const reason = `已触发 Flow 人机验证/账号风控挑战，已停止所有后续新尝试：${this.challengeLockoutReason}`;
      recordBlocked(HUB_ERROR_CODES.VERIFICATION_REQUIRED, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
        blockReason: reason,
        blockNextAction: `请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）完成核验后再试。`,
        note: reason,
      };
    }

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

    const contractGate = await this.evaluateReal0124ContractGate(mode);
    if (!contractGate.ok) {
      recordBlocked(contractGate.code, contractGate.reason);
      return {
        known: false,
        blockCode: contractGate.code,
        blockReason: contractGate.reason,
        blockNextAction: contractGate.nextAction,
        note: contractGate.reason,
      };
    }

    if (ctx.step.provider !== undefined && ctx.step.provider.trim().toLowerCase() !== "flow") {
      const reason = `严禁切换至非 Flow 渠道（${sanitizeDisplayText(ctx.step.provider, 48)}），付费 API 回退次数 = 0。`;
      recordBlocked(HUB_ERROR_CODES.BILLING_RISK_BLOCKED, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        blockReason: reason,
        blockNextAction: "仅允许使用 Google Flow 渠道。",
        note: reason,
      };
    }

    if (ctx.step.creditPool === "ai_credits") {
      const reason = "严禁动用未授权的其他 AI 积分（ai_credits）。";
      recordBlocked(HUB_ERROR_CODES.BUDGET_BLOCKED, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
        blockReason: reason,
        blockNextAction: "官方零积分图片路径不要求任何积分池。",
        note: reason,
      };
    }

    try {
      resolveRealGflowImageModelArg(rawModel);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      recordBlocked(HUB_ERROR_CODES.INVALID_INPUT, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.INVALID_INPUT,
        blockReason: reason,
        blockNextAction: "请选择 gflow-cli 0.124.0 真实支持的 Flow 图片模型（nano2 / nano2-lite / nano3 / nano2.1）。",
        note: reason,
      };
    }

    const refCheck = this.resolveAuthorizedReferencePaths(ctx.projectId, ctx.step.inputs);
    if (!refCheck.ok) {
      recordBlocked(HUB_ERROR_CODES.PATH_FORBIDDEN, refCheck.reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
        blockReason: refCheck.reason,
        blockNextAction: "请仅引用项目已授权输入目录内的参考图。",
        note: refCheck.reason,
      };
    }

    const rule = getFlowImageModelQuotaRule(rawModel)!;
    const quotaSnap = this.quotaManager.getModelSnapshot(rule.modelId, nowDate);
    if (quotaSnap.exhausted) {
      const guidance = this.quotaManager.buildExhaustionGuidance({
        exhaustedModelId: rule.modelId,
        nowDate,
      });
      this.quotaManager.upsertBatchItem({
        batchId: ctx.jobId,
        stepId: ctx.stepId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId: rule.modelId,
        aspectRatio: aspectDisplay,
        mode,
        promptSummary: ctx.step.prompt ?? ctx.step.title,
        status: "paused_quota_exhausted",
        updatedAt: nowIso,
      });
      recordBlocked(HUB_ERROR_CODES.BUDGET_BLOCKED, guidance.message);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
        blockReason: guidance.message,
        blockNextAction: "待生队列已保留；可手动选择其他独立额度模型，或等待 24 小时滚动窗口重置。",
        note: guidance.message,
      };
    }

    const zeroVerified = isFlowImageModelZeroCreditVerified(rule.modelId);
    this.ledger.upsertItem({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      projectId: ctx.projectId,
      itemIndex: seq.itemIndex,
      totalItems: seq.totalItems,
      modelId: rule.modelId,
      aspectRatio: aspectDisplay,
      expectedWidth: ctx.step.outputWidth ?? null,
      expectedHeight: ctx.step.outputHeight ?? null,
      referenceImageLabels: refCheck.labels,
      creditPool: null,
      quotedCredits: zeroVerified ? 0 : null,
      chargeBasis: "not_charged",
      chargeEvidence: `0.124.0 零积分预检通过（无 image quote · 不要求视频报价或积分池 · 本机 24h 已记 ${quotaSnap.local24hRecordedCount} 次 · 服务端余量：${quotaSnap.serverRemainingStatus === "reported" ? String(quotaSnap.serverConfirmedRemaining) : "未知未上报"}）`,
      status: "queued",
      blockedCode: null,
      blockedReason: null,
      nowIso,
    });

    return {
      known: zeroVerified,
      flowCreditsPerItem: zeroVerified ? 0 : null,
      mediaType: "image",
      zeroCreditVerified: zeroVerified,
      note: `gflow-cli 0.124.0 零积分路径就绪（第 ${seq.itemIndex}/${seq.totalItems} 张 · 共享池：${quotaSnap.sharedPoolLabel} · 不调用 image quote）`,
    };
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    if (this.contractMode === "gflow_0_124_0") {
      return this.quoteStepReal0124(ctx);
    }
    this.stats.quoteCalls += 1;
    const nowIso = this.now().toISOString();
    const seq = this.resolveItemSequenceMeta(ctx.jobId, ctx.step);
    const modelDisplay = (ctx.step.modelId ?? DEFAULT_FLOW_IMAGE_MODEL).trim() || DEFAULT_FLOW_IMAGE_MODEL;
    const aspectDisplay = (ctx.step.aspectRatio ?? DEFAULT_FLOW_ASPECT_RATIO).trim() || DEFAULT_FLOW_ASPECT_RATIO;

    const recordBlockedLedger = (code: HubErrorCode, reason: string, pool?: string | null) => {
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId: modelDisplay,
        aspectRatio: aspectDisplay,
        expectedWidth: ctx.step.outputWidth ?? null,
        expectedHeight: ctx.step.outputHeight ?? null,
        creditPool: pool ?? ctx.step.creditPool ?? null,
        chargeBasis: "not_charged",
        chargeEvidence: `派发前拦截 [${code}]：未提交、未扣费`,
        status: "blocked",
        blockedCode: code,
        blockedReason: reason,
        nowIso,
      });
    };

    // 1. Challenge lockout check -> immediate zero-call stop!
    if (this.challengeLockoutReason) {
      const reason = `已触发 Flow 人机验证/账号风控挑战，已停止所有后续新尝试：${this.challengeLockoutReason}`;
      recordBlockedLedger(HUB_ERROR_CODES.VERIFICATION_REQUIRED, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
        blockReason: reason,
        blockNextAction: `请立即前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）由本人完成安全核验后再手动处理。`,
        note: reason,
      };
    }

    // 2. Validate execution availability
    const target = this.resolveExecutionTarget();
    if (!target.ok) {
      recordBlockedLedger(target.code, target.reason);
      return {
        known: false,
        blockCode: target.code,
        blockReason: target.reason,
        blockNextAction: target.nextAction,
        note: target.reason,
      };
    }

    // 3. Validate model / aspect / dimensions / Flow-only channel lock
    const validated = validateFlowImageStepParams(ctx.step);
    if (!validated.ok) {
      recordBlockedLedger(validated.code, validated.reason);
      return {
        known: false,
        blockCode: validated.code,
        blockReason: validated.reason,
        blockNextAction: validated.nextAction,
        note: validated.reason,
      };
    }

    // 4. Validate reference images against project's authorized input directories via realpath
    const refCheck = this.resolveAuthorizedReferencePaths(ctx.projectId, ctx.step.inputs);
    if (!refCheck.ok) {
      recordBlockedLedger(HUB_ERROR_CODES.PATH_FORBIDDEN, refCheck.reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.PATH_FORBIDDEN,
        blockReason: refCheck.reason,
        blockNextAction: "请仅从当前项目已授权输入目录选择非敏感参考图文件。",
        note: refCheck.reason,
      };
    }

    // 5. Execute per-item read-only quote via gflow CLI
    const quoteArgv = buildFlowImageQuoteArgv({
      modelId: validated.params.modelId,
      aspectRatio: validated.params.aspectRatio,
      outputWidth: validated.params.outputWidth,
      outputHeight: validated.params.outputHeight,
      creditPool: ctx.step.creditPool,
      referencePaths: refCheck.realPaths,
    });

    const cliRes = await this.runFlowCli({
      action: "image_quote",
      stepId: ctx.stepId,
      argv: quoteArgv,
      creditCap: null,
    });

    const parsedJson = tryParseJson(cliRes.stdout) ?? tryParseJson(cliRes.stderr);
    const combinedRaw = `${cliRes.stdout}\n${cliRes.stderr}\n${cliRes.errorMessage ?? ""}`;
    const issue = classifyFlowCommandIssue(cliRes);

    // 5a. Human verification / anti-bot / risk challenge
    if (issue.kind === "verification_required") {
      this.challengeLockoutReason = issue.detail;
      const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图核价时触发 Flow 人机验证/账号风控挑战，已立即停止后续新尝试。`;
      recordBlockedLedger(HUB_ERROR_CODES.VERIFICATION_REQUIRED, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
        blockReason: reason,
        blockNextAction: `请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）由本人完成人机/安全验证，未处理前严禁自动重试。`,
        note: reason,
      };
    }

    // 5b. Non-Flow / paid API fallback suggestion
    const paidReason = detectPaidOrNonFlowResponse(parsedJson, combinedRaw);
    if (paidReason || issue.kind === "unsupported_provider") {
      const reason = paidReason ?? issue.detail;
      recordBlockedLedger(HUB_ERROR_CODES.BILLING_RISK_BLOCKED, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        blockReason: reason,
        blockNextAction: `已强制锁定 Flow 渠道（付费 API 回退次数 = 0）；请核查配置或改由 Flow 官方网页（${FLOW_OFFICIAL_URL}）处理。`,
        note: reason,
      };
    }

    // 5c. Auth required
    if (issue.kind === "auth_required") {
      recordBlockedLedger(HUB_ERROR_CODES.AUTH_REQUIRED, issue.detail);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.AUTH_REQUIRED,
        blockReason: issue.detail,
        blockNextAction: `请由本人在受控隔离环境重新登录 gflow-cli，或访问 Flow 官方网页（${FLOW_OFFICIAL_URL}）。`,
        note: issue.detail,
      };
    }

    // 5c-2. Account mismatch check (Flow session account switched vs bound project policy accountAlias!)
    const cliAccountAlias =
      typeof parsedJson?.account_alias === "string"
        ? parsedJson.account_alias.trim()
        : typeof parsedJson?.accountAlias === "string"
          ? parsedJson.accountAlias.trim()
          : "";
    const cliAccountMismatched =
      parsedJson?.account_mismatch === true ||
      (cliAccountAlias.length > 0 &&
        ctx.accountAlias.trim().length > 0 &&
        ctx.accountAlias !== "未绑定" &&
        cliAccountAlias.toLowerCase() !== ctx.accountAlias.trim().toLowerCase());
    if (cliAccountMismatched) {
      const observedDisplay = cliAccountAlias
        ? sanitizeDisplayText(cliAccountAlias, 48)
        : "其他未绑定账号";
      const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图核价前检测到 Flow 登录账号不一致（项目绑定「${ctx.accountAlias}」，当前会话「${observedDisplay}」），已精准拦截，零越权生成！`;
      recordBlockedLedger(HUB_ERROR_CODES.ACCOUNT_MISMATCH, reason);
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.ACCOUNT_MISMATCH,
        blockReason: reason,
        blockNextAction: `已保留已完成的前序成果；请切回期望账号「${ctx.accountAlias}」或由本人在右侧栏「预算」页确认更新账号绑定。`,
        note: reason,
      };
    }

    // 5d. Exit code 45 (credit cap refused) or missing/unknown quote
    if (cliRes.exitCode === GFLOW_EXIT_CODE_CREDIT_CAP || parsedJson?.cost_unknown === true) {
      const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图实时报价未知或超过限额（COST_UNKNOWN），派发前已就地拦截。`;
      recordBlockedLedger(HUB_ERROR_CODES.COST_UNKNOWN, reason);
      return {
        known: false,
        flowCreditsPerItem: null,
        blockCode: HUB_ERROR_CODES.COST_UNKNOWN,
        blockReason: reason,
        blockNextAction: "请先确认该模型与输出参数的明确报价后再重新预检。",
        note: reason,
      };
    }

    if (cliRes.exitCode !== 0 || !parsedJson) {
      const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图实时核价失败或返回格式无法识别（COST_UNKNOWN），派发前已拦截。`;
      recordBlockedLedger(HUB_ERROR_CODES.COST_UNKNOWN, reason);
      return {
        known: false,
        flowCreditsPerItem: null,
        blockCode: HUB_ERROR_CODES.COST_UNKNOWN,
        blockReason: reason,
        blockNextAction: `请核对隔离版 gflow-cli 状态或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）确认报价。`,
        note: reason,
      };
    }

    // 5e. Credit pool source verification (HARD BLOCK if unknown or touches unauthorized AI credits!)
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
      const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图核价显示可能动用未授权的其他 AI 积分（other_ai_credits），已就地拦截（禁止跨池补扣）。`;
      recordBlockedLedger(HUB_ERROR_CODES.BUDGET_BLOCKED, reason, "ai_credits");
      return {
        known: false,
        creditPool: "ai_credits",
        blockCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
        blockReason: reason,
        blockNextAction: "仅允许支用本人核准的每日或月度 Flow 积分池，严禁动用未授权 AI credits。",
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
      const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图无法核实扣费积分池来源（实测来源：${
        resolvedPool ?? "未知"
      }），可能触及未授权积分池，派发前已就地拦截。`;
      recordBlockedLedger(HUB_ERROR_CODES.BUDGET_BLOCKED, reason, resolvedPool ?? "unknown");
      return {
        known: false,
        blockCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
        blockReason: reason,
        blockNextAction: `请核实当前 Flow 积分池归属并确认已授权每日或月度 Flow 积分池（官网入口：${FLOW_OFFICIAL_URL}）。`,
        note: reason,
      };
    }

    // 5f. Extract per-item credits price (0 IS valid and explicitly counted against image_count!)
    const quotedCredits =
      asNonNegNumber(parsedJson.credits_per_item) ??
      asNonNegNumber(parsedJson.creditsPerItem) ??
      asNonNegNumber(parsedJson.credits) ??
      asNonNegNumber(parsedJson.cost);

    if (quotedCredits === null) {
      const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图单张报价不明（COST_UNKNOWN），严禁盲目提交。`;
      recordBlockedLedger(HUB_ERROR_CODES.COST_UNKNOWN, reason, resolvedPool);
      return {
        known: false,
        flowCreditsPerItem: null,
        creditPool: resolvedPool,
        blockCode: HUB_ERROR_CODES.COST_UNKNOWN,
        blockReason: reason,
        blockNextAction: "请等待报价明确后重新执行任务。",
        note: reason,
      };
    }

    const platformAvailable =
      asNonNegNumber(parsedJson.available_credits) ??
      asNonNegNumber(parsedJson.pool_remaining) ??
      asNonNegNumber(parsedJson.remaining_credits);

    // V13 (#33): Hard anti-fallback guard when selected Flow pool lacks sufficient credits
    const explicitInsufficient =
      parsedJson.insufficient_credits === true ||
      parsedJson.pool_exhausted === true ||
      parsedJson.platform_swap === true ||
      (typeof parsedJson.fallback_platform === "string" && parsedJson.fallback_platform.trim().length > 0);
    if (explicitInsufficient || (platformAvailable !== null && platformAvailable < quotedCredits)) {
      const poolLabel = FLOW_CREDIT_POOL_LABELS[resolvedPool];
      const availText = platformAvailable !== null ? `${platformAvailable}` : "不足";
      const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图所选积分池（${poolLabel}）余额不足（可用 ${availText}，需 ${quotedCredits} 积分）；已硬性拦截，禁止换池至未授权其他 AI 积分、禁止切换平台或走第三方付费服务，已保留前序成功图片。`;
      recordBlockedLedger(HUB_ERROR_CODES.BUDGET_BLOCKED, reason, resolvedPool);
      return {
        known: false,
        creditPool: resolvedPool,
        blockCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
        blockReason: reason,
        blockNextAction: "已保留前序成功图片；请等待积分池重置或调低生成数量后重新预估。",
        note: reason,
      };
    }

    this.ledger.upsertItem({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      projectId: ctx.projectId,
      itemIndex: seq.itemIndex,
      totalItems: seq.totalItems,
      modelId: validated.params.modelId,
      aspectRatio: validated.params.aspectRatio,
      expectedWidth: validated.params.outputWidth,
      expectedHeight: validated.params.outputHeight,
      referenceImageLabels: refCheck.labels,
      creditPool: resolvedPool,
      quotedCredits,
      chargeBasis: "not_charged",
      chargeEvidence:
        quotedCredits === 0
          ? `核价完成：0 积分（将扣减图片张数 1 张 · 池：${FLOW_CREDIT_POOL_LABELS[resolvedPool]}）`
          : `核价完成：${quotedCredits} 积分 + 1 张（池：${FLOW_CREDIT_POOL_LABELS[resolvedPool]}）`,
      status: "queued",
      blockedCode: null,
      blockedReason: null,
      nowIso,
    });

    return {
      known: true,
      flowCreditsPerItem: quotedCredits,
      creditPool: resolvedPool,
      platformVerifiedAvailableMinor: platformAvailable !== null ? Math.floor(platformAvailable) : null,
      note:
        quotedCredits === 0
          ? `Flow 逐张核价通过（第 ${seq.itemIndex}/${seq.totalItems} 张）：0 积分，严格受图片张数上限约束`
          : `Flow 逐张核价通过（第 ${seq.itemIndex}/${seq.totalItems} 张）：${quotedCredits} 积分 / 张（池：${FLOW_CREDIT_POOL_LABELS[resolvedPool]}）`,
    };
  }

  private findGeneratedImageInDir(
    parsedJson: Record<string, unknown> | null,
    outDir: string,
  ): Uint8Array {
    if (parsedJson) {
      if (typeof parsedJson.output_path === "string" && fs.existsSync(parsedJson.output_path)) {
        return new Uint8Array(fs.readFileSync(parsedJson.output_path));
      }
      if (typeof parsedJson.path === "string" && fs.existsSync(parsedJson.path)) {
        return new Uint8Array(fs.readFileSync(parsedJson.path));
      }
      if (Array.isArray(parsedJson.files) && typeof parsedJson.files[0] === "string" && fs.existsSync(parsedJson.files[0])) {
        return new Uint8Array(fs.readFileSync(parsedJson.files[0]));
      }
      if (typeof parsedJson.image_base64 === "string" && parsedJson.image_base64.trim()) {
        return new Uint8Array(Buffer.from(parsedJson.image_base64.trim(), "base64"));
      }
    }
    if (fs.existsSync(outDir)) {
      const entries = fs.readdirSync(outDir).filter((f) => /\.(?:png|jpe?g|webp)$/i.test(f));
      if (entries.length > 0) {
        return new Uint8Array(fs.readFileSync(path.join(outDir, entries[0]!)));
      }
    }
    return new Uint8Array(0);
  }

  private detectQuotaExhaustionOutput(
    result: FlowCommandResult,
    json: Record<string, unknown> | null,
  ): boolean {
    if (json) {
      const status = typeof json.status === "string" ? json.status.toLowerCase() : "";
      if (
        status === "quota_exhausted" ||
        status === "daily_limit_reached" ||
        json.quota_exhausted === true ||
        json.daily_limit_reached === true
      ) {
        return true;
      }
    }
    const combined = `${result.stdout}\n${result.stderr}\n${result.errorMessage ?? ""}`;
    return /(?:quota[_\s-]?exhausted|daily[_\s-]?limit|image[_\s-]?quota[_\s-]?reached|24h[_\s-]?limit)/i.test(
      combined,
    );
  }

  private async executeStepReal0124(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    this.stats.generateCalls += 1;
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const seq = this.resolveItemSequenceMeta(ctx.jobId, ctx.step);
    const rawModel = (ctx.step.modelId ?? "nano-banana").trim() || "nano-banana";
    const aspectRatio = (ctx.step.aspectRatio ?? DEFAULT_FLOW_ASPECT_RATIO).trim() || DEFAULT_FLOW_ASPECT_RATIO;
    const mode: "t2i" | "i2i" = ctx.step.inputs && ctx.step.inputs.length > 0 ? "i2i" : "t2i";

    // R06 SubmissionGuard check: refuse blind resubmit if a prior attempt (or prior driver lock)
    // is already in outcome_unknown, while allowing the initial in-flight lock written by WorkerEngine
    // for this exact attemptId to proceed.
    const existingGuard = this.submissionGuard.getStepLifecycle(ctx.jobId, ctx.stepId, ctx.projectId);
    const isInitialWorkerInFlightLock = Boolean(
      existingGuard &&
        existingGuard.attemptId === ctx.attemptId &&
        existingGuard.evidenceSummary.includes("即将发出外部请求"),
    );
    if (
      existingGuard &&
      existingGuard.submissionPhase === "outcome_unknown" &&
      !isInitialWorkerInFlightLock
    ) {
      return {
        outcome: "unknown_submission",
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        remoteRef: existingGuard.remoteRef ?? ctx.expectedRemoteRef,
        reason: `R06 防重投守卫拦截：第 ${seq.itemIndex}/${seq.totalItems} 张图处于结果未明状态，严禁盲目重投或整批重跑。`,
        nextAction: "请先核对原远端记录或等待人工确认。",
      };
    }

    if (this.challengeLockoutReason) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
        reason: `Flow 人机/风控挑战锁定生效中，已阻止第 ${seq.itemIndex}/${seq.totalItems} 张图提交。`,
        nextAction: `请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）完成核验后再试。`,
      };
    }

    const contractGate = await this.evaluateReal0124ContractGate(mode);
    if (!contractGate.ok) {
      return {
        outcome: "failed_before_submit",
        code: contractGate.code,
        reason: contractGate.reason,
        nextAction: contractGate.nextAction,
      };
    }

    const refCheck = this.resolveAuthorizedReferencePaths(ctx.projectId, ctx.step.inputs);
    if (!refCheck.ok) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        reason: refCheck.reason,
        nextAction: "请仅引用项目已授权输入目录内的参考图。",
      };
    }

    let cliModel: string;
    try {
      cliModel = resolveRealGflowImageModelArg(rawModel);
    } catch (err) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.INVALID_INPUT,
        reason: err instanceof Error ? err.message : String(err),
        nextAction: "请选择 gflow-cli 0.124.0 真实支持的 Flow 图片模型。",
      };
    }

    const rule = getFlowImageModelQuotaRule(rawModel)!;
    const promptText = (ctx.step.prompt ?? ctx.step.title ?? "").trim();
    const tempOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-flow-real-"));

    let genArgv: string[];
    try {
      genArgv = buildRealFlowImageArgv({
        mode,
        prompt: promptText,
        modelId: rule.modelId,
        aspectRatio,
        outDir: tempOutDir,
        referencePaths: refCheck.realPaths,
        profile: this.profile,
      });
    } catch (err) {
      fs.rmSync(tempOutDir, { recursive: true, force: true });
      return {
        outcome: "failed_before_submit",
        code: err instanceof HubError ? err.code : HUB_ERROR_CODES.INVALID_INPUT,
        reason: err instanceof Error ? err.message : String(err),
        nextAction: "请修正图片参数后重试。",
      };
    }

    // R06 pre-submit durable commitment BEFORE spawning external CLI!
    this.submissionGuard.recordPreSubmitCommitment({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      attemptId: ctx.attemptId,
      projectId: ctx.projectId,
      requestKey: ctx.idempotencyToken,
      platform: "flow",
      submissionPhase: "outcome_unknown",
      remoteRef: ctx.expectedRemoteRef ?? null,
      evidenceSummary: `已持久化提交前锁（0.124.0 ${mode} · 模型 ${cliModel} · 零积分路径）`,
      updatedAt: nowIso,
    });

    this.ledger.upsertItem({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      projectId: ctx.projectId,
      itemIndex: seq.itemIndex,
      totalItems: seq.totalItems,
      modelId: rule.modelId,
      aspectRatio,
      expectedWidth: ctx.step.outputWidth ?? null,
      expectedHeight: ctx.step.outputHeight ?? null,
      referenceImageLabels: refCheck.labels,
      creditPool: null,
      creditCapPassed: null,
      chargeBasis: "unsettled_unknown",
      chargeEvidence: `正在执行真实契约 gflow image ${mode}（--model ${cliModel} · 无 --max-credits / --pool）`,
      status: "generating",
      nowIso,
    });

    try {
      const cliRes = await this.runFlowCli({
        action: "image_generate",
        stepId: ctx.stepId,
        argv: genArgv,
        creditCap: null,
        signal: ctx.signal,
        realContract: true,
      });

      const parsedJson = tryParseJson(cliRes.stdout) ?? tryParseJson(cliRes.stderr);
      const combinedRaw = `${cliRes.stdout}\n${cliRes.stderr}\n${cliRes.errorMessage ?? ""}`;
      const issue = classifyFlowCommandIssue(cliRes);

      // 1. Paid/non-Flow refusal
      const paidReason = detectPaidOrNonFlowResponse(parsedJson, combinedRaw);
      if (paidReason || issue.kind === "unsupported_provider") {
        const reason = paidReason ?? issue.detail;
        this.submissionGuard.transitionLifecycle({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          submissionPhase: "unsubmitted",
          evidenceSummary: "拦截非 Flow 渠道响应，未提交未扣费",
          updatedAt: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
          reason,
          nextAction: "仅允许锁定 --provider flow 渠道，付费 API 回退次数 = 0。",
        };
      }

      // 2. Quota exhausted -> retain queue, NEVER swap model or Gemini API!
      if (this.detectQuotaExhaustionOutput(cliRes, parsedJson)) {
        const serverRem = asNonNegNumber(
          parsedJson?.server_remaining ?? parsedJson?.remaining_quota ?? null,
        );
        this.quotaManager.markModelExhausted({
          modelId: rule.modelId,
          reason: "上游返回模型每日限次已耗尽（保留待生队列，不私自换模型或切 Gemini API）",
          at: this.now().toISOString(),
          serverConfirmedRemaining: serverRem,
        });
        const guidance = this.quotaManager.buildExhaustionGuidance({
          exhaustedModelId: rule.modelId,
          nowDate: this.now(),
        });
        this.quotaManager.upsertBatchItem({
          batchId: ctx.jobId,
          stepId: ctx.stepId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: rule.modelId,
          aspectRatio,
          mode,
          promptSummary: promptText,
          status: "paused_quota_exhausted",
          updatedAt: this.now().toISOString(),
        });
        this.submissionGuard.transitionLifecycle({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          submissionPhase: "unsubmitted",
          evidenceSummary: "模型 24h 配额耗尽拦截，待生队列已保留",
          updatedAt: this.now().toISOString(),
        });
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: rule.modelId,
          aspectRatio,
          creditPool: null,
          chargeBasis: "not_charged",
          chargeEvidence: "模型每日滚动限次已耗尽，未扣费，队列已保留",
          status: "blocked",
          blockedCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
          blockedReason: guidance.message,
          nowIso: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.BUDGET_BLOCKED,
          reason: guidance.message,
          nextAction: "已保留待生队列；可手动选择其他已授权且有独立额度的模型，绝不私自换模型或切 Gemini API。",
        };
      }

      // 3. Verification challenge
      if (issue.kind === "verification_required") {
        this.challengeLockoutReason = issue.detail;
        this.submissionGuard.transitionLifecycle({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          submissionPhase: "unsubmitted",
          evidenceSummary: "触发人机验证挑战，已停试",
          updatedAt: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
          reason: `触发人机验证/风控挑战，已停止后续新尝试并保留前序成功图片。`,
          nextAction: `请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）由本人完成核验。`,
        };
      }

      // 4. Mid-batch disconnect / timeout -> preserve already-saved items, keep outcome_unknown, pause rest!
      if (detectDisconnectOutput(cliRes, parsedJson)) {
        const remoteId =
          (typeof parsedJson?.remote_id === "string" && parsedJson.remote_id.trim()) ||
          (typeof parsedJson?.media_id === "string" && parsedJson.media_id.trim()) ||
          ctx.expectedRemoteRef ||
          `flow_img_${ctx.attemptId.slice(-8)}`;
        const finishIso = this.now().toISOString();
        this.submissionGuard.transitionLifecycle({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          submissionPhase: "outcome_unknown",
          remoteRef: remoteId,
          evidenceSummary: "批次中途失联，保留已保存图片并暂停后续项（绝不重跑整批）",
          updatedAt: finishIso,
        });
        this.quotaManager.upsertBatchItem({
          batchId: ctx.jobId,
          stepId: ctx.stepId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: rule.modelId,
          aspectRatio,
          mode,
          promptSummary: promptText,
          status: "pending_reconcile",
          remoteId,
          updatedAt: finishIso,
        });
        const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图提交后失联（远端线索：${remoteId}），已保留已有成功图片、暂停后续未提交项，严禁整批重跑或盲目重投。`;
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: rule.modelId,
          aspectRatio,
          remoteId,
          creditPool: null,
          chargeBasis: "unsettled_unknown",
          chargeEvidence: "失联待核对（R06 防重投锁定中，绝不重跑整批）",
          status: "reconciling",
          blockedCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          blockedReason: reason,
          nowIso: finishIso,
        });
        return {
          outcome: "unknown_submission",
          code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
          remoteRef: remoteId,
          reason,
          nextAction: "已暂停后续未提交项；请先核对原远端记录或等待人工确认。",
        };
      }

      // 5. Explicit CLI failure before commit
      if (cliRes.exitCode !== 0 || !parsedJson) {
        const safeErr = sanitizeDisplayText(
          (typeof parsedJson?.error === "string" ? parsedJson.error : "") ||
            cliRes.stderr ||
            cliRes.errorMessage ||
            `退出码 ${cliRes.exitCode}`,
          180,
        );
        this.submissionGuard.transitionLifecycle({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          submissionPhase: "unsubmitted",
          evidenceSummary: `提交失败（退出码 ${cliRes.exitCode}）`,
          updatedAt: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          reason: `第 ${seq.itemIndex}/${seq.totalItems} 张图执行失败：${safeErr}`,
          nextAction: "已保留前序成功图片，核查后可安全重试该未提交项。",
        };
      }

      // 6. Verify real saved image bytes (PNG/JPEG/WebP magic, dimensions, SHA-256, non-duplicate)
      const remoteId =
        (typeof parsedJson.remote_id === "string" && parsedJson.remote_id.trim()) ||
        (typeof parsedJson.media_id === "string" && parsedJson.media_id.trim()) ||
        ctx.expectedRemoteRef ||
        `flow_img_${ctx.attemptId.slice(-8)}`;
      const remoteArtifactRef =
        (typeof parsedJson.remote_artifact_ref === "string" && parsedJson.remote_artifact_ref.trim()) ||
        `${remoteId}#image-${String(seq.itemIndex).padStart(2, "0")}`;
      const imageBytes = this.findGeneratedImageInDir(parsedJson, tempOutDir);
      const existingHashes = this.ledger.getArchivedHashesInJob(ctx.jobId, ctx.stepId);
      const inspection = verifySavedFlowImage(imageBytes, {
        expectedWidth: ctx.step.outputWidth ?? null,
        expectedHeight: ctx.step.outputHeight ?? null,
        expectedAspectRatio: aspectRatio,
        expectedSha256:
          typeof parsedJson.expected_sha256 === "string" && parsedJson.expected_sha256.trim()
            ? parsedJson.expected_sha256.trim()
            : null,
        existingHashes,
      });

      const serverRemainingRaw = asNonNegNumber(
        parsedJson.server_remaining ?? parsedJson.remaining_quota ?? null,
      );
      const finishIso = this.now().toISOString();
      const updatedQuota = this.quotaManager.recordImageUsage({
        modelId: rule.modelId,
        count: 1,
        usedAt: finishIso,
        serverConfirmedRemaining: serverRemainingRaw,
      });

      const ext =
        inspection.format === "jpeg"
          ? "jpg"
          : inspection.format === "webp"
            ? "webp"
            : "png";
      const paddedIdx = String(seq.itemIndex).padStart(2, "0");
      const relPath = `${normalizeRelativeDir(ctx.outputDir)}/${ctx.jobId}/${ctx.stepId}/flow-image-${paddedIdx}.${ext}`;

      const chargeInfo = {
        chargeBasis: "zero_credit_counted" as FlowImageChargeBasis,
        chargeEvidence: `官方零积分（0.124.0 ${mode}）· 已计入本机 24h 滚动记录（${updatedQuota.local24hRecordedCount} 次，重置时间 ${updatedQuota.windowResetsAt}）· 服务端余量：${updatedQuota.serverRemainingStatus === "reported" ? String(updatedQuota.serverConfirmedRemaining) : "未知（未上报）"}`,
        actualCosts: [
          {
            platform: "flow" as const,
            unitKey: "image_count",
            actualMinor: 1,
            basis: "actual_verified" as const,
          },
        ],
      };

      this.recordInspectionIntoLedger({
        ctx,
        seq,
        validated: {
          modelId: rule.modelId,
          aspectRatio,
          outputWidth: ctx.step.outputWidth ?? null,
          outputHeight: ctx.step.outputHeight ?? null,
          prompt: promptText || null,
        },
        refLabels: refCheck.labels,
        creditPool: "zero_credit_quota",
        creditCap: 0,
        actualCredits: 0,
        chargeInfo,
        remoteId,
        remoteArtifactRef,
        relPath,
        inspection,
        nowIso: finishIso,
      });

      this.quotaManager.upsertBatchItem({
        batchId: ctx.jobId,
        stepId: ctx.stepId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId: rule.modelId,
        aspectRatio,
        mode,
        promptSummary: promptText,
        status: inspection.ok ? "saved" : "pending_reconcile",
        remoteId,
        relativePath: relPath,
        sha256: inspection.sha256,
        format: inspection.format,
        width: inspection.width,
        height: inspection.height,
        updatedAt: finishIso,
      });

      this.submissionGuard.transitionLifecycle({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        submissionPhase: inspection.ok ? "saved" : "pending_settlement",
        remoteRef: remoteId,
        evidenceSummary: inspection.ok
          ? `原图已保存并校验（${inspection.format.toUpperCase()} ${inspection.width}×${inspection.height} · ${inspection.shortSha256}）`
          : `远端已生成但本地核验异常：${inspection.summary}`,
        updatedAt: finishIso,
      });

      const draft = this.buildArtifactDraft({
        seq,
        modelId: rule.modelId,
        relPath,
        remoteId,
        remoteArtifactRef,
        imageBytes,
        inspection,
      });

      return {
        outcome: "succeeded",
        remoteRef: remoteId,
        actualCosts: chargeInfo.actualCosts,
        settlementSource: "platform_verified",
        artifacts: [draft],
        summary: inspection.ok
          ? `Flow 第 ${seq.itemIndex}/${seq.totalItems} 张原图已保存并通过核验（${inspection.format.toUpperCase()} ${inspection.width}×${inspection.height} · SHA-256 ${inspection.shortSha256} · ${chargeInfo.chargeEvidence}）。`
          : `Flow 第 ${seq.itemIndex}/${seq.totalItems} 张图远端已完成，但本地校验未通过：${inspection.summary}`,
      };
    } finally {
      fs.rmSync(tempOutDir, { recursive: true, force: true });
    }
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    if (this.contractMode === "gflow_0_124_0") {
      return this.executeStepReal0124(ctx);
    }
    this.stats.generateCalls += 1;
    const nowIso = this.now().toISOString();
    const seq = this.resolveItemSequenceMeta(ctx.jobId, ctx.step);

    // Guard against challenge lockout
    if (this.challengeLockoutReason) {
      const reason = `Flow 人机/风控挑战锁定生效中，已阻止第 ${seq.itemIndex}/${seq.totalItems} 张图提交。`;
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
        reason,
        nextAction: `请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）完成核验后再试。`,
      };
    }

    const validated = validateFlowImageStepParams(ctx.step);
    if (!validated.ok) {
      return {
        outcome: "failed_before_submit",
        code: validated.code,
        reason: validated.reason,
        nextAction: validated.nextAction,
      };
    }

    const refCheck = this.resolveAuthorizedReferencePaths(ctx.projectId, ctx.step.inputs);
    if (!refCheck.ok) {
      return {
        outcome: "failed_before_submit",
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        reason: refCheck.reason,
        nextAction: "请仅引用项目已授权输入目录内的非敏感参考图。",
      };
    }

    // Hub computes the effective single-item credit cap strictly from Hub's reserved flow_credits!
    const reservedFlowEntry = ctx.reservedCosts.find(
      (c) => c.platform === "flow" && c.unitKey === "flow_credits",
    );
    const reservedCredits = Math.max(0, reservedFlowEntry?.minorUnits ?? 0);
    const effectiveCreditCap =
      ctx.flowCreditCap !== undefined
        ? Math.max(0, Math.min(Math.floor(ctx.flowCreditCap), reservedCredits))
        : reservedCredits;

    this.stats.creditCapsPassed.push({ stepId: ctx.stepId, creditCap: effectiveCreditCap });

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-flow-gen-"));
    const tempOutPath = path.join(tempDir, `flow-img-${String(seq.itemIndex).padStart(2, "0")}.part`);
    const creditPool = ctx.step.creditPool ?? "daily_flow_credits";

    const genArgv = buildFlowImageGenerateArgv({
      modelId: validated.params.modelId,
      aspectRatio: validated.params.aspectRatio,
      outputWidth: validated.params.outputWidth,
      outputHeight: validated.params.outputHeight,
      creditCap: effectiveCreditCap,
      creditPool,
      idempotencyToken: ctx.idempotencyToken,
      outputPath: tempOutPath,
      referencePaths: refCheck.realPaths,
      prompt: validated.params.prompt,
      itemIndex: seq.itemIndex,
    });

    this.ledger.upsertItem({
      jobId: ctx.jobId,
      stepId: ctx.stepId,
      projectId: ctx.projectId,
      itemIndex: seq.itemIndex,
      totalItems: seq.totalItems,
      modelId: validated.params.modelId,
      aspectRatio: validated.params.aspectRatio,
      expectedWidth: validated.params.outputWidth,
      expectedHeight: validated.params.outputHeight,
      referenceImageLabels: refCheck.labels,
      creditPool,
      creditCapPassed: effectiveCreditCap,
      chargeBasis: "unsettled_unknown",
      chargeEvidence: `正在逐张生成（Hub 强制单次限额 --max-credits ${effectiveCreditCap} · 仅 Flow 渠道）`,
      status: "generating",
      nowIso,
    });

    try {
      const cliRes = await this.runFlowCli({
        action: "image_generate",
        stepId: ctx.stepId,
        argv: genArgv,
        creditCap: effectiveCreditCap,
        signal: ctx.signal,
      });

      const parsedJson = tryParseJson(cliRes.stdout) ?? tryParseJson(cliRes.stderr);
      const combinedRaw = `${cliRes.stdout}\n${cliRes.stderr}\n${cliRes.errorMessage ?? ""}`;
      const issue = classifyFlowCommandIssue(cliRes);

      // 1. Pre-submit exit code 45 (credit cap exceeded/unknown inside gflow-cli)
      if (cliRes.exitCode === GFLOW_EXIT_CODE_CREDIT_CAP) {
        const reason = `Flow 单次限额守卫（--max-credits ${effectiveCreditCap} / 退出码 45）在提交前拦截了第 ${seq.itemIndex}/${seq.totalItems} 张图，未产生扣费。`;
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          chargeBasis: "not_charged",
          chargeEvidence: "提交前触及单次限额拦截，未扣费",
          status: "blocked",
          blockedCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
          blockedReason: reason,
          nowIso: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.BUDGET_BLOCKED,
          reason,
          nextAction: "已退回本张预留并保留前序成功图片；请核对实时报价或调整预算上限。",
        };
      }

      // 2. Paid / non-Flow provider refusal & V13 (#33) anti-pool-swap / anti-platform-swap refusal
      const paidReason = detectPaidOrNonFlowResponse(parsedJson, combinedRaw);
      const unauthorizedPoolOrSwap =
        parsedJson?.fallback_to_ai_credits === true ||
        parsedJson?.uses_ai_credits === true ||
        normalizePoolFromCli(parsedJson?.credit_pool ?? parsedJson?.pool) === "ai_credits" ||
        parsedJson?.platform_swap === true ||
        parsedJson?.insufficient_credits === true ||
        (typeof parsedJson?.fallback_platform === "string" &&
          parsedJson.fallback_platform.trim().length > 0);
      if (unauthorizedPoolOrSwap && !paidReason) {
        const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图执行时检测到积分不足或尝试跨池/跨平台回退（ai_credits / 其他平台），已硬性拦截（零换池、零切平台、零第三方付费回退），并保留前序成功图片。`;
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          chargeBasis: "not_charged",
          chargeEvidence: "拒绝积分不足时换池/切平台回退，未扣费",
          status: "blocked",
          blockedCode: HUB_ERROR_CODES.BUDGET_BLOCKED,
          blockedReason: reason,
          nowIso: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.BUDGET_BLOCKED,
          reason,
          nextAction: "已退回本张预留并保留已完成图片；严禁自动换池、切平台或使用第三方付费服务。",
        };
      }
      if (paidReason || issue.kind === "unsupported_provider") {
        const reason = paidReason ?? issue.detail;
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          chargeBasis: "not_charged",
          chargeEvidence: "拒绝切换非 Flow / 付费 API 渠道，未扣费",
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

      // 3. Human verification / anti-bot challenge -> lock immediately!
      if (issue.kind === "verification_required") {
        this.challengeLockoutReason = issue.detail;
        const reason = `生成第 ${seq.itemIndex}/${seq.totalItems} 张图时触发 Flow 人机验证/风控挑战，已立即停止后续新尝试并保留前序成果。`;
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          chargeBasis: "not_charged",
          chargeEvidence: "触发人机验证拦截，已停止后续新尝试",
          status: "blocked",
          blockedCode: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
          blockedReason: reason,
          nowIso: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.VERIFICATION_REQUIRED,
          reason,
          nextAction: `请立即前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）由本人完成人机验证，切勿自动反复重试。`,
        };
      }

      // 4. Lost receipt / disconnect / timeout AFTER possible submission -> reconciling (HOLD reservation, DO NOT resubmit!)
      if (detectDisconnectOutput(cliRes, parsedJson)) {
        const remoteId =
          (typeof parsedJson?.remote_id === "string" && parsedJson.remote_id.trim()) ||
          (typeof parsedJson?.media_id === "string" && parsedJson.media_id.trim()) ||
          ctx.expectedRemoteRef ||
          `flow_img_${ctx.attemptId.slice(-8)}`;
        const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图提交后发生失联/回执丢失（远端线索：${remoteId}），已保留前序成功成果并冻结本张预留进入待对账，后续图片已暂停等待对账（严禁盲目重投或整批重跑）。`;

        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          remoteId,
          chargeBasis: "unsettled_unknown",
          chargeEvidence: "提交后失联待对账（预留保持冻结，不自动重投）",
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
          nextAction: `请先调用 hub_control(action='reconcile') 按原远端编号找回并补下载，或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）核对活动记录。`,
        };
      }

      // 5. Explicit pre-submit refusal reported by CLI
      if (cliRes.exitCode !== 0 || !parsedJson) {
        const submittedFlag = parsedJson?.submitted === true;
        if (submittedFlag) {
          const remoteId =
            (typeof parsedJson?.remote_id === "string" && parsedJson.remote_id.trim()) ||
            ctx.expectedRemoteRef ||
            `flow_img_${ctx.attemptId.slice(-8)}`;
          return {
            outcome: "unknown_submission",
            code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
            remoteRef: remoteId,
            reason: `第 ${seq.itemIndex}/${seq.totalItems} 张图远端已受理但返回异常，已冻结预留进入待对账。`,
            nextAction: `请调用 hub_control(action='reconcile') 核对原远端编号 ${remoteId}。`,
          };
        }

        const safeErr = sanitizeDisplayText(
          (typeof parsedJson?.error === "string" ? parsedJson.error : "") ||
            cliRes.stderr ||
            cliRes.errorMessage ||
            `退出码 ${cliRes.exitCode}`,
          180,
        );
        const reason = `第 ${seq.itemIndex}/${seq.totalItems} 张图提交前失败（未发生扣费）：${safeErr}`;
        this.ledger.upsertItem({
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
          itemIndex: seq.itemIndex,
          totalItems: seq.totalItems,
          modelId: validated.params.modelId,
          aspectRatio: validated.params.aspectRatio,
          creditCapPassed: effectiveCreditCap,
          chargeBasis: "not_charged",
          chargeEvidence: "确认未提交，预留将安全退回",
          status: "blocked",
          blockedCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          blockedReason: reason,
          nowIso: this.now().toISOString(),
        });
        return {
          outcome: "failed_before_submit",
          code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          reason,
          nextAction: "已保留前序图片并退回本张预留，核查后可安全重试单张。",
        };
      }

      // 6. Successful remote generation -> extract remoteId, charge evidence, and run 4-point real binary inspection!
      const remoteId =
        (typeof parsedJson.remote_id === "string" && parsedJson.remote_id.trim()) ||
        (typeof parsedJson.media_id === "string" && parsedJson.media_id.trim()) ||
        ctx.expectedRemoteRef ||
        `flow_img_${ctx.attemptId.slice(-8)}`;
      const remoteArtifactRef =
        (typeof parsedJson.remote_artifact_ref === "string" &&
          parsedJson.remote_artifact_ref.trim()) ||
        (typeof parsedJson.artifact_ref === "string" && parsedJson.artifact_ref.trim()) ||
        `${remoteId}#image-${String(seq.itemIndex).padStart(2, "0")}`;

      const actualCreditsRaw =
        asNonNegNumber(parsedJson.actual_credits) ??
        asNonNegNumber(parsedJson.credits_spent) ??
        asNonNegNumber(parsedJson.credits);
      const settlementSource: "platform_verified" | "estimated" =
        parsedJson.settlement_source === "estimated" || actualCreditsRaw === null
          ? "estimated"
          : "platform_verified";
      const chargeInfo = buildChargeEvidenceText({
        actualCredits: actualCreditsRaw,
        reservedCredits,
        creditCap: effectiveCreditCap,
        creditPool:
          normalizePoolFromCli(parsedJson.credit_pool ?? parsedJson.pool) ?? creditPool,
        settlementSource,
      });

      const imageBytes = this.extractDownloadedBytes(parsedJson, tempOutPath);
      const expectedSha256 =
        typeof parsedJson.expected_sha256 === "string" && parsedJson.expected_sha256.trim()
          ? parsedJson.expected_sha256.trim()
          : null;
      const existingHashes = this.ledger.getArchivedHashesInJob(ctx.jobId, ctx.stepId);

      const inspection = inspectFlowImageBytes(imageBytes, {
        expectedWidth: validated.params.outputWidth,
        expectedHeight: validated.params.outputHeight,
        expectedAspectRatio: validated.params.aspectRatio,
        expectedSha256,
        existingHashes,
      });

      const ext =
        inspection.format === "jpeg"
          ? "jpg"
          : inspection.format === "webp"
            ? "webp"
            : "png";
      const paddedIdx = String(seq.itemIndex).padStart(2, "0");
      const relPath = `${normalizeRelativeDir(ctx.outputDir)}/${ctx.jobId}/${ctx.stepId}/flow-image-${paddedIdx}.${ext}`;
      const finishIso = this.now().toISOString();

      this.recordInspectionIntoLedger({
        ctx,
        seq,
        validated: validated.params,
        refLabels: refCheck.labels,
        creditPool,
        creditCap: effectiveCreditCap,
        actualCredits: actualCreditsRaw,
        chargeInfo,
        remoteId,
        remoteArtifactRef,
        relPath,
        inspection,
        nowIso: finishIso,
      });

      const draft = this.buildArtifactDraft({
        seq,
        modelId: validated.params.modelId,
        relPath,
        remoteId,
        remoteArtifactRef,
        imageBytes,
        inspection,
      });

      const summary = inspection.ok
        ? `Flow 第 ${seq.itemIndex}/${seq.totalItems} 张图生成并核验通过（远端编号 ${remoteId} · ${inspection.width}×${inspection.height} · SHA-256 ${inspection.shortSha256} · ${chargeInfo.chargeEvidence}）。`
        : `Flow 第 ${seq.itemIndex}/${seq.totalItems} 张图远端已生成（${remoteId}），但本地四项二进制核验未通过：${inspection.summary}（已保留远端编号，仅补下载原图，严禁整批重投）。`;

      return {
        outcome: "succeeded",
        remoteRef: remoteId,
        actualCosts: chargeInfo.actualCosts,
        settlementSource,
        artifacts: [draft],
        summary,
      };
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async cancelStep(_ctx: StepCancelContext): Promise<StepCancelResult> {
    return {
      attempted: false,
      cancellable: false,
      confirmed: false,
      possibleCharge: true,
      message:
        "Flow 图片已提交至远端后无法中途取消，已阻止后续未提交图片派发；本张仍可能产生消耗，请通过核对原任务确认结果。",
    };
  }

  async lookupRemoteAttempt(
    ctx: RemoteAttemptLookupContext,
  ): Promise<RemoteAttemptLookupResult> {
    this.stats.lookupCalls += 1;
    const nowIso = this.now().toISOString();
    const seq = this.resolveItemSequenceMeta(ctx.jobId, ctx.step);
    const validated = validateFlowImageStepParams(ctx.step);
    const modelId = validated.ok ? validated.params.modelId : DEFAULT_FLOW_IMAGE_MODEL;
    const aspectRatio = validated.ok ? validated.params.aspectRatio : DEFAULT_FLOW_ASPECT_RATIO;
    const remoteLookupId =
      ctx.remoteRef ?? ctx.expectedRemoteRef ?? `flow_img_${ctx.attemptId.slice(-8)}`;

    const statusArgv =
      this.contractMode === "gflow_0_124_0"
        ? ["data", "media", remoteLookupId, "--check", "--json"]
        : buildFlowMediaStatusArgv({
            remoteId: remoteLookupId,
            idempotencyToken: ctx.idempotencyToken,
          });

    const cliRes = await this.runFlowCli({
      action: "media_status",
      stepId: ctx.stepId,
      argv: statusArgv,
      creditCap: null,
      realContract: this.contractMode === "gflow_0_124_0",
    });

    const parsedJson = tryParseJson(cliRes.stdout) ?? tryParseJson(cliRes.stderr);
    const issue = classifyFlowCommandIssue(cliRes);

    if (issue.kind === "verification_required") {
      this.challengeLockoutReason = issue.detail;
      return {
        state: "unknown",
        remoteTaskId: remoteLookupId,
        note: `查询原任务状态时触发人机验证挑战，已停止继续查询，请前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）核对。`,
      };
    }

    if (cliRes.exitCode !== 0 || !parsedJson) {
      return {
        state: "unknown",
        remoteTaskId: remoteLookupId,
        note: `暂无法确认远端任务 ${remoteLookupId} 的结果，保持待对账与预留冻结（重投次数 0）。`,
      };
    }

    const remoteState = String(parsedJson.state ?? parsedJson.status ?? "unknown").toLowerCase();
    const actualRemoteId =
      (typeof parsedJson.remote_id === "string" && parsedJson.remote_id.trim()) ||
      (typeof parsedJson.media_id === "string" && parsedJson.media_id.trim()) ||
      remoteLookupId;

    if (remoteState === "running" || remoteState === "processing" || remoteState === "pending") {
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId,
        aspectRatio,
        remoteId: actualRemoteId,
        status: "reconciling",
        chargeBasis: "unsettled_unknown",
        chargeEvidence: `远端任务 ${actualRemoteId} 仍在生成中，继续等待（重投 0 次）`,
        nowIso,
      });
      return {
        state: "found_running",
        remoteTaskId: actualRemoteId,
        note: `远端原任务 ${actualRemoteId} 仍在处理中，已保持预留并阻止后续第 ${seq.itemIndex + 1} 张图派发。`,
      };
    }

    if (remoteState === "not_submitted" || remoteState === "not_found_unsubmitted") {
      this.ledger.upsertItem({
        jobId: ctx.jobId,
        stepId: ctx.stepId,
        projectId: ctx.projectId,
        itemIndex: seq.itemIndex,
        totalItems: seq.totalItems,
        modelId,
        aspectRatio,
        remoteId: null,
        status: "blocked",
        chargeBasis: "not_charged",
        chargeEvidence: "远端证实原请求未受理，未扣费",
        nowIso,
      });
      return {
        state: "confirmed_not_submitted",
        note: `远端已核实幂等键 ${ctx.idempotencyToken} 未受理，可安全退回预留后重试单张。`,
      };
    }

    if (remoteState === "succeeded" || remoteState === "completed" || remoteState === "found_succeeded") {
      const remoteArtifactRef =
        (typeof parsedJson.remote_artifact_ref === "string" &&
          parsedJson.remote_artifact_ref.trim()) ||
        (typeof parsedJson.artifact_ref === "string" && parsedJson.artifact_ref.trim()) ||
        `${actualRemoteId}#image-${String(seq.itemIndex).padStart(2, "0")}`;

      // Fetch ONLY the original remote image via media download (legacy 0.2 only; 0.124.0 has NO image download!)
      const dlRes =
        this.contractMode === "gflow_0_124_0"
          ? {
              ok: false as const,
              reason:
                "真实 gflow-cli 0.124.0 的 data download 仅支持视频 media_id，不支持图片补下载；已确认远端存在原记录，请从本地输出目录或 Flow 官方网页恢复原图（重新生成次数 0）。",
            }
          : await this.fetchOriginalMediaBytes({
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
      const existingLedgerItem = this.ledger.getItem(ctx.jobId, ctx.stepId);
      const creditPool =
        normalizePoolFromCli(parsedJson.credit_pool ?? parsedJson.pool) ??
        ctx.step.creditPool ??
        existingLedgerItem?.creditPool ??
        "daily_flow_credits";
      const chargeInfo = buildChargeEvidenceText({
        actualCredits: actualCreditsRaw,
        reservedCredits,
        creditCap: existingLedgerItem?.creditCapPassed ?? reservedCredits,
        creditPool,
        settlementSource,
      });

      const paddedIdx = String(seq.itemIndex).padStart(2, "0");
      const existingHashes = this.ledger.getArchivedHashesInJob(ctx.jobId, ctx.stepId);

      const imageBytes = dlRes.ok ? dlRes.bytes : new Uint8Array(0);
      const inspection = dlRes.ok
        ? inspectFlowImageBytes(imageBytes, {
            expectedWidth: validated.ok ? validated.params.outputWidth : null,
            expectedHeight: validated.ok ? validated.params.outputHeight : null,
            expectedAspectRatio: aspectRatio,
            expectedSha256: dlRes.expectedSha256,
            existingHashes,
          })
        : {
            ok: false,
            format: "unknown" as const,
            mimeType: "image/png",
            sizeBytes: 0,
            sha256: crypto.createHash("sha256").update(remoteArtifactRef).digest("hex"),
            shortSha256: crypto.createHash("sha256").update(remoteArtifactRef).digest("hex").slice(0, 12),
            width: null,
            height: null,
            decodable: false,
            dimensionsOk: false,
            digestOk: false,
            duplicateDetected: false,
            duplicateOfStepId: null,
            duplicateOfItemIndex: null,
            issues: [dlRes.reason],
            summary: dlRes.reason,
          };

      const ext =
        inspection.format === "jpeg"
          ? "jpg"
          : inspection.format === "webp"
            ? "webp"
            : "png";
      const relPath = `${normalizeRelativeDir(ctx.outputDir)}/${ctx.jobId}/${ctx.stepId}/flow-image-${paddedIdx}.${ext}`;

      this.recordInspectionIntoLedger({
        ctx: {
          jobId: ctx.jobId,
          stepId: ctx.stepId,
          projectId: ctx.projectId,
        },
        seq,
        validated: validated.ok
          ? validated.params
          : {
              modelId,
              aspectRatio,
              outputWidth: null,
              outputHeight: null,
              prompt: null,
            },
        refLabels: existingLedgerItem?.referenceImageLabels ?? [],
        creditPool: String(creditPool),
        creditCap: existingLedgerItem?.creditCapPassed ?? reservedCredits,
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
        relPath,
        remoteId: actualRemoteId,
        remoteArtifactRef,
        imageBytes,
        inspection,
      });

      return {
        state: "found_succeeded",
        remoteTaskId: actualRemoteId,
        settlementSource,
        actualCosts: chargeInfo.actualCosts,
        artifacts: [draft],
        note: `已按原远端编号 ${actualRemoteId} 找回第 ${seq.itemIndex}/${seq.totalItems} 张图并只拉取原文件（重投生成次数 0）。`,
      };
    }

    return {
      state: "unknown",
      remoteTaskId: actualRemoteId,
      note: `远端任务 ${actualRemoteId} 状态仍未明朗，保持待对账并冻结预留（重投次数 0）。`,
    };
  }

  async downloadRemoteArtifact(
    ctx: RemoteArtifactDownloadContext,
  ): Promise<RemoteArtifactDownloadResult> {
    if (this.contractMode === "gflow_0_124_0") {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason:
          "真实 gflow-cli 0.124.0 的 data download 仅支持视频 media_id，不支持图片补下载；请先通过 data media --check 核对原记录或从本地输出目录恢复（重新生成次数 0）。",
        nextAction: `请使用素材恢复查询（data media ${ctx.remoteArtifactRef} --check --json）核对远端状态，或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）手动下载原图。`,
      };
    }
    const dlRes = await this.fetchOriginalMediaBytes({
      stepId: ctx.stepId,
      remoteArtifactRef: ctx.remoteArtifactRef,
    });

    if (!dlRes.ok) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: dlRes.reason,
        nextAction: `请稍后再次执行单张补下载（redownload_artifact），或前往 Flow 官方网页（${FLOW_OFFICIAL_URL}）手动下载 ${ctx.remoteArtifactRef}。`,
      };
    }

    const existingItem = this.ledger.getItem(ctx.jobId, ctx.stepId);
    const existingHashes = this.ledger.getArchivedHashesInJob(ctx.jobId, ctx.stepId);
    const inspection = inspectFlowImageBytes(dlRes.bytes, {
      expectedWidth: existingItem?.expectedWidth ?? null,
      expectedHeight: existingItem?.expectedHeight ?? null,
      expectedAspectRatio: existingItem?.aspectRatio ?? null,
      expectedSha256: dlRes.expectedSha256,
      existingHashes,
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
          aspectRatio: existingItem.aspectRatio,
          sizeBytes: inspection.sizeBytes,
          sha256: inspection.sha256,
          width: inspection.width,
          height: inspection.height,
          decodable: inspection.decodable,
          dimensionsOk: inspection.dimensionsOk,
          digestOk: inspection.digestOk,
          duplicateDetected: inspection.duplicateDetected,
          duplicateOfStepId: inspection.duplicateOfStepId,
          inspectionSummary: inspection.summary,
          status: inspection.duplicateDetected ? "duplicate_alert" : "redownload_needed",
          blockedCode: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          blockedReason: inspection.summary,
          nowIso,
        });
      }
      return {
        ok: false,
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        reason: `补下载原图（${ctx.remoteArtifactRef}）未通过四项二进制校验（重新生成次数 0）：${inspection.summary}`,
        nextAction: "已拒绝写入损坏或重复文件；请稍后再次仅补下载原图或前往 Flow 官网核查。",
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
        aspectRatio: existingItem.aspectRatio,
        remoteId: existingItem.remoteId ?? ctx.remoteRef,
        remoteArtifactRef: ctx.remoteArtifactRef,
        relativePath: ctx.relativePath,
        mimeType: inspection.mimeType,
        sizeBytes: inspection.sizeBytes,
        sha256: inspection.sha256,
        width: inspection.width,
        height: inspection.height,
        decodable: inspection.decodable,
        dimensionsOk: inspection.dimensionsOk,
        digestOk: inspection.digestOk,
        duplicateDetected: false,
        duplicateOfStepId: null,
        inspectionSummary: `补下载核验通过（重新生成次数 0）：${inspection.summary}`,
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
      note: `已仅通过 media download 补取原远端图片 ${ctx.remoteArtifactRef} 并通过四项二进制校验（重新生成次数 0）。`,
    };
  }

  private async fetchOriginalMediaBytes(params: {
    stepId: string;
    remoteArtifactRef: string;
  }): Promise<
    | { ok: true; bytes: Uint8Array; expectedSha256: string | null }
    | { ok: false; reason: string }
  > {
    this.stats.downloadCalls += 1;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hub-flow-dl-"));
    const tempOutPath = path.join(tempDir, "redownload.part");
    const dlArgv = buildFlowMediaDownloadArgv({
      remoteArtifactRef: params.remoteArtifactRef,
      outputPath: tempOutPath,
    });

    try {
      const cliRes = await this.runFlowCli({
        action: "media_download",
        stepId: params.stepId,
        argv: dlArgv,
        creditCap: null,
      });

      const parsedJson = tryParseJson(cliRes.stdout) ?? tryParseJson(cliRes.stderr);
      const issue = classifyFlowCommandIssue(cliRes);
      if (issue.kind === "verification_required") {
        this.challengeLockoutReason = issue.detail;
        return { ok: false, reason: "补下载原图时触发人机验证，已停止重试，请前往 Flow 官网核对。" };
      }
      if (cliRes.exitCode !== 0) {
        const errText = sanitizeDisplayText(
          (typeof parsedJson?.error === "string" ? parsedJson.error : "") ||
            cliRes.stderr ||
            cliRes.errorMessage ||
            `退出码 ${cliRes.exitCode}`,
          160,
        );
        return { ok: false, reason: `原图补下载命令失败（重新生成次数 0）：${errText}` };
      }

      const bytes = this.extractDownloadedBytes(parsedJson, tempOutPath);
      const expectedSha256 =
        typeof parsedJson?.expected_sha256 === "string" && parsedJson.expected_sha256.trim()
          ? parsedJson.expected_sha256.trim()
          : null;
      return { ok: true, bytes, expectedSha256 };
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
    if (parsedJson && typeof parsedJson.output_path === "string" && fs.existsSync(parsedJson.output_path)) {
      return new Uint8Array(fs.readFileSync(parsedJson.output_path));
    }
    if (parsedJson && typeof parsedJson.image_base64 === "string" && parsedJson.image_base64.trim()) {
      return new Uint8Array(Buffer.from(parsedJson.image_base64.trim(), "base64"));
    }
    return new Uint8Array(0);
  }

  private recordInspectionIntoLedger(params: {
    ctx: { jobId: string; stepId: string; projectId: string };
    seq: { itemIndex: number; totalItems: number };
    validated: ValidatedFlowImageParams;
    refLabels: string[];
    creditPool: string;
    creditCap: number;
    actualCredits: number | null;
    chargeInfo: { chargeBasis: FlowImageChargeBasis; chargeEvidence: string };
    remoteId: string;
    remoteArtifactRef: string;
    relPath: string;
    inspection: FlowImageInspectionResult;
    nowIso: string;
  }): void {
    const status = params.inspection.ok
      ? "completed"
      : params.inspection.duplicateDetected
        ? "duplicate_alert"
        : "redownload_needed";

    this.ledger.upsertItem({
      jobId: params.ctx.jobId,
      stepId: params.ctx.stepId,
      projectId: params.ctx.projectId,
      itemIndex: params.seq.itemIndex,
      totalItems: params.seq.totalItems,
      modelId: params.validated.modelId,
      aspectRatio: params.validated.aspectRatio,
      expectedWidth: params.validated.outputWidth,
      expectedHeight: params.validated.outputHeight,
      referenceImageLabels: params.refLabels,
      creditPool: params.creditPool,
      creditCapPassed: params.creditCap,
      actualCredits: params.actualCredits,
      imageCountCharged: 1,
      chargeBasis: params.chargeInfo.chargeBasis,
      chargeEvidence: params.chargeInfo.chargeEvidence,
      remoteId: params.remoteId,
      remoteArtifactRef: params.remoteArtifactRef,
      relativePath: params.relPath,
      mimeType: params.inspection.mimeType,
      sizeBytes: params.inspection.sizeBytes,
      sha256: params.inspection.sha256,
      width: params.inspection.width,
      height: params.inspection.height,
      decodable: params.inspection.decodable,
      dimensionsOk: params.inspection.dimensionsOk,
      digestOk: params.inspection.digestOk,
      duplicateDetected: params.inspection.duplicateDetected,
      duplicateOfStepId: params.inspection.duplicateOfStepId,
      inspectionSummary: params.inspection.summary,
      status,
      blockedCode: params.inspection.ok ? null : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      blockedReason: params.inspection.ok ? null : params.inspection.summary,
      nowIso: params.nowIso,
    });
  }

  private buildArtifactDraft(params: {
    seq: { itemIndex: number; totalItems: number };
    modelId: string;
    relPath: string;
    remoteId: string;
    remoteArtifactRef: string;
    imageBytes: Uint8Array;
    inspection: FlowImageInspectionResult;
  }): SimulatedArtifactDraft {
    return {
      kind: "image",
      title: `Flow 图片 #${params.seq.itemIndex}/${params.seq.totalItems}（${params.modelId}）`,
      relativePath: params.relPath,
      mimeType: params.inspection.mimeType,
      sizeBytes: params.inspection.sizeBytes,
      sha256: params.inspection.sha256,
      verificationStatus: params.inspection.ok ? "verified" : "failed",
      verificationNote: params.inspection.summary,
      remoteRef: params.remoteId,
      remoteArtifactRef: params.remoteArtifactRef,
      contentBytes: params.inspection.ok ? params.imageBytes : undefined,
      isSimulated: this.mode === "simulated",
      inspectionFailure: params.inspection.ok ? undefined : params.inspection.summary,
      width: params.inspection.width,
      height: params.inspection.height,
      duplicateDetected: params.inspection.duplicateDetected,
    };
  }
}

export interface CompositePlatformStepDriverOptions {
  flowImageDriver?: FlowImageStepDriver;
  fallbackDriver: StepExecutionDriver;
}

/**
 * Platform-dispatched composite execution driver for WorkerEngine:
 * - Routes `flow:generate_image` to `FlowImageStepDriver` when configured (or explicitly disabled).
 * - Falls back to `SimulatedStepDriver` for all other platforms/actions and offline simulations,
 *   ensuring zero regressions on Wave 1–3 tests and clean coexistence with parallel #10/#14 drivers.
 */
export class CompositePlatformStepDriver implements StepExecutionDriver {
  readonly mode: "simulated" | "real";
  readonly flowImageDriver?: FlowImageStepDriver;
  readonly fallbackDriver: StepExecutionDriver;

  constructor(options: CompositePlatformStepDriverOptions) {
    this.flowImageDriver = options.flowImageDriver;
    this.fallbackDriver = options.fallbackDriver;
    this.mode = options.fallbackDriver.mode;
  }

  private shouldUseFlowImageDriver(platform: string, action?: string): boolean {
    if (!this.flowImageDriver) {
      return false;
    }
    if (platform !== "flow") {
      return false;
    }
    if (action !== undefined && action !== "flow:generate_image") {
      return false;
    }
    return this.flowImageDriver.isConfigured() || this.flowImageDriver.isDisabled();
  }

  supportsPerImageExpansionForStep(step: PlanStepInput): boolean {
    if (this.shouldUseFlowImageDriver(step.platform, step.action)) {
      return Boolean(this.flowImageDriver?.supportsPerImageExpansionForStep(step));
    }
    return Boolean(this.fallbackDriver.supportsPerImageExpansionForStep?.(step));
  }

  async quoteStep(ctx: StepQuoteContext): Promise<StepLiveQuote> {
    if (this.shouldUseFlowImageDriver(ctx.step.platform, ctx.step.action)) {
      return this.flowImageDriver!.quoteStep(ctx);
    }
    return this.fallbackDriver.quoteStep(ctx);
  }

  async executeStep(ctx: StepExecutionContext): Promise<StepExecutionOutcome> {
    if (this.shouldUseFlowImageDriver(ctx.step.platform, ctx.step.action)) {
      return this.flowImageDriver!.executeStep(ctx);
    }
    return this.fallbackDriver.executeStep(ctx);
  }

  async cancelStep(ctx: StepCancelContext): Promise<StepCancelResult> {
    if (this.shouldUseFlowImageDriver(ctx.step.platform, ctx.step.action)) {
      return {
        attempted: false,
        cancellable: false,
        confirmed: false,
        possibleCharge: true,
        message: "Flow 图片已提交至远端后无法中途取消，已阻止后续未提交图片派发；本张仍可能产生消耗，请通过核对原任务确认结果。",
      };
    }
    if (this.fallbackDriver.cancelStep) {
      return this.fallbackDriver.cancelStep(ctx);
    }
    return {
      attempted: false,
      cancellable: false,
      confirmed: false,
      possibleCharge: true,
      message: "当前执行驱动不支持中途取消。",
    };
  }

  async stopRuntime(ctx: RuntimeStopContext): Promise<RuntimeStopResult> {
    if (this.fallbackDriver.stopRuntime) {
      return this.fallbackDriver.stopRuntime(ctx);
    }
    return {
      confirmed: false,
      possibleCharge: false,
      message: "当前执行驱动未提供运行时停机接口。",
    };
  }

  async lookupRemoteAttempt(ctx: RemoteAttemptLookupContext): Promise<RemoteAttemptLookupResult> {
    if (this.shouldUseFlowImageDriver(ctx.platform, ctx.step.action)) {
      return this.flowImageDriver!.lookupRemoteAttempt(ctx);
    }
    if (this.fallbackDriver.lookupRemoteAttempt) {
      return this.fallbackDriver.lookupRemoteAttempt(ctx);
    }
    return {
      state: "unknown",
      remoteTaskId: ctx.remoteRef,
      note: "当前执行驱动不支持远端查询。",
    };
  }

  async downloadRemoteArtifact(
    ctx: RemoteArtifactDownloadContext,
  ): Promise<RemoteArtifactDownloadResult> {
    if (
      ctx.platform === "flow" &&
      ctx.kind === "image" &&
      this.shouldUseFlowImageDriver("flow", "flow:generate_image")
    ) {
      return this.flowImageDriver!.downloadRemoteArtifact(ctx);
    }
    if (this.fallbackDriver.downloadRemoteArtifact) {
      return this.fallbackDriver.downloadRemoteArtifact(ctx);
    }
    return {
      ok: false,
      code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
      reason: "当前执行驱动不支持补下载原产物。",
      nextAction: "请前往平台官网核对并手动下载。",
    };
  }
}
