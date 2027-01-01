import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  HUB_ERROR_CODES,
  HubError,
  SUBMISSION_PHASE_LABELS,
  computeFlowVideoDraftFingerprint,
  sanitizeDisplayText,
  type FlowMultiAssetInputCandidate,
  type FlowMultiAssetModeContract,
  type FlowMultiAssetModelConstraints,
  type FlowMultiAssetRejectedAsset,
  type FlowMultiAssetRole,
  type FlowMultiAssetValidatedAsset,
  type FlowMultiAssetVideoErrorCode,
  type FlowMultiAssetVideoMode,
  type FlowMultiAssetVideoPreviewRequest,
  type FlowMultiAssetVideoPreviewResult,
  type FlowMultiAssetVideoRunResult,
  type FlowMultiAssetVideoSummary,
  type FlowVideo0124Aspect,
  type FlowVideo0124Model,
  type FlowVideo0124Resolution,
  type FlowVideoLimitCheckResult,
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
  GFLOW_BASELINE_VERSION,
  GFLOW_DEFAULT_TIMEOUT_MS,
  GFLOW_EXIT_CODE_CREDIT_CAP,
} from "./constants.js";
import { inspectFlowImageBytes } from "./image-inspector.js";
import { buildIsolatedFlowEnv } from "./managed-setup.js";
import type { FlowCommandResult } from "./types.js";
import {
  FLOW_VIDEO_0_124_0_ASPECTS,
  FLOW_VIDEO_0_124_0_DURATIONS,
  FLOW_VIDEO_0_124_0_MODELS,
  FLOW_VIDEO_0_124_0_RESOLUTIONS,
  evaluateFlowVideoLimitAndPoolGuard,
  inspectPlayableVideoFile,
  type FlowRealCliExecutor,
} from "./video-contract-driver.js";

/**
 * R17 (#65): 基于真实 gflow-cli 0.124.0 帮助契约核对的多素材视频模式常量：
 * - `i2v`：单张起始帧（`video i2v <PROMPT> --initial-frame <IMG>`）
 * - `first_last_frame`：首尾两帧（`video i2v <PROMPT> --initial-frame <START> --end-frame <END>`）
 * - `r2v`：角色/参考素材（`video r2v <PROMPT> --ref <IMG1> [--ref <IMG2> ...]`）
 *
 * 硬性安全约束：严禁将任何多素材模式静默降级为 `video t2v`，严禁带入其他草稿或未授权目录素材，
 * 任何无效组合、无权素材或上传失败均必须保证 `generateCalls === 0`。
 */
export const FLOW_MULTI_ASSET_VIDEO_MODES: readonly FlowMultiAssetVideoMode[] = Object.freeze([
  "i2v",
  "first_last_frame",
  "r2v",
]);

export const FLOW_MULTI_ASSET_MAX_REFS = 4;

export const FLOW_MULTI_ASSET_MODE_CONTRACTS: readonly FlowMultiAssetModeContract[] = Object.freeze([
  {
    mode: "i2v",
    label: "图片起始帧（i2v）",
    cliSubcommand: "i2v",
    flags: ["--initial-frame"],
    minAssets: 1,
    maxAssets: 1,
    description: "使用 1 张经授权的起始帧图片驱动视频动作，对应真实 gflow video i2v --initial-frame。",
  },
  {
    mode: "first_last_frame",
    label: "首尾帧过渡（first_last_frame）",
    cliSubcommand: "i2v",
    flags: ["--initial-frame", "--end-frame"],
    minAssets: 2,
    maxAssets: 2,
    description: "使用 2 张互不相同的起始帧与结束帧图片生成过渡视频，对应真实 gflow video i2v --initial-frame --end-frame。",
  },
  {
    mode: "r2v",
    label: "角色/参考素材（r2v）",
    cliSubcommand: "r2v",
    flags: ["--ref", "--reference-entity", "--reference-entity-name"],
    minAssets: 1,
    maxAssets: FLOW_MULTI_ASSET_MAX_REFS,
    description: `使用 1–${FLOW_MULTI_ASSET_MAX_REFS} 张角色或参考素材图片生成视频，对应真实 gflow video r2v --ref。`,
  },
]);

export const FLOW_MULTI_ASSET_MODEL_CONSTRAINTS: FlowMultiAssetModelConstraints = Object.freeze({
  supportedModels: FLOW_VIDEO_0_124_0_MODELS,
  supportedResolutions: FLOW_VIDEO_0_124_0_RESOLUTIONS,
  supportedAspects: FLOW_VIDEO_0_124_0_ASPECTS,
  supportedDurations: FLOW_VIDEO_0_124_0_DURATIONS,
  maxReferenceAssets: FLOW_MULTI_ASSET_MAX_REFS,
});

