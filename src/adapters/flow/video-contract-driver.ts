import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  HUB_ERROR_CODES,
  HubError,
  SUBMISSION_PHASE_LABELS,
  sanitizeDisplayText,
  type FlowVideo0124Aspect,
  type FlowVideo0124InputMode,
  type FlowVideo0124Model,
  type FlowVideo0124Resolution,
  type FlowVideoContractSummary,
  type FlowVideoGuardErrorCode,
  type FlowVideoLimitCheckRequest,
  type FlowVideoLimitCheckResult,
  type FlowVideoPoolIsolationStatus,
  type FlowVideoRealRunResult,
  type FlowVideoSettlementStatus,
  type SubmissionPhase,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import type { DirectBudgetCoordinator } from "../../policy/index.js";
import {
  SubmissionGuardLedger,
  acquireOrDeduplicateSubmissionInTx,
  ensureSubmissionGuardSchema,
} from "../../worker/submission-guard.js";
import { assertFlowArgsMatchRealContract } from "./command-contract.js";
import {
  FLOW_CREDITS_DOCS_URL,
  GFLOW_BASELINE_VERSION,
  GFLOW_DEFAULT_TIMEOUT_MS,
  GFLOW_EXIT_CODE_CREDIT_CAP,
} from "./constants.js";
import { buildIsolatedFlowEnv } from "./managed-setup.js";
import type { FlowCommandResult } from "./types.js";
import { inspectFlowVideoBytes, type DetectedVideoFormat } from "./video-inspector.js";

/**
 * R16 (#64): 基于 R03 (#51) 真实未登录隔离版 gflow-cli 0.124.0 帮助契约核对的
 * 视频枚举与独立 5 维控费常量。
 */
export const FLOW_VIDEO_USAGE_DOCS_URL = FLOW_CREDITS_DOCS_URL;

export const FLOW_VIDEO_0_124_0_MODELS: readonly FlowVideo0124Model[] = Object.freeze([
  "omni-1.2-flash",
  "omni-1.2",
  "veo-lite",
  "veo-lite-lp",
]);

export const FLOW_VIDEO_0_124_0_RESOLUTIONS: readonly FlowVideo0124Resolution[] = Object.freeze([
  "360p",
  "720p",
]);

export const FLOW_VIDEO_0_124_0_ASPECTS: readonly FlowVideo0124Aspect[] = Object.freeze([
  "9:16",
  "16:9",
]);

export const FLOW_VIDEO_0_124_0_DURATIONS: readonly number[] = Object.freeze([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
]);

export const FLOW_VIDEO_0_124_0_INPUT_MODES: readonly FlowVideo0124InputMode[] = Object.freeze([
  "t2v",
  "i2v",
  "first_last_frame",
  "r2v",
]);

export const FLOW_VIDEO_0_124_0_FORBIDDEN_TOKENS: readonly string[] = Object.freeze([
  "video quote",
  "--pool",
  "--item-index",
  "--idempotency-key",
  "--provider（video 命令组无此参数）",
  "--prompt（提示词必须为位置参数）",
  "-o <filepath>（-o 仅指输出格式 id|json|table）",
  "veo-3-fast（0.124.0 不存在）",
  "1080p（t2v 不支持，仅 video upscale --scale）",
  "1:1（t2v 仅支持 9:16 / 16:9）",
]);

export const FLOW_VIDEO_POOL_ISOLATION_NOTE =
  "gflow credits user --json 仅返回总积分，不保证每日/月度/额外购买积分池拆分；若授权限定单一积分池且无法证明分池隔离，Hub 必须在提交前硬性停止（绝不假装 --max-credits 能保证单池隔离，也绝不回退开发者 API）。";

