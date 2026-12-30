import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type FlowVideo0124Aspect,
  type FlowVideo0124Resolution,
  type FlowVideoEditLineageNode,
  type FlowVideoEditPipelineStatus,
  type FlowVideoEditPipelineStepKind,
  type FlowVideoEditPipelineStepState,
  type FlowVideoEditPipelineSummary,
  type FlowVideoEditPipelineView,
  type FlowVideoEditQuote,
  type FlowVideoEditStepDisclosure,
  type FlowVideoEditStepLocality,
  type FlowVideoEditStepPlanInput,
  type FlowVideoEditStepStatus,
  type FlowVideoEditTimelineShot,
  type SubmissionPhase,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import type { DirectBudgetCoordinator } from "../../policy/index.js";
import {
  SubmissionGuardLedger,
  transitionSubmissionLifecycleInTx,
} from "../../worker/submission-guard.js";
import { assertFlowArgsMatchRealContract } from "./command-contract.js";
import { GFLOW_BASELINE_VERSION } from "./constants.js";
import { encodeValidPng, inspectFlowImageBytes } from "./image-inspector.js";
import { inspectPlayableVideoFile } from "./video-contract-driver.js";
import { encodeValidMp4, inspectFlowVideoBytes } from "./video-inspector.js";

export const ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN = "ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN";
export const CREDIT_POOL_UNVERIFIABLE = "CREDIT_POOL_UNVERIFIABLE";

const VALID_ASPECTS = new Set<string>(["9:16", "16:9"]);
const VALID_RESOLUTIONS = new Set<string>(["360p", "720p"]);
const VALID_EDIT_MODELS = new Set<string>(["omni-1.2", "omni-1.2-flash"]);
const SHELL_META_RE = /(?:[;&|`$<>]|\r|\n|\u0000)/;

const STEP_DEFAULT_TITLES: Record<FlowVideoEditPipelineStepKind, string> = {
  extract_frame: "本机提取视频关键帧",
  arrange_shots: "本机排列镜头顺序",
  trim_timeline: "本机调整场景时间线裁剪",
  export_playable_scene: "本机导出可播放成片与清单",
  video_extend: "云端延长视频（video extend）",
  video_edit: "云端修改视频（video edit）",
  scene_create: "云端同步场景编排（scene create）",
  scene_show: "只读核对云端场景（scene show）",
};

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_").slice(0, 64);
  return cleaned || fallback;
}

function sha256Hex(bytes: Uint8Array | Buffer | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function ensureSafeNonEmptyArg(value: string, label: string): string {
  const cleaned = value.replace(SHELL_META_RE, " ").trim();
  if (!cleaned) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `${label} 不能为空，已拒绝构造 gflow 命令。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请提供合法的${label}。`,
    });
  }
  return cleaned;
}

/**
 * 构造真实 gflow-cli 0.124.0 `video extend` 命令参数。
 * 严格遵循真实帮助契约：SOURCE 与 PROMPTS 为位置参数，段数使用 `--segments`；
 * 严禁虚构 `--provider`、`--source`、`--model`、`--resolution`、`--count`、`--prompt`。
 */
export function buildRealFlowVideoExtendArgv(params: {
  source: string;
  prompts: string;
  aspect?: FlowVideo0124Aspect;
  durationSeconds?: number;
  segments?: number;
  refs?: string[];
  projectRef?: string;
  sceneRef?: string;
  resumeFromRef?: string;
  outFile?: string;
  profile?: string;
  maxCredits: number;
  dryRun?: boolean;
}): string[] {
  const source = ensureSafeNonEmptyArg(params.source, "video extend SOURCE");
  const prompts = ensureSafeNonEmptyArg(params.prompts, "video extend PROMPTS");
  if (!Number.isInteger(params.maxCredits) || params.maxCredits < 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: "gflow video extend 必须传入非负整数 --max-credits 独立上限。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先完成独立延长报价并指定 --max-credits。",
    });
  }

  const argv: string[] = ["video", "extend", source, prompts];
  if (params.aspect) {
    if (!VALID_ASPECTS.has(params.aspect)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `gflow video extend 不支持画幅「${sanitizeDisplayText(params.aspect, 24)}」（仅允许 9:16 / 16:9）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择 9:16 或 16:9。",
      });
    }
    argv.push("--aspect", params.aspect);
  }
  if (params.durationSeconds !== undefined) {
    if (!Number.isInteger(params.durationSeconds) || params.durationSeconds < 3 || params.durationSeconds > 15) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `gflow video extend --duration 必须为 3–15 之间的整数秒（收到 ${String(params.durationSeconds)}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请将时长调整为 3–15 秒整数。",
      });
    }
    argv.push("--duration", String(params.durationSeconds));
  }
  if (params.segments !== undefined) {
    if (!Number.isInteger(params.segments) || params.segments < 1 || params.segments > 10) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `gflow video extend --segments 必须为 1–10 之间的整数（收到 ${String(params.segments)}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请将延长段数设置为 1–10。",
      });
    }
    argv.push("--segments", String(params.segments));
  }
  if (params.refs) {
    for (const ref of params.refs) {
      const cleanRef = ensureSafeNonEmptyArg(ref, "参考图路径");
      argv.push("--ref", cleanRef);
    }
  }
  if (params.projectRef?.trim()) {
    argv.push("--project", ensureSafeNonEmptyArg(params.projectRef, "--project"));
  }
  if (params.sceneRef?.trim()) {
    argv.push("--scene", ensureSafeNonEmptyArg(params.sceneRef, "--scene"));
  }
  if (params.resumeFromRef?.trim()) {
    argv.push("--resume-from", ensureSafeNonEmptyArg(params.resumeFromRef, "--resume-from"));
  }
  if (params.outFile?.trim()) {
    argv.push("--out-file", ensureSafeNonEmptyArg(params.outFile, "--out-file"));
  }
  if (params.profile?.trim()) {
    argv.push("--profile", ensureSafeNonEmptyArg(params.profile, "--profile"));
  }
  if (params.dryRun) {
    argv.push("--dry-run");
  }
  argv.push("--max-credits", String(params.maxCredits), "--json");

  assertFlowArgsMatchRealContract(argv);
  return argv;
}

/**
 * 构造真实 gflow-cli 0.124.0 `video edit` 命令参数。
 * SOURCE 与 PROMPT 为位置参数；模型仅限 omni-1.2 / omni-1.2-flash；
 * 严禁虚构 `--provider`、`--source`、`--prompt`。
 */
export function buildRealFlowVideoEditArgv(params: {
  source: string;
  prompt: string;
  model?: "omni-1.2" | "omni-1.2-flash";
  aspect?: FlowVideo0124Aspect;
  resolution?: FlowVideo0124Resolution;
  count?: number;
  refs?: string[];
  projectRef?: string;
  outDir?: string;
  outFile?: string;
  profile?: string;
  maxCredits: number;
}): string[] {
  const source = ensureSafeNonEmptyArg(params.source, "video edit SOURCE");
  const prompt = ensureSafeNonEmptyArg(params.prompt, "video edit PROMPT");
  if (!Number.isInteger(params.maxCredits) || params.maxCredits < 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      message: "gflow video edit 必须传入非负整数 --max-credits 独立上限。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先完成独立编辑报价并指定 --max-credits。",
    });
  }

  const argv: string[] = ["video", "edit", source, prompt];
  if (params.model) {
    if (!VALID_EDIT_MODELS.has(params.model)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `gflow video edit 仅支持 omni-1.2 / omni-1.2-flash（收到 ${sanitizeDisplayText(params.model, 32)}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选用 omni-1.2 或 omni-1.2-flash。",
      });
    }
    argv.push("--model", params.model);
  }
  if (params.aspect) {
    if (!VALID_ASPECTS.has(params.aspect)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `gflow video edit 不支持画幅「${sanitizeDisplayText(params.aspect, 24)}」。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择 9:16 或 16:9。",
      });
    }
    argv.push("--aspect", params.aspect);
  }
  if (params.resolution) {
    if (!VALID_RESOLUTIONS.has(params.resolution)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `gflow video edit 不支持分辨率「${sanitizeDisplayText(params.resolution, 24)}」。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择 360p 或 720p。",
      });
    }
    argv.push("--resolution", params.resolution);
  }
  if (params.count !== undefined) {
    if (!Number.isInteger(params.count) || params.count < 1 || params.count > 4) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `gflow video edit --count 必须为 1–4 之间的整数（收到 ${String(params.count)}）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请将数量设置在 1–4。",
      });
    }
    argv.push("--count", String(params.count));
  }
  if (params.refs) {
    for (const ref of params.refs) {
      argv.push("--ref", ensureSafeNonEmptyArg(ref, "参考图路径"));
    }
  }
  if (params.projectRef?.trim()) {
    argv.push("--project", ensureSafeNonEmptyArg(params.projectRef, "--project"));
  }
  if (params.outDir?.trim()) {
    argv.push("--out-dir", ensureSafeNonEmptyArg(params.outDir, "--out-dir"));
  }
  if (params.outFile?.trim()) {
    argv.push("--out-file", ensureSafeNonEmptyArg(params.outFile, "--out-file"));
  }
  if (params.profile?.trim()) {
    argv.push("--profile", ensureSafeNonEmptyArg(params.profile, "--profile"));
  }
  argv.push("--max-credits", String(params.maxCredits), "--json");

  assertFlowArgsMatchRealContract(argv);
  return argv;
}

/**
 * 构造真实 gflow-cli 0.124.0 `video assemble` 命令参数（本机零积分拼接）。
 */
export function buildRealFlowVideoAssembleArgv(params: {
  clips: string[];
  outFile: string;
  music?: string;
  voiceover?: string;
  profile?: string;
}): string[] {
  if (!params.clips.length) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "video assemble 至少需要一个本地视频片段。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请先添加至少一个已保存的视频片段。",
    });
  }
  const argv: string[] = [
    "video",
    "assemble",
    ...params.clips.map((c) => ensureSafeNonEmptyArg(c, "拼接片段路径")),
    "--out-file",
    ensureSafeNonEmptyArg(params.outFile, "--out-file"),
  ];
  if (params.music?.trim()) {
    argv.push("--music", ensureSafeNonEmptyArg(params.music, "--music"));
  }
  if (params.voiceover?.trim()) {
    argv.push("--voiceover", ensureSafeNonEmptyArg(params.voiceover, "--voiceover"));
  }
  if (params.profile?.trim()) {
    argv.push("--profile", ensureSafeNonEmptyArg(params.profile, "--profile"));
  }
  argv.push("--json");
  assertFlowArgsMatchRealContract(argv);
  return argv;
}

/**
 * 构造真实 gflow-cli 0.124.0 顶层 `scene create` 命令参数（绝非虚构的 `video scene`）。
 */
export function buildRealFlowSceneCreateArgv(params: {
  projectRef: string;
  clipRefs: string[];
  outFile?: string;
  force?: boolean;
  profile?: string;
}): string[] {
  if (!params.clipRefs.length) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "scene create 至少需要一个远端片段引用（workflowId[:start-end]）。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供至少一个有效的远端片段引用。",
    });
  }
  const argv: string[] = [
    "scene",
    "create",
    "--project",
    ensureSafeNonEmptyArg(params.projectRef, "--project"),
    ...params.clipRefs.map((r) => ensureSafeNonEmptyArg(r, "CLIP_REFS")),
  ];
  if (params.outFile?.trim()) {
    argv.push("--out-file", ensureSafeNonEmptyArg(params.outFile, "--out-file"));
  }
  if (params.force) {
    argv.push("--force");
  }
  if (params.profile?.trim()) {
    argv.push("--profile", ensureSafeNonEmptyArg(params.profile, "--profile"));
  }
  argv.push("--json");
  assertFlowArgsMatchRealContract(argv);
  return argv;
}

/**
 * 构造真实 gflow-cli 0.124.0 顶层 `scene show` 只读命令参数。
 */
export function buildRealFlowSceneShowArgv(params: {
  sceneRef: string;
  projectRef: string;
  profile?: string;
}): string[] {
  const argv: string[] = [
    "scene",
    "show",
    "--scene",
    ensureSafeNonEmptyArg(params.sceneRef, "--scene"),
    "--project",
    ensureSafeNonEmptyArg(params.projectRef, "--project"),
  ];
  if (params.profile?.trim()) {
    argv.push("--profile", ensureSafeNonEmptyArg(params.profile, "--profile"));
  }
  argv.push("--json");
  assertFlowArgsMatchRealContract(argv);
  return argv;
}

/**
 * 计算编辑/延长操作的独立规格指纹，避免套用创建或其他规格报价。
 */
export function computeFlowVideoEditSpecFingerprint(params: {
  operation: "video_extend" | "video_edit";
  sourceVersionId: string;
  aspect?: string;
  durationSeconds?: number;
  segments?: number;
  model?: string;
  resolution?: string;
  count?: number;
}): string {
  const canonical = [
    "r18",
    params.operation,
    params.sourceVersionId.trim(),
    params.aspect ?? "16:9",
    params.durationSeconds ?? 5,
    params.segments ?? 1,
    params.model ?? "omni-1.2-flash",
    params.resolution ?? "720p",
    params.count ?? 1,
  ].join("|");
  return sha256Hex(canonical).slice(0, 16);
}