const MODE_SET = new Set<string>(FLOW_MULTI_ASSET_VIDEO_MODES);
const MODEL_SET = new Set<string>(FLOW_VIDEO_0_124_0_MODELS);
const RES_SET = new Set<string>(FLOW_VIDEO_0_124_0_RESOLUTIONS);
const ASPECT_SET = new Set<string>(FLOW_VIDEO_0_124_0_ASPECTS);
const DURATION_SET = new Set<number>(FLOW_VIDEO_0_124_0_DURATIONS);
const SHELL_META_RE = /(?:[;&|`$<>]|\r|\n|\u0000)/;
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

export function getFlowMultiAssetCliSubcommand(mode: FlowMultiAssetVideoMode): "i2v" | "r2v" {
  return mode === "r2v" ? "r2v" : "i2v";
}

function isStrictlyInsideRealDir(realTarget: string, realRoot: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 严格校验输入素材路径是否位于授权目录之内：
 * - 拒绝空路径、控制字符、Shell 元字符与显式 `..` 路径穿越；
 * - 对授权目录和目标文件同时执行 `realpathSync` 规范化，拦截符号链接/目录联接越界；
 * - 仅允许常规文件（拒绝目录、设备或悬空软链接）。
 */
export function verifyAuthorizedAssetPath(
  filePath: string,
  authorizedInputDirs: readonly string[],
): { ok: true; realPath: string; matchedRoot: string } | { ok: false; reason: string } {
  const raw = typeof filePath === "string" ? filePath.trim() : "";
  if (!raw || SHELL_META_RE.test(raw)) {
    return { ok: false, reason: "素材路径为空或包含非法字符。" };
  }
  if (TRAVERSAL_SEGMENT_RE.test(raw)) {
    return { ok: false, reason: "检测到路径穿越片段（..），已拦截未授权访问。" };
  }
  if (!Array.isArray(authorizedInputDirs) || authorizedInputDirs.length === 0) {
    return { ok: false, reason: "未配置任何已授权素材输入目录，拒绝读取本地文件。" };
  }

  const resolvedCandidate = path.resolve(raw);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolvedCandidate);
  } catch {
    return { ok: false, reason: "素材文件不存在或无法访问。" };
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(resolvedCandidate);
  } catch {
    return { ok: false, reason: "无法解析素材真实路径（可能为悬空软链接）。" };
  }

  let realStat: fs.Stats;
  try {
    realStat = fs.statSync(realTarget);
  } catch {
    return { ok: false, reason: "无法读取素材文件元数据。" };
  }
  if (!realStat.isFile()) {
    return { ok: false, reason: "素材路径不是普通图片文件（拒绝目录或特殊文件）。" };
  }

  const realRoots: string[] = [];
  for (const dir of authorizedInputDirs) {
    if (typeof dir !== "string" || !dir.trim()) continue;
    try {
      const r = fs.realpathSync(path.resolve(dir.trim()));
      if (fs.statSync(r).isDirectory()) {
        realRoots.push(r);
      }
    } catch {
      // Ignore missing/invalid authorized dir entry
    }
  }

  if (realRoots.length === 0) {
    return { ok: false, reason: "已授权素材目录均不存在或不可读取。" };
  }

  // If the entry itself is a symlink, require BOTH link path AND resolved target to remain inside authorized roots.
  for (const realRoot of realRoots) {
    const targetInside = isStrictlyInsideRealDir(realTarget, realRoot);
    if (!targetInside) continue;
    if (lstat.isSymbolicLink()) {
      const linkParentInside = isStrictlyInsideRealDir(path.dirname(resolvedCandidate), realRoot) ||
        path.resolve(path.dirname(resolvedCandidate)) === realRoot;
      if (!linkParentInside) {
        continue;
      }
    }
    return { ok: true, realPath: realTarget, matchedRoot: realRoot };
  }

  if (lstat.isSymbolicLink()) {
    return { ok: false, reason: "检测到符号链接越界指向未授权目录，已硬性拦截。" };
  }
  return { ok: false, reason: "素材文件位于已授权输入目录之外，无权读取或上传。" };
}

function buildFallbackLimitCheck(
  request: FlowMultiAssetVideoPreviewRequest,
  now: Date,
): FlowVideoLimitCheckResult {
  return evaluateFlowVideoLimitAndPoolGuard(
    {
      model: request.model,
      durationSeconds: request.durationSeconds,
      resolution: request.resolution,
      count: request.count ?? 1,
      inputMode: request.mode,
      aspect: request.aspect ?? "16:9",
      prompt: request.prompt,
      authorizedMaxCredits: request.authorizedMaxCredits,
      onlyPool: request.onlyPool,
      poolIsolationProven: request.poolIsolationProven,
      availableTotalCredits: request.availableTotalCredits,
      lastCheckedSpecFingerprint: request.lastCheckedSpecFingerprint,
      outDir: request.outDir,
      profile: request.profile,
    },
    now,
  );
}

/**
 * 构造真实 gflow-cli 0.124.0 多素材视频命令行参数，并通过 R03 契约守卫硬性校验。
 * - `i2v`: `video i2v <PROMPT> --initial-frame <START> ...`
 * - `first_last_frame`: `video i2v <PROMPT> --initial-frame <START> --end-frame <END> ...`
 * - `r2v`: `video r2v <PROMPT> --ref <R1> [--ref <R2> ...] ...`
 *
 * 硬性断言：`argv[1] !== "t2v"`（绝不降级成文生视频）。
 */
export function buildRealFlowMultiAssetVideoArgv(params: {
  mode: FlowMultiAssetVideoMode;
  prompt: string;
  assets: readonly FlowMultiAssetValidatedAsset[];
  model: FlowVideo0124Model;
  aspect: FlowVideo0124Aspect;
  resolution: FlowVideo0124Resolution;
  durationSeconds: number;
  count: number;
  maxCredits: number;
  outDir: string;
  profile?: string | null;
  referenceEntityIds?: readonly string[];
  referenceEntityNames?: readonly string[];
}): string[] {
  if (!MODE_SET.has(params.mode)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `不支持的多素材视频模式「${sanitizeDisplayText(String(params.mode), 32)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "仅支持 i2v、first_last_frame、r2v 三种模式。",
    });
  }

  const cleanPrompt = params.prompt.replace(SHELL_META_RE, " ").trim();
  if (!cleanPrompt) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "视频提示词为空，无法构造多素材视频命令。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先填写非空的动作/画面描述提示词。",
    });
  }
  if (!MODEL_SET.has(params.model)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `gflow-cli 0.124.0 不支持视频模型「${sanitizeDisplayText(params.model, 48)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请使用：${FLOW_VIDEO_0_124_0_MODELS.join(" / ")}。`,
    });
  }
  if (!RES_SET.has(params.resolution)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `gflow-cli 0.124.0 视频生成不支持分辨率「${sanitizeDisplayText(params.resolution, 24)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请使用：${FLOW_VIDEO_0_124_0_RESOLUTIONS.join(" / ")}。`,
    });
  }
  if (!ASPECT_SET.has(params.aspect)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `gflow-cli 0.124.0 视频生成不支持画幅「${sanitizeDisplayText(params.aspect, 24)}」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请使用：${FLOW_VIDEO_0_124_0_ASPECTS.join(" / ")}。`,
    });
  }
  if (!Number.isInteger(params.durationSeconds) || !DURATION_SET.has(params.durationSeconds)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `gflow-cli 0.124.0 视频生成不支持时长「${String(params.durationSeconds)}s」。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择 3–15 之间的整数秒数。",
    });
  }
  if (!Number.isInteger(params.count) || params.count < 1 || params.count > 4) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `视频生成数量必须为 1–4 之间的整数（收到 ${String(params.count)}）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请将数量调整为 1–4。",
    });
  }
  if (!Number.isInteger(params.maxCredits) || params.maxCredits < 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: "必须传入非负整数 --max-credits 独立上限。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先完成 5 维独立上限核算。",
    });
  }

  const cleanOutDir = params.outDir.trim();
  if (!cleanOutDir || SHELL_META_RE.test(cleanOutDir)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "输出目录为空或包含非法字符。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供合法的隔离输出目录。",
    });
  }

  const subcommand = getFlowMultiAssetCliSubcommand(params.mode);
  const argv: string[] = ["video", subcommand, cleanPrompt];

  const initialFrames = params.assets.filter((a) => a.role === "initial_frame");
  const endFrames = params.assets.filter((a) => a.role === "end_frame");
  const refs = params.assets.filter((a) => a.role === "reference");

  if (params.mode === "i2v") {
    if (initialFrames.length !== 1 || endFrames.length > 0 || refs.length > 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "i2v 模式必须且仅能提供 1 张起始帧（initial_frame）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择 1 张合法起始帧图片，或切换到对应模式。",
      });
    }
    argv.push("--initial-frame", initialFrames[0]!.filePath);
  } else if (params.mode === "first_last_frame") {
    if (initialFrames.length !== 1 || endFrames.length !== 1 || refs.length > 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "first_last_frame 模式必须且仅能提供 1 张起始帧与 1 张结束帧。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请分别选取有效的首帧与尾帧图片。",
      });
    }
    if (initialFrames[0]!.sha256 === endFrames[0]!.sha256) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "首尾帧两张图片内容完全相同（SHA-256 一致），请选择两张不同的帧。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请更换不同的结束帧图片，或改用单起始帧 i2v 模式。",
      });
    }
    argv.push("--initial-frame", initialFrames[0]!.filePath, "--end-frame", endFrames[0]!.filePath);
  } else {
    if (refs.length < 1 || refs.length > FLOW_MULTI_ASSET_MAX_REFS || initialFrames.length > 0 || endFrames.length > 0) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `r2v 模式必须提供 1–${FLOW_MULTI_ASSET_MAX_REFS} 张参考素材图片。`,
        retryable: false,
        possibleCharge: false,
        nextAction: `请选取 1–${FLOW_MULTI_ASSET_MAX_REFS} 张角色或参考图片。`,
      });
    }
    for (const ref of refs) {
      argv.push("--ref", ref.filePath);
    }
    for (const entId of params.referenceEntityIds ?? []) {
      const cleanId = entId.trim();
      if (cleanId && !SHELL_META_RE.test(cleanId)) {
        argv.push("--reference-entity", cleanId);
      }
    }
    for (const entName of params.referenceEntityNames ?? []) {
      const cleanName = entName.trim();
      if (cleanName && !SHELL_META_RE.test(cleanName)) {
        argv.push("--reference-entity-name", cleanName);
      }
    }
  }

  argv.push(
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
  );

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

  // Hard anti-downgrade assertion: NEVER downgrade multi-asset modes into text-to-video!
  if (argv[0] !== "video" || argv[1] === "t2v" || argv[1] !== subcommand) {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: `禁止将多素材视频模式「${params.mode}」降级为 video t2v！`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请核查多素材视频命令构造逻辑。",
    });
  }

  assertFlowArgsMatchRealContract(argv);
  return argv;
}

/**
 * 提交前完整预览与校验：
 * 1. 严格草稿隔离：任何携带其他草稿 draftId 的素材直接拦截（绝不带入清单或 CLI 参数）；
 * 2. 严格目录授权：逐个验证 realpath 与符号链接边界（拒绝路径穿越与软链接越界）；
 * 3. 真实图片容器解析（复用 `inspectFlowImageBytes` 提取格式、SHA-256、真实宽高尺寸）；
 * 4. 模式完整性校验（i2v 单首帧 / first_last_frame 互异首尾帧 / r2v 1–4 张互异参考图）；
 * 5. 强制调用 R16 `evaluateFlowVideoLimitAndPoolGuard` 按当前 `mode` 重查 5 维上限与积分池隔离。
 */