const MODEL_SET = new Set<string>(FLOW_VIDEO_0_124_0_MODELS);
const RES_SET = new Set<string>(FLOW_VIDEO_0_124_0_RESOLUTIONS);
const ASPECT_SET = new Set<string>(FLOW_VIDEO_0_124_0_ASPECTS);
const DURATION_SET = new Set<number>(FLOW_VIDEO_0_124_0_DURATIONS);
const INPUT_MODE_SET = new Set<string>(FLOW_VIDEO_0_124_0_INPUT_MODES);
const SHELL_META_RE = /(?:[;&|`$<>]|\r|\n|\u0000)/;
const MAX_VIDEO_CLI_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface FlowVideoSpecPricingEntry {
  readonly model: FlowVideo0124Model;
  readonly resolution: FlowVideo0124Resolution;
  readonly durationSeconds: number;
  readonly inputMode: FlowVideo0124InputMode;
  /**
   * 基于官方视频用量说明整理的保守单条上限参考值（单位：Flow 积分）。
   * 设为 null 表示价格未知/待核验，提交前守卫必须以 COST_UNKNOWN 硬性拦截。
   */
  readonly perClipCredits: number | null;
  readonly notes: string;
}

/**
 * 经核实的 gflow-cli 0.124.0 5 维视频规格保守上限参考表。
 * 绝不套用图片零积分规则或其他规格价格；11–15 秒及未列入组合默认为未知价（COST_UNKNOWN）。
 */
function buildSpecMatrix(): readonly FlowVideoSpecPricingEntry[] {
  const entries: FlowVideoSpecPricingEntry[] = [];
  const basePerClip: Record<FlowVideo0124Model, Record<FlowVideo0124Resolution, number>> = {
    "veo-lite-lp": { "360p": 5, "720p": 10 },
    "veo-lite": { "360p": 10, "720p": 20 },
    "omni-1.2-flash": { "360p": 12, "720p": 24 },
    "omni-1.2": { "360p": 20, "720p": 40 },
  };
  const modeMultiplier: Record<FlowVideo0124InputMode, number> = {
    t2v: 1,
    i2v: 1,
    first_last_frame: 1.25,
    r2v: 1.5,
  };
  const verifiedDurationsByModel: Record<FlowVideo0124Model, readonly number[]> = {
    "veo-lite-lp": [5, 8],
    "veo-lite": [5, 8],
    "omni-1.2-flash": [3, 4, 5, 6, 7, 8, 9, 10],
    "omni-1.2": [3, 4, 5, 6, 7, 8, 9, 10],
  };

  for (const model of FLOW_VIDEO_0_124_0_MODELS) {
    const verifiedDurations = new Set<number>(verifiedDurationsByModel[model]);
    for (const resolution of FLOW_VIDEO_0_124_0_RESOLUTIONS) {
      const fiveSecBase = basePerClip[model][resolution];
      for (const durationSeconds of FLOW_VIDEO_0_124_0_DURATIONS) {
        for (const inputMode of FLOW_VIDEO_0_124_0_INPUT_MODES) {
          const isKnown = verifiedDurations.has(durationSeconds);
          const perClipCredits = isKnown
            ? Math.max(1, Math.ceil((fiveSecBase * (durationSeconds / 5)) * modeMultiplier[inputMode]))
            : null;
          entries.push({
            model,
            resolution,
            durationSeconds,
            inputMode,
            perClipCredits,
            notes: isKnown
              ? "官方视频用量参考保守上限（按模型/时长/分辨率/数量/输入方式 5 维独立核算，实际以提交时 --max-credits 与回执为准）。"
              : "该时长规格尚无已核实单价（COST_UNKNOWN），禁止自动提交。",
          });
        }
      }
    }
  }
  return Object.freeze(entries);
}

export const FLOW_VIDEO_0_124_0_SPEC_MATRIX: readonly FlowVideoSpecPricingEntry[] = buildSpecMatrix();

export interface FlowVideo5DimSpecKeyResult {
  specKey: string;
  specFingerprint: string;
  normalized: {
    model: string;
    durationSeconds: number;
    resolution: string;
    count: number;
    inputMode: string;
    aspect: string;
  };
}

/**
 * 计算 5 维视频规格键与 SHA-256 指纹：模型、时长、分辨率、数量、输入方式（另附画幅）。
 * 任意一个维度变更都会产生完全不同的 specKey 与 specFingerprint，强制重查规格与上限。
 */
export function computeFlowVideo5DimSpecKey(params: {
  model: string;
  durationSeconds: number;
  resolution: string;
  count: number;
  inputMode: string;
  aspect?: string;
}): FlowVideo5DimSpecKeyResult {
  const model = String(params.model ?? "").trim().toLowerCase();
  const durationSeconds = Number(params.durationSeconds);
  const resolution = String(params.resolution ?? "").trim().toLowerCase();
  const count = Number(params.count);
  const inputMode = String(params.inputMode ?? "t2v").trim().toLowerCase();
  const aspect = String(params.aspect ?? "16:9").trim();

  const specKey = `${model}|${durationSeconds}s|${resolution}|x${count}|${inputMode}|${aspect}`;
  const specFingerprint = crypto
    .createHash("sha256")
    .update(`flow-video-0.124.0:${specKey}`, "utf8")
    .digest("hex")
    .slice(0, 16);

  return {
    specKey,
    specFingerprint,
    normalized: {
      model,
      durationSeconds,
      resolution,
      count,
      inputMode,
      aspect,
    },
  };
}

export function lookupFlowVideo0124SpecCredits(spec: {
  model: string;
  durationSeconds: number;
  resolution: string;
  inputMode: string;
}): { found: boolean; perClipCredits: number | null; entry: FlowVideoSpecPricingEntry | null } {
  const normModel = spec.model.trim().toLowerCase();
  const normRes = spec.resolution.trim().toLowerCase();
  const normMode = spec.inputMode.trim().toLowerCase();
  const entry =
    FLOW_VIDEO_0_124_0_SPEC_MATRIX.find(
      (item) =>
        item.model === normModel &&
        item.resolution === normRes &&
        item.durationSeconds === spec.durationSeconds &&
        item.inputMode === normMode,
    ) ?? null;

  if (!entry) {
    return { found: false, perClipCredits: null, entry: null };
  }
  return {
    found: true,
    perClipCredits: entry.perClipCredits,
    entry,
  };
}

/**
 * 构造真实 gflow-cli 0.124.0 `video t2v` 命令参数，并通过 R03 契约守卫硬性校验。
 * 提示词为位置参数；输出目录使用 `--out-dir`（而非 `-o`）；时长为纯数字秒数（如 `5`）。
 * 严禁传入 `--provider`、`--pool`、`--item-index`、`--idempotency-key`、`--prompt` 或 `video quote`。
 */
export function buildRealFlowVideoT2vArgv(params: {
  prompt: string;
  model: FlowVideo0124Model;
  aspect: FlowVideo0124Aspect;
  resolution: FlowVideo0124Resolution;
  durationSeconds: number;
  count: number;
  maxCredits: number;
  outDir: string;
  profile?: string | null;
}): string[] {
  const cleanPrompt = params.prompt.replace(SHELL_META_RE, " ").trim();
  if (!cleanPrompt) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "视频提示词为空，无法构造 gflow video t2v 命令。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先填写非空的视频画面描述提示词。",
    });
  }
  if (!MODEL_SET.has(params.model)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `gflow-cli 0.124.0 不支持视频模型「${sanitizeDisplayText(params.model, 48)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请使用真实受支持的模型：${FLOW_VIDEO_0_124_0_MODELS.join(" / ")}。`,
    });
  }
  if (!RES_SET.has(params.resolution)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `gflow-cli 0.124.0 的 video t2v 不支持分辨率「${sanitizeDisplayText(params.resolution, 24)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请使用 ${FLOW_VIDEO_0_124_0_RESOLUTIONS.join(" / ")}（1080p 仅限 video upscale --scale）。`,
    });
  }
  if (!ASPECT_SET.has(params.aspect)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `gflow-cli 0.124.0 的 video t2v 不支持画幅「${sanitizeDisplayText(params.aspect, 24)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请使用 ${FLOW_VIDEO_0_124_0_ASPECTS.join(" / ")}。`,
    });
  }
  if (!Number.isInteger(params.durationSeconds) || !DURATION_SET.has(params.durationSeconds)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `gflow-cli 0.124.0 的 video t2v 不支持时长「${String(params.durationSeconds)}s」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择 3 至 15 之间的整数秒数。",
    });
  }
  if (!Number.isInteger(params.count) || params.count < 1 || params.count > 4) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `视频生成数量必须为 1–4 之间的整数（收到 ${String(params.count)}）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请将数量设置为 1–4。",
    });
  }
  if (!Number.isInteger(params.maxCredits) || params.maxCredits < 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: "gflow video t2v 必须传入非负整数 --max-credits 独立上限。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先完成 5 维上限核算后再构造提交命令。",
    });
  }
  const cleanOutDir = params.outDir.trim();
  if (!cleanOutDir || SHELL_META_RE.test(cleanOutDir)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "视频输出目录为空或包含非法字符，拒绝构造命令。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供合法的隔离输出目录路径。",
    });
  }

  const argv: string[] = [
    "video",
    "t2v",
    cleanPrompt,
    "--model",
    params.model,
    "--aspect",
    params.aspect,
    "--resolution",
    params.resolution,
    "--duration",
    String(params.durationSeconds),
    "--count",
    String(params.count),
    "--max-credits",
    String(params.maxCredits),
    "--out-dir",
    cleanOutDir,
  ];
  if (params.profile && params.profile.trim()) {
    const cleanProfile = params.profile.trim();
    if (SHELL_META_RE.test(cleanProfile)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "profile 名称包含非法字符。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除特殊字符。",
      });
    }
    argv.push("--profile", cleanProfile);
  }
  argv.push("--json");

  // Hard runtime check against R03 verified 0.124.0 contract
  assertFlowArgsMatchRealContract(argv);
  return argv;
}

/**
 * 5 维独立上限与积分池诚实隔离守卫：
 * 1. 严格校验 0.124.0 真实枚举（绝不静默替换 veo-3-fast / 1080p / 1:1）。
 * 2. 任意维度变化即作废旧指纹，强制重查。
 * 3. 未知价格规格返回 COST_UNKNOWN 并停止提交。
 * 4. 若授权限定单一积分池但工具无法证明分池隔离（poolIsolationProven !== true），
 *    返回 CREDIT_POOL_UNVERIFIABLE 并停止提交（绝不伪装、绝不回退开发者 API）。
 * 5. 校验独立上限（authorizedMaxCredits）与已知总余额，拒绝超限。
 */
export function evaluateFlowVideoLimitAndPoolGuard(
  input: FlowVideoLimitCheckRequest,
  now: Date = new Date(),
): FlowVideoLimitCheckResult {
  const checkedAt = now.toISOString();
  const count = input.count ?? 1;
  const inputMode = (input.inputMode ?? "t2v").trim().toLowerCase();
  const aspect = (input.aspect ?? "16:9").trim();
  const model = (input.model ?? "").trim().toLowerCase();
  const resolution = (input.resolution ?? "").trim().toLowerCase();
  const durationSeconds = Number(input.durationSeconds);

  const keyInfo = computeFlowVideo5DimSpecKey({
    model,
    durationSeconds,
    resolution,
    count,
    inputMode,
    aspect,
  });

  const lastFp = input.lastCheckedSpecFingerprint?.trim() || null;
  const staleSpecInvalidated = Boolean(lastFp && lastFp !== keyInfo.specFingerprint);
  const restrictedPool = input.onlyPool?.trim() || null;

  let poolIsolationStatus: FlowVideoPoolIsolationStatus = "not_restricted";
  let poolIsolationMessage =
    "未限定单一积分池；提交时将携带 --max-credits 总量硬上限保护。注意：gflow credits user --json 仅返回总量，不提供分池拆分。";
  if (restrictedPool) {
    if (input.poolIsolationProven === true) {
      poolIsolationStatus = "isolation_proven";
      poolIsolationMessage = `已显式证明积分池「${sanitizeDisplayText(restrictedPool, 48)}」隔离可验证。`;
    } else {
      poolIsolationStatus = "unverifiable_blocked";
      poolIsolationMessage = `授权限定仅可使用「${sanitizeDisplayText(
        restrictedPool,
        48,
      )}」，但 gflow-cli 0.124.0 的 credits user --json 仅返回总积分且无 --pool 参数，无法保证不动用其他权益池；已硬性停止提交，绝不回退开发者 API。`;
    }
  }

  const baseResult = {
    model,
    durationSeconds,
    resolution,
    count,
    inputMode,
    aspect,
    specKey: keyInfo.specKey,
    specFingerprint: keyInfo.specFingerprint,
    recheckRequired: staleSpecInvalidated,
    staleSpecInvalidated,
    officialDocsUrl: FLOW_VIDEO_USAGE_DOCS_URL,
    restrictedPool,
    poolIsolationStatus,
    poolIsolationMessage,
    paidApiFallbackAllowed: false as const,
    authorizedMaxCredits:
      typeof input.authorizedMaxCredits === "number" && Number.isFinite(input.authorizedMaxCredits)
        ? input.authorizedMaxCredits
        : null,
    checkedAt,
  };

  const fail = (
    guardCode: FlowVideoGuardErrorCode,
    hubErrorCode: FlowVideoLimitCheckResult["hubErrorCode"],
    reason: string,
    nextAction: string,
    extra?: {
      perClipCredits?: number | null;
      totalEstimatedCredits?: number | null;
      pricingSource?: "official_spec_matrix" | "unknown";
    },
  ): FlowVideoLimitCheckResult => ({
    ...baseResult,
    ok: false,
    guardCode,
    hubErrorCode,
    reason,
    nextAction,
    pricingSource: extra?.pricingSource ?? "unknown",
    perClipCredits: extra?.perClipCredits ?? null,
    totalEstimatedCredits: extra?.totalEstimatedCredits ?? null,
    effectiveCliMaxCredits: null,
    cliArgvPreview: null,
    summaryNote: reason,
  });

  // 1. Real gflow-cli 0.124.0 enumeration validation
  if (!MODEL_SET.has(model)) {
    return fail(
      "INVALID_INPUT",
      HUB_ERROR_CODES.INVALID_INPUT,
      `模型「${sanitizeDisplayText(model || "(空)", 48)}」不在 gflow-cli 0.124.0 已核实支持列表内（允许：${FLOW_VIDEO_0_124_0_MODELS.join(" / ")}）。`,
      `请切换至真实受支持的模型（如 omni-1.2-flash 或 veo-lite-lp）后重新核查 5 维上限。`,
    );
  }
  if (!RES_SET.has(resolution)) {
    return fail(
      "INVALID_INPUT",
      HUB_ERROR_CODES.INVALID_INPUT,
      `分辨率「${sanitizeDisplayText(resolution || "(空)", 24)}」不受 gflow-cli 0.124.0 生成命令支持（仅允许：${FLOW_VIDEO_0_124_0_RESOLUTIONS.join(" / ")}；1080p 仅限 video upscale --scale）。`,
      "请改用 360p 或 720p 后重新核查 5 维上限。",
    );
  }
  if (!ASPECT_SET.has(aspect)) {
    return fail(
      "INVALID_INPUT",
      HUB_ERROR_CODES.INVALID_INPUT,
      `画幅「${sanitizeDisplayText(aspect || "(空)", 24)}」不受 gflow-cli 0.124.0 视频生成命令支持（仅允许：${FLOW_VIDEO_0_124_0_ASPECTS.join(" / ")}）。`,
      "请改用 9:16 或 16:9 后重新核查 5 维上限。",
    );
  }
  if (!Number.isInteger(durationSeconds) || !DURATION_SET.has(durationSeconds)) {
    return fail(
      "INVALID_INPUT",
      HUB_ERROR_CODES.INVALID_INPUT,
      `时长「${String(input.durationSeconds)}s」不受 gflow-cli 0.124.0 支持（仅允许 3–15 之间的整数秒）。`,
      "请选择 3–15 秒之间的整数时长后重新核查 5 维上限。",
    );
  }
  if (!Number.isInteger(count) || count < 1 || count > 4) {
    return fail(
      "INVALID_INPUT",
      HUB_ERROR_CODES.INVALID_INPUT,
      `视频数量「${String(count)}」无效，必须为 1–4 之间的整数。`,
      "请将数量调整为 1–4 后重新核查。",
    );
  }
  if (!INPUT_MODE_SET.has(inputMode)) {
    return fail(
      "INVALID_INPUT",
      HUB_ERROR_CODES.INVALID_INPUT,
      `输入方式「${sanitizeDisplayText(inputMode, 32)}」不在支持列表内（允许：${FLOW_VIDEO_0_124_0_INPUT_MODES.join(" / ")}）。`,
      "请选择 t2v / i2v / first_last_frame / r2v 之一。",
    );
  }

  // 2. Look up 5-dim verified pricing (NEVER reuses image pricing or other video specs!)
  const pricing = lookupFlowVideo0124SpecCredits({
    model,
    durationSeconds,
    resolution,
    inputMode,
  });
  if (!pricing.found || pricing.perClipCredits === null) {
    return fail(
      "COST_UNKNOWN",
      HUB_ERROR_CODES.COST_UNKNOWN,
      `当前 5 维规格「${keyInfo.specKey}」暂无已核实单价（COST_UNKNOWN），严禁套用图片或其他规格价格，已阻止提交。`,
      "请改用已核实单价的时长/模型规格（如 omni-1.2-flash 5s 720p 或 veo-lite-lp 5s 360p），或在官方用量说明更新后再核查。",
      { perClipCredits: null, totalEstimatedCredits: null, pricingSource: "unknown" },
    );
  }

  const perClipCredits = pricing.perClipCredits;
  const totalEstimatedCredits = perClipCredits * count;

  // 3. Enforce single-pool isolation honesty BEFORE submission!
  if (restrictedPool && input.poolIsolationProven !== true) {
    return fail(
      "CREDIT_POOL_UNVERIFIABLE",
      HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      poolIsolationMessage,
      "如需继续，请由本人明确解除单池限制（知悉可能扣减总积分池）后再重新核查；Hub 绝不会假装 --max-credits 可隔离单池，也绝不会切换至开发者 API。",
      { perClipCredits, totalEstimatedCredits, pricingSource: "official_spec_matrix" },
    );
  }

  // 4. Require explicit independent video credit cap (never unlimited, never inherits image quota)
  if (
    typeof input.authorizedMaxCredits !== "number" ||
    !Number.isInteger(input.authorizedMaxCredits) ||
    input.authorizedMaxCredits < 0
  ) {
    return fail(
      "POLICY_CONFLICT",
      HUB_ERROR_CODES.POLICY_CONFLICT,
      `缺少有效的独立视频积分上限（authorizedMaxCredits），当前 5 维规格保守预估为 ${totalEstimatedCredits} 积分，已阻止无上限提交。`,
      `请显式设置不少于 ${totalEstimatedCredits} 的非负整数独立上限后再提交。`,
      { perClipCredits, totalEstimatedCredits, pricingSource: "official_spec_matrix" },
    );
  }

  if (totalEstimatedCredits > input.authorizedMaxCredits) {
    return fail(
      "BUDGET_BLOCKED",
      HUB_ERROR_CODES.BUDGET_BLOCKED,
      `预估总消耗（${totalEstimatedCredits} 积分 = ${perClipCredits} × ${count}）超出本次独立上限（${input.authorizedMaxCredits} 积分），已在提交前硬性拦截（同时受 gflow --max-credits 退出码 ${GFLOW_EXIT_CODE_CREDIT_CAP} 双重保护）。`,
      "请降低分辨率/时长/数量、切换更省积分的模型，或由本人显式上调独立视频积分上限。",
      { perClipCredits, totalEstimatedCredits, pricingSource: "official_spec_matrix" },
    );
  }

  if (
    typeof input.availableTotalCredits === "number" &&
    Number.isFinite(input.availableTotalCredits) &&
    input.availableTotalCredits < totalEstimatedCredits
  ) {
    return fail(
      "BUDGET_BLOCKED",
      HUB_ERROR_CODES.BUDGET_BLOCKED,
      `当前已核实总积分（${input.availableTotalCredits} 积分）低于本次 5 维保守预估（${totalEstimatedCredits} 积分），已阻止提交（绝不回退开发者 API）。`,
      "请调整规格以降低消耗或等待官方积分恢复；禁止自动切换至付费 API。",
      { perClipCredits, totalEstimatedCredits, pricingSource: "official_spec_matrix" },
    );
  }

  const effectiveCliMaxCredits = Math.min(input.authorizedMaxCredits, totalEstimatedCredits);

  let cliArgvPreview: string[] | null = null;
  if (inputMode === "t2v") {
    const previewPrompt = input.prompt?.trim() || "text-to-video prompt";
    const previewOutDir = input.outDir?.trim() || "outputs/flow-video";
    cliArgvPreview = buildRealFlowVideoT2vArgv({
      prompt: previewPrompt,
      model: model as FlowVideo0124Model,
      aspect: aspect as FlowVideo0124Aspect,
      resolution: resolution as FlowVideo0124Resolution,
      durationSeconds,
      count,
      maxCredits: effectiveCliMaxCredits,
      outDir: previewOutDir,
      profile: input.profile,
    });
  }

  return {
    ...baseResult,
    ok: true,
    guardCode: null,
    hubErrorCode: null,
    reason: null,
    nextAction: staleSpecInvalidated
      ? "检测到规格参数变化，旧核查已作废并已按新 5 维规格完成重查；确认无误后可执行提交。"
      : "5 维规格独立上限核查通过；提交时将向真实 gflow 命令下发 --max-credits 硬上限。",
    pricingSource: "official_spec_matrix",
    perClipCredits,
    totalEstimatedCredits,
    effectiveCliMaxCredits,
    cliArgvPreview,
    summaryNote: `已按 5 维规格（${keyInfo.specKey}）独立核算：单条 ${perClipCredits} 积分 × ${count} = ${totalEstimatedCredits} 积分（授权上限 ${input.authorizedMaxCredits} 积分，CLI --max-credits=${effectiveCliMaxCredits}）。${staleSpecInvalidated ? "旧规格核查已作废。" : ""}`,
  };
}

export interface Mp4StreamMetadata {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  resolution: string | null;
}

/**
 * 从真实 ISO BMFF MP4 字节流解析 `moov/mvhd` 时长与 `moov/trak/tkhd` 分辨率。
 * 无需外部 ffprobe 依赖，离线与受控测试均可精确校验视频时长与分辨率。
 */
export function extractMp4StreamMetadata(bytes: Uint8Array): Mp4StreamMetadata {
  let durationSeconds: number | null = null;
  let width: number | null = null;
  let height: number | null = null;

  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const scanBoxes = (start: number, end: number): void => {
    let cursor = start;
    while (cursor + 8 <= end) {
      let size = buf.readUInt32BE(cursor);
      const type = buf.toString("ascii", cursor + 4, cursor + 8);
      let headerSize = 8;
      if (size === 1) {
        if (cursor + 16 > end) break;
        const size64 = buf.readBigUInt64BE(cursor + 8);
        if (size64 < 16n || size64 > BigInt(end - cursor)) break;
        size = Number(size64);
        headerSize = 16;
      } else if (size === 0) {
        size = end - cursor;
      }
      if (size < headerSize || cursor + size > end) break;

      const payloadStart = cursor + headerSize;
      const payloadEnd = cursor + size;

      if (type === "moov" || type === "trak") {
        scanBoxes(payloadStart, payloadEnd);
      } else if (type === "mvhd" && payloadEnd - payloadStart >= 20) {
        const version = buf.readUInt8(payloadStart);
        if (version === 0 && payloadEnd - payloadStart >= 20) {
          const timescale = buf.readUInt32BE(payloadStart + 12);
          const duration = buf.readUInt32BE(payloadStart + 16);
          if (timescale > 0) {
            durationSeconds = Math.round((duration / timescale) * 100) / 100;
          }
        } else if (version === 1 && payloadEnd - payloadStart >= 32) {
          const timescale = buf.readUInt32BE(payloadStart + 20);
          const durationBig = buf.readBigUInt64BE(payloadStart + 24);
          if (timescale > 0) {
            durationSeconds = Math.round((Number(durationBig) / timescale) * 100) / 100;
          }
        }
      } else if (type === "tkhd" && payloadEnd - payloadStart >= 84) {
        const version = buf.readUInt8(payloadStart);
        const wOffset = version === 1 ? payloadStart + 88 : payloadStart + 76;
        const hOffset = version === 1 ? payloadStart + 92 : payloadStart + 80;
        if (hOffset + 4 <= payloadEnd) {
          const w = buf.readUInt32BE(wOffset) >>> 16;
          const h = buf.readUInt32BE(hOffset) >>> 16;
          if (w > 0 && h > 0) {
            width = w;
            height = h;
          }
        }
      }

      cursor = payloadEnd;
    }
  };

  scanBoxes(0, buf.length);

  return {
    durationSeconds,
    width,
    height,
    resolution: width !== null && height !== null ? `${width}x${height}` : null,
  };
}

export interface PlayableVideoVerificationResult {
  ok: boolean;
  format: DetectedVideoFormat;
  playable: boolean;
  sizeBytes: number;
  sha256: string | null;
  durationSeconds: number | null;
  resolution: string | null;
  width: number | null;
  height: number | null;
  issues: string[];
}

export function inspectPlayableVideoFile(
  filePath: string,
  options: { expectedDurationSeconds?: number; expectedResolution?: FlowVideo0124Resolution } = {},
): PlayableVideoVerificationResult {
  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      format: "unknown",
      playable: false,
      sizeBytes: 0,
      sha256: null,
      durationSeconds: null,
      resolution: null,
      width: null,
      height: null,
      issues: ["视频输出文件不存在。"],
    };
  }
  const bytes = fs.readFileSync(filePath);
  const inspected = inspectFlowVideoBytes(bytes);
  const meta =
    inspected.format === "mp4" && inspected.openable
      ? extractMp4StreamMetadata(bytes)
      : { durationSeconds: null, width: null, height: null, resolution: null };

  const issues = [...inspected.issues];
  if (
    options.expectedDurationSeconds !== undefined &&
    meta.durationSeconds !== null &&
    Math.abs(meta.durationSeconds - options.expectedDurationSeconds) > 1.5
  ) {
    issues.push(
      `视频实际时长（${meta.durationSeconds}s）与请求时长（${options.expectedDurationSeconds}s）偏差过大。`,
    );
  }
  if (options.expectedResolution && meta.height !== null) {
    const expectedMinSide = options.expectedResolution === "720p" ? 720 : 360;
    const minSide = Math.min(meta.width ?? meta.height, meta.height);
    if (minSide < expectedMinSide * 0.9) {
      issues.push(
        `视频实际分辨率（${meta.resolution}）低于请求规格（${options.expectedResolution}）。`,
      );
    }
  }

  return {
    ok: inspected.ok && issues.length === 0,
    format: inspected.format,
    playable: inspected.openable,
    sizeBytes: inspected.sizeBytes,
    sha256: inspected.sha256,
    durationSeconds: meta.durationSeconds,
    resolution: meta.resolution,
    width: meta.width,
    height: meta.height,
    issues,
  };
}

export interface FlowRealCliExecRequest {
  executablePath: string;
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}

export interface FlowRealCliExecutor {
  run(request: FlowRealCliExecRequest): Promise<FlowCommandResult>;
}

/**
 * 生产安全子进程执行器：shell=false、windowsHide=true、隔离环境、硬性超时。
 */
export class NodeFlowRealCliExecutor implements FlowRealCliExecutor {
  async run(request: FlowRealCliExecRequest): Promise<FlowCommandResult> {
    assertFlowArgsMatchRealContract(request.argv);
    return new Promise<FlowCommandResult>((resolve) => {
      execFile(
        request.executablePath,
        [...request.argv],
        {
          shell: false,
          windowsHide: true,
          cwd: request.cwd,
          env: request.env,
          timeout: request.timeoutMs,
          maxBuffer: MAX_VIDEO_CLI_OUTPUT_BYTES,
          encoding: "utf-8",
        },
        (error, stdout, stderr) => {
          const outText = typeof stdout === "string" ? stdout : "";
          const errText = typeof stderr === "string" ? stderr : "";
          if (!error) {
            resolve({ exitCode: 0, stdout: outText, stderr: errText, timedOut: false });
            return;
          }
          const errObj = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: NodeJS.Signals | null;
            code?: number | string;
          };
          resolve({
            exitCode: typeof errObj.code === "number" ? errObj.code : 1,
            stdout: outText,
            stderr: errText,
            timedOut: Boolean(errObj.killed && errObj.signal === "SIGTERM"),
          });
        },
      );
    });
  }
}

export interface FlowVideoPreSubmitContractCheck {
  overLimitRejectedBeforeSpend: boolean;
  overLimitExitCode: number | null;
  unknownPriceRejectedBeforeSpend: boolean;
  usedFakeQuoteCommand: false;
  usedFakePoolFlag: false;
  summary: string;
}

/**
 * 验证目标 CLI（隔离替身或真实安装）在提交前能够通过 `--max-credits` 拒绝超限，
 * 并且 Hub 守卫在未知价格时直接阻止提交（绝不调用虚构的 `video quote` 或 `--pool`）。
 */
export async function verifyFlowVideoPreSubmitCliContract(params: {
  executablePath: string;
  executor: FlowRealCliExecutor;
  managedRootDir: string;
  outDir: string;
  timeoutMs?: number;
}): Promise<FlowVideoPreSubmitContractCheck> {
  const iso = buildIsolatedFlowEnv({ managedRootDir: params.managedRootDir, ensureDirs: true });
  const overLimitArgv = buildRealFlowVideoT2vArgv({
    prompt: "pre-submit contract guard verification",
    model: "omni-1.2-flash",
    aspect: "16:9",
    resolution: "720p",
    durationSeconds: 5,
    count: 1,
    maxCredits: 0,
    outDir: params.outDir,
  });

  const cliRes = await params.executor.run({
    executablePath: params.executablePath,
    argv: overLimitArgv,
    cwd: iso.cleanCwd,
    env: iso.env,
    timeoutMs: params.timeoutMs ?? GFLOW_DEFAULT_TIMEOUT_MS,
  });
  const overLimitRejected =
    !cliRes.timedOut &&
    (cliRes.exitCode === GFLOW_EXIT_CODE_CREDIT_CAP ||
      (cliRes.exitCode !== 0 && /max[-_\s]?credits|credit[-_\s]?cap|exceed/i.test(`${cliRes.stdout}\n${cliRes.stderr}`)));

  const unknownCheck = evaluateFlowVideoLimitAndPoolGuard({
    model: "omni-1.2-flash",
    durationSeconds: 15, // 11–15s 未知单价
    resolution: "720p",
    count: 1,
    inputMode: "t2v",
    aspect: "16:9",
    authorizedMaxCredits: 999,
  });
  const unknownRejected = !unknownCheck.ok && unknownCheck.guardCode === "COST_UNKNOWN";

  return {
    overLimitRejectedBeforeSpend: overLimitRejected,
    overLimitExitCode: cliRes.exitCode,
    unknownPriceRejectedBeforeSpend: unknownRejected,
    usedFakeQuoteCommand: false,
    usedFakePoolFlag: false,
    summary: `提交前契约验证：超限拒绝=${overLimitRejected ? "通过" : "未通过"}（退出码 ${String(cliRes.exitCode)}），未知价格阻断=${unknownRejected ? "通过" : "未通过"}，零虚构 video quote / --pool。`,
  };
}

function tryParseCliJson(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/^\uFEFF/, "").trim();
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const first = cleaned.indexOf("{");
    const last = cleaned.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        const parsed = JSON.parse(cleaned.slice(first, last + 1));
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function isConfinedInside(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function findFirstVideoFileInDir(dir: string): string | null {
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (/\.(?:mp4|webm)$/i.test(entry.name)) {
      return path.join(dir, entry.name);
    }
  }
  return null;
}

export interface FlowRealTextToVideoRunInput {
  projectId: string;
  accountAlias?: string | null;
  jobId?: string;
  stepId?: string;
  requestKey?: string;
  prompt: string;
  model: string;
  durationSeconds: number;
  resolution: string;
  count?: number;
  aspect?: string;
  authorizedMaxCredits?: number | null;
  onlyPool?: string | null;
  poolIsolationProven?: boolean;
  availableTotalCredits?: number | null;
  platformVerifiedAvailableCredits?: number | null;
  platformSampledAt?: string | null;
  lastCheckedSpecFingerprint?: string | null;
  costConfirmed?: boolean;
  executionApproved?: boolean;
  profile?: string | null;
}

export class FlowRealTextToVideoRunner {
  private readonly db: HubDatabase;
  private readonly submissionGuard: SubmissionGuardLedger;
  private budgetCoordinator: DirectBudgetCoordinator | null;
  private readonly managedRootDir: string;
  private readonly outRootDir: string;
  private executablePath: string | null;
  private executor: FlowRealCliExecutor | null;
  private readonly timeoutMs: number;
  private readonly liveOnlineMode: boolean;
  private readonly now: () => Date;
  private lastCheckResult: FlowVideoLimitCheckResult | null = null;
  private readonly lastCheckResultByScope = new Map<string, FlowVideoLimitCheckResult>();

  constructor(options: {
    db: HubDatabase;
    submissionGuard?: SubmissionGuardLedger;
    budgetCoordinator?: DirectBudgetCoordinator | null;
    managedRootDir: string;
    outRootDir: string;
    executablePath?: string | null;
    executor?: FlowRealCliExecutor | null;
    timeoutMs?: number;
    liveOnlineMode?: boolean;
    now?: () => Date;
  }) {
    this.db = options.db;
    this.submissionGuard = options.submissionGuard ?? new SubmissionGuardLedger(options.db);
    this.budgetCoordinator = options.budgetCoordinator ?? null;
    this.managedRootDir = path.resolve(options.managedRootDir);
    this.outRootDir = path.resolve(options.outRootDir);
    this.executablePath = options.executablePath ?? null;
    this.executor = options.executor ?? null;
    this.timeoutMs = options.timeoutMs ?? GFLOW_DEFAULT_TIMEOUT_MS;
    this.liveOnlineMode = options.liveOnlineMode ?? false;
    this.now = options.now ?? (() => new Date());
  }

  setBudgetCoordinator(coordinator: DirectBudgetCoordinator | null): void {
    this.budgetCoordinator = coordinator;
  }

  rebindCliExecutor(executablePath: string | null, executor: FlowRealCliExecutor | null): void {
    this.executablePath = executablePath;
    this.executor = executor;
  }

  hasBudgetCoordinator(): boolean {
    return this.budgetCoordinator !== null;
  }

  private buildScopeKey(scope?: { projectId?: string | null; accountAlias?: string | null }): string {
    const p = (scope?.projectId ?? "").trim() || "global_toolbox";
    const a = (scope?.accountAlias ?? "").trim();
    return `${p}\0${a}`;
  }

  getLastCheckResult(scope?: {
    projectId?: string | null;
    accountAlias?: string | null;
  }): FlowVideoLimitCheckResult | null {
    if (scope) {
      return this.lastCheckResultByScope.get(this.buildScopeKey(scope)) ?? null;
    }
    return this.lastCheckResult;
  }

  checkLimits(
    input: FlowVideoLimitCheckRequest,
    scope?: { projectId?: string | null; accountAlias?: string | null },
  ): FlowVideoLimitCheckResult {
    const result = evaluateFlowVideoLimitAndPoolGuard(input, this.now());
    this.lastCheckResult = result;
    if (scope) {
      this.lastCheckResultByScope.set(this.buildScopeKey(scope), result);
    }
    return result;
  }

  getLifecycle(jobId: string, stepId = "t2v_1", expectedProjectId?: string) {
    return this.submissionGuard.getStepLifecycle(jobId, stepId, expectedProjectId);
  }

  async runTextToVideo(input: FlowRealTextToVideoRunInput): Promise<FlowVideoRealRunResult> {
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const requestKey =
      input.requestKey?.trim() ||
      `flow-t2v-${crypto.randomBytes(6).toString("hex")}`;
    const candidateJobId =
      input.jobId?.trim() || `job_ft2v_${crypto.randomBytes(6).toString("hex")}`;
    const stepId = input.stepId?.trim() || "t2v_1";

    const jobOutDir = path.join(this.outRootDir, candidateJobId);
    const limitCheck = evaluateFlowVideoLimitAndPoolGuard(
      {
        model: input.model,
        durationSeconds: input.durationSeconds,
        resolution: input.resolution,
        count: input.count ?? 1,
        inputMode: "t2v",
        aspect: input.aspect ?? "16:9",
        prompt: input.prompt,
        authorizedMaxCredits: input.authorizedMaxCredits,
        onlyPool: input.onlyPool,
        poolIsolationProven: input.poolIsolationProven,
        availableTotalCredits: input.availableTotalCredits,
        lastCheckedSpecFingerprint: input.lastCheckedSpecFingerprint,
        outDir: jobOutDir,
        profile: input.profile,
      },
      nowDate,
    );
    this.lastCheckResult = limitCheck;
    this.lastCheckResultByScope.set(
      this.buildScopeKey({ projectId: input.projectId, accountAlias: input.accountAlias }),
      limitCheck,
    );

    const makeResult = (
      partial: Partial<FlowVideoRealRunResult> & {
        ok: boolean;
        submissionPhase: SubmissionPhase;
        jobId: string;
      },
    ): FlowVideoRealRunResult => ({
      stepId,
      requestKey,
      deduplicated: false,
      duplicateGenerationCount: 0,
      paidApiFallbackCount: 0,
      cliArgv: null,
      cliExitCode: null,
      timedOut: false,
      specKey: limitCheck.specKey,
      specFingerprint: limitCheck.specFingerprint,
      mediaId: null,
      settlementStatus: "not_charged",
      chargedCredits: null,
      outputPath: null,
      playableVerified: false,
      containerFormat: null,
      durationVerifiedSeconds: null,
      resolutionVerified: null,
      sizeBytes: null,
      sha256: null,
      limitCheck,
      errorCode: null,
      errorMessage: null,
      nextAction: null,
      liveOnlineVerified: this.liveOnlineMode,
      ...partial,
      submissionPhaseLabel: SUBMISSION_PHASE_LABELS[partial.submissionPhase],
    });

    // 0. Explicit refusal gate FIRST — MUST NOT be overridden by standing policy or poison requestKey!
    if (input.costConfirmed === false) {
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: candidateJobId,
        errorCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
        errorMessage:
          "费用上限已被明确拒绝（costConfirmed=false），已阻止提交（未锁定幂等键、上传=0、生成=0）。",
        nextAction: "请确认预估费用上限后再重新发起提交。",
      });
    }
    if (input.executionApproved === false) {
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: candidateJobId,
        errorCode: HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
        errorMessage:
          "执行已被明确拒绝（executionApproved=false），已阻止提交（未锁定幂等键、上传=0、生成=0）。",
        nextAction: "请明确批准执行后再重新发起提交。",
      });
    }

    // 1. Pre-submit 5-dim / pool-isolation / budget / unknown-price gate
    if (!limitCheck.ok || !limitCheck.cliArgvPreview) {
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: candidateJobId,
        errorCode: limitCheck.guardCode ?? "INVALID_INPUT",
        errorMessage: limitCheck.reason ?? "提交前守卫已阻止本次视频生成。",
        nextAction: limitCheck.nextAction,
      });
    }

    // 1b. Offline safety guard BEFORE acquiring idempotency lock or reserving budget!
    if (!this.executor || !this.executablePath) {
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: candidateJobId,
        cliArgv: limitCheck.cliArgvPreview,
        errorCode: "ADAPTER_UNAVAILABLE",
        errorMessage:
          "当前环境未启用真实 Flow 视频执行器（NOT_RUN）：5 维上限与命令契约校验已通过，但未执行真实生成、未扣积分、未回退开发者 API、未锁定幂等键。",
        nextAction: "请在授权真实环境完成受管 gflow-cli 0.124.0 安装登录后再执行。",
      });
    }

    // 2. Single atomic BEGIN IMMEDIATE transaction: dedup check + shared budget reserve + idempotency lock!
    const payloadFingerprint = crypto
      .createHash("sha256")
      .update(`${limitCheck.specFingerprint}|${input.prompt.trim()}`, "utf8")
      .digest("hex")
      .slice(0, 24);

    const availableCandidates = [input.availableTotalCredits, input.platformVerifiedAvailableCredits]
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
    const resolvedPlatformCredits =
      availableCandidates.length > 0 ? Math.min(...availableCandidates) : null;
    const resolvedPlatformSampledAt =
      typeof input.platformVerifiedAvailableCredits === "number" &&
      Number.isFinite(input.platformVerifiedAvailableCredits)
        ? (input.platformSampledAt ?? null)
        : null;

    let reservationId: string | null = null;
    let txOutcome:
      | { kind: "deduplicated"; existingJobId: string }
      | { kind: "budget_blocked"; code: FlowVideoGuardErrorCode; message: string; nextAction: string }
      | { kind: "acquired"; acquiredJobId: string; reservationId: string | null };

    try {
      txOutcome = this.db.runInTransaction((conn) => {
        ensureSubmissionGuardSchema(conn);
        const existingLock = conn
          .prepare(
            `SELECT payload_fingerprint, job_id
             FROM submission_idempotency_locks
             WHERE project_id = ? AND request_key = ?`,
          )
          .get(input.projectId, requestKey) as
          | { payload_fingerprint: string; job_id: string }
          | undefined;

        if (existingLock) {
          if (existingLock.payload_fingerprint !== payloadFingerprint) {
            throw new HubError({
              code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              message: `幂等防重锁检测到相同 requestKey（${sanitizeDisplayText(requestKey, 48)}）但载荷不一致（既有任务 ${existingLock.job_id}），已阻止重复提交与双倍扣费。`,
              retryable: false,
              possibleCharge: false,
              nextAction: "如确需发起不同内容的新任务，请更换新的 requestKey；如需查看原任务请核对既有 jobId。",
            });
          }
          return { kind: "deduplicated" as const, existingJobId: existingLock.job_id };
        }

        const existingJob = conn
          .prepare(
            `SELECT job_id, payload_fingerprint
             FROM jobs
             WHERE project_id = ? AND request_key = ?`,
          )
          .get(input.projectId, requestKey) as
          | { job_id: string; payload_fingerprint: string }
          | undefined;
        if (existingJob) {
          if (existingJob.payload_fingerprint !== payloadFingerprint) {
            throw new HubError({
              code: HUB_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              message: `请求唯一键（${sanitizeDisplayText(requestKey, 48)}）已被既有任务 ${existingJob.job_id} 占用，但本次载荷不一致，已拒绝重复提交。`,
              retryable: false,
              possibleCharge: false,
              nextAction: "如确需发起不同内容的新任务，请更换新的 requestKey。",
            });
          }
          return { kind: "deduplicated" as const, existingJobId: existingJob.job_id };
        }

        let resId: string | null = null;
        if (this.budgetCoordinator) {
          const reserve = this.budgetCoordinator.reserveInTx(conn, {
            projectId: input.projectId,
            actionSource: "flow_video_t2v",
            requestKey,
            units: [
              {
                platform: "flow",
                unitKey: "flow_credits",
                unitLabel: "积分",
                scale: 1,
                requiredMinor: limitCheck.effectiveCliMaxCredits!,
                platformVerifiedAvailableMinor: resolvedPlatformCredits,
                platformSampledAt: resolvedPlatformSampledAt,
              },
              {
                platform: "flow",
                unitKey: "video_count",
                unitLabel: "条",
                scale: 1,
                requiredMinor: limitCheck.count,
              },
            ],
            now: nowDate,
          });
          if (!reserve.ok) {
            return {
              kind: "budget_blocked" as const,
              code: reserve.code as FlowVideoGuardErrorCode,
              message: reserve.message,
              nextAction: reserve.nextAction,
            };
          }
          resId = reserve.reservationId;
        }

        const acq = acquireOrDeduplicateSubmissionInTx(conn, {
          projectId: input.projectId,
          requestKey,
          payloadFingerprint,
          jobId: candidateJobId,
          createdAt: nowIso,
        });
        return {
          kind: "acquired" as const,
          acquiredJobId: acq.acquiredJobId,
          reservationId: resId,
        };
      });
    } catch (err) {
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: candidateJobId,
        errorCode: "POLICY_CONFLICT",
        errorMessage: err instanceof Error ? err.message : String(err),
        nextAction: "相同 requestKey 不得携带不同载荷，请更换 requestKey 或核对既有任务。",
      });
    }

    if (txOutcome.kind === "budget_blocked") {
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: candidateJobId,
        errorCode: txOutcome.code,
        errorMessage: txOutcome.message,
        nextAction: txOutcome.nextAction,
      });
    }

    if (txOutcome.kind === "deduplicated") {
      const existingLifecycle = this.submissionGuard.getStepLifecycle(txOutcome.existingJobId, stepId);
      const existingPhase: SubmissionPhase = existingLifecycle?.submissionPhase ?? "outcome_unknown";
      return makeResult({
        ok: false,
        submissionPhase: existingPhase,
        jobId: txOutcome.existingJobId,
        deduplicated: true,
        mediaId: existingLifecycle?.remoteRef ?? null,
        settlementStatus:
          existingPhase === "saved"
            ? "settled"
            : existingPhase === "pending_settlement"
              ? "pending_settlement"
              : "unknown",
        errorCode: existingPhase === "outcome_unknown" ? "SUBMISSION_UNKNOWN" : "POLICY_CONFLICT",
        errorMessage: `幂等防重已拦截重复提交（既有任务 ${txOutcome.existingJobId}，状态：${SUBMISSION_PHASE_LABELS[existingPhase]}），严禁再次发起 video t2v 生成。`,
        nextAction:
          existingPhase === "outcome_unknown"
            ? "请先使用 data media <MEDIA_ID> --check --json 核对原记录，严禁盲目重投。"
            : "请直接读取既有任务结果，无需重复生成。",
      });
    }

    const acquiredJobId = txOutcome.acquiredJobId;
    reservationId = txOutcome.reservationId;

    // 3. Persist durable pre-submit commitment (`unsubmitted`) BEFORE any CLI invocation
    this.submissionGuard.recordPreSubmitCommitment({
      jobId: acquiredJobId,
      stepId,
      projectId: input.projectId,
      requestKey,
      platform: "flow",
      submissionPhase: "unsubmitted",
      resourceState: "none",
      evidenceSummary: `已固化 5 维视频规格（${limitCheck.specKey}）与独立上限 --max-credits=${limitCheck.effectiveCliMaxCredits}，尚未调用 CLI。`,
      updatedAt: nowIso,
    });

    fs.mkdirSync(jobOutDir, { recursive: true });
    const isoEnv = buildIsolatedFlowEnv({
      managedRootDir: this.managedRootDir,
      ensureDirs: true,
    });
    const argv = buildRealFlowVideoT2vArgv({
      prompt: input.prompt,
      model: limitCheck.model as FlowVideo0124Model,
      aspect: limitCheck.aspect as FlowVideo0124Aspect,
      resolution: limitCheck.resolution as FlowVideo0124Resolution,
      durationSeconds: limitCheck.durationSeconds,
      count: limitCheck.count,
      maxCredits: limitCheck.effectiveCliMaxCredits!,
      outDir: jobOutDir,
      profile: input.profile,
    });

    // 4. Invoke real-contract CLI once (NEVER auto-retries!)
    let cliRes: FlowCommandResult;
    try {
      cliRes = await this.executor.run({
        executablePath: this.executablePath,
        argv,
        cwd: isoEnv.cleanCwd,
        env: isoEnv.env,
        timeoutMs: this.timeoutMs,
      });
    } catch (err) {
      const msg = sanitizeDisplayText(err instanceof Error ? err.message : String(err), 200);
      if (reservationId) {
        this.budgetCoordinator?.markPendingReconcile(reservationId, `video t2v 异常中断：${msg}`);
      }
      this.submissionGuard.transitionLifecycle({
        jobId: acquiredJobId,
        stepId,
        submissionPhase: "outcome_unknown",
        evidenceSummary: `调用 gflow video t2v 异常中断（结果未明）：${msg}。严禁自动重投！`,
        updatedAt: this.now().toISOString(),
      });
      return makeResult({
        ok: false,
        submissionPhase: "outcome_unknown",
        jobId: acquiredJobId,
        cliArgv: argv,
        settlementStatus: "unknown",
        errorCode: "SUBMISSION_UNKNOWN",
        errorMessage: `调用 gflow video t2v 异常中断：${msg}。已进入 outcome_unknown 待对账状态，绝不再发一次生成。`,
        nextAction: "请先通过 data media / 官方活动页核对原请求结果。",
      });
    }

    // 5. Creation timeout -> MANDATORY `outcome_unknown` (hold budget reservation, ZERO duplicate!)
    if (cliRes.timedOut) {
      if (reservationId) {
        this.budgetCoordinator?.markPendingReconcile(reservationId, "video t2v 创建超时（outcome_unknown）");
      }
      this.submissionGuard.transitionLifecycle({
        jobId: acquiredJobId,
        stepId,
        submissionPhase: "outcome_unknown",
        evidenceSummary: "gflow video t2v 创建超时（结果未明），已进入 outcome_unknown 待对账状态，严禁再发一次生成。",
        updatedAt: this.now().toISOString(),
      });
      return makeResult({
        ok: false,
        submissionPhase: "outcome_unknown",
        jobId: acquiredJobId,
        cliArgv: argv,
        cliExitCode: cliRes.exitCode,
        timedOut: true,
        settlementStatus: "unknown",
        errorCode: "SUBMISSION_UNKNOWN",
        errorMessage:
          "创建视频超时，远端可能已受理或扣量；已进入 outcome_unknown / 待对账状态，绝不再发一次生成。",
        nextAction: "请先核对原记录或 Flow 官方活动页，严禁盲目重投。",
      });
    }

    // 6. Pre-submit credit cap rejection (exit 45) -> release reservation cleanly
    if (cliRes.exitCode === GFLOW_EXIT_CODE_CREDIT_CAP) {
      if (reservationId) {
        this.budgetCoordinator?.releaseReservation(reservationId, `CLI exit ${GFLOW_EXIT_CODE_CREDIT_CAP} 提交前超限拒绝`);
      }
      this.submissionGuard.transitionLifecycle({
        jobId: acquiredJobId,
        stepId,
        submissionPhase: "unsubmitted",
        evidenceSummary: `gflow video t2v 提交前因 --max-credits 超限拒绝（退出码 ${GFLOW_EXIT_CODE_CREDIT_CAP}），未发生生成。`,
        updatedAt: this.now().toISOString(),
      });
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: acquiredJobId,
        cliArgv: argv,
        cliExitCode: cliRes.exitCode,
        settlementStatus: "not_charged",
        errorCode: "BUDGET_BLOCKED",
        errorMessage: `CLI 在提交前已按 --max-credits=${limitCheck.effectiveCliMaxCredits} 拒绝超限请求（退出码 ${GFLOW_EXIT_CODE_CREDIT_CAP}），零扣费、未回退开发者 API。`,
        nextAction: "请调整规格或由本人提高独立视频上限后再提交。",
      });
    }

    if (cliRes.exitCode !== 0) {
      const combined = `${cliRes.stdout}\n${cliRes.stderr}`;
      const clearlyPreSubmit = /unknown\s+price|no\s+pricing|unsupported\s+spec|invalid\s+value/i.test(
        combined,
      );
      const nextPhase: SubmissionPhase = clearlyPreSubmit ? "unsubmitted" : "outcome_unknown";
      if (reservationId) {
        if (clearlyPreSubmit) {
          this.budgetCoordinator?.releaseReservation(reservationId, `CLI exit ${String(cliRes.exitCode)} 提交前拒绝`);
        } else {
          this.budgetCoordinator?.markPendingReconcile(reservationId, `CLI exit ${String(cliRes.exitCode)} 结果未明`);
        }
      }
      this.submissionGuard.transitionLifecycle({
        jobId: acquiredJobId,
        stepId,
        submissionPhase: nextPhase,
        evidenceSummary: clearlyPreSubmit
          ? `CLI 在提交前拒绝参数或未知价格（退出码 ${String(cliRes.exitCode)}）。`
          : `CLI 退出码异常（${String(cliRes.exitCode)}），结果未明，已锁入 outcome_unknown 待对账。`,
        updatedAt: this.now().toISOString(),
      });
      return makeResult({
        ok: false,
        submissionPhase: nextPhase,
        jobId: acquiredJobId,
        cliArgv: argv,
        cliExitCode: cliRes.exitCode,
        settlementStatus: clearlyPreSubmit ? "not_charged" : "unknown",
        errorCode: clearlyPreSubmit ? "COST_UNKNOWN" : "SUBMISSION_UNKNOWN",
        errorMessage: clearlyPreSubmit
          ? `CLI 在提交前拒绝了该请求（退出码 ${String(cliRes.exitCode)}），未发起生成。`
          : `CLI 执行失败且结果未明（退出码 ${String(cliRes.exitCode)}），已进入 outcome_unknown，严禁盲目重投。`,
        nextAction: clearlyPreSubmit
          ? "请修正规格参数并重新核查上限。"
          : "请先核对原记录与 Flow 官方活动页，绝不再发一次生成。",
      });
    }

    // 7. Parse JSON receipt & verify playable MP4/WebM container, duration, resolution, mediaId & settlement
    const json = tryParseCliJson(cliRes.stdout) ?? {};
    const rawMediaId =
      typeof json.media_id === "string"
        ? json.media_id
        : typeof json.mediaId === "string"
          ? json.mediaId
          : typeof json.id === "string"
            ? json.id
            : null;
    const mediaId = rawMediaId ? sanitizeDisplayText(rawMediaId, 96) : null;

    const rawCharged =
      typeof json.credits_used === "number"
        ? json.credits_used
        : typeof json.actual_credits === "number"
          ? json.actual_credits
          : typeof json.credits === "number"
            ? json.credits
            : null;
    const chargedCredits =
      rawCharged !== null && Number.isFinite(rawCharged) && rawCharged >= 0 ? rawCharged : null;

    const rawSettlement = String(json.settlement_status ?? json.settlementStatus ?? "").toLowerCase();
    let settlementStatus: FlowVideoSettlementStatus = "pending_settlement";
    if (
      rawSettlement === "settled" ||
      json.settled === true ||
      (chargedCredits !== null && rawSettlement !== "pending" && rawSettlement !== "pending_settlement")
    ) {
      settlementStatus = "settled";
    } else if (rawSettlement === "not_charged") {
      settlementStatus = "not_charged";
    }

    const reportedFile =
      typeof json.out_file === "string"
        ? json.out_file
        : typeof json.output_path === "string"
          ? json.output_path
          : typeof json.file === "string"
            ? json.file
            : typeof json.video_path === "string"
              ? json.video_path
              : null;

    let resolvedVideoPath: string | null = null;
    if (reportedFile) {
      const candidate = path.isAbsolute(reportedFile)
        ? reportedFile
        : path.resolve(jobOutDir, reportedFile);
      if (isConfinedInside(candidate, jobOutDir)) {
        resolvedVideoPath = candidate;
      }
    }
    if (!resolvedVideoPath) {
      resolvedVideoPath = findFirstVideoFileInDir(jobOutDir);
    }

    if (!resolvedVideoPath) {
      if (reservationId) {
        this.budgetCoordinator?.markPendingReconcile(
          reservationId,
          mediaId ? `本地缺失文件（mediaId=${mediaId}）` : "退出 0 但无视频文件",
        );
      }
      this.submissionGuard.transitionLifecycle({
        jobId: acquiredJobId,
        stepId,
        submissionPhase: mediaId ? "pending_settlement" : "outcome_unknown",
        remoteRef: mediaId,
        evidenceSummary: mediaId
          ? `远端已返回 mediaId=${mediaId}，但本地未找到视频文件；仅允许通过 data download 补取，严禁重新生成。`
          : "CLI 退出 0 但未找到本地视频文件且无 mediaId，已进入 outcome_unknown 待对账。",
        updatedAt: this.now().toISOString(),
      });
      return makeResult({
        ok: false,
        submissionPhase: mediaId ? "pending_settlement" : "outcome_unknown",
        jobId: acquiredJobId,
        cliArgv: argv,
        cliExitCode: 0,
        mediaId,
        settlementStatus: "pending_settlement",
        chargedCredits,
        errorCode: "SUBMISSION_UNKNOWN",
        errorMessage: mediaId
          ? `远端已生成（mediaId=${mediaId}）但本地文件缺失，请通过 data download 补下载，绝不重新生成。`
          : "CLI 返回成功但未取得可验证的视频文件，已进入 outcome_unknown 待对账。",
        nextAction: mediaId
          ? `请使用 gflow data download ${mediaId} --out <DIR> --json 补取原视频。`
          : "请先核对 Flow 官方活动页，绝不再发一次生成。",
      });
    }

    const playable = inspectPlayableVideoFile(resolvedVideoPath, {
      expectedDurationSeconds: limitCheck.durationSeconds,
      expectedResolution: limitCheck.resolution as FlowVideo0124Resolution,
    });

    if (!playable.ok) {
      if (reservationId) {
        this.budgetCoordinator?.markPendingReconcile(
          reservationId,
          `视频容器校验未通过（${playable.issues.join("；")}）`,
        );
      }
      this.submissionGuard.transitionLifecycle({
        jobId: acquiredJobId,
        stepId,
        submissionPhase: "pending_settlement",
        remoteRef: mediaId,
        evidenceSummary: `已获取文件但容器/规格校验未通过（${playable.issues.join("；")}），保留远端引用绝不重生成。`,
        updatedAt: this.now().toISOString(),
      });
      return makeResult({
        ok: false,
        submissionPhase: "pending_settlement",
        jobId: acquiredJobId,
        cliArgv: argv,
        cliExitCode: 0,
        mediaId,
        settlementStatus: "pending_settlement",
        chargedCredits,
        outputPath: path.basename(resolvedVideoPath),
        playableVerified: false,
        containerFormat: playable.format,
        durationVerifiedSeconds: playable.durationSeconds,
        resolutionVerified: playable.resolution,
        sizeBytes: playable.sizeBytes,
        sha256: playable.sha256,
        errorCode: "INVALID_INPUT",
        errorMessage: `取回的文件未通过可播放视频容器或规格校验：${playable.issues.join("；")}。`,
        nextAction: mediaId
          ? `请使用 data download ${mediaId} 重新补取原视频，严禁再次生成。`
          : "请检查输出文件与原记录。",
      });
    }

    const finalPhase: SubmissionPhase =
      settlementStatus === "settled" ? "saved" : "pending_settlement";
    if (reservationId) {
      if (settlementStatus === "settled") {
        this.budgetCoordinator?.settleReservation(
          reservationId,
          {
            flow_credits: chargedCredits ?? limitCheck.effectiveCliMaxCredits!,
            video_count: limitCheck.count,
          },
          `video t2v settled (mediaId=${mediaId ?? "none"})`,
        );
      } else {
        this.budgetCoordinator?.markPendingReconcile(
          reservationId,
          `video t2v pending_settlement (mediaId=${mediaId ?? "none"})`,
        );
      }
    }
    this.submissionGuard.transitionLifecycle({
      jobId: acquiredJobId,
      stepId,
      submissionPhase: finalPhase,
      remoteRef: mediaId,
      evidenceSummary: `已验证可播放 ${playable.format.toUpperCase()}（时长 ${String(
        playable.durationSeconds ?? "未知",
      )}s · 分辨率 ${playable.resolution ?? "未知"} · mediaId=${mediaId ?? "未返回"} · 结算=${settlementStatus}）。`,
      updatedAt: this.now().toISOString(),
    });

    return makeResult({
      ok: true,
      submissionPhase: finalPhase,
      jobId: acquiredJobId,
      cliArgv: argv,
      cliExitCode: 0,
      mediaId,
      settlementStatus,
      chargedCredits,
      outputPath: path.basename(resolvedVideoPath),
      playableVerified: true,
      containerFormat: playable.format,
      durationVerifiedSeconds: playable.durationSeconds,
      resolutionVerified: playable.resolution,
      sizeBytes: playable.sizeBytes,
      sha256: playable.sha256,
      nextAction:
        settlementStatus === "settled"
          ? "视频已校验可播放并确认结算，可安全查看或复制至工作区。"
          : "视频已校验可播放，费用结算状态仍为 pending_settlement，请稍后在 Flow 官方活动页核对最终扣量。",
    });
  }
}

export function buildFlowVideoContractSummary(
  lastCheckResult: FlowVideoLimitCheckResult | null = null,
): FlowVideoContractSummary {
  return {
    cliVersion: GFLOW_BASELINE_VERSION,
    officialVideoUsageUrl: FLOW_VIDEO_USAGE_DOCS_URL,
    supportedModels: FLOW_VIDEO_0_124_0_MODELS,
    supportedResolutions: FLOW_VIDEO_0_124_0_RESOLUTIONS,
    supportedAspects: FLOW_VIDEO_0_124_0_ASPECTS,
    supportedDurations: FLOW_VIDEO_0_124_0_DURATIONS,
    supportedInputModes: FLOW_VIDEO_0_124_0_INPUT_MODES,
    dimensionsLabel: "模型 · 时长 · 分辨率 · 数量 · 输入方式（5 维独立控费）",
    poolIsolationDefaultNote: FLOW_VIDEO_POOL_ISOLATION_NOTE,
    forbiddenLegacyTokens: FLOW_VIDEO_0_124_0_FORBIDDEN_TOKENS,
    paidApiFallbackAllowed: false,
    lastCheckResult,
  };
}