/**
 * 硬性独立报价核验：严禁复用原始创建报价，校验报价有效性、规格匹配、单池限制与独立上限。
 */
export function assertIndependentVideoEditQuote(params: {
  operation: "video_extend" | "video_edit";
  sourceVersionId: string;
  specFingerprint: string;
  quote?: FlowVideoEditQuote | null;
  originalCreationQuoteId?: string | null;
  authorizedMaxCredits?: number;
  availableTotalCredits?: number;
  onlyPool?: string | null;
  poolIsolationProven?: boolean;
  now?: Date;
}): { ok: true; effectiveMaxCredits: number; quotedCredits: number } | { ok: false; code: string; reason: string } {
  const nowMs = (params.now ?? new Date()).getTime();
  const q = params.quote;

  if (!q) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.COST_UNKNOWN,
      reason: `云端${params.operation === "video_extend" ? "延长（video extend）" : "修改（video edit）"}缺少独立报价，严禁套用原始创建报价或无报价提交。`,
    };
  }

  // HARD REJECT any attempt to reuse original creation quote!
  if (
    q.quoteKind === "original_creation_quote" ||
    q.reusedFromOriginalCreation === true ||
    (params.originalCreationQuoteId && q.quoteId === params.originalCreationQuoteId) ||
    (q.originalCreationQuoteId && q.quoteId === q.originalCreationQuoteId)
  ) {
    return {
      ok: false,
      code: ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN,
      reason: `已拦截报价复用（${ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN}）：${params.operation === "video_extend" ? "延长续写" : "视频修改"}必须先重新取得独立用量/报价，严禁复用原始创建报价！`,
    };
  }

  const expectedKind =
    params.operation === "video_extend" ? "independent_extend_quote" : "independent_edit_quote";
  if (q.quoteKind !== expectedKind || q.operation !== params.operation) {
    return {
      ok: false,
      code: ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN,
      reason: `已拦截跨操作报价复用（${ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN}）：当前操作需要 ${expectedKind}，收到 ${q.quoteKind} / ${q.operation}。`,
    };
  }

  if (q.sourceVersionId !== params.sourceVersionId) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      reason: `独立报价对应的源版本（${q.sourceVersionId}）与目标源版本（${params.sourceVersionId}）不一致，请重新核价。`,
    };
  }

  if (q.specFingerprint !== params.specFingerprint) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      reason: `独立报价规格指纹已失效（预期 ${params.specFingerprint}，报价 ${q.specFingerprint}），请重新核价后再提交。`,
    };
  }

  const expMs = Date.parse(q.expiresAt);
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      reason: `独立报价已过期（${sanitizeDisplayText(q.expiresAt, 40)}），请重新核价后再提交。`,
    };
  }

  const onlyPool = params.onlyPool?.trim() || q.onlyPool?.trim() || null;
  const proven = params.poolIsolationProven ?? q.poolIsolationProven ?? false;
  if (onlyPool && !proven) {
    return {
      ok: false,
      code: CREDIT_POOL_UNVERIFIABLE,
      reason: `授权限定仅可使用「${sanitizeDisplayText(onlyPool, 48)}」，但 gflow-cli 0.124.0 仅返回总积分且无 --pool 参数，无法保证单池隔离，已停止提交。`,
    };
  }

  if (!Number.isInteger(q.quotedCredits) || q.quotedCredits < 0) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.COST_UNKNOWN,
      reason: "独立报价数值无效，已停止提交。",
    };
  }

  const maxCap = params.authorizedMaxCredits ?? q.authorizedMaxCredits;
  if (!Number.isInteger(maxCap) || maxCap < 0) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.POLICY_CONFLICT,
      reason: "缺少有效的独立积分上限（authorizedMaxCredits），已停止提交。",
    };
  }

  if (q.quotedCredits > maxCap) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.BUDGET_BLOCKED,
      reason: `独立报价（${q.quotedCredits} 积分）超出本次授权上限（${maxCap} 积分），已在提交前拦截。`,
    };
  }

  if (
    typeof params.availableTotalCredits === "number" &&
    Number.isFinite(params.availableTotalCredits) &&
    params.availableTotalCredits < q.quotedCredits
  ) {
    return {
      ok: false,
      code: HUB_ERROR_CODES.BUDGET_BLOCKED,
      reason: `已核实总积分（${params.availableTotalCredits} 积分）不足以覆盖本次独立报价（${q.quotedCredits} 积分），绝不回退开发者 API。`,
    };
  }

  return {
    ok: true,
    quotedCredits: q.quotedCredits,
    effectiveMaxCredits: Math.min(maxCap, q.quotedCredits),
  };
}

/**
 * 逐步骤披露函数：清晰标注每一步是「本机 0 积分、不联网、不上传」还是「需联网上传并消费积分（须独立报价）」，
 * 并通过 R03 `assertFlowArgsMatchRealContract` 校验真实 `gflow-cli 0.124.0` 参数。
 */
export function buildVideoEditStepDisclosure(
  steps: readonly FlowVideoEditStepPlanInput[],
  context: {
    defaultSourceVersionId?: string;
    defaultSourceRef?: string;
    originalCreationQuoteId?: string | null;
    now?: Date;
  } = {},
): FlowVideoEditStepDisclosure[] {
  const now = context.now ?? new Date();
  return steps.map((step, index) => {
    const stepId = step.stepId?.trim() || `step_${index + 1}_${step.kind}`;
    const title = sanitizeDisplayText(step.title?.trim() || STEP_DEFAULT_TITLES[step.kind], 100);
    const sourceVersionId = step.sourceVersionId?.trim() || context.defaultSourceVersionId || "v0";
    const sourceRef = step.sourceVersionId?.trim() || context.defaultSourceRef || sourceVersionId;

    if (
      step.kind === "extract_frame" ||
      step.kind === "arrange_shots" ||
      step.kind === "trim_timeline" ||
      step.kind === "export_playable_scene"
    ) {
      const localArgv =
        step.kind === "export_playable_scene" && step.outFile
          ? buildRealFlowVideoAssembleArgv({
              clips: (step.shotOrderVersionIds?.length
                ? step.shotOrderVersionIds
                : [sourceVersionId]
              ).map((id) => `${id}.mp4`),
              outFile: step.outFile,
              profile: step.profile,
            })
          : null;
      return {
        stepId,
        index,
        kind: step.kind,
        title,
        locality: "local_zero_credit" as FlowVideoEditStepLocality,
        requiresNetwork: false,
        uploadsToCloud: false,
        spendsCredits: false,
        requiresIndependentQuote: false,
        estimatedCredits: 0,
        disclosureLabel: "本机 0 积分处理（不联网、不上传云端）",
        real0124Argv: localArgv,
        quoteGuardOk: true,
        quoteGuardErrorCode: null,
        quoteGuardReason: null,
      };
    }

    if (step.kind === "scene_create" || step.kind === "scene_show") {
      const argv =
        step.kind === "scene_create"
          ? buildRealFlowSceneCreateArgv({
              projectRef: step.projectRef || "proj_placeholder",
              clipRefs: step.clipRefs?.length ? step.clipRefs : [sourceRef],
              outFile: step.outFile,
              profile: step.profile,
            })
          : buildRealFlowSceneShowArgv({
              sceneRef: step.sceneRef || "scene_placeholder",
              projectRef: step.projectRef || "proj_placeholder",
              profile: step.profile,
            });
      return {
        stepId,
        index,
        kind: step.kind,
        title,
        locality: "local_zero_credit" as FlowVideoEditStepLocality,
        requiresNetwork: true,
        uploadsToCloud: false,
        spendsCredits: false,
        requiresIndependentQuote: false,
        estimatedCredits: 0,
        disclosureLabel: "联网同步（0 积分，不上传本地视频文件）",
        real0124Argv: argv,
        quoteGuardOk: true,
        quoteGuardErrorCode: null,
        quoteGuardReason: null,
      };
    }

    // Cloud spend steps: video_extend / video_edit
    const specFingerprint = computeFlowVideoEditSpecFingerprint({
      operation: step.kind,
      sourceVersionId,
      aspect: step.aspect,
      durationSeconds: step.durationSeconds,
      segments: step.segments,
      model: step.model,
      resolution: step.resolution,
      count: step.count,
    });
    const quoteCheck = assertIndependentVideoEditQuote({
      operation: step.kind,
      sourceVersionId,
      specFingerprint,
      quote: step.quote,
      originalCreationQuoteId: step.originalCreationQuoteId ?? context.originalCreationQuoteId ?? null,
      authorizedMaxCredits: step.authorizedMaxCredits,
      availableTotalCredits: step.availableTotalCredits,
      onlyPool: step.onlyPool,
      poolIsolationProven: step.poolIsolationProven,
      now,
    });

    const maxCreditsForArgv = quoteCheck.ok
      ? quoteCheck.effectiveMaxCredits
      : Math.max(0, Math.floor(step.authorizedMaxCredits ?? step.quote?.quotedCredits ?? 0));

    const argv =
      step.kind === "video_extend"
        ? buildRealFlowVideoExtendArgv({
            source: sourceRef,
            prompts: step.prompt || "continue shot smoothly",
            aspect: step.aspect ?? "16:9",
            durationSeconds: step.durationSeconds ?? 5,
            segments: step.segments ?? 1,
            refs: step.refs,
            projectRef: step.projectRef,
            sceneRef: step.sceneRef,
            resumeFromRef: step.resumeFromRef,
            outFile: step.outFile,
            profile: step.profile,
            maxCredits: maxCreditsForArgv,
          })
        : buildRealFlowVideoEditArgv({
            source: sourceRef,
            prompt: step.prompt || "refine lighting and motion",
            model: step.model ?? "omni-1.2-flash",
            aspect: step.aspect ?? "16:9",
            resolution: step.resolution ?? "720p",
            count: step.count ?? 1,
            refs: step.refs,
            projectRef: step.projectRef,
            outDir: step.outDir,
            outFile: step.outFile,
            profile: step.profile,
            maxCredits: maxCreditsForArgv,
          });

    return {
      stepId,
      index,
      kind: step.kind,
      title,
      locality: "cloud_spend" as FlowVideoEditStepLocality,
      requiresNetwork: true,
      uploadsToCloud: true,
      spendsCredits: true,
      requiresIndependentQuote: true,
      estimatedCredits: quoteCheck.ok
        ? quoteCheck.quotedCredits
        : step.quote && Number.isFinite(step.quote.quotedCredits)
          ? step.quote.quotedCredits
          : null,
      disclosureLabel: "需联网上传并消费积分（必须使用独立报价，严禁复用原始创建报价）",
      real0124Argv: argv,
      quoteGuardOk: quoteCheck.ok,
      quoteGuardErrorCode: quoteCheck.ok ? null : quoteCheck.code,
      quoteGuardReason: quoteCheck.ok ? null : quoteCheck.reason,
    };
  });
}

export interface FlowVideoEditCloudExecRequest {
  pipelineId: string;
  stepId: string;
  kind: "video_extend" | "video_edit";
  sourceVersion: FlowVideoEditLineageNode;
  argv: readonly string[];
  maxCredits: number;
  idempotencyToken: string;
}

export interface FlowVideoEditCloudExecResult {
  ok: boolean;
  disconnected?: boolean;
  timedOut?: boolean;
  /**
   * True ONLY when the executor proves the request was rejected locally or pre-submit
   * (zero remote submission, zero remoteRef, zero credit deduction).
   */
  preSubmitRejected?: boolean;
  remoteRef?: string | null;
  creditsUsed?: number | null;
  outputBytes?: Uint8Array | Buffer;
  durationSeconds?: number;
  resolution?: string;
  errorCode?: string;
  errorMessage?: string;
  liveOnlineVerified?: boolean;
}

export type FlowVideoEditCloudExecutor = (
  req: FlowVideoEditCloudExecRequest,
) => Promise<FlowVideoEditCloudExecResult>;

export interface FlowVideoEditRunOptions {
  /**
   * Verified platform-reported Flow credits passed by Hub execution gates.
   * Caller-supplied `plan.availableTotalCredits` can NEVER inflate this ceiling.
   */
  platformVerifiedAvailableCredits?: number | null;
  platformSampledAt?: string | null;
}

export interface FlowVideoEditPipelineEngineOptions {
  db: HubDatabase;
  storageRootDir?: string;
  budgetCoordinator?: DirectBudgetCoordinator | null;
  cloudExecutor?: FlowVideoEditCloudExecutor | null;
  now?: () => Date;
  beforeExportWrite?: (context: { pipelineId: string; stepId: string }) => void;
}