export function previewFlowMultiAssetVideoInputs(
  request: FlowMultiAssetVideoPreviewRequest,
  now: Date = new Date(),
): FlowMultiAssetVideoPreviewResult {
  const checkedAt = now.toISOString();
  const mode = request.mode;
  const cliSubcommand = getFlowMultiAssetCliSubcommand(mode);
  const draftId = String(request.draftId ?? "").trim();
  const cleanPrompt = String(request.prompt ?? "").replace(SHELL_META_RE, " ").trim();
  const limitCheck = buildFallbackLimitCheck(request, now);

  const validatedAssets: FlowMultiAssetValidatedAsset[] = [];
  const rejectedAssets: FlowMultiAssetRejectedAsset[] = [];
  let foreignDraftBlockedCount = 0;
  let unauthorizedAssetCount = 0;

  const makeFailure = (
    errorCode: FlowMultiAssetVideoErrorCode,
    reason: string,
    nextAction: string,
  ): FlowMultiAssetVideoPreviewResult => ({
    ok: false,
    mode,
    cliSubcommand,
    draftId,
    prompt: cleanPrompt,
    assets: validatedAssets,
    rejectedAssets,
    foreignDraftBlockedCount,
    unauthorizedAssetCount,
    modelConstraints: FLOW_MULTI_ASSET_MODEL_CONSTRAINTS,
    limitCheck,
    cliArgvPreview: null,
    downgradedToT2v: false,
    generateCalls: 0,
    errorCode,
    reason,
    nextAction,
    summaryNote: reason,
    checkedAt,
  });

  if (!MODE_SET.has(mode)) {
    return makeFailure(
      "INVALID_INPUT",
      `不支持的多素材视频模式「${sanitizeDisplayText(String(mode), 32)}」。`,
      "请选择 i2v、first_last_frame 或 r2v。",
    );
  }
  if (!draftId) {
    return makeFailure(
      "INVALID_INPUT",
      "缺少当前草稿标识（draftId），无法执行严格草稿隔离校验。",
      "请为当前多素材视频草稿指定唯一的 draftId。",
    );
  }
  if (!cleanPrompt) {
    return makeFailure(
      "INVALID_INPUT",
      "视频提示词为空，请填写动作或画面描述后再预览提交清单。",
      "请输入非空提示词。",
    );
  }

  const candidates: readonly FlowMultiAssetInputCandidate[] = Array.isArray(request.assets)
    ? request.assets
    : [];

  for (const cand of candidates) {
    const candDraftId = typeof cand.draftId === "string" && cand.draftId.trim() ? cand.draftId.trim() : null;
    const role: FlowMultiAssetRole = cand.role;

    // 1. Strict draft isolation: NEVER pull assets belonging to another draft!
    if (candDraftId && candDraftId !== draftId) {
      foreignDraftBlockedCount += 1;
      rejectedAssets.push({
        filePath: sanitizeDisplayText(cand.filePath, 160),
        role,
        draftId: candDraftId,
        errorCode: "DRAFT_BLEED_BLOCKED",
        reason: `素材归属草稿「${sanitizeDisplayText(candDraftId, 48)}」，与当前草稿「${sanitizeDisplayText(draftId, 48)}」不符，已隔离拦截。`,
      });
      continue;
    }

    // 2. Strict authorized input directory & symlink escape verification
    const authCheck = verifyAuthorizedAssetPath(cand.filePath, request.authorizedInputDirs);
    if (!authCheck.ok) {
      unauthorizedAssetCount += 1;
      rejectedAssets.push({
        filePath: sanitizeDisplayText(cand.filePath, 160),
        role,
        draftId: candDraftId ?? draftId,
        errorCode: "ASSET_UNAUTHORIZED",
        reason: authCheck.reason,
      });
      continue;
    }

    // 3. Real binary image inspection (PNG / JPEG / WebP) + SHA-256 + dimensions
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(authCheck.realPath);
    } catch {
      unauthorizedAssetCount += 1;
      rejectedAssets.push({
        filePath: sanitizeDisplayText(cand.filePath, 160),
        role,
        draftId: candDraftId ?? draftId,
        errorCode: "ASSET_UNAUTHORIZED",
        reason: "读取已授权素材文件失败。",
      });
      continue;
    }

    const inspected = inspectFlowImageBytes(bytes);
    if (
      !inspected.ok ||
      inspected.format === "unknown" ||
      inspected.width === null ||
      inspected.height === null
    ) {
      rejectedAssets.push({
        filePath: path.basename(authCheck.realPath),
        role,
        draftId: candDraftId ?? draftId,
        errorCode: "INVALID_INPUT",
        reason: `素材图片校验未通过：${inspected.issues.join("；") || "非合法 PNG/JPEG/WebP 图片"}`,
      });
      continue;
    }

    validatedAssets.push({
      role,
      filePath: authCheck.realPath,
      fileName: path.basename(authCheck.realPath),
      draftId,
      label: cand.label ? sanitizeDisplayText(cand.label, 64) : null,
      format: inspected.format,
      mimeType: inspected.mimeType,
      sizeBytes: inspected.sizeBytes,
      sha256: inspected.sha256,
      shortSha256: inspected.shortSha256,
      width: inspected.width,
      height: inspected.height,
    });
  }

  // Fail closed if ANY foreign draft bleed or unauthorized asset was attempted
  if (foreignDraftBlockedCount > 0) {
    return makeFailure(
      "DRAFT_BLEED_BLOCKED",
      `已拦截 ${foreignDraftBlockedCount} 个来自其他草稿的素材，禁止串草稿提交或生成。`,
      "请移除其他草稿素材，仅保留当前草稿明确选中的图片后重新预览。",
    );
  }
  if (unauthorizedAssetCount > 0) {
    return makeFailure(
      "ASSET_UNAUTHORIZED",
      `已拦截 ${unauthorizedAssetCount} 个无权访问的素材（路径越界、软链接逃逸或未在授权目录内），零生成。`,
      "请仅选择位于已授权输入目录内的普通 PNG/JPEG/WebP 图片。",
    );
  }
  if (rejectedAssets.length > 0) {
    return makeFailure(
      "INVALID_INPUT",
      `存在 ${rejectedAssets.length} 个无效图片素材：${rejectedAssets[0]!.reason}`,
      "请替换为可解码的真实 PNG/JPEG/WebP 图片后重新预览。",
    );
  }

  // 4. Mode-specific cardinality & distinctness rules
  const initialFrames = validatedAssets.filter((a) => a.role === "initial_frame");
  const endFrames = validatedAssets.filter((a) => a.role === "end_frame");
  const refs = validatedAssets.filter((a) => a.role === "reference");

  if (mode === "i2v") {
    if (initialFrames.length !== 1 || endFrames.length > 0 || refs.length > 0) {
      return makeFailure(
        "INVALID_INPUT",
        `图片起始帧模式（i2v）要求且仅允许 1 张 initial_frame（当前：首帧 ${initialFrames.length}、尾帧 ${endFrames.length}、参考 ${refs.length}）。`,
        "请选择 1 张起始帧图片，或切换到首尾帧/参考素材模式。",
      );
    }
  } else if (mode === "first_last_frame") {
    if (initialFrames.length !== 1 || endFrames.length !== 1 || refs.length > 0) {
      return makeFailure(
        "INVALID_INPUT",
        `首尾帧模式（first_last_frame）必须同时包含 1 张起始帧和 1 张结束帧（当前：首帧 ${initialFrames.length}、尾帧 ${endFrames.length}、参考 ${refs.length}）。`,
        "请补齐缺失的首帧或尾帧图片后重新预览。",
      );
    }
    if (initialFrames[0]!.sha256 === endFrames[0]!.sha256) {
      return makeFailure(
        "INVALID_INPUT",
        "首尾帧图片内容完全相同（SHA-256 重复），无法构成有效的首尾过渡。",
        "请选择两张不同的图片作为首帧和尾帧，或切换到单起始帧 i2v 模式。",
      );
    }
  } else {
    if (refs.length < 1 || refs.length > FLOW_MULTI_ASSET_MAX_REFS || initialFrames.length > 0 || endFrames.length > 0) {
      return makeFailure(
        "INVALID_INPUT",
        `角色/参考素材模式（r2v）要求 1–${FLOW_MULTI_ASSET_MAX_REFS} 张 reference 图片（当前：参考 ${refs.length}、首帧 ${initialFrames.length}、尾帧 ${endFrames.length}）。`,
        `请选取 1–${FLOW_MULTI_ASSET_MAX_REFS} 张参考图片后重新预览。`,
      );
    }
    const seenHashes = new Set<string>();
    for (const r of refs) {
      if (seenHashes.has(r.sha256)) {
        return makeFailure(
          "INVALID_INPUT",
          `参考素材列表中存在内容完全重复的图片（${r.fileName} · SHA-256 ${r.shortSha256}）。`,
          "请去重后再预览提交清单。",
        );
      }
      seenHashes.add(r.sha256);
    }
  }

  // 5. Enforce R16 5-dim limit & pool-isolation guard for THIS exact mode!
  if (!limitCheck.ok) {
    return makeFailure(
      limitCheck.guardCode ?? "INVALID_INPUT",
      limitCheck.reason ?? "5 维上限与积分池隔离校验未通过。",
      limitCheck.nextAction ?? "请按当前模式重新核查规格、上限与积分池设置。",
    );
  }

  // 6. Build exact real 0.124.0 argv preview (guaranteed never downgraded to t2v)
  const previewOutDir = request.outDir?.trim() || "outputs/flow-video-multi";
  const argv = buildRealFlowMultiAssetVideoArgv({
    mode,
    prompt: cleanPrompt,
    assets: validatedAssets,
    model: limitCheck.model as FlowVideo0124Model,
    aspect: limitCheck.aspect as FlowVideo0124Aspect,
    resolution: limitCheck.resolution as FlowVideo0124Resolution,
    durationSeconds: limitCheck.durationSeconds,
    count: limitCheck.count,
    maxCredits: limitCheck.effectiveCliMaxCredits!,
    outDir: previewOutDir,
    profile: request.profile,
    referenceEntityIds: request.referenceEntityIds,
    referenceEntityNames: request.referenceEntityNames,
  });

  const digestList = validatedAssets.map((a) => `${a.fileName}(${a.shortSha256},${a.width}x${a.height})`).join("、");
  return {
    ok: true,
    mode,
    cliSubcommand,
    draftId,
    prompt: cleanPrompt,
    assets: validatedAssets,
    rejectedAssets: [],
    foreignDraftBlockedCount: 0,
    unauthorizedAssetCount: 0,
    modelConstraints: FLOW_MULTI_ASSET_MODEL_CONSTRAINTS,
    limitCheck,
    cliArgvPreview: argv,
    downgradedToT2v: false,
    generateCalls: 0,
    errorCode: null,
    reason: null,
    nextAction: limitCheck.staleSpecInvalidated
      ? "检测到模式或规格已切换，旧核查已强制失效并完成 5 维重查；确认精确上传清单后可执行。"
      : "预览与 5 维校验通过（零串草稿、零越界、禁降级为文生视频）；确认无误后可执行生成。",
    summaryNote: `预览通过 [${mode} -> video ${cliSubcommand}] · 草稿 ${draftId} · 将上传 ${validatedAssets.length} 个素材：${digestList} · 5 维预估 ${limitCheck.totalEstimatedCredits} 积分（--max-credits=${limitCheck.effectiveCliMaxCredits}）。${limitCheck.staleSpecInvalidated ? "已因模式/参数切换作废旧核查。" : ""}`,
    checkedAt,
  };
}

export interface FlowMultiAssetUploadRequest {
  mode: FlowMultiAssetVideoMode;
  draftId: string;
  jobId: string;
  assets: readonly FlowMultiAssetValidatedAsset[];
}

export interface FlowMultiAssetUploadResult {
  ok: boolean;
  uploadedRefs?: string[];
  errorMessage?: string;
}

export interface FlowMultiAssetUploader {
  upload(request: FlowMultiAssetUploadRequest): Promise<FlowMultiAssetUploadResult>;
}

export interface FlowMultiAssetVideoRunInput extends FlowMultiAssetVideoPreviewRequest {
  projectId: string;
  jobId?: string;
  stepId?: string;
  requestKey?: string;
  previewId?: string;
  costConfirmed?: boolean;
  executionApproved?: boolean;
  requireBoundPreview?: boolean;
  platformVerifiedAvailableCredits?: number | null;
  platformSampledAt?: string | null;
}

export const DEFAULT_FLOW_VIDEO_PREVIEW_TTL_MS = 15 * 60 * 1000;

/**
 * Issue #81 Stage 05: Idempotent SQLite table storing project+account scoped
 * multi-asset video previews (strictly keeps SQLite schemaVersion at 5).
 */
export function ensureFlowVideoDraftPreviewsSchema(db: HubDatabase): void {
  db.getConnection().exec(`
    CREATE TABLE IF NOT EXISTS flow_video_draft_previews (
      preview_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      account_alias TEXT NOT NULL DEFAULT '',
      draft_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      input_fingerprint TEXT NOT NULL,
      assets_sha256_json TEXT NOT NULL,
      preview_json TEXT NOT NULL,
      preview_passed INTEGER NOT NULL,
      cost_confirmed INTEGER NOT NULL DEFAULT 0,
      execution_approved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_flow_video_draft_previews_scope
      ON flow_video_draft_previews (project_id, account_alias, created_at DESC);
  `);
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

function extractReceiptSha256List(json: Record<string, unknown>): string[] | null {
  const candidates = [
    json.referenced_input_sha256s,
    json.input_sha256s,
    json.referencedInputSha256s,
    json.referenced_inputs,
    json.input_refs,
  ];
  for (const value of candidates) {
    if (!Array.isArray(value)) continue;
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === "string" && item.trim()) {
        out.push(item.trim().toLowerCase());
      } else if (
        typeof item === "object" &&
        item !== null &&
        "sha256" in item &&
        typeof (item as { sha256: unknown }).sha256 === "string"
      ) {
        out.push((item as { sha256: string }).sha256.trim().toLowerCase());
      }
    }
    return out;
  }
  return null;
}

export class FlowMultiAssetVideoRunner {
  private readonly db: HubDatabase;
  private readonly submissionGuard: SubmissionGuardLedger;
  private budgetCoordinator: DirectBudgetCoordinator | null;
  private readonly managedRootDir: string;
  private readonly outRootDir: string;
  private executablePath: string | null;
  private executor: FlowRealCliExecutor | null;
  private readonly uploader: FlowMultiAssetUploader | null;
  private readonly timeoutMs: number;
  private readonly liveOnlineMode: boolean;
  private readonly now: () => Date;