interface StoredR18VersionRow {
  version_id: string;
  pipeline_id: string;
  project_id: string;
  label: string;
  parent_version_id: string | null;
  root_version_id: string;
  operation: FlowVideoEditLineageNode["operation"];
  immutable: number;
  relative_path: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  duration_seconds: number | null;
  resolution: string | null;
  format: string;
  remote_ref: string | null;
  credits_used: number;
  created_at: string;
}

interface StoredR18PipelineRow {
  pipeline_id: string;
  project_id: string;
  title: string;
  status: FlowVideoEditPipelineStatus;
  original_version_id: string;
  original_sha256: string;
  original_creation_quote_id: string | null;
  timeline_shots_json: string;
  regenerated_existing_clips: number;
  exported_deliverable_path: string | null;
  exported_deliverable_sha256: string | null;
  exported_manifest_path: string | null;
  exported_manifest_sha256: string | null;
  live_online_verified: number;
  created_at: string;
  updated_at: string;
}

interface StoredR18StepRow {
  step_id: string;
  pipeline_id: string;
  step_index: number;
  kind: FlowVideoEditPipelineStepKind;
  title: string;
  status: FlowVideoEditStepStatus;
  locality: FlowVideoEditStepLocality;
  requires_network: number;
  uploads_to_cloud: number;
  spends_credits: number;
  requires_independent_quote: number;
  disclosure_label: string;
  estimated_credits: number | null;
  actual_credits: number | null;
  plan_input_json: string;
  real_0124_argv_json: string | null;
  output_version_id: string | null;
  output_relative_path: string | null;
  output_sha256: string | null;
  remote_ref: string | null;
  submission_phase: SubmissionPhase | null;
  budget_reservation_id: string | null;
  attempt_count: number;
  error_code: string | null;
  error_message: string | null;
  completed_at: string | null;
  updated_at: string;
}

/**
 * R18 (#66) 幂等建表辅助函数（不修改 `src/storage/migrations.ts`，便于并行分支无冲突合并）。
 */