  constructor(options: {
    db: HubDatabase;
    submissionGuard?: SubmissionGuardLedger;
    budgetCoordinator?: DirectBudgetCoordinator | null;
    managedRootDir: string;
    outRootDir: string;
    executablePath?: string | null;
    executor?: FlowRealCliExecutor | null;
    uploader?: FlowMultiAssetUploader | null;
    timeoutMs?: number;
    liveOnlineMode?: boolean;
    now?: () => Date;
  }) {
    this.db = options.db;
    ensureFlowVideoDraftPreviewsSchema(this.db);
    this.submissionGuard = options.submissionGuard ?? new SubmissionGuardLedger(options.db);
    this.budgetCoordinator = options.budgetCoordinator ?? null;
    this.managedRootDir = path.resolve(options.managedRootDir);
    this.outRootDir = path.resolve(options.outRootDir);
    this.executablePath = options.executablePath ?? null;
    this.executor = options.executor ?? null;
    this.uploader = options.uploader ?? null;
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

  private computeFingerprintForRequest(
    input: FlowMultiAssetVideoPreviewRequest,
    projectId: string,
    accountAlias: string,
  ): string {
    return computeFlowVideoDraftFingerprint({
      projectId,
      accountAlias,
      mode: input.mode,
      draftId: input.draftId,
      prompt: input.prompt,
      model: input.model,
      aspect: input.aspect ?? "16:9",
      resolution: input.resolution,
      durationSeconds: input.durationSeconds,
      count: input.count ?? 1,
      authorizedInputDirs: input.authorizedInputDirs,
      authorizedMaxCredits: input.authorizedMaxCredits ?? null,
      onlyPool: input.onlyPool ?? null,
      assets: input.assets.map((a) => ({ role: a.role, filePath: a.filePath })),
    });
  }

  getLastPreview(scope?: {
    projectId?: string | null;
    accountAlias?: string | null;
  }): FlowMultiAssetVideoPreviewResult | null {
    const projectId = (scope?.projectId ?? "").trim();
    const accountAlias = (scope?.accountAlias ?? "").trim();
    const nowIso = this.now().toISOString();
    const conn = this.db.getConnection();
    const row = projectId
      ? (conn
          .prepare(
            `SELECT preview_json, expires_at
             FROM flow_video_draft_previews
             WHERE project_id = ? AND account_alias = ? AND expires_at > ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(projectId, accountAlias, nowIso) as { preview_json: string; expires_at: string } | undefined)
      : (conn
          .prepare(
            `SELECT preview_json, expires_at
             FROM flow_video_draft_previews
             WHERE project_id = 'global_toolbox' AND expires_at > ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(nowIso) as { preview_json: string; expires_at: string } | undefined);
    if (!row?.preview_json) {
      return null;
    }
    try {
      return JSON.parse(row.preview_json) as FlowMultiAssetVideoPreviewResult;
    } catch {
      return null;
    }
  }

  getPreviewById(previewId: string): {
    preview: FlowMultiAssetVideoPreviewResult;
    projectId: string;
    accountAlias: string;
    inputFingerprint: string;
    assetsSha256: string[];
    previewPassed: boolean;
    costConfirmed: boolean;
    executionApproved: boolean;
    expiresAt: string;
  } | null {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT project_id, account_alias, input_fingerprint, assets_sha256_json, preview_json,
                preview_passed, cost_confirmed, execution_approved, expires_at
         FROM flow_video_draft_previews
         WHERE preview_id = ?`,
      )
      .get(previewId) as
      | {
          project_id: string;
          account_alias: string;
          input_fingerprint: string;
          assets_sha256_json: string;
          preview_json: string;
          preview_passed: number;
          cost_confirmed: number;
          execution_approved: number;
          expires_at: string;
        }
      | undefined;
    if (!row) return null;
    try {
      return {
        preview: JSON.parse(row.preview_json) as FlowMultiAssetVideoPreviewResult,
        projectId: row.project_id,
        accountAlias: row.account_alias,
        inputFingerprint: row.input_fingerprint,
        assetsSha256: JSON.parse(row.assets_sha256_json) as string[],
        previewPassed: row.preview_passed === 1,
        costConfirmed: row.cost_confirmed === 1,
        executionApproved: row.execution_approved === 1,
        expiresAt: row.expires_at,
      };
    } catch {
      return null;
    }
  }

  getLifecycle(jobId: string, stepId = "multi_video_1", expectedProjectId?: string) {
    return this.submissionGuard.getStepLifecycle(jobId, stepId, expectedProjectId);
  }

  previewInputs(input: FlowMultiAssetVideoPreviewRequest): FlowMultiAssetVideoPreviewResult {
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const projectId = (input.projectId ?? "").trim() || "global_toolbox";
    const accountAlias = (input.accountAlias ?? "").trim();
    const ttlMs =
      typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? input.ttlMs
        : DEFAULT_FLOW_VIDEO_PREVIEW_TTL_MS;
    const expiresAt = new Date(nowDate.getTime() + ttlMs).toISOString();
    const previewId = `fvprev_${crypto.randomBytes(6).toString("hex")}`;
    const inputFingerprint = this.computeFingerprintForRequest(input, projectId, accountAlias);

    const raw = previewFlowMultiAssetVideoInputs(input, nowDate);
    const enriched: FlowMultiAssetVideoPreviewResult = {
      ...raw,
      previewId,
      projectId,
      accountAlias,
      inputFingerprint,
      expiresAt,
      previewPassed: raw.ok,
      costConfirmed: false,
      executionApproved: false,
    };
    const assetsSha256 = raw.assets.map((a) => `${a.role}:${a.sha256}`);
    this.db
      .getConnection()
      .prepare(
        `INSERT INTO flow_video_draft_previews (
          preview_id, project_id, account_alias, draft_id, mode, input_fingerprint,
          assets_sha256_json, preview_json, preview_passed, cost_confirmed, execution_approved,
          created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      )
      .run(
        previewId,
        projectId,
        accountAlias,
        raw.draftId,
        raw.mode,
        inputFingerprint,
        JSON.stringify(assetsSha256),
        JSON.stringify(enriched),
        raw.ok ? 1 : 0,
        nowIso,
        expiresAt,
      );
    return enriched;
  }

  async runMultiAssetVideo(input: FlowMultiAssetVideoRunInput): Promise<FlowMultiAssetVideoRunResult> {
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const cliSubcommand = getFlowMultiAssetCliSubcommand(input.mode);
    const requestKey =
      input.requestKey?.trim() || `flow-${input.mode}-${crypto.randomBytes(6).toString("hex")}`;
    const candidateJobId =
      input.jobId?.trim() || `job_fmulti_${crypto.randomBytes(6).toString("hex")}`;
    const stepId = input.stepId?.trim() || "multi_video_1";
    const jobOutDir = path.join(this.outRootDir, candidateJobId);

    const preview = previewFlowMultiAssetVideoInputs(
      {
        ...input,
        outDir: jobOutDir,
      },
      nowDate,
    );

    let generateCalls = 0;
    let uploadCalls = 0;

    const makeResult = (
      partial: Partial<FlowMultiAssetVideoRunResult> & {
        ok: boolean;
        submissionPhase: SubmissionPhase;
        jobId: string;
      },
    ): FlowMultiAssetVideoRunResult => ({
      mode: input.mode,
      cliSubcommand,
      draftId: preview.draftId,
      stepId,
      requestKey,
      deduplicated: false,
      duplicateGenerationCount: 0,
      generateCalls,
      uploadCalls,
      paidApiFallbackCount: 0,
      downgradedToT2v: false,
      remoteReportedMode: null,
      cliArgv: null,
      cliExitCode: null,
      timedOut: false,
      specKey: preview.limitCheck.specKey,
      specFingerprint: preview.limitCheck.specFingerprint,
      mediaId: null,
      referencedInputSha256s: [],
      referencedInputAssets: preview.assets,
      settlementStatus: "not_charged",
      chargedCredits: null,
      outputPath: null,
      playableVerified: false,
      containerFormat: null,
      durationVerifiedSeconds: null,
      resolutionVerified: null,
      sizeBytes: null,
      sha256: null,
      preview,
      errorCode: null,
      errorMessage: null,
      nextAction: null,
      liveOnlineVerified: this.liveOnlineMode,
      ...partial,
      submissionPhaseLabel: SUBMISSION_PHASE_LABELS[partial.submissionPhase],
    });

    // 0. Explicit refusal gate FIRST — ALWAYS wins over stored preview flags or standing policy!
    if (input.costConfirmed === false) {
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: candidateJobId,
        errorCode: "CONFIRMATION_REQUIRED",
        errorMessage: "费用上限已被明确拒绝（costConfirmed=false），已阻止提交（未锁定幂等键、上传=0、生成=0）。",
        nextAction: "请确认预估费用上限后重新提交。",
      });
    }
    if (input.executionApproved === false) {
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: candidateJobId,
        errorCode: "CONFIRMATION_REQUIRED",
        errorMessage: "执行已被明确拒绝（executionApproved=false），已阻止提交（未锁定幂等键、上传=0、生成=0）。",
        nextAction: "请明确批准执行后重新提交。",
      });
    }

    // 1. Pre-submit strict validation gate (invalid combo / draft bleed / unauthorized / 5-dim / pool)
    if (!preview.ok || !preview.cliArgvPreview) {
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: candidateJobId,
        errorCode: preview.errorCode ?? "INVALID_INPUT",
        errorMessage: preview.reason ?? "多素材提交前校验未通过，已阻止生成。",
        nextAction: preview.nextAction,
      });
    }

    // 1b. Issue #81 Stage 05 + Codex review 03/05: Enforce valid bound previewId, cost confirmation,
    //     and execution approval BEFORE acquiring any idempotency lock or calling CLI!
    const trimmedPreviewId = input.previewId?.trim() || "";
    if (input.requireBoundPreview === true && !trimmedPreviewId) {
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: candidateJobId,
        errorCode: "CONFIRMATION_REQUIRED",
        errorMessage: "缺少有效的上传清单预览编号（previewId），已阻止提交（未锁定幂等键、上传=0、生成=0）。",
        nextAction: "请先调用 preview 获取 previewId 并确认费用与执行后再提交。",
      });
    }
    if (trimmedPreviewId) {
      const bound = this.getPreviewById(trimmedPreviewId);
      const expectedAccount = (input.accountAlias ?? "").trim();
      const expectedFingerprint = this.computeFingerprintForRequest(
        input,
        input.projectId,
        expectedAccount,
      );
      const currentShaOrder = preview.assets.map((a) => `${a.role}:${a.sha256}`);
      if (!bound) {
        return makeResult({
          ok: false,
          submissionPhase: "unsubmitted",
          jobId: candidateJobId,
          errorCode: "INVALID_INPUT",
          errorMessage: `未找到指定的预览记录（${sanitizeDisplayText(trimmedPreviewId, 48)}），已阻止提交且未锁定幂等键。`,
          nextAction: "请重新点击「预览上传清单」后再提交。",
        });
      }
      if (!bound.previewPassed || !bound.preview.ok) {
        return makeResult({
          ok: false,
          submissionPhase: "unsubmitted",
          jobId: candidateJobId,
          errorCode: "POLICY_CONFLICT",
          errorMessage: "指定的预览记录未通过校验，已阻止提交（未锁定幂等键、上传=0、生成=0）。",
          nextAction: "请修正参数并重新预览通过后再提交。",
        });
      }
      if (bound.projectId !== input.projectId || (expectedAccount && bound.accountAlias && bound.accountAlias !== expectedAccount)) {
        return makeResult({
          ok: false,
          submissionPhase: "unsubmitted",
          jobId: candidateJobId,
          errorCode: "POLICY_CONFLICT",
          errorMessage: "预览记录归属的项目或账号与当前提交不一致，已拦截跨项目/跨账号提交。",
          nextAction: "请在当前项目下重新预览上传清单。",
        });
      }
      if (Date.parse(bound.expiresAt) <= nowDate.getTime()) {
        return makeResult({
          ok: false,
          submissionPhase: "unsubmitted",
          jobId: candidateJobId,
          errorCode: "POLICY_CONFLICT",
          errorMessage: "该上传清单预览已过期，已阻止提交（未锁定幂等键、生成调用次数=0）。",
          nextAction: "请重新点击「预览上传清单」刷新复核后再提交。",
        });
      }
      const shaMatches =
        bound.assetsSha256.length === currentShaOrder.length &&
        bound.assetsSha256.every((s, idx) => s === currentShaOrder[idx]);
      if (bound.inputFingerprint !== expectedFingerprint || !shaMatches) {
        return makeResult({
          ok: false,
          submissionPhase: "unsubmitted",
          jobId: candidateJobId,
          errorCode: "POLICY_CONFLICT",
          errorMessage: "草稿参数、素材顺序或文件内容 SHA-256 与已预览记录不一致，已阻止提交。",
          nextAction: "请重新预览上传清单后再提交。",
        });
      }
      if (input.requireBoundPreview === true) {
        const isCostConfirmed = input.costConfirmed === true || bound.costConfirmed;
        const isExecApproved = input.executionApproved === true || bound.executionApproved;
        if (!isCostConfirmed) {
          return makeResult({
            ok: false,
            submissionPhase: "unsubmitted",
            jobId: candidateJobId,
            errorCode: "CONFIRMATION_REQUIRED",
            errorMessage: "费用上限尚未明确确认（costConfirmed=true），已阻止提交（未锁定幂等键、上传=0、生成=0）。",
            nextAction: "请确认预估费用上限后携带 costConfirmed=true 提交。",
          });
        }
        if (!isExecApproved) {
          return makeResult({
            ok: false,
            submissionPhase: "unsubmitted",
            jobId: candidateJobId,
            errorCode: "CONFIRMATION_REQUIRED",
            errorMessage: "执行尚未获得明确批准（executionApproved=true），已阻止提交（未锁定幂等键、上传=0、生成=0）。",
            nextAction: "请明确批准执行后携带 executionApproved=true 提交。",
          });
        }
      }
    }

    // 1c. Issue #81 Stage 05: Check executor availability BEFORE acquiring durable idempotency lock
    //     so unconfigured offline runs NEVER poison requestKey or silently fall back to mock/t2v!
    if (!this.executor || !this.executablePath) {
      return makeResult({
        ok: false,
        submissionPhase: "unsubmitted",
        jobId: candidateJobId,
        cliArgv: preview.cliArgvPreview,
        errorCode: "ADAPTER_UNAVAILABLE",
        errorMessage:
          "当前环境未启用真实 Flow 多素材视频执行器（NOT_RUN）：预览清单、草稿隔离、5 维上限与命令契约校验均已通过，未发起真实生成且未锁定幂等键。",
        nextAction: "请在已授权真实环境完成受管 gflow-cli 0.124.0 安装登录后再执行。",
      });
    }

    // 2. Single atomic BEGIN IMMEDIATE transaction: dedup check + shared budget reserve + idempotency lock!
    const assetDigestKey = preview.assets.map((a) => `${a.role}:${a.sha256}`).join(",");
    const payloadFingerprint = crypto
      .createHash("sha256")
      .update(`${preview.limitCheck.specFingerprint}|${preview.draftId}|${preview.prompt}|${assetDigestKey}`, "utf8")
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
      | { kind: "budget_blocked"; code: FlowMultiAssetVideoErrorCode; message: string; nextAction: string }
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
            actionSource: `flow_video_${input.mode}`,
            requestKey,
            units: [
              {
                platform: "flow",
                unitKey: "flow_credits",
                unitLabel: "积分",
                scale: 1,
                requiredMinor: preview.limitCheck.effectiveCliMaxCredits!,
                platformVerifiedAvailableMinor: resolvedPlatformCredits,
                platformSampledAt: resolvedPlatformSampledAt,
              },
              {
                platform: "flow",
                unitKey: "video_count",
                unitLabel: "条",
                scale: 1,
                requiredMinor: preview.limitCheck.count,
              },
            ],
            now: nowDate,
          });
          if (!reserve.ok) {
            return {
              kind: "budget_blocked" as const,
              code: reserve.code as FlowMultiAssetVideoErrorCode,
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
        errorMessage: `幂等防重已拦截重复提交（既有任务 ${txOutcome.existingJobId}，状态：${SUBMISSION_PHASE_LABELS[existingPhase]}），严禁再次生成。`,
        nextAction:
          existingPhase === "outcome_unknown"
            ? "请先使用 data media <MEDIA_ID> --check --json 核对原记录，严禁盲目重投。"
            : "请直接读取既有任务结果，无需重复生成。",
      });
    }

    const acquiredJobId = txOutcome.acquiredJobId;
    reservationId = txOutcome.reservationId;

    // 3. Persist durable pre-submit commitment BEFORE any upload/CLI call
    this.submissionGuard.recordPreSubmitCommitment({
      jobId: acquiredJobId,
      stepId,
      projectId: input.projectId,
      requestKey,
      platform: "flow",
      submissionPhase: "unsubmitted",
      resourceState: "none",
      evidenceSummary: `已固化多素材视频 [${input.mode} -> video ${cliSubcommand}] 草稿=${preview.draftId} 素材=${preview.assets.map((a) => a.shortSha256).join(",")} --max-credits=${preview.limitCheck.effectiveCliMaxCredits}。`,
      updatedAt: nowIso,
    });

    // 4. Optional upload stage: if upload fails, MUST stop with generateCalls === 0 and release budget!
    if (this.uploader) {
      uploadCalls += 1;
      let uploadRes: FlowMultiAssetUploadResult;
      try {
        uploadRes = await this.uploader.upload({
          mode: input.mode,
          draftId: preview.draftId,
          jobId: acquiredJobId,
          assets: preview.assets,
        });
      } catch (err) {
        uploadRes = {
          ok: false,
          errorMessage: sanitizeDisplayText(err instanceof Error ? err.message : String(err), 200),
        };
      }
      if (!uploadRes.ok) {
        if (reservationId) {
          this.budgetCoordinator?.releaseReservation(
            reservationId,
            `素材上传失败（${uploadRes.errorMessage ?? "未知错误"}），未触发生成`,
          );
        }
        this.submissionGuard.transitionLifecycle({
          jobId: acquiredJobId,
          stepId,
          submissionPhase: "unsubmitted",
          evidenceSummary: `素材上传失败（${uploadRes.errorMessage ?? "未知上传错误"}），已硬性停止，生成调用次数=0。`,
          updatedAt: this.now().toISOString(),
        });
        return makeResult({
          ok: false,
          submissionPhase: "unsubmitted",
          jobId: acquiredJobId,
          uploadCalls,
          generateCalls: 0,
          errorCode: "UPLOAD_FAILED",
          errorMessage: `素材上传失败：${uploadRes.errorMessage ?? "未知错误"}。已停止且未触发任何视频生成（generateCalls=0）。`,
          nextAction: "请排查素材上传失败原因后再重新提交。",
        });
      }
    }

    fs.mkdirSync(jobOutDir, { recursive: true });
    const isoEnv = buildIsolatedFlowEnv({
      managedRootDir: this.managedRootDir,
      ensureDirs: true,
    });
    const argv = buildRealFlowMultiAssetVideoArgv({
      mode: input.mode,
      prompt: preview.prompt,
      assets: preview.assets,
      model: preview.limitCheck.model as FlowVideo0124Model,
      aspect: preview.limitCheck.aspect as FlowVideo0124Aspect,
      resolution: preview.limitCheck.resolution as FlowVideo0124Resolution,
      durationSeconds: preview.limitCheck.durationSeconds,
      count: preview.limitCheck.count,
      maxCredits: preview.limitCheck.effectiveCliMaxCredits!,
      outDir: jobOutDir,
      profile: input.profile,
      referenceEntityIds: input.referenceEntityIds,
      referenceEntityNames: input.referenceEntityNames,
    });

    // 6. Execute exact 0.124.0 command ONCE (NEVER retries, NEVER downgrades to t2v)
    generateCalls = 1;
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
        this.budgetCoordinator?.markPendingReconcile(
          reservationId,
          `video ${cliSubcommand} 异常中断：${msg}`,
        );
      }
      this.submissionGuard.transitionLifecycle({
        jobId: acquiredJobId,
        stepId,
        submissionPhase: "outcome_unknown",
        evidenceSummary: `调用 gflow video ${cliSubcommand} 异常中断（结果未明）：${msg}。严禁重投！`,
        updatedAt: this.now().toISOString(),
      });
      return makeResult({
        ok: false,
        submissionPhase: "outcome_unknown",
        jobId: acquiredJobId,
        cliArgv: argv,
        settlementStatus: "unknown",
        errorCode: "SUBMISSION_UNKNOWN",
        errorMessage: `调用 gflow video ${cliSubcommand} 异常中断：${msg}。已锁定 outcome_unknown，绝不再发一次生成。`,
        nextAction: "请先通过 data media / 官方活动页核对原请求结果。",
      });
    }

    if (cliRes.timedOut) {
      if (reservationId) {
        this.budgetCoordinator?.markPendingReconcile(
          reservationId,
          `video ${cliSubcommand} 创建超时（outcome_unknown）`,
        );
      }
      this.submissionGuard.transitionLifecycle({
        jobId: acquiredJobId,
        stepId,
        submissionPhase: "outcome_unknown",
        evidenceSummary: `gflow video ${cliSubcommand} 创建超时（结果未明），已进入 outcome_unknown 待对账状态，严禁再发一次生成。`,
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
        errorMessage: `创建多素材视频超时，已进入 outcome_unknown 待对账状态，绝不再发一次生成。`,
        nextAction: "请先核对原记录或 Flow 官方活动页，严禁盲目重投。",
      });
    }

    if (cliRes.exitCode === GFLOW_EXIT_CODE_CREDIT_CAP) {
      if (reservationId) {
        this.budgetCoordinator?.releaseReservation(
          reservationId,
          `CLI exit ${GFLOW_EXIT_CODE_CREDIT_CAP} 提交前超限拒绝`,
        );
      }
      this.submissionGuard.transitionLifecycle({
        jobId: acquiredJobId,
        stepId,
        submissionPhase: "unsubmitted",
        evidenceSummary: `gflow video ${cliSubcommand} 提交前因 --max-credits 超限拒绝（退出码 ${GFLOW_EXIT_CODE_CREDIT_CAP}）。`,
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
        errorMessage: `CLI 在提交前按 --max-credits=${preview.limitCheck.effectiveCliMaxCredits} 拒绝超限请求（退出码 ${GFLOW_EXIT_CODE_CREDIT_CAP}）。`,
        nextAction: "请调整规格或由本人提高独立视频积分上限。",
      });
    }

    if (cliRes.exitCode !== 0) {
      const combined = `${cliRes.stdout}\n${cliRes.stderr}`;
      const clearlyPreSubmit = /unknown\s+price|no\s+pricing|unsupported\s+spec|invalid\s+value/i.test(combined);
      const nextPhase: SubmissionPhase = clearlyPreSubmit ? "unsubmitted" : "outcome_unknown";
      if (reservationId) {
        if (clearlyPreSubmit) {
          this.budgetCoordinator?.releaseReservation(
            reservationId,
            `CLI exit ${String(cliRes.exitCode)} 提交前拒绝`,
          );
        } else {
          this.budgetCoordinator?.markPendingReconcile(
            reservationId,
            `CLI exit ${String(cliRes.exitCode)} 结果未明`,
          );
        }
      }
      this.submissionGuard.transitionLifecycle({
        jobId: acquiredJobId,
        stepId,
        submissionPhase: nextPhase,
        evidenceSummary: clearlyPreSubmit
          ? `CLI 在提交前拒绝参数或未知价格（退出码 ${String(cliRes.exitCode)}）。`
          : `CLI 退出码异常（${String(cliRes.exitCode)}），已锁入 outcome_unknown 待对账。`,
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
          ? `CLI 在提交前拒绝请求（退出码 ${String(cliRes.exitCode)}）。`
          : `CLI 执行失败且结果未明（退出码 ${String(cliRes.exitCode)}），已进入 outcome_unknown，严禁盲目重投。`,
        nextAction: clearlyPreSubmit
          ? "请修正规格并重新预览。"
          : "请先核对原记录与 Flow 官方活动页，绝不再发一次生成。",
      });
    }

    // 7. Anti-downgrade & provenance verification on remote receipt!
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

    const rawRemoteMode =
      typeof json.mode === "string"
        ? json.mode
        : typeof json.input_mode === "string"
          ? json.input_mode
          : typeof json.command === "string"
            ? json.command
            : null;
    const remoteReportedMode = rawRemoteMode ? rawRemoteMode.trim().toLowerCase() : null;

    // Detect silent downgrade to t2v or mismatched subcommand!
    if (
      remoteReportedMode &&
      (remoteReportedMode === "t2v" ||
        remoteReportedMode.endsWith(" t2v") ||
        (remoteReportedMode === "r2v" && cliSubcommand !== "r2v") ||
        (remoteReportedMode === "i2v" && cliSubcommand !== "i2v") ||
        (remoteReportedMode === "first_last_frame" && input.mode !== "first_last_frame"))
    ) {
      if (reservationId) {
        this.budgetCoordinator?.markPendingReconcile(
          reservationId,
          `检测到异常降级（${remoteReportedMode}），保留预留待对账`,
        );
      }
      this.submissionGuard.transitionLifecycle({
        jobId: acquiredJobId,
        stepId,
        submissionPhase: "outcome_unknown",
        remoteRef: mediaId,
        evidenceSummary: `严重告警：请求模式为 ${input.mode}（video ${cliSubcommand}），但远端回执声称模式为「${remoteReportedMode}」，已拒绝验收并锁定 outcome_unknown。`,
        updatedAt: this.now().toISOString(),
      });
      return makeResult({
        ok: false,
        submissionPhase: "outcome_unknown",
        jobId: acquiredJobId,
        cliArgv: argv,
        cliExitCode: 0,
        mediaId,
        downgradedToT2v: remoteReportedMode === "t2v" || remoteReportedMode.endsWith(" t2v"),
        remoteReportedMode,
        settlementStatus: "unknown",
        errorCode: "DOWNGRADE_DETECTED",
        errorMessage: `检测到远端模式异常降级：请求 ${input.mode}（video ${cliSubcommand}），回执却返回「${remoteReportedMode}」，已拒绝将此视频当作多素材结果验收。`,
        nextAction: "请先在官方活动页核对原记录与扣费，切勿盲目重投。",
      });
    }

    const expectedSha256s = preview.assets.map((a) => a.sha256.toLowerCase());
    const reportedSha256s = extractReceiptSha256List(json);
    if (reportedSha256s !== null) {
      const reportedSet = new Set(reportedSha256s);
      const missingHashes = expectedSha256s.filter((h) => !reportedSet.has(h));
      if (missingHashes.length > 0) {
        if (reservationId) {
          this.budgetCoordinator?.markPendingReconcile(
            reservationId,
            `远端输入引用哈希缺失 ${missingHashes.length} 项，保留预留待对账`,
          );
        }
        this.submissionGuard.transitionLifecycle({
          jobId: acquiredJobId,
          stepId,
          submissionPhase: "outcome_unknown",
          remoteRef: mediaId,
          evidenceSummary: `严重告警：远端输入引用回执缺失 ${missingHashes.length} 项预期素材哈希，疑似降级或漏传素材，已拒绝验收。`,
          updatedAt: this.now().toISOString(),
        });
        return makeResult({
          ok: false,
          submissionPhase: "outcome_unknown",
          jobId: acquiredJobId,
          cliArgv: argv,
          cliExitCode: 0,
          mediaId,
          downgradedToT2v: reportedSha256s.length === 0,
          remoteReportedMode,
          referencedInputSha256s: reportedSha256s,
          settlementStatus: "unknown",
          errorCode: "DOWNGRADE_DETECTED",
          errorMessage: `远端输入引用回执与预上传素材哈希不一致（缺失 ${missingHashes.length} 项），已拒绝验收。`,
          nextAction: "请核对原媒体记录与官方活动页，严禁盲目重投。",
        });
      }
    }

    const verifiedInputSha256s = reportedSha256s ?? expectedSha256s;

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
      const rel = path.relative(path.resolve(jobOutDir), path.resolve(candidate));
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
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
          ? `远端已返回 mediaId=${mediaId}，但本地未找到视频文件；仅允许 data download 补取，严禁重生成。`
          : "CLI 退出 0 但未找到本地视频文件且无 mediaId，已进入 outcome_unknown。",
        updatedAt: this.now().toISOString(),
      });
      return makeResult({
        ok: false,
        submissionPhase: mediaId ? "pending_settlement" : "outcome_unknown",
        jobId: acquiredJobId,
        cliArgv: argv,
        cliExitCode: 0,
        mediaId,
        remoteReportedMode,
        referencedInputSha256s: verifiedInputSha256s,
        settlementStatus: "pending_settlement",
        chargedCredits,
        errorCode: "SUBMISSION_UNKNOWN",
        errorMessage: mediaId
          ? `远端已生成（mediaId=${mediaId}）但本地视频文件缺失，请通过 data download 补下载。`
          : "CLI 返回成功但未取得可验证的视频文件，已进入 outcome_unknown。",
        nextAction: mediaId
          ? `请使用 gflow data download ${mediaId} --out <DIR> --json 补取原视频。`
          : "请先核对 Flow 官方活动页，绝不再发一次生成。",
      });
    }

    const playable = inspectPlayableVideoFile(resolvedVideoPath, {
      expectedDurationSeconds: preview.limitCheck.durationSeconds,
      expectedResolution: preview.limitCheck.resolution as FlowVideo0124Resolution,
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
        evidenceSummary: `已取回文件但可播放校验未通过（${playable.issues.join("；")}），保留 mediaId 绝不重生成。`,
        updatedAt: this.now().toISOString(),
      });
      return makeResult({
        ok: false,
        submissionPhase: "pending_settlement",
        jobId: acquiredJobId,
        cliArgv: argv,
        cliExitCode: 0,
        mediaId,
        remoteReportedMode,
        referencedInputSha256s: verifiedInputSha256s,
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
          ? `请使用 data download ${mediaId} 补取原视频，严禁再次生成。`
          : "请检查输出文件与原记录。",
      });
    }

    const finalPhase: SubmissionPhase = settlementStatus === "settled" ? "saved" : "pending_settlement";
    if (reservationId) {
      if (settlementStatus === "settled") {
        this.budgetCoordinator?.settleReservation(
          reservationId,
          {
            flow_credits: chargedCredits ?? preview.limitCheck.effectiveCliMaxCredits!,
            video_count: preview.limitCheck.count,
          },
          `video ${cliSubcommand} settled (mediaId=${mediaId ?? "none"})`,
        );
      } else {
        this.budgetCoordinator?.markPendingReconcile(
          reservationId,
          `video ${cliSubcommand} pending_settlement (mediaId=${mediaId ?? "none"})`,
        );
      }
    }
    this.submissionGuard.transitionLifecycle({
      jobId: acquiredJobId,
      stepId,
      submissionPhase: finalPhase,
      remoteRef: mediaId,
      evidenceSummary: `多素材视频 [${input.mode} -> video ${cliSubcommand}] 校验通过（${playable.format.toUpperCase()} · ${String(
        playable.durationSeconds ?? "未知",
      )}s · ${playable.resolution ?? "未知"} · mediaId=${mediaId ?? "未返回"} · 输入哈希=${verifiedInputSha256s.length} · 降级=否）。`,
      updatedAt: this.now().toISOString(),
    });

    return makeResult({
      ok: true,
      submissionPhase: finalPhase,
      jobId: acquiredJobId,
      cliArgv: argv,
      cliExitCode: 0,
      mediaId,
      downgradedToT2v: false,
      remoteReportedMode: remoteReportedMode ?? cliSubcommand,
      referencedInputSha256s: verifiedInputSha256s,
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
          ? "多素材视频已校验可播放、未降级且确认结算，可安全查看或复制至工作区。"
          : "多素材视频已校验可播放且未降级；费用结算仍待确认，请稍后核对 Flow 官方活动页。",
    });
  }
}

export function buildFlowMultiAssetVideoSummary(
  lastPreview: FlowMultiAssetVideoPreviewResult | null = null,
): FlowMultiAssetVideoSummary {
  return {
    cliVersion: GFLOW_BASELINE_VERSION,
    supportedModes: FLOW_MULTI_ASSET_VIDEO_MODES,
    modeContracts: FLOW_MULTI_ASSET_MODE_CONTRACTS,
    maxReferenceAssets: FLOW_MULTI_ASSET_MAX_REFS,
    neverDowngradeToT2v: true,
    paidApiFallbackAllowed: false,
    lastPreview,
  };
}