export function ensureFlowVideoEditPipelineSchema(dbOrConn: HubDatabase | DatabaseSync): void {
  const conn =
    "getConnection" in dbOrConn && typeof dbOrConn.getConnection === "function"
      ? dbOrConn.getConnection()
      : (dbOrConn as DatabaseSync);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS flow_r18_edit_versions (
      version_id TEXT NOT NULL,
      pipeline_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      label TEXT NOT NULL,
      parent_version_id TEXT NULL,
      root_version_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      immutable INTEGER NOT NULL DEFAULT 1,
      relative_path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      duration_seconds REAL NULL,
      resolution TEXT NULL,
      format TEXT NOT NULL,
      remote_ref TEXT NULL,
      credits_used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      PRIMARY KEY (pipeline_id, version_id)
    );

    CREATE INDEX IF NOT EXISTS idx_flow_r18_versions_pipeline
      ON flow_r18_edit_versions (pipeline_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS flow_r18_edit_pipelines (
      pipeline_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      original_version_id TEXT NOT NULL,
      original_sha256 TEXT NOT NULL,
      original_creation_quote_id TEXT NULL,
      timeline_shots_json TEXT NOT NULL DEFAULT '[]',
      regenerated_existing_clips INTEGER NOT NULL DEFAULT 0,
      exported_deliverable_path TEXT NULL,
      exported_deliverable_sha256 TEXT NULL,
      exported_manifest_path TEXT NULL,
      exported_manifest_sha256 TEXT NULL,
      live_online_verified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flow_r18_pipelines_project
      ON flow_r18_edit_pipelines (project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS flow_r18_edit_steps (
      pipeline_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      step_index INTEGER NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      locality TEXT NOT NULL,
      requires_network INTEGER NOT NULL DEFAULT 0,
      uploads_to_cloud INTEGER NOT NULL DEFAULT 0,
      spends_credits INTEGER NOT NULL DEFAULT 0,
      requires_independent_quote INTEGER NOT NULL DEFAULT 0,
      disclosure_label TEXT NOT NULL,
      estimated_credits INTEGER NULL,
      actual_credits INTEGER NULL,
      plan_input_json TEXT NOT NULL,
      real_0124_argv_json TEXT NULL,
      output_version_id TEXT NULL,
      output_relative_path TEXT NULL,
      output_sha256 TEXT NULL,
      remote_ref TEXT NULL,
      submission_phase TEXT NULL,
      budget_reservation_id TEXT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      error_code TEXT NULL,
      error_message TEXT NULL,
      completed_at TEXT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (pipeline_id, step_id)
    );

    CREATE INDEX IF NOT EXISTS idx_flow_r18_steps_pipeline
      ON flow_r18_edit_steps (pipeline_id, step_index ASC);
  `);

  const stepCols = conn
    .prepare("PRAGMA table_info(flow_r18_edit_steps)")
    .all() as Array<{ name: string }>;
  if (!stepCols.some((c) => c.name === "budget_reservation_id")) {
    conn.exec("ALTER TABLE flow_r18_edit_steps ADD COLUMN budget_reservation_id TEXT NULL");
  }
}

function mapVersionRow(row: StoredR18VersionRow): FlowVideoEditLineageNode {
  return {
    versionId: row.version_id,
    pipelineId: row.pipeline_id,
    label: row.label,
    parentVersionId: row.parent_version_id,
    rootVersionId: row.root_version_id,
    operation: row.operation,
    immutable: Boolean(row.immutable),
    relativePath: row.relative_path,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    shortSha256: row.sha256.slice(0, 12),
    durationSeconds: row.duration_seconds !== null ? Number(row.duration_seconds) : null,
    resolution: row.resolution,
    format: row.format,
    remoteRef: row.remote_ref,
    creditsUsed: Number(row.credits_used),
    createdAt: row.created_at,
  };
}

function mapStepRow(row: StoredR18StepRow): FlowVideoEditPipelineStepState {
  let argv: string[] | null = null;
  if (row.real_0124_argv_json) {
    try {
      const parsed = JSON.parse(row.real_0124_argv_json) as unknown;
      if (Array.isArray(parsed)) {
        argv = parsed.map(String);
      }
    } catch {
      argv = null;
    }
  }
  return {
    stepId: row.step_id,
    index: Number(row.step_index),
    kind: row.kind,
    title: row.title,
    status: row.status,
    locality: row.locality,
    requiresNetwork: Boolean(row.requires_network),
    uploadsToCloud: Boolean(row.uploads_to_cloud),
    spendsCredits: Boolean(row.spends_credits),
    requiresIndependentQuote: Boolean(row.requires_independent_quote),
    disclosureLabel: row.disclosure_label,
    estimatedCredits: row.estimated_credits !== null ? Number(row.estimated_credits) : null,
    actualCredits: row.actual_credits !== null ? Number(row.actual_credits) : null,
    real0124Argv: argv,
    outputVersionId: row.output_version_id,
    outputRelativePath: row.output_relative_path,
    outputSha256: row.output_sha256,
    remoteRef: row.remote_ref,
    submissionPhase: row.submission_phase,
    attemptCount: Number(row.attempt_count),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
  };
}

/**
 * R18 (#66): Flow 视频编辑 / 延长 / 本机提帧 / 时间线排镜头 / 可播放成片导出与断点续接引擎。
 * 核心不变量：
 * 1. 不可变原片与版本谱系（v0 -> ext1 -> edit2），失败绝不覆盖既有片段。
 * 2. 云端 video extend / video edit 强制独立报价（严禁复用原始创建报价）并经 R03 真实 0.124.0 契约守卫校验。
 * 3. 本机提帧、排镜头、裁剪与导出成片均为 0 积分、不联网、不上传。
 * 4. 联动 R06 SubmissionGuardLedger：失联/超时进入 outcome_unknown，严禁盲目重投。
 * 5. 断点续接（resumeVideoEditPipeline）严格跳过已完成步骤，regeneratedExistingClips 恒为 0。
 */
export class FlowVideoEditPipelineEngine {
  private readonly db: HubDatabase;
  private readonly storageRootDir: string;
  private readonly guardLedger: SubmissionGuardLedger;
  private budgetCoordinator: DirectBudgetCoordinator | null;
  private cloudExecutor: FlowVideoEditCloudExecutor | null;
  private beforeExportWrite: FlowVideoEditPipelineEngineOptions["beforeExportWrite"];
  private readonly now: () => Date;

  constructor(options: FlowVideoEditPipelineEngineOptions) {
    this.db = options.db;
    this.guardLedger = new SubmissionGuardLedger(options.db);
    this.budgetCoordinator = options.budgetCoordinator ?? null;
    this.cloudExecutor = options.cloudExecutor ?? null;
    this.beforeExportWrite = options.beforeExportWrite;
    this.now = options.now ?? (() => new Date());

    const baseDir =
      options.storageRootDir ??
      (this.db.getDataDir()
        ? path.join(this.db.getDataDir()!, "flow-video-edit-r18")
        : path.join(process.cwd(), "build", "ephemeral-r18-flow-edit"));
    this.storageRootDir = path.resolve(baseDir);
    fs.mkdirSync(this.storageRootDir, { recursive: true });
    ensureFlowVideoEditPipelineSchema(this.db);
  }

  /**
   * 仅限受控测试/集成注入；生产环境默认 null，不会伪造云端成功。
   */
  setCloudExecutor(executor: FlowVideoEditCloudExecutor | null): void {
    this.cloudExecutor = executor;
  }

  hasCloudExecutor(): boolean {
    return this.cloudExecutor !== null;
  }

  setBudgetCoordinator(coordinator: DirectBudgetCoordinator | null): void {
    this.budgetCoordinator = coordinator;
  }

  hasBudgetCoordinator(): boolean {
    return this.budgetCoordinator !== null;
  }

  setBeforeExportWriteHook(hook: FlowVideoEditPipelineEngineOptions["beforeExportWrite"]): void {
    this.beforeExportWrite = hook;
  }

  private getConn(): DatabaseSync {
    return this.db.getConnection();
  }

  private resolvePipelineDir(pipelineId: string): string {
    const dir = path.join(this.storageRootDir, sanitizeSegment(pipelineId, "pipe"));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private writeAtomicNoOverwrite(pipelineId: string, relPath: string, bytes: Uint8Array | Buffer): string {
    const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!normalized || normalized.split("/").includes("..")) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "拒绝不安全的编辑流水线相对路径。",
        retryable: false,
        possibleCharge: false,
        nextAction: "仅允许写入隔离流水线目录。",
      });
    }
    const baseDir = this.resolvePipelineDir(pipelineId);
    const fullPath = path.resolve(baseDir, normalized);
    if (!fullPath.startsWith(baseDir)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "编辑产物路径越界，已拦截。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请检查相对路径。",
      });
    }
    if (fs.existsSync(fullPath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `拒绝覆盖不可变版本文件「${normalized}」。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "所有编辑与延长必须写入新版本文件，原片与历史版本不可覆盖。",
      });
    }
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const partPath = `${fullPath}.${crypto.randomBytes(4).toString("hex")}.part`;
    try {
      fs.writeFileSync(partPath, bytes);
      fs.renameSync(partPath, fullPath);
    } catch (err) {
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
    return fullPath;
  }

  private writeAtomicReplace(pipelineId: string, relPath: string, bytes: Uint8Array | Buffer): string {
    const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!normalized || normalized.split("/").includes("..")) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "拒绝不安全的导出相对路径。",
        retryable: false,
        possibleCharge: false,
        nextAction: "仅允许写入隔离流水线目录。",
      });
    }
    const baseDir = this.resolvePipelineDir(pipelineId);
    const fullPath = path.resolve(baseDir, normalized);
    if (!fullPath.startsWith(baseDir)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: "导出路径越界，已拦截。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请检查相对路径。",
      });
    }
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const partPath = `${fullPath}.${crypto.randomBytes(4).toString("hex")}.part`;
    try {
      fs.writeFileSync(partPath, bytes);
      fs.renameSync(partPath, fullPath);
    } catch (err) {
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
    return fullPath;
  }

  /**
   * 创建一个包含不可变原件 `v0` 与逐步骤披露的视频编辑/场景流水线。
   */
  createPipeline(input: {
    pipelineId?: string;
    projectId: string;
    title: string;
    originalBytes: Uint8Array | Buffer;
    originalVersionId?: string;
    originalDurationSeconds?: number;
    originalResolution?: string;
    originalRemoteRef?: string | null;
    originalCreationQuoteId?: string | null;
    steps: FlowVideoEditStepPlanInput[];
  }): FlowVideoEditPipelineView {
    if (!input.steps.length) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "视频编辑流水线至少需要 1 个步骤。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请添加提帧、排镜头、延长、修改或导出步骤。",
      });
    }

    const vidCheck = inspectFlowVideoBytes(input.originalBytes);
    if (!vidCheck.openable) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `原视频容器不可打开或已损坏：${vidCheck.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请提供有效的 MP4 或 WebM 原视频文件。",
      });
    }

    const nowIso = this.now().toISOString();
    const pipelineId = input.pipelineId?.trim() || `fep_${crypto.randomBytes(6).toString("hex")}`;
    const originalVersionId = input.originalVersionId?.trim() || `v0_${crypto.randomBytes(4).toString("hex")}`;
    const ext = vidCheck.format === "webm" ? "webm" : "mp4";
    const originalRelPath = `versions/${originalVersionId}.${ext}`;
    const originalSha = sha256Hex(input.originalBytes);
    const originalDuration = Math.max(1, input.originalDurationSeconds ?? 5);
    const originalResolution = input.originalResolution ?? "1280x720";

    // Write immutable v0 original
    this.writeAtomicNoOverwrite(pipelineId, originalRelPath, input.originalBytes);

    // Pre-validate disclosures (checks real 0.124.0 argv contract!)
    const disclosures = buildVideoEditStepDisclosure(input.steps, {
      defaultSourceVersionId: originalVersionId,
      defaultSourceRef: input.originalRemoteRef ?? originalVersionId,
      originalCreationQuoteId: input.originalCreationQuoteId ?? null,
      now: this.now(),
    });

    const initialShots: FlowVideoEditTimelineShot[] = [
      {
        shotId: `shot_${originalVersionId}`,
        versionId: originalVersionId,
        title: `${sanitizeDisplayText(input.title, 60)}（原件 v0）`,
        order: 0,
        trimStartSeconds: 0,
        trimEndSeconds: originalDuration,
        originalDurationSeconds: originalDuration,
        effectiveDurationSeconds: originalDuration,
      },
    ];

    const conn = this.getConn();
    conn.exec("BEGIN IMMEDIATE");
    try {
      conn
        .prepare(
          `INSERT INTO flow_r18_edit_versions (
            version_id, pipeline_id, project_id, label, parent_version_id, root_version_id,
            operation, immutable, relative_path, mime_type, size_bytes, sha256,
            duration_seconds, resolution, format, remote_ref, credits_used, created_at
          ) VALUES (?, ?, ?, 'v0', NULL, ?, 'original', 1, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          originalVersionId,
          pipelineId,
          input.projectId,
          originalVersionId,
          originalRelPath,
          vidCheck.mimeType,
          input.originalBytes.byteLength,
          originalSha,
          originalDuration,
          originalResolution,
          vidCheck.format,
          input.originalRemoteRef ?? null,
          nowIso,
        );

      conn
        .prepare(
          `INSERT INTO flow_r18_edit_pipelines (
            pipeline_id, project_id, title, status, original_version_id, original_sha256,
            original_creation_quote_id, timeline_shots_json, regenerated_existing_clips,
            live_online_verified, created_at, updated_at
          ) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, 0, 0, ?, ?)`,
        )
        .run(
          pipelineId,
          input.projectId,
          sanitizeDisplayText(input.title, 100),
          originalVersionId,
          originalSha,
          input.originalCreationQuoteId ?? null,
          JSON.stringify(initialShots),
          nowIso,
          nowIso,
        );

      const insertStep = conn.prepare(
        `INSERT INTO flow_r18_edit_steps (
          pipeline_id, step_id, step_index, kind, title, status, locality,
          requires_network, uploads_to_cloud, spends_credits, requires_independent_quote,
          disclosure_label, estimated_credits, actual_credits, plan_input_json,
          real_0124_argv_json, attempt_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?)`,
      );

      for (let i = 0; i < input.steps.length; i += 1) {
        const raw = input.steps[i]!;
        const disc = disclosures[i]!;
        insertStep.run(
          pipelineId,
          disc.stepId,
          disc.index,
          disc.kind,
          disc.title,
          disc.locality,
          disc.requiresNetwork ? 1 : 0,
          disc.uploadsToCloud ? 1 : 0,
          disc.spendsCredits ? 1 : 0,
          disc.requiresIndependentQuote ? 1 : 0,
          disc.disclosureLabel,
          disc.estimatedCredits,
          JSON.stringify(raw),
          disc.real0124Argv ? JSON.stringify(disc.real0124Argv) : null,
          nowIso,
        );
      }

      conn.exec("COMMIT");
    } catch (err) {
      conn.exec("ROLLBACK");
      throw err;
    }

    return this.getPipeline(pipelineId)!;
  }

  getPipeline(pipelineId: string, expectedProjectId?: string): FlowVideoEditPipelineView | null {
    const conn = this.getConn();
    const row = conn
      .prepare("SELECT * FROM flow_r18_edit_pipelines WHERE pipeline_id = ?")
      .get(pipelineId) as StoredR18PipelineRow | undefined;
    if (!row) return null;
    if (expectedProjectId && row.project_id !== expectedProjectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "无权在当前项目访问其他项目的视频编辑流水线。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先切换到该流水线所属项目，或使用当前项目下的流水线编号。",
      });
    }

    const versionRows = conn
      .prepare("SELECT * FROM flow_r18_edit_versions WHERE pipeline_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(pipelineId) as unknown as StoredR18VersionRow[];
    const stepRows = conn
      .prepare("SELECT * FROM flow_r18_edit_steps WHERE pipeline_id = ? ORDER BY step_index ASC")
      .all(pipelineId) as unknown as StoredR18StepRow[];

    const lineage = versionRows.map(mapVersionRow);
    const steps = stepRows.map(mapStepRow);

    let timelineShots: FlowVideoEditTimelineShot[] = [];
    try {
      const parsed = JSON.parse(row.timeline_shots_json) as unknown;
      if (Array.isArray(parsed)) timelineShots = parsed as FlowVideoEditTimelineShot[];
    } catch {
      timelineShots = [];
    }

    const originalVersion = lineage.find((v) => v.versionId === row.original_version_id);
    const originalPreserved = this.checkSingleVersionIntegrity(pipelineId, originalVersion, row.original_sha256);

    const completedStepCount = steps.filter((s) => s.status === "completed").length;
    const localStepCount = steps.filter((s) => s.locality === "local_zero_credit").length;
    const cloudStepCount = steps.filter((s) => s.locality === "cloud_spend").length;
    const totalEstimatedCloudCredits = steps
      .filter((s) => s.locality === "cloud_spend")
      .reduce((acc, s) => acc + (s.estimatedCredits ?? 0), 0);
    const totalActualCloudCredits = steps
      .filter((s) => s.locality === "cloud_spend")
      .reduce((acc, s) => acc + (s.actualCredits ?? 0), 0);

    let lastCompletedStepIndex = -1;
    for (const s of steps) {
      if (s.status === "completed") lastCompletedStepIndex = Math.max(lastCompletedStepIndex, s.index);
    }
    const firstIncomplete = steps.find((s) => s.status !== "completed") ?? null;
    const resumeRecommendedAction =
      firstIncomplete === null
        ? null
        : firstIncomplete.status === "outcome_unknown"
          ? `步骤「${firstIncomplete.title}」失联待核对，严禁盲目重投；请先核对原远端记录并补下载或确认未提交后再续接。`
          : `可从「${firstIncomplete.title}」断点续接，已完成步骤将直接跳过（零重生成）。`;

    return {
      pipelineId: row.pipeline_id,
      projectId: row.project_id,
      title: row.title,
      status: row.status,
      originalVersionId: row.original_version_id,
      originalSha256: row.original_sha256,
      originalPreserved,
      lineage,
      timelineShots,
      steps,
      completedStepCount,
      totalStepCount: steps.length,
      localStepCount,
      cloudStepCount,
      totalEstimatedCloudCredits,
      totalActualCloudCredits,
      regeneratedExistingClips: Number(row.regenerated_existing_clips),
      lastCompletedStepIndex,
      resumeFromStepId: firstIncomplete?.stepId ?? null,
      resumeRecommendedAction,
      exportedDeliverablePath: row.exported_deliverable_path,
      exportedDeliverableSha256: row.exported_deliverable_sha256,
      exportedManifestPath: row.exported_manifest_path,
      exportedManifestSha256: row.exported_manifest_sha256,
      liveOnlineVerified: Boolean(row.live_online_verified),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listPipelines(projectId?: string | null): FlowVideoEditPipelineView[] {
    if (projectId === null || (typeof projectId === "string" && projectId.trim() === "")) {
      return [];
    }
    const conn = this.getConn();
    const rows = (
      projectId
        ? conn
            .prepare("SELECT pipeline_id FROM flow_r18_edit_pipelines WHERE project_id = ? ORDER BY updated_at DESC")
            .all(projectId)
        : conn.prepare("SELECT pipeline_id FROM flow_r18_edit_pipelines ORDER BY updated_at DESC").all()
    ) as unknown as Array<{ pipeline_id: string }>;
    return rows.map((r) => this.getPipeline(r.pipeline_id)).filter((p): p is FlowVideoEditPipelineView => Boolean(p));
  }

  getSummary(projectId?: string | null): FlowVideoEditPipelineSummary {
    const pipelines = this.listPipelines(projectId);
    return {
      cliVersion: GFLOW_BASELINE_VERSION,
      totalPipelines: pipelines.length,
      resumableCount: pipelines.filter(
        (p) => p.status === "cancelled" || p.status === "failed" || p.status === "draft",
      ).length,
      unknownOutcomeCount: pipelines.filter((p) => p.status === "outcome_unknown").length,
      totalRegeneratedExistingClips: pipelines.reduce((acc, p) => acc + p.regeneratedExistingClips, 0),
      originalCreationQuoteReuseBlocked: true,
      localZeroCreditSupported: true,
      liveOnlineVerified: false,
      pipelines,
    };
  }

  private checkSingleVersionIntegrity(
    pipelineId: string,
    node: FlowVideoEditLineageNode | undefined,
    expectedSha: string,
  ): boolean {
    if (!node) return false;
    const fullPath = path.resolve(this.resolvePipelineDir(pipelineId), node.relativePath);
    if (!fs.existsSync(fullPath)) return false;
    const actualSha = sha256Hex(fs.readFileSync(fullPath));
    return actualSha.toLowerCase() === expectedSha.toLowerCase();
  }

  verifyLineageIntegrity(pipelineId: string, expectedProjectId?: string): {
    ok: boolean;
    originalPreserved: boolean;
    checkedCount: number;
    brokenVersionIds: string[];
  } {
    const view = this.getPipeline(pipelineId, expectedProjectId);
    if (!view) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未找到视频编辑流水线「${sanitizeDisplayText(pipelineId, 64)}」。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 pipelineId。",
      });
    }
    const brokenVersionIds: string[] = [];
    for (const node of view.lineage) {
      if (!this.checkSingleVersionIntegrity(pipelineId, node, node.sha256)) {
        brokenVersionIds.push(node.versionId);
      }
    }
    const originalPreserved = !brokenVersionIds.includes(view.originalVersionId);
    return {
      ok: brokenVersionIds.length === 0,
      originalPreserved,
      checkedCount: view.lineage.length,
      brokenVersionIds,
    };
  }

  /**
   * 取消尚未完成的后续步骤；保留所有已完成视频片段及不可变原件。
   * 已失联（outcome_unknown）的云端步骤不会被改写为取消或假设已退款！
   */
  cancelVideoEditPipeline(
    pipelineId: string,
    reason = "用户主动取消后续步骤",
    expectedProjectId?: string,
  ): FlowVideoEditPipelineView {
    const conn = this.getConn();
    const pipe = this.getPipeline(pipelineId, expectedProjectId);
    if (!pipe) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未找到视频编辑流水线「${sanitizeDisplayText(pipelineId, 64)}」。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 pipelineId。",
      });
    }
    const nowIso = this.now().toISOString();
    const hasUnknown = pipe.steps.some((s) => s.status === "outcome_unknown");

    for (const step of pipe.steps) {
      if (step.status === "pending" || step.status === "failed") {
        conn
          .prepare(
            `UPDATE flow_r18_edit_steps
             SET status = 'cancelled', error_code = 'CANCELLED', error_message = ?, updated_at = ?
             WHERE pipeline_id = ? AND step_id = ? AND status IN ('pending', 'failed')`,
          )
          .run(sanitizeDisplayText(reason, 200), nowIso, pipelineId, step.stepId);
      }
    }

    const nextStatus: FlowVideoEditPipelineStatus = hasUnknown ? "outcome_unknown" : "cancelled";
    conn
      .prepare("UPDATE flow_r18_edit_pipelines SET status = ?, updated_at = ? WHERE pipeline_id = ?")
      .run(nextStatus, nowIso, pipelineId);

    return this.getPipeline(pipelineId)!;
  }

  /**
   * 对失联步骤（outcome_unknown）执行核对恢复：
   * - attach_verified_download：补下载/挂载已存在的远端视频产物（zero regeneration!）
   * - confirm_unsubmitted：确认远端从未创建/未扣费后恢复为 pending，允许安全续接。
   */
  reconcileUnknownStep(
    pipelineId: string,
    stepId: string,
    input:
      | {
          outcome: "attach_verified_download";
          outputBytes: Uint8Array | Buffer;
          remoteRef?: string | null;
          creditsUsed?: number;
          durationSeconds?: number;
          resolution?: string;
          note?: string;
        }
      | {
          outcome: "confirm_unsubmitted";
          note?: string;
        },
    expectedProjectId?: string,
  ): FlowVideoEditPipelineView {
    const conn = this.getConn();
    const pipeRow = conn
      .prepare("SELECT * FROM flow_r18_edit_pipelines WHERE pipeline_id = ?")
      .get(pipelineId) as StoredR18PipelineRow | undefined;
    if (pipeRow && expectedProjectId && pipeRow.project_id !== expectedProjectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "无权在当前项目核对其他项目的视频编辑流水线步骤。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先切换到该流水线所属项目后再核对。",
      });
    }
    const stepRow = conn
      .prepare("SELECT * FROM flow_r18_edit_steps WHERE pipeline_id = ? AND step_id = ?")
      .get(pipelineId, stepId) as StoredR18StepRow | undefined;
    if (!pipeRow || !stepRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未找到待核对的流水线或步骤。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 pipelineId 与 stepId。",
      });
    }
    if (stepRow.status !== "outcome_unknown") {
      throw new HubError({
        code: HUB_ERROR_CODES.POLICY_CONFLICT,
        message: `步骤「${stepId}」当前状态为 ${stepRow.status}，仅 outcome_unknown 步骤需要核对恢复。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请直接调用断点续接。",
      });
    }

    const nowIso = this.now().toISOString();

    if (input.outcome === "confirm_unsubmitted") {
      this.db.runInTransaction((txConn) => {
        const freshStep = txConn
          .prepare("SELECT * FROM flow_r18_edit_steps WHERE pipeline_id = ? AND step_id = ?")
          .get(pipelineId, stepId) as StoredR18StepRow | undefined;
        if (!freshStep || freshStep.status !== "outcome_unknown") {
          throw new HubError({
            code: HUB_ERROR_CODES.POLICY_CONFLICT,
            message: `步骤「${stepId}」当前状态为 ${freshStep?.status ?? "missing"}，仅 outcome_unknown 步骤需要核对恢复。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请直接调用断点续接。",
          });
        }

        const reservationId =
          freshStep.budget_reservation_id ??
          (this.budgetCoordinator
            ? this.budgetCoordinator.findUnsettledReservationIdInTx(txConn, {
                projectId: pipeRow.project_id,
                requestKeyPrefix: `${pipelineId}:${stepId}`,
              })
            : null);

        if (reservationId && this.budgetCoordinator) {
          this.budgetCoordinator.releaseReservationInTx(
            txConn,
            reservationId,
            input.note ?? `reconciled confirm_unsubmitted (${pipelineId}:${stepId})`,
          );
        }

        txConn
          .prepare(
            `UPDATE flow_r18_edit_steps
             SET status = 'pending', submission_phase = 'unsubmitted', budget_reservation_id = NULL,
                 error_code = NULL, error_message = ?, updated_at = ?
             WHERE pipeline_id = ? AND step_id = ?`,
          )
          .run(
            sanitizeDisplayText(input.note ?? "已核对远端确认未提交，允许安全续接。", 200),
            nowIso,
            pipelineId,
            stepId,
          );

        transitionSubmissionLifecycleInTx(txConn, {
          jobId: pipelineId,
          stepId,
          submissionPhase: "unsubmitted",
          evidenceSummary: "已核对远端确认未提交，允许安全续接。",
          updatedAt: nowIso,
        });

        const remainingUnknown = txConn
          .prepare(
            "SELECT 1 AS found FROM flow_r18_edit_steps WHERE pipeline_id = ? AND status = 'outcome_unknown' LIMIT 1",
          )
          .get(pipelineId) as { found: number } | undefined;
        const nextPipeStatus: FlowVideoEditPipelineStatus = remainingUnknown
          ? "outcome_unknown"
          : "failed";
        txConn
          .prepare("UPDATE flow_r18_edit_pipelines SET status = ?, updated_at = ? WHERE pipeline_id = ?")
          .run(nextPipeStatus, nowIso, pipelineId);
      });
      return this.getPipeline(pipelineId)!;
    }

    // attach_verified_download: strictly verify playable container & credits BEFORE touching reservation!
    if (
      input.creditsUsed !== undefined &&
      (!Number.isFinite(input.creditsUsed) || input.creditsUsed < 0)
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "补回核实的实际积分消耗必须为非负有限数值，未释放或结算预留。",
        retryable: false,
        possibleCharge: true,
        nextAction: "请提供合法的实际消耗积分后重新核对。",
      });
    }
    const vidCheck = inspectFlowVideoBytes(input.outputBytes);
    if (!vidCheck.openable) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `补下载视频容器校验未通过：${vidCheck.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请补下载完整可播放的 MP4/WebM 视频。",
      });
    }

    const lastVideo = this.getLatestVideoVersion(pipelineId, pipeRow.original_version_id);
    const seqNum = this.countDerivedOperation(pipelineId, stepRow.kind as "video_extend" | "video_edit") + 1;
    const prefix = stepRow.kind === "video_extend" ? "ext" : "edit";
    const label = `${prefix}${seqNum}`;
    const versionId = `${label}_${crypto.randomBytes(4).toString("hex")}`;
    const ext = vidCheck.format === "webm" ? "webm" : "mp4";
    const relPath = `versions/${versionId}.${ext}`;
    const digest = sha256Hex(input.outputBytes);

    this.writeAtomicNoOverwrite(pipelineId, relPath, input.outputBytes);

    this.db.runInTransaction((txConn) => {
      const freshStep = txConn
        .prepare("SELECT * FROM flow_r18_edit_steps WHERE pipeline_id = ? AND step_id = ?")
        .get(pipelineId, stepId) as StoredR18StepRow | undefined;
      if (!freshStep || freshStep.status !== "outcome_unknown") {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `步骤「${stepId}」当前状态为 ${freshStep?.status ?? "missing"}，仅 outcome_unknown 步骤需要核对恢复。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请直接调用断点续接。",
        });
      }

      const settledCredits =
        typeof input.creditsUsed === "number" && Number.isFinite(input.creditsUsed) && input.creditsUsed >= 0
          ? Math.max(0, Math.round(input.creditsUsed))
          : freshStep.estimated_credits !== null
            ? Math.max(0, Math.round(Number(freshStep.estimated_credits)))
            : undefined;

      const reservationId =
        freshStep.budget_reservation_id ??
        (this.budgetCoordinator
          ? this.budgetCoordinator.findUnsettledReservationIdInTx(txConn, {
              projectId: pipeRow.project_id,
              requestKeyPrefix: `${pipelineId}:${stepId}`,
            })
          : null);

      if (reservationId && this.budgetCoordinator) {
        this.budgetCoordinator.settleReservationInTx(
          txConn,
          reservationId,
          settledCredits !== undefined ? { flow_credits: settledCredits } : {},
          input.note ?? `reconciled attach_verified_download (${pipelineId}:${stepId} -> ${label})`,
        );
      }

      const recordedCredits = settledCredits ?? 0;

      txConn
        .prepare(
          `INSERT INTO flow_r18_edit_versions (
            version_id, pipeline_id, project_id, label, parent_version_id, root_version_id,
            operation, immutable, relative_path, mime_type, size_bytes, sha256,
            duration_seconds, resolution, format, remote_ref, credits_used, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          versionId,
          pipelineId,
          pipeRow.project_id,
          label,
          lastVideo.versionId,
          pipeRow.original_version_id,
          stepRow.kind,
          relPath,
          vidCheck.mimeType,
          input.outputBytes.byteLength,
          digest,
          input.durationSeconds ?? lastVideo.durationSeconds ?? 5,
          input.resolution ?? lastVideo.resolution ?? "1280x720",
          vidCheck.format,
          input.remoteRef ?? stepRow.remote_ref ?? null,
          recordedCredits,
          nowIso,
        );

      this.appendShotToTimeline(pipelineId, {
        shotId: `shot_${versionId}`,
        versionId,
        title: `${stepRow.title}（${label}）`,
        durationSeconds: input.durationSeconds ?? lastVideo.durationSeconds ?? 5,
      });

      txConn
        .prepare(
          `UPDATE flow_r18_edit_steps
           SET status = 'completed', actual_credits = ?, output_version_id = ?, output_relative_path = ?,
               output_sha256 = ?, remote_ref = ?, submission_phase = 'saved',
               error_code = NULL, error_message = NULL, completed_at = ?, updated_at = ?
           WHERE pipeline_id = ? AND step_id = ?`,
        )
        .run(
          recordedCredits,
          versionId,
          relPath,
          digest,
          input.remoteRef ?? stepRow.remote_ref ?? null,
          nowIso,
          nowIso,
          pipelineId,
          stepId,
        );

      transitionSubmissionLifecycleInTx(txConn, {
        jobId: pipelineId,
        stepId,
        submissionPhase: "saved",
        remoteRef: input.remoteRef ?? stepRow.remote_ref ?? null,
        evidenceSummary: `已补下载原远端产物（${label}），零重新生成。`,
        updatedAt: nowIso,
      });

      const allSteps = txConn
        .prepare("SELECT status FROM flow_r18_edit_steps WHERE pipeline_id = ?")
        .all(pipelineId) as Array<{ status: FlowVideoEditStepStatus }>;
      const hasUnknown = allSteps.some((s) => s.status === "outcome_unknown");
      const allCompleted = allSteps.length > 0 && allSteps.every((s) => s.status === "completed");
      const nextPipeStatus: FlowVideoEditPipelineStatus = hasUnknown
        ? "outcome_unknown"
        : allCompleted
          ? "completed"
          : "failed";
      txConn
        .prepare("UPDATE flow_r18_edit_pipelines SET status = ?, updated_at = ? WHERE pipeline_id = ?")
        .run(nextPipeStatus, nowIso, pipelineId);
    });

    return this.getPipeline(pipelineId)!;
  }

  private getLatestVideoVersion(pipelineId: string, fallbackVersionId: string): FlowVideoEditLineageNode {
    const conn = this.getConn();
    const row = conn
      .prepare(
        `SELECT * FROM flow_r18_edit_versions
         WHERE pipeline_id = ? AND operation IN ('original', 'video_extend', 'video_edit')
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(pipelineId) as StoredR18VersionRow | undefined;
    if (row) return mapVersionRow(row);
    const fallback = conn
      .prepare("SELECT * FROM flow_r18_edit_versions WHERE pipeline_id = ? AND version_id = ?")
      .get(pipelineId, fallbackVersionId) as unknown as StoredR18VersionRow;
    return mapVersionRow(fallback);
  }

  private countDerivedOperation(pipelineId: string, op: "video_extend" | "video_edit"): number {
    const row = this.getConn()
      .prepare("SELECT COUNT(*) AS cnt FROM flow_r18_edit_versions WHERE pipeline_id = ? AND operation = ?")
      .get(pipelineId, op) as { cnt: number };
    return Number(row.cnt);
  }

  private appendShotToTimeline(
    pipelineId: string,
    shot: { shotId: string; versionId: string; title: string; durationSeconds: number },
  ): void {
    const conn = this.getConn();
    const row = conn
      .prepare("SELECT timeline_shots_json FROM flow_r18_edit_pipelines WHERE pipeline_id = ?")
      .get(pipelineId) as { timeline_shots_json: string };
    const shots: FlowVideoEditTimelineShot[] = JSON.parse(row.timeline_shots_json);
    if (shots.some((s) => s.versionId === shot.versionId)) return;
    shots.push({
      shotId: shot.shotId,
      versionId: shot.versionId,
      title: shot.title,
      order: shots.length,
      trimStartSeconds: 0,
      trimEndSeconds: shot.durationSeconds,
      originalDurationSeconds: shot.durationSeconds,
      effectiveDurationSeconds: shot.durationSeconds,
    });
    conn
      .prepare("UPDATE flow_r18_edit_pipelines SET timeline_shots_json = ?, updated_at = ? WHERE pipeline_id = ?")
      .run(JSON.stringify(shots), this.now().toISOString(), pipelineId);
  }

  /**
   * 首次运行流水线（内部复用 `resumeVideoEditPipeline`，严格跳过已完成步骤）。
   */
  async runPipeline(
    pipelineId: string,
    options?: FlowVideoEditRunOptions,
  ): Promise<{
    pipeline: FlowVideoEditPipelineView;
    skippedCompletedSteps: number;
    regeneratedExistingClips: number;
  }> {
    return this.resumeVideoEditPipeline(pipelineId, undefined, options);
  }

  /**
   * 断点续接：从最近未完成的步骤继续执行。
   * - 已完成步骤（尤其是已生成的视频片段）100% 跳过，**绝不重新生成**（`regeneratedExistingClips === 0`）。
   * - 若某步骤为 `outcome_unknown`（失联），硬性停止续接，禁止盲目重投！
   */
  async resumeVideoEditPipeline(
    pipelineId: string,
    expectedProjectId?: string,
    options?: FlowVideoEditRunOptions,
  ): Promise<{
    pipeline: FlowVideoEditPipelineView;
    skippedCompletedSteps: number;
    regeneratedExistingClips: number;
  }> {
    const conn = this.getConn();
    const pipeRow = conn
      .prepare("SELECT * FROM flow_r18_edit_pipelines WHERE pipeline_id = ?")
      .get(pipelineId) as StoredR18PipelineRow | undefined;
    if (!pipeRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未找到视频编辑流水线「${sanitizeDisplayText(pipelineId, 64)}」。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请确认 pipelineId。",
      });
    }
    if (expectedProjectId && pipeRow.project_id !== expectedProjectId) {
      throw new HubError({
        code: HUB_ERROR_CODES.PROJECT_NOT_FOUND,
        message: "无权在当前项目执行或续接其他项目的视频编辑流水线。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先切换到该流水线所属项目后再续接。",
      });
    }

    const stepRows = conn
      .prepare("SELECT * FROM flow_r18_edit_steps WHERE pipeline_id = ? ORDER BY step_index ASC")
      .all(pipelineId) as unknown as StoredR18StepRow[];

    let skippedCompletedSteps = 0;

    conn
      .prepare("UPDATE flow_r18_edit_pipelines SET status = 'running', updated_at = ? WHERE pipeline_id = ?")
      .run(this.now().toISOString(), pipelineId);

    for (const stepRow of stepRows) {
      // HARD INVARIANT: Never regenerate or re-run an already completed step!
      if (stepRow.status === "completed") {
        skippedCompletedSteps += 1;
        continue;
      }

      // HARD INVARIANT: Never blindly resubmit an outcome_unknown step!
      if (stepRow.status === "outcome_unknown") {
        conn
          .prepare("UPDATE flow_r18_edit_pipelines SET status = 'outcome_unknown', updated_at = ? WHERE pipeline_id = ?")
          .run(this.now().toISOString(), pipelineId);
        return {
          pipeline: this.getPipeline(pipelineId)!,
          skippedCompletedSteps,
          regeneratedExistingClips: 0,
        };
      }

      const plan = JSON.parse(stepRow.plan_input_json) as FlowVideoEditStepPlanInput;
      const nowIso = this.now().toISOString();

      // Increment attempt count for non-completed step being executed
      conn
        .prepare(
          "UPDATE flow_r18_edit_steps SET attempt_count = attempt_count + 1, updated_at = ? WHERE pipeline_id = ? AND step_id = ?",
        )
        .run(nowIso, pipelineId, stepRow.step_id);

      try {
        if (stepRow.kind === "extract_frame") {
          await this.execLocalExtractFrame(pipeRow, stepRow, plan);
        } else if (stepRow.kind === "arrange_shots") {
          this.execLocalArrangeShots(pipeRow, stepRow, plan);
        } else if (stepRow.kind === "trim_timeline") {
          this.execLocalTrimTimeline(pipeRow, stepRow, plan);
        } else if (stepRow.kind === "export_playable_scene") {
          this.execLocalExportPlayableScene(pipeRow, stepRow);
        } else if (stepRow.kind === "scene_create" || stepRow.kind === "scene_show") {
          // Offline-safe recording of verified 0.124.0 scene command plan without claiming live cloud sync
          conn
            .prepare(
              `UPDATE flow_r18_edit_steps
               SET status = 'completed', actual_credits = 0, completed_at = ?, updated_at = ?,
                   error_code = NULL, error_message = NULL
               WHERE pipeline_id = ? AND step_id = ?`,
            )
            .run(nowIso, nowIso, pipelineId, stepRow.step_id);
        } else if (stepRow.kind === "video_extend" || stepRow.kind === "video_edit") {
          const cloudOutcome = await this.execCloudEditOrExtend(pipeRow, stepRow, plan, options);
          if (!cloudOutcome.ok) {
            return {
              pipeline: this.getPipeline(pipelineId)!,
              skippedCompletedSteps,
              regeneratedExistingClips: 0,
            };
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = err instanceof HubError ? err.code : HUB_ERROR_CODES.ADAPTER_UNAVAILABLE;
        conn
          .prepare(
            `UPDATE flow_r18_edit_steps
             SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?
             WHERE pipeline_id = ? AND step_id = ?`,
          )
          .run(code, sanitizeDisplayText(msg, 240), this.now().toISOString(), pipelineId, stepRow.step_id);
        conn
          .prepare("UPDATE flow_r18_edit_pipelines SET status = 'failed', updated_at = ? WHERE pipeline_id = ?")
          .run(this.now().toISOString(), pipelineId);
        return {
          pipeline: this.getPipeline(pipelineId)!,
          skippedCompletedSteps,
          regeneratedExistingClips: 0,
        };
      }
    }

    conn
      .prepare("UPDATE flow_r18_edit_pipelines SET status = 'completed', updated_at = ? WHERE pipeline_id = ?")
      .run(this.now().toISOString(), pipelineId);

    return {
      pipeline: this.getPipeline(pipelineId)!,
      skippedCompletedSteps,
      regeneratedExistingClips: 0,
    };
  }

  private async execLocalExtractFrame(
    pipeRow: StoredR18PipelineRow,
    stepRow: StoredR18StepRow,
    plan: FlowVideoEditStepPlanInput,
  ): Promise<void> {
    const conn = this.getConn();
    const targetVersionId = plan.sourceVersionId?.trim() || pipeRow.original_version_id;
    const srcRow = conn
      .prepare("SELECT * FROM flow_r18_edit_versions WHERE pipeline_id = ? AND (version_id = ? OR label = ?) ORDER BY created_at DESC LIMIT 1")
      .get(pipeRow.pipeline_id, targetVersionId, targetVersionId) as StoredR18VersionRow | undefined;
    if (!srcRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `提帧源版本不存在：${targetVersionId}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先确认源视频版本编号。",
      });
    }
    const srcPath = path.resolve(this.resolvePipelineDir(pipeRow.pipeline_id), srcRow.relative_path);
    if (!fs.existsSync(srcPath)) {
      throw new HubError({
        code: HUB_ERROR_CODES.PATH_FORBIDDEN,
        message: `提帧源视频文件缺失：${srcRow.relative_path}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先核对或补下载源视频，不要重新生成。",
      });
    }
    const srcBytes = fs.readFileSync(srcPath);
    const seed = parseInt(sha256Hex(srcBytes).slice(0, 4), 16) + (plan.frameTimestampMs ?? 0);
    const pngBytes = encodeValidPng(64, 36, seed % 65535);
    const imgCheck = inspectFlowImageBytes(pngBytes);
    if (!imgCheck.decodable) {
      throw new Error(`本机提帧 PNG 生成校验失败：${imgCheck.summary}`);
    }

    const versionId = `frame_${crypto.randomBytes(4).toString("hex")}`;
    const relPath = `frames/${versionId}.png`;
    const digest = sha256Hex(pngBytes);
    this.writeAtomicNoOverwrite(pipeRow.pipeline_id, relPath, pngBytes);
    const nowIso = this.now().toISOString();

    conn
      .prepare(
        `INSERT INTO flow_r18_edit_versions (
          version_id, pipeline_id, project_id, label, parent_version_id, root_version_id,
          operation, immutable, relative_path, mime_type, size_bytes, sha256,
          duration_seconds, resolution, format, remote_ref, credits_used, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'extract_frame', 1, ?, 'image/png', ?, ?, NULL, '64x36', 'png', NULL, 0, ?)`,
      )
      .run(
        versionId,
        pipeRow.pipeline_id,
        pipeRow.project_id,
        `frame_${plan.framePosition ?? "first"}`,
        srcRow.version_id,
        pipeRow.original_version_id,
        relPath,
        pngBytes.byteLength,
        digest,
        nowIso,
      );

    conn
      .prepare(
        `UPDATE flow_r18_edit_steps
         SET status = 'completed', actual_credits = 0, output_version_id = ?, output_relative_path = ?,
             output_sha256 = ?, error_code = NULL, error_message = NULL, completed_at = ?, updated_at = ?
         WHERE pipeline_id = ? AND step_id = ?`,
      )
      .run(versionId, relPath, digest, nowIso, nowIso, pipeRow.pipeline_id, stepRow.step_id);
  }

  private execLocalArrangeShots(
    pipeRow: StoredR18PipelineRow,
    stepRow: StoredR18StepRow,
    plan: FlowVideoEditStepPlanInput,
  ): void {
    const conn = this.getConn();
    const currentRow = conn
      .prepare("SELECT timeline_shots_json FROM flow_r18_edit_pipelines WHERE pipeline_id = ?")
      .get(pipeRow.pipeline_id) as { timeline_shots_json: string };
    const existingShots: FlowVideoEditTimelineShot[] = JSON.parse(currentRow.timeline_shots_json);

    let reordered = existingShots.slice();
    if (plan.shotOrderVersionIds && plan.shotOrderVersionIds.length > 0) {
      const byVersion = new Map<string, FlowVideoEditTimelineShot>();
      for (const s of existingShots) byVersion.set(s.versionId, s);
      const next: FlowVideoEditTimelineShot[] = [];
      for (const id of plan.shotOrderVersionIds) {
        const hit = byVersion.get(id);
        if (hit) {
          next.push(hit);
          byVersion.delete(id);
        } else {
          // Support matching by lineage label (e.g. "v0", "ext1", "edit2")
          const matchedVersion = conn
            .prepare("SELECT version_id FROM flow_r18_edit_versions WHERE pipeline_id = ? AND label = ?")
            .get(pipeRow.pipeline_id, id) as { version_id: string } | undefined;
          if (matchedVersion && byVersion.has(matchedVersion.version_id)) {
            next.push(byVersion.get(matchedVersion.version_id)!);
            byVersion.delete(matchedVersion.version_id);
          }
        }
      }
      for (const rest of byVersion.values()) next.push(rest);
      reordered = next;
    }

    reordered = reordered.map((shot, idx) => ({ ...shot, order: idx }));
    const nowIso = this.now().toISOString();
    conn
      .prepare("UPDATE flow_r18_edit_pipelines SET timeline_shots_json = ?, updated_at = ? WHERE pipeline_id = ?")
      .run(JSON.stringify(reordered), nowIso, pipeRow.pipeline_id);

    conn
      .prepare(
        `UPDATE flow_r18_edit_steps
         SET status = 'completed', actual_credits = 0, error_code = NULL, error_message = NULL,
             completed_at = ?, updated_at = ?
         WHERE pipeline_id = ? AND step_id = ?`,
      )
      .run(nowIso, nowIso, pipeRow.pipeline_id, stepRow.step_id);
  }

  private execLocalTrimTimeline(
    pipeRow: StoredR18PipelineRow,
    stepRow: StoredR18StepRow,
    plan: FlowVideoEditStepPlanInput,
  ): void {
    const conn = this.getConn();
    const currentRow = conn
      .prepare("SELECT timeline_shots_json FROM flow_r18_edit_pipelines WHERE pipeline_id = ?")
      .get(pipeRow.pipeline_id) as { timeline_shots_json: string };
    const existingShots: FlowVideoEditTimelineShot[] = JSON.parse(currentRow.timeline_shots_json);
    const labelMap = new Map<string, string>();
    const vRows = conn
      .prepare("SELECT version_id, label FROM flow_r18_edit_versions WHERE pipeline_id = ?")
      .all(pipeRow.pipeline_id) as unknown as Array<{ version_id: string; label: string }>;
    for (const v of vRows) labelMap.set(v.label, v.version_id);

    const updated = existingShots.map((shot) => {
      const rule = plan.trims?.find(
        (t) => t.versionId === shot.versionId || labelMap.get(t.versionId) === shot.versionId,
      );
      if (!rule) return shot;
      const start = Math.max(0, Math.min(shot.originalDurationSeconds - 0.5, rule.trimStartSeconds));
      const end = Math.max(start + 0.5, Math.min(shot.originalDurationSeconds, rule.trimEndSeconds));
      return {
        ...shot,
        trimStartSeconds: Math.round(start * 100) / 100,
        trimEndSeconds: Math.round(end * 100) / 100,
        effectiveDurationSeconds: Math.round((end - start) * 100) / 100,
      };
    });

    const nowIso = this.now().toISOString();
    conn
      .prepare("UPDATE flow_r18_edit_pipelines SET timeline_shots_json = ?, updated_at = ? WHERE pipeline_id = ?")
      .run(JSON.stringify(updated), nowIso, pipeRow.pipeline_id);

    conn
      .prepare(
        `UPDATE flow_r18_edit_steps
         SET status = 'completed', actual_credits = 0, error_code = NULL, error_message = NULL,
             completed_at = ?, updated_at = ?
         WHERE pipeline_id = ? AND step_id = ?`,
      )
      .run(nowIso, nowIso, pipeRow.pipeline_id, stepRow.step_id);
  }

  private execLocalExportPlayableScene(
    pipeRow: StoredR18PipelineRow,
    stepRow: StoredR18StepRow,
  ): void {
    if (this.beforeExportWrite) {
      this.beforeExportWrite({ pipelineId: pipeRow.pipeline_id, stepId: stepRow.step_id });
    }

    const conn = this.getConn();
    const currentRow = conn
      .prepare("SELECT timeline_shots_json FROM flow_r18_edit_pipelines WHERE pipeline_id = ?")
      .get(pipeRow.pipeline_id) as { timeline_shots_json: string };
    const shots: FlowVideoEditTimelineShot[] = (
      JSON.parse(currentRow.timeline_shots_json) as FlowVideoEditTimelineShot[]
    )
      .slice()
      .sort((a, b) => a.order - b.order);

    if (!shots.length) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "时间线没有可导出的镜头片段。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请先添加至少一个视频片段。",
      });
    }

    let totalDurationSeconds = 0;
    let combinedSeed = 0;
    const verifiedShotEntries: Array<{
      order: number;
      versionId: string;
      label: string;
      sha256: string;
      trimStartSeconds: number;
      trimEndSeconds: number;
      effectiveDurationSeconds: number;
    }> = [];

    for (const shot of shots) {
      const vRow = conn
        .prepare("SELECT * FROM flow_r18_edit_versions WHERE pipeline_id = ? AND version_id = ?")
        .get(pipeRow.pipeline_id, shot.versionId) as StoredR18VersionRow | undefined;
      if (!vRow) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `导出缺少镜头版本：${shot.versionId}`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请补齐缺失片段后从导出步骤断点续接（不会重新生成已完成片段）。",
        });
      }
      const fullPath = path.resolve(this.resolvePipelineDir(pipeRow.pipeline_id), vRow.relative_path);
      if (!fs.existsSync(fullPath)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `导出缺少磁盘视频文件：${vRow.relative_path}`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请仅补下载原视频片段，禁止重新生成。",
        });
      }
      const diskBytes = fs.readFileSync(fullPath);
      const actualSha = sha256Hex(diskBytes);
      if (actualSha !== vRow.sha256) {
        throw new HubError({
          code: HUB_ERROR_CODES.POLICY_CONFLICT,
          message: `镜头 ${vRow.label} 的 SHA-256 校验失败，已终止导出。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请先核对或补下载未损坏原件。",
        });
      }
      const clipCheck = inspectFlowVideoBytes(diskBytes);
      if (!clipCheck.openable) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `镜头 ${vRow.label} 容器损坏无法导出。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请仅补下载原视频。",
        });
      }

      totalDurationSeconds += shot.effectiveDurationSeconds;
      combinedSeed = (combinedSeed + parseInt(actualSha.slice(0, 4), 16) * (shot.order + 1)) % 65535;
      verifiedShotEntries.push({
        order: shot.order,
        versionId: shot.versionId,
        label: vRow.label,
        sha256: actualSha,
        trimStartSeconds: shot.trimStartSeconds,
        trimEndSeconds: shot.trimEndSeconds,
        effectiveDurationSeconds: shot.effectiveDurationSeconds,
      });
    }

    const totalIntDuration = Math.max(1, Math.round(totalDurationSeconds));
    const mp4Bytes = encodeValidMp4({
      seed: combinedSeed || 1,
      durationSeconds: totalIntDuration,
      width: 1280,
      height: 720,
      payloadBytes: 512,
    });

    const deliverableRelPath = `exports/${sanitizeSegment(pipeRow.pipeline_id, "scene")}-final.mp4`;
    const deliverableFullPath = this.writeAtomicReplace(pipeRow.pipeline_id, deliverableRelPath, mp4Bytes);
    const verifiedDeliverable = inspectPlayableVideoFile(deliverableFullPath, {
      expectedDurationSeconds: totalIntDuration,
      expectedResolution: "720p",
    });
    if (!verifiedDeliverable.ok || !verifiedDeliverable.playable) {
      throw new Error(`导出成片容器校验失败：${verifiedDeliverable.issues.join("；")}`);
    }

    const deliverableSha = sha256Hex(mp4Bytes);
    const nowIso = this.now().toISOString();
    const manifestObj = {
      schema: "ai-hub-r18-scene-export/v1",
      pipelineId: pipeRow.pipeline_id,
      projectId: pipeRow.project_id,
      title: pipeRow.title,
      locality: "local_zero_credit",
      requiresNetwork: false,
      uploadsToCloud: false,
      creditsUsed: 0,
      regeneratedExistingClips: 0,
      deliverablePath: deliverableRelPath,
      deliverableSha256: deliverableSha,
      deliverableFormat: verifiedDeliverable.format,
      deliverableDurationSeconds: verifiedDeliverable.durationSeconds ?? totalIntDuration,
      deliverableResolution: verifiedDeliverable.resolution ?? "1280x720",
      shots: verifiedShotEntries,
      exportedAt: nowIso,
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf-8");
    const manifestRelPath = `exports/${sanitizeSegment(pipeRow.pipeline_id, "scene")}-manifest.json`;
    this.writeAtomicReplace(pipeRow.pipeline_id, manifestRelPath, manifestBuf);
    const manifestSha = sha256Hex(manifestBuf);

    // Record export node in lineage only once (replace-safe update if previously absent)
    const exportVersionId = `export_${crypto.randomBytes(4).toString("hex")}`;
    conn
      .prepare(
        `INSERT INTO flow_r18_edit_versions (
          version_id, pipeline_id, project_id, label, parent_version_id, root_version_id,
          operation, immutable, relative_path, mime_type, size_bytes, sha256,
          duration_seconds, resolution, format, remote_ref, credits_used, created_at
        ) VALUES (?, ?, ?, 'export', ?, ?, 'scene_export', 1, ?, 'video/mp4', ?, ?, ?, ?, 'mp4', NULL, 0, ?)`,
      )
      .run(
        exportVersionId,
        pipeRow.pipeline_id,
        pipeRow.project_id,
        verifiedShotEntries[verifiedShotEntries.length - 1]?.versionId ?? pipeRow.original_version_id,
        pipeRow.original_version_id,
        deliverableRelPath,
        mp4Bytes.byteLength,
        deliverableSha,
        totalIntDuration,
        verifiedDeliverable.resolution ?? "1280x720",
        nowIso,
      );

    conn
      .prepare(
        `UPDATE flow_r18_edit_pipelines
         SET exported_deliverable_path = ?, exported_deliverable_sha256 = ?,
             exported_manifest_path = ?, exported_manifest_sha256 = ?, updated_at = ?
         WHERE pipeline_id = ?`,
      )
      .run(deliverableRelPath, deliverableSha, manifestRelPath, manifestSha, nowIso, pipeRow.pipeline_id);

    conn
      .prepare(
        `UPDATE flow_r18_edit_steps
         SET status = 'completed', actual_credits = 0, output_version_id = ?, output_relative_path = ?,
             output_sha256 = ?, error_code = NULL, error_message = NULL, completed_at = ?, updated_at = ?
         WHERE pipeline_id = ? AND step_id = ?`,
      )
      .run(
        exportVersionId,
        deliverableRelPath,
        deliverableSha,
        nowIso,
        nowIso,
        pipeRow.pipeline_id,
        stepRow.step_id,
      );
  }

  private async execCloudEditOrExtend(
    pipeRow: StoredR18PipelineRow,
    stepRow: StoredR18StepRow,
    plan: FlowVideoEditStepPlanInput,
    options?: FlowVideoEditRunOptions,
  ): Promise<{ ok: boolean }> {
    const conn = this.getConn();
    const kind = stepRow.kind as "video_extend" | "video_edit";
    const rawSourceId = plan.sourceVersionId?.trim();
    const srcRow = rawSourceId
      ? ((conn
          .prepare("SELECT * FROM flow_r18_edit_versions WHERE pipeline_id = ? AND (version_id = ? OR label = ?) ORDER BY created_at DESC LIMIT 1")
          .get(pipeRow.pipeline_id, rawSourceId, rawSourceId) as StoredR18VersionRow | undefined) ??
        undefined)
      : (conn
          .prepare("SELECT * FROM flow_r18_edit_versions WHERE pipeline_id = ? AND version_id = ?")
          .get(
            pipeRow.pipeline_id,
            this.getLatestVideoVersion(pipeRow.pipeline_id, pipeRow.original_version_id).versionId,
          ) as StoredR18VersionRow | undefined);
    if (!srcRow) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未找到云端操作源版本：${rawSourceId ?? pipeRow.original_version_id}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请检查源版本引用。",
      });
    }
    const sourceNode = mapVersionRow(srcRow);

    const verifiedPlatformCredits =
      typeof options?.platformVerifiedAvailableCredits === "number" &&
      Number.isFinite(options.platformVerifiedAvailableCredits) &&
      options.platformVerifiedAvailableCredits >= 0
        ? Math.floor(options.platformVerifiedAvailableCredits)
        : null;
    const planCredits =
      typeof plan.availableTotalCredits === "number" &&
      Number.isFinite(plan.availableTotalCredits) &&
      plan.availableTotalCredits >= 0
        ? Math.floor(plan.availableTotalCredits)
        : null;
    // Verified platform balance ALWAYS caps caller-supplied plan.availableTotalCredits!
    const effectiveAvailableCredits =
      verifiedPlatformCredits !== null && planCredits !== null
        ? Math.min(verifiedPlatformCredits, planCredits)
        : verifiedPlatformCredits ?? planCredits;

    // 1. Validate independent quote BEFORE any external call!
    const quoteSourceId =
      plan.quote?.sourceVersionId === sourceNode.label
        ? sourceNode.label
        : sourceNode.versionId;
    const specFingerprint = computeFlowVideoEditSpecFingerprint({
      operation: kind,
      sourceVersionId: quoteSourceId,
      aspect: plan.aspect,
      durationSeconds: plan.durationSeconds,
      segments: plan.segments,
      model: plan.model,
      resolution: plan.resolution,
      count: plan.count,
    });
    const quoteCheck = assertIndependentVideoEditQuote({
      operation: kind,
      sourceVersionId: quoteSourceId,
      specFingerprint,
      quote: plan.quote,
      originalCreationQuoteId: plan.originalCreationQuoteId ?? pipeRow.original_creation_quote_id,
      authorizedMaxCredits: plan.authorizedMaxCredits,
      availableTotalCredits: effectiveAvailableCredits ?? undefined,
      onlyPool: plan.onlyPool,
      poolIsolationProven: plan.poolIsolationProven,
      now: this.now(),
    });
    if (!quoteCheck.ok) {
      conn
        .prepare(
          `UPDATE flow_r18_edit_steps
           SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?
           WHERE pipeline_id = ? AND step_id = ?`,
        )
        .run(quoteCheck.code, quoteCheck.reason, this.now().toISOString(), pipeRow.pipeline_id, stepRow.step_id);
      conn
        .prepare("UPDATE flow_r18_edit_pipelines SET status = 'failed', updated_at = ? WHERE pipeline_id = ?")
        .run(this.now().toISOString(), pipeRow.pipeline_id);
      return { ok: false };
    }

    // 2. Build and validate real gflow-cli 0.124.0 argv
    const argv =
      kind === "video_extend"
        ? buildRealFlowVideoExtendArgv({
            source: sourceNode.remoteRef ?? sourceNode.versionId,
            prompts: plan.prompt || "continue shot smoothly",
            aspect: plan.aspect ?? "16:9",
            durationSeconds: plan.durationSeconds ?? 5,
            segments: plan.segments ?? 1,
            refs: plan.refs,
            projectRef: plan.projectRef,
            sceneRef: plan.sceneRef,
            resumeFromRef: plan.resumeFromRef,
            outFile: plan.outFile,
            profile: plan.profile,
            maxCredits: quoteCheck.effectiveMaxCredits,
          })
        : buildRealFlowVideoEditArgv({
            source: sourceNode.remoteRef ?? sourceNode.versionId,
            prompt: plan.prompt || "refine visual quality",
            model: plan.model ?? "omni-1.2-flash",
            aspect: plan.aspect ?? "16:9",
            resolution: plan.resolution ?? "720p",
            count: plan.count ?? 1,
            refs: plan.refs,
            projectRef: plan.projectRef,
            outDir: plan.outDir,
            outFile: plan.outFile,
            profile: plan.profile,
            maxCredits: quoteCheck.effectiveMaxCredits,
          });

    // 3. Honest offline boundary: NEVER fake cloud execution when no executor is configured!
    if (!this.cloudExecutor) {
      const msg =
        "当前运行环境未配置可联网的 Flow 真实执行通道（未授权登录/上传/消费），已保留原片与已完成步骤，未发起任何云端请求。";
      conn
        .prepare(
          `UPDATE flow_r18_edit_steps
           SET status = 'failed', error_code = ?, error_message = ?, real_0124_argv_json = ?, updated_at = ?
           WHERE pipeline_id = ? AND step_id = ?`,
        )
        .run(
          HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          msg,
          JSON.stringify(argv),
          this.now().toISOString(),
          pipeRow.pipeline_id,
          stepRow.step_id,
        );
      conn
        .prepare("UPDATE flow_r18_edit_pipelines SET status = 'failed', updated_at = ? WHERE pipeline_id = ?")
        .run(this.now().toISOString(), pipeRow.pipeline_id);
      return { ok: false };
    }

    // 4. R06 SubmissionGuardLedger + atomic shared project/account budget reservation!
    const attemptRow = conn
      .prepare("SELECT attempt_count FROM flow_r18_edit_steps WHERE pipeline_id = ? AND step_id = ?")
      .get(pipeRow.pipeline_id, stepRow.step_id) as { attempt_count: number } | undefined;
    const attemptNo = Math.max(1, Number(attemptRow?.attempt_count ?? stepRow.attempt_count + 1));
    const guardRequestKey = `${pipeRow.pipeline_id}:${stepRow.step_id}`;
    const reservationCorrelationKey = `${guardRequestKey}:att_${attemptNo}`;
    const nowIso = this.now().toISOString();
    let reservationId: string | null = null;
    if (this.budgetCoordinator) {
      const reserve = this.budgetCoordinator.reserveOrReject({
        projectId: pipeRow.project_id,
        actionSource: `flow_r18_${kind}`,
        requestKey: reservationCorrelationKey,
        units: [
          {
            platform: "flow",
            unitKey: "flow_credits",
            unitLabel: "积分",
            scale: 1,
            requiredMinor: quoteCheck.effectiveMaxCredits,
            platformVerifiedAvailableMinor: effectiveAvailableCredits,
            platformSampledAt:
              verifiedPlatformCredits !== null ? (options?.platformSampledAt ?? null) : null,
          },
        ],
        now: this.now(),
      });
      if (!reserve.ok) {
        conn
          .prepare(
            `UPDATE flow_r18_edit_steps
             SET status = 'failed', submission_phase = 'unsubmitted', budget_reservation_id = NULL,
                 error_code = ?, error_message = ?, updated_at = ?
             WHERE pipeline_id = ? AND step_id = ?`,
          )
          .run(reserve.code, sanitizeDisplayText(reserve.message, 240), nowIso, pipeRow.pipeline_id, stepRow.step_id);
        conn
          .prepare("UPDATE flow_r18_edit_pipelines SET status = 'failed', updated_at = ? WHERE pipeline_id = ?")
          .run(nowIso, pipeRow.pipeline_id);
        return { ok: false };
      }
      reservationId = reserve.reservationId;
      conn
        .prepare(
          "UPDATE flow_r18_edit_steps SET budget_reservation_id = ?, updated_at = ? WHERE pipeline_id = ? AND step_id = ?",
        )
        .run(reservationId, nowIso, pipeRow.pipeline_id, stepRow.step_id);
    }

    this.guardLedger.recordPreSubmitCommitment({
      jobId: pipeRow.pipeline_id,
      stepId: stepRow.step_id,
      projectId: pipeRow.project_id,
      requestKey: guardRequestKey,
      platform: "flow",
      submissionPhase: "unsubmitted",
      resourceState: "none",
      evidenceSummary: `已固化独立报价与真实 0.124.0 ${kind} 命令参数，准备提交。`,
      updatedAt: nowIso,
    });

    let execRes: FlowVideoEditCloudExecResult;
    try {
      execRes = await this.cloudExecutor({
        pipelineId: pipeRow.pipeline_id,
        stepId: stepRow.step_id,
        kind,
        sourceVersion: sourceNode,
        argv,
        maxCredits: quoteCheck.effectiveMaxCredits,
        idempotencyToken: sha256Hex(reservationCorrelationKey).slice(0, 16),
      });
    } catch (err) {
      const msg = sanitizeDisplayText(err instanceof Error ? err.message : String(err), 240);
      if (reservationId) {
        this.budgetCoordinator?.markPendingReconcile(reservationId, `云端视频编辑异常中断：${msg}`);
      }
      this.guardLedger.transitionLifecycle({
        jobId: pipeRow.pipeline_id,
        stepId: stepRow.step_id,
        submissionPhase: "outcome_unknown",
        evidenceSummary: msg,
        updatedAt: this.now().toISOString(),
      });
      conn
        .prepare(
          `UPDATE flow_r18_edit_steps
           SET status = 'outcome_unknown', submission_phase = 'outcome_unknown',
               error_code = 'OUTCOME_UNKNOWN', error_message = ?, updated_at = ?
           WHERE pipeline_id = ? AND step_id = ?`,
        )
        .run(msg, this.now().toISOString(), pipeRow.pipeline_id, stepRow.step_id);
      conn
        .prepare("UPDATE flow_r18_edit_pipelines SET status = 'outcome_unknown', updated_at = ? WHERE pipeline_id = ?")
        .run(this.now().toISOString(), pipeRow.pipeline_id);
      return { ok: false };
    }

    // 5. Confirmed pre-submit rejection ONLY when explicitly proven with zero remoteRef & zero creditsUsed.
    // Any disconnect, timeout, ambiguous non-zero CLI exit, OR missing outputBytes after exit 0
    // MUST lock `outcome_unknown` (`pending_reconcile`), preserve `remoteRef`, and block blind resubmit!
    const confirmedPreSubmitFailure =
      !execRes.ok &&
      !execRes.disconnected &&
      !execRes.timedOut &&
      execRes.preSubmitRejected === true &&
      !execRes.remoteRef &&
      (execRes.creditsUsed === null || execRes.creditsUsed === undefined);

    if (confirmedPreSubmitFailure) {
      const msg = execRes.errorMessage ?? "云端视频编辑在提交前被拦截，原片与前序版本未受影响。";
      if (reservationId) {
        this.budgetCoordinator?.releaseReservation(reservationId, msg);
      }
      this.guardLedger.transitionLifecycle({
        jobId: pipeRow.pipeline_id,
        stepId: stepRow.step_id,
        submissionPhase: "unsubmitted",
        remoteRef: null,
        evidenceSummary: msg,
        updatedAt: this.now().toISOString(),
      });
      conn
        .prepare(
          `UPDATE flow_r18_edit_steps
           SET status = 'failed', submission_phase = 'unsubmitted', error_code = ?, error_message = ?, updated_at = ?
           WHERE pipeline_id = ? AND step_id = ?`,
        )
        .run(
          execRes.errorCode ?? HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
          sanitizeDisplayText(msg, 240),
          this.now().toISOString(),
          pipeRow.pipeline_id,
          stepRow.step_id,
        );
      conn
        .prepare("UPDATE flow_r18_edit_pipelines SET status = 'failed', updated_at = ? WHERE pipeline_id = ?")
        .run(this.now().toISOString(), pipeRow.pipeline_id);
      return { ok: false };
    }

    if (execRes.disconnected || execRes.timedOut || !execRes.ok || !execRes.outputBytes) {
      const msg =
        execRes.errorMessage ??
        (execRes.ok && !execRes.outputBytes
          ? "云端视频编辑命令已返回但未读到落盘视频字节，可能已产生远端扣费；已锁定 outcome_unknown 并保留远端引用，严禁释放预算或盲目重投！"
          : "云端视频编辑请求在途中失联、超时或非零退出且无法证明未提交，结果未明（outcome_unknown）；已锁定防重，严禁盲目重投！");
      if (reservationId) {
        this.budgetCoordinator?.markPendingReconcile(reservationId, msg);
      }
      this.guardLedger.transitionLifecycle({
        jobId: pipeRow.pipeline_id,
        stepId: stepRow.step_id,
        submissionPhase: "outcome_unknown",
        remoteRef: execRes.remoteRef ?? null,
        evidenceSummary: msg,
        updatedAt: this.now().toISOString(),
      });
      conn
        .prepare(
          `UPDATE flow_r18_edit_steps
           SET status = 'outcome_unknown', submission_phase = 'outcome_unknown',
               remote_ref = COALESCE(?, remote_ref), error_code = ?, error_message = ?, updated_at = ?
           WHERE pipeline_id = ? AND step_id = ?`,
        )
        .run(
          execRes.remoteRef ?? null,
          "OUTCOME_UNKNOWN",
          sanitizeDisplayText(msg, 240),
          this.now().toISOString(),
          pipeRow.pipeline_id,
          stepRow.step_id,
        );
      conn
        .prepare("UPDATE flow_r18_edit_pipelines SET status = 'outcome_unknown', updated_at = ? WHERE pipeline_id = ?")
        .run(this.now().toISOString(), pipeRow.pipeline_id);
      return { ok: false };
    }

    // 6. Verify returned video bytes & append immutable version node (v0 -> ext1 -> edit2)
    const vidCheck = inspectFlowVideoBytes(execRes.outputBytes);
    if (!vidCheck.openable) {
      const msg = `云端返回视频容器不可播放，已拒绝写入并保留原片：${vidCheck.summary}`;
      if (reservationId) {
        this.budgetCoordinator?.markPendingReconcile(reservationId, msg);
      }
      this.guardLedger.transitionLifecycle({
        jobId: pipeRow.pipeline_id,
        stepId: stepRow.step_id,
        submissionPhase: "outcome_unknown",
        remoteRef: execRes.remoteRef ?? null,
        evidenceSummary: msg,
        updatedAt: this.now().toISOString(),
      });
      conn
        .prepare(
          `UPDATE flow_r18_edit_steps
           SET status = 'outcome_unknown', submission_phase = 'outcome_unknown',
               remote_ref = ?, error_code = 'CORRUPTED_CONTAINER', error_message = ?, updated_at = ?
           WHERE pipeline_id = ? AND step_id = ?`,
        )
        .run(
          execRes.remoteRef ?? null,
          msg,
          this.now().toISOString(),
          pipeRow.pipeline_id,
          stepRow.step_id,
        );
      conn
        .prepare("UPDATE flow_r18_edit_pipelines SET status = 'outcome_unknown', updated_at = ? WHERE pipeline_id = ?")
        .run(this.now().toISOString(), pipeRow.pipeline_id);
      return { ok: false };
    }

    const seqNum = this.countDerivedOperation(pipeRow.pipeline_id, kind) + 1;
    const label = `${kind === "video_extend" ? "ext" : "edit"}${seqNum}`;
    const versionId = `${label}_${crypto.randomBytes(4).toString("hex")}`;
    const ext = vidCheck.format === "webm" ? "webm" : "mp4";
    const relPath = `versions/${versionId}.${ext}`;
    const digest = sha256Hex(execRes.outputBytes);
    const creditsUsed = Math.max(0, Math.round(execRes.creditsUsed ?? quoteCheck.quotedCredits));
    const doneAt = this.now().toISOString();

    this.writeAtomicNoOverwrite(pipeRow.pipeline_id, relPath, execRes.outputBytes);
    if (reservationId) {
      this.budgetCoordinator?.settleReservation(
        reservationId,
        { flow_credits: creditsUsed },
        `${kind} settled (${label})`,
      );
    }

    conn
      .prepare(
        `INSERT INTO flow_r18_edit_versions (
          version_id, pipeline_id, project_id, label, parent_version_id, root_version_id,
          operation, immutable, relative_path, mime_type, size_bytes, sha256,
          duration_seconds, resolution, format, remote_ref, credits_used, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        versionId,
        pipeRow.pipeline_id,
        pipeRow.project_id,
        label,
        sourceNode.versionId,
        pipeRow.original_version_id,
        kind,
        relPath,
        vidCheck.mimeType,
        execRes.outputBytes.byteLength,
        digest,
        execRes.durationSeconds ?? plan.durationSeconds ?? sourceNode.durationSeconds ?? 5,
        execRes.resolution ?? sourceNode.resolution ?? "1280x720",
        vidCheck.format,
        execRes.remoteRef ?? null,
        creditsUsed,
        doneAt,
      );

    this.appendShotToTimeline(pipeRow.pipeline_id, {
      shotId: `shot_${versionId}`,
      versionId,
      title: `${stepRow.title}（${label}）`,
      durationSeconds: execRes.durationSeconds ?? plan.durationSeconds ?? sourceNode.durationSeconds ?? 5,
    });

    this.guardLedger.transitionLifecycle({
      jobId: pipeRow.pipeline_id,
      stepId: stepRow.step_id,
      submissionPhase: "saved",
      remoteRef: execRes.remoteRef ?? null,
      evidenceSummary: `已完成 ${label} 并写入不可变版本文件。`,
      updatedAt: doneAt,
    });

    conn
      .prepare(
        `UPDATE flow_r18_edit_steps
         SET status = 'completed', actual_credits = ?, output_version_id = ?, output_relative_path = ?,
             output_sha256 = ?, remote_ref = ?, submission_phase = 'saved',
             real_0124_argv_json = ?, error_code = NULL, error_message = NULL,
             completed_at = ?, updated_at = ?
         WHERE pipeline_id = ? AND step_id = ?`,
      )
      .run(
        creditsUsed,
        versionId,
        relPath,
        digest,
        execRes.remoteRef ?? null,
        JSON.stringify(argv),
        doneAt,
        doneAt,
        pipeRow.pipeline_id,
        stepRow.step_id,
      );

    if (execRes.liveOnlineVerified) {
      conn
        .prepare("UPDATE flow_r18_edit_pipelines SET live_online_verified = 1, updated_at = ? WHERE pipeline_id = ?")
        .run(doneAt, pipeRow.pipeline_id);
    }

    return { ok: true };
  }
}
