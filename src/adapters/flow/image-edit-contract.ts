import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type FlowImageEditActualScope,
  type FlowImageEditExtraFile,
  type FlowImageEditLineageRecord,
  type FlowImageEditLineageStatus,
  type FlowImageEditLocality,
  type FlowImageEditMaskDiffStats,
  type FlowImageEditMaskRegion,
  type FlowImageEditMatrixEntry,
  type FlowImageEditMatrixSummary,
  type FlowImageEditOpId,
  type FlowImageEditQuotaSource,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { SubmissionGuardLedger } from "../../worker/submission-guard.js";
import { assertFlowArgsMatchRealContract } from "./command-contract.js";
import { GFLOW_BASELINE_VERSION } from "./constants.js";
import { inspectEditedImageBytes } from "./image-editor.js";
import {
  FLOW_IMAGE_REAL_ASPECT_RATIOS,
  FLOW_IMAGE_REAL_RESOLUTIONS,
  resolveRealGflowImageModelArg,
} from "./image-quota.js";

export const LOCAL_EDIT_FULL_REDRAW_REJECTED = "LOCAL_EDIT_FULL_REDRAW_REJECTED";

const SHELL_META_RE = /[;&|`$<>\r\n\u0000-\u001F\u007F]/;
const REAL_ASPECT_SET = new Set<string>(FLOW_IMAGE_REAL_ASPECT_RATIOS);
const REAL_RESOLUTION_SET = new Set<string>(FLOW_IMAGE_REAL_RESOLUTIONS);
const REAL_SVG_ASPECT_SET = new Set<string>(["1:1", "9:16", "16:9", "3:4", "4:3"]);
const REAL_UPSCALE_SCALE_SET = new Set<string>(["2k", "4k", "8k"]);

const EXTRA_UNSAFE_SVG_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /<\s*use\b[^>]*(?:xlink:)?href\s*=\s*["']\s*(?:https?:)?\/\//i, reason: "检测到 <use> 引用外部 URL" },
  { pattern: /@import\b/i, reason: "检测到 CSS @import 外部样式导入" },
  { pattern: /\bexpression\s*\(/i, reason: "检测到 CSS expression() 动态执行" },
  { pattern: /url\s*\(\s*["']?\s*(?:https?:)?\/\//i, reason: "检测到 CSS url() 引用外部资源" },
];

export const FLOW_IMAGE_EDIT_LOCALITY_LABELS: Record<FlowImageEditLocality, string> = {
  cloud_upload: "云端上传处理",
  local_only: "纯本机处理",
  unsupported_unverified: "暂未支持（不可用）",
};

export const FLOW_IMAGE_EDIT_QUOTA_SOURCE_LABELS: Record<FlowImageEditQuotaSource, string> = {
  zero_credit_image_limit: "零积分图片限次（按模型滚动 24 小时）",
  unverified_cloud_op: "待核实云端操作（绝不计为本机免费）",
  local_free: "本机免费（不联网、不扣积分）",
  unsupported_blocked: "当前拦截（待支持遮罩校验）",
};

export const FLOW_IMAGE_EDIT_SCOPE_LABELS: Record<FlowImageEditActualScope, string> = {
  original: "不可变原图基线",
  masked_local_verified: "已校验局部遮罩修改",
  full_image_redraw: "整图重画",
  upscale: "图片放大",
  layer_extraction: "分层提取",
  svg_export: "SVG 导出",
  local_convert: "本机格式转换",
};

export const FLOW_IMAGE_EDIT_STATUS_LABELS: Record<FlowImageEditLineageStatus, string> = {
  saved: "已校验保存",
  rejected_full_redraw: "已拦截（禁止整图重画冒充局部编辑）",
  failed_preserved: "失败（已保留原图与旧版）",
  outcome_unknown: "结果不明（已锁定防重投）",
  cancelled_preserved: "已取消（已保留原图与旧版）",
};

/**
 * 基于真实未登录隔离版 gflow-cli 0.124.0 帮助契约核对的图像编辑支持矩阵。
 * 铁律：任何云端上传或待核实云端操作绝不可标记为「本机免费」。
 */
export const FLOW_IMAGE_EDIT_0_124_0_MATRIX: readonly FlowImageEditMatrixEntry[] = Object.freeze([
  Object.freeze({
    opId: "reference_edit" as const,
    label: "连续改图 / 参考改图",
    cliCommand: "image i2i",
    supportedInGflow0124: true,
    supportLevel: "supported_contract" as const,
    supportLevelLabel: "契约已核对（线上未实测）",
    executionLocality: "cloud_upload" as const,
    executionLocalityLabel: FLOW_IMAGE_EDIT_LOCALITY_LABELS.cloud_upload,
    uploadsToCloud: true,
    quotaSource: "zero_credit_image_limit" as const,
    quotaSourceLabel: FLOW_IMAGE_EDIT_QUOTA_SOURCE_LABELS.zero_credit_image_limit,
    modelDisclosure: "nano2 / nano2-lite / nano3 / nano2.1（锁定 --provider flow，按模型滚动 24h 限次）",
    requiredFlags: ["--ref", "--provider flow", "--model", "--aspect", "--count 1", "--out"],
    verificationNote:
      "提示词为位置参数；必须传 --ref 引用原图或上一版本，支持连续谱系 v0 -> v1 -> v2 且原图永不覆盖。真实在线执行尚未运行。",
    unverifiedCloudNeverMarkedLocalFree: true as const,
    realOnlineStatus: "NOT_RUN" as const,
  }),
  Object.freeze({
    opId: "local_inpaint" as const,
    label: "局部遮罩修改",
    cliCommand: null,
    supportedInGflow0124: false,
    supportLevel: "blocked_no_cli_mask" as const,
    supportLevelLabel: "CLI 无遮罩参数（强制校验守卫）",
    executionLocality: "unsupported_unverified" as const,
    executionLocalityLabel: FLOW_IMAGE_EDIT_LOCALITY_LABELS.unsupported_unverified,
    uploadsToCloud: false,
    quotaSource: "unsupported_blocked" as const,
    quotaSourceLabel: FLOW_IMAGE_EDIT_QUOTA_SOURCE_LABELS.unsupported_blocked,
    modelDisclosure: "gflow-cli 0.124.0 未提供 --mask / --region / --inpaint 参数",
    requiredFlags: [],
    verificationNote:
      "严禁用 image i2i 整图重画冒充局部编辑成功；外部或受控驱动提交局部编辑结果时，必须通过像素级遮罩差异校验（遮罩外越界变化即硬性拦截）。",
    unverifiedCloudNeverMarkedLocalFree: true as const,
    realOnlineStatus: "NOT_RUN" as const,
  }),
  Object.freeze({
    opId: "upscale" as const,
    label: "图片放大（2K / 4K / 8K）",
    cliCommand: "image upscale",
    supportedInGflow0124: true,
    supportLevel: "partial_contract_unverified_live" as const,
    supportLevelLabel: "契约已核对（4K/8K 需套餐核实）",
    executionLocality: "cloud_upload" as const,
    executionLocalityLabel: FLOW_IMAGE_EDIT_LOCALITY_LABELS.cloud_upload,
    uploadsToCloud: true,
    quotaSource: "zero_credit_image_limit" as const,
    quotaSourceLabel: "2K 当前官方 0 积分限次；4K/8K 为待核实云端操作",
    modelDisclosure: "Flow 云端放大（按平台媒体编号 MEDIA_ID 发起）",
    requiredFlags: ["MEDIA_ID", "--scale", "--out"],
    requiresPaidPlanNote: "2K 依官方说明当前为 0 积分限次；4K/8K 仅 Ultra 套餐且未在线核实，绝不计为本机免费。",
    verificationNote:
      "输出须校验分辨率确实高于或等于原图且二进制可解码；失败或取消绝不覆盖原图。真实在线放大尚未运行。",
    unverifiedCloudNeverMarkedLocalFree: true as const,
    realOnlineStatus: "NOT_RUN" as const,
  }),
  Object.freeze({
    opId: "extract_layers" as const,
    label: "图层提取（背景 + 透明前景）",
    cliCommand: "image layers",
    supportedInGflow0124: true,
    supportLevel: "partial_contract_unverified_live" as const,
    supportLevelLabel: "契约已核对（待核实云端费用与套餐）",
    executionLocality: "cloud_upload" as const,
    executionLocalityLabel: FLOW_IMAGE_EDIT_LOCALITY_LABELS.cloud_upload,
    uploadsToCloud: true,
    quotaSource: "unverified_cloud_op" as const,
    quotaSourceLabel: FLOW_IMAGE_EDIT_QUOTA_SOURCE_LABELS.unverified_cloud_op,
    modelDisclosure: "Flow 云端分层服务（b7qELb · 仅此子命令接受 --prompt）",
    requiredFlags: ["SOURCE", "--out-dir"],
    requiresPaidPlanNote: "CLI 契约标明 spends_credits=true，需要付费 Google AI 计划且实际扣量未核实，绝不可计为「本机免费」。",
    verificationNote:
      "提取结果须逐张验证每个 RGBA PNG 图层的魔数、CRC/zlib 解码性与尺寸一致性；真实在线提取尚未运行。",
    unverifiedCloudNeverMarkedLocalFree: true as const,
    realOnlineStatus: "NOT_RUN" as const,
  }),
  Object.freeze({
    opId: "export_svg" as const,
    label: "结构化分层 SVG 导出",
    cliCommand: "image svg",
    supportedInGflow0124: true,
    supportLevel: "partial_contract_unverified_live" as const,
    supportLevelLabel: "契约已核对（待核实云端费用 · 强制 XSS 净化）",
    executionLocality: "cloud_upload" as const,
    executionLocalityLabel: FLOW_IMAGE_EDIT_LOCALITY_LABELS.cloud_upload,
    uploadsToCloud: true,
    quotaSource: "unverified_cloud_op" as const,
    quotaSourceLabel: FLOW_IMAGE_EDIT_QUOTA_SOURCE_LABELS.unverified_cloud_op,
    modelDisclosure: "Flow 云端分层 SVG 服务（NY6MHc · 画幅 1:1/9:16/16:9/3:4/4:3）",
    requiredFlags: ["PROMPT", "--out-dir"],
    requiresPaidPlanNote: "CLI 契约标明 spends_credits=true，需要付费 Google AI 计划且实际扣量未核实，绝不可计为「本机免费」。",
    verificationNote:
      "提示词为位置参数（禁用 --prompt）；所有导出 SVG 写入前强制执行防脚本/XSS/外链安全净化，未通过即拒绝保存。真实在线导出尚未运行。",
    unverifiedCloudNeverMarkedLocalFree: true as const,
    realOnlineStatus: "NOT_RUN" as const,
  }),
  Object.freeze({
    opId: "svg_to_pptx" as const,
    label: "SVG 转可编辑 PPTX",
    cliCommand: "image pptx",
    supportedInGflow0124: true,
    supportLevel: "local_optional_dep" as const,
    supportLevelLabel: "纯本机转换（需可选依赖 python-pptx）",
    executionLocality: "local_only" as const,
    executionLocalityLabel: FLOW_IMAGE_EDIT_LOCALITY_LABELS.local_only,
    uploadsToCloud: false,
    quotaSource: "local_free" as const,
    quotaSourceLabel: FLOW_IMAGE_EDIT_QUOTA_SOURCE_LABELS.local_free,
    modelDisclosure: "不调用云端模型（CLI 标明 spends_credits=false）",
    requiredFlags: ["SVGS", "--out-file"],
    verificationNote:
      "唯一确认为纯本机零上传零积分的转换命令；输入 SVG 仍须先通过安全校验。",
    unverifiedCloudNeverMarkedLocalFree: true as const,
    realOnlineStatus: "NOT_RUN" as const,
  }),
]);

export function getFlowImageEditMatrixEntry(opId: FlowImageEditOpId): FlowImageEditMatrixEntry {
  const found = FLOW_IMAGE_EDIT_0_124_0_MATRIX.find((e) => e.opId === opId);
  if (!found) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `不支持的 Flow 图像编辑操作：${sanitizeDisplayText(opId, 48)}`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择矩阵中已登记的操作（reference_edit / local_inpaint / upscale / extract_layers / export_svg / svg_to_pptx）。",
    });
  }
  return found;
}

/**
 * 硬性诚实不变量：只有纯本机且零云端上传的操作才允许标记为「本机免费」。
 * 任何云端上传或待核实云端操作绝不可返回 true。
 */
export function isOpMarkedLocalFreeSafe(entry: Pick<FlowImageEditMatrixEntry, "executionLocality" | "uploadsToCloud" | "quotaSource">): boolean {
  if (entry.executionLocality !== "local_only") return false;
  if (entry.uploadsToCloud) return false;
  return entry.quotaSource === "local_free";
}

export interface BuildRealFlowImageEditArgvInput {
  opId: FlowImageEditOpId;
  prompt?: string;
  modelId?: string;
  aspect?: string;
  resolution?: string;
  scale?: string;
  sourceRef?: string;
  mediaId?: string;
  extraRefs?: readonly string[];
  outDir?: string;
  outFile?: string;
  profile?: string;
  project?: string;
  embedSvg?: boolean;
  provider?: string;
}

function assertCleanArg(value: string, fieldLabel: string): string {
  const trimmed = value.trim();
  if (!trimmed || SHELL_META_RE.test(trimmed)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `${fieldLabel}为空或包含非法控制字符/Shell 元字符。`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请提供合法的${fieldLabel}后重试。`,
    });
  }
  return trimmed;
}

/**
 * 按真实 gflow-cli 0.124.0 帮助契约构造图像编辑 argv，并强制经过 R03 assertFlowArgsMatchRealContract。
 * - local_inpaint：明确拒绝（0.124.0 无遮罩参数，严禁用 image i2i 冒充）。
 * - reference_edit：image i2i <PROMPT> --ref <FILE> --provider flow ...
 * - upscale：image upscale <MEDIA_ID> --scale <2k|4k|8k> --out <DIR> --json
 * - extract_layers：image layers <SOURCE> [--prompt <TEXT>] --out-dir <DIR> --json
 * - export_svg：image svg <PROMPT> [--image <SOURCE>] [--aspect ...] [--embed|--no-embed] --out-dir <DIR> --json
 * - svg_to_pptx：image pptx <SVG_FILE> --out-file <PPTX_FILE> --json
 */
export function buildRealFlowImageEditArgv(input: BuildRealFlowImageEditArgvInput): string[] {
  if (input.provider && input.provider.trim().toLowerCase() !== "flow") {
    throw new HubError({
      code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      message: `已拦截非 Flow 渠道（${sanitizeDisplayText(input.provider, 32)}）：严禁切换至 Gemini Developer API 或其他付费渠道。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "图像编辑必须锁定 Flow 渠道。",
    });
  }

  let argv: string[];

  switch (input.opId) {
    case "local_inpaint": {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "gflow-cli 0.124.0 未提供局部遮罩编辑参数（--mask/--region/--inpaint），已拒绝将 image i2i 整图重画冒充局部修改。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用支持显式遮罩校验的本地/受控编辑驱动，或由本人显式选择「连续改图（整图参考重画）」。",
      });
    }

    case "reference_edit": {
      const prompt = assertCleanArg(input.prompt ?? "", "编辑提示词");
      const sourceRef = assertCleanArg(input.sourceRef ?? "", "原图或上一版本路径");
      const modelArg = resolveRealGflowImageModelArg(input.modelId ?? "nano-banana");
      const aspect = (input.aspect ?? "1:1").trim();
      if (!REAL_ASPECT_SET.has(aspect)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `不支持的画幅比例「${sanitizeDisplayText(aspect, 24)}」。`,
          retryable: false,
          possibleCharge: false,
          nextAction: `请选择 gflow-cli 0.124.0 支持的比例：${FLOW_IMAGE_REAL_ASPECT_RATIOS.join(" / ")}。`,
        });
      }
      const outDir = assertCleanArg(input.outDir ?? "", "输出目录");
      argv = ["image", "i2i", prompt, "--ref", sourceRef];
      for (const extra of input.extraRefs ?? []) {
        if (extra.trim()) {
          argv.push("--ref", assertCleanArg(extra, "额外参考图路径"));
        }
      }
      argv.push("--provider", "flow", "--model", modelArg, "--aspect", aspect, "--count", "1", "--out", outDir);
      if (input.resolution) {
        const res = input.resolution.trim().toLowerCase();
        if (!REAL_RESOLUTION_SET.has(res)) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: `不支持的分辨率「${sanitizeDisplayText(input.resolution, 16)}」（0.124.0 仅支持 1k / 2k）。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请选择 1k 或 2k。",
          });
        }
        argv.push("--resolution", res);
      }
      if (input.project?.trim()) argv.push("--project", assertCleanArg(input.project, "Flow 项目标识"));
      if (input.profile?.trim()) argv.push("--profile", assertCleanArg(input.profile, "Flow 配置名"));
      argv.push("--json");
      break;
    }

    case "upscale": {
      const mediaId = assertCleanArg(input.mediaId ?? "", "平台媒体编号 MEDIA_ID");
      const scale = (input.scale ?? "2k").trim().toLowerCase();
      if (!REAL_UPSCALE_SCALE_SET.has(scale)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `不支持的放大倍率「${sanitizeDisplayText(input.scale ?? "", 16)}」（0.124.0 仅支持 2k / 4k / 8k）。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "请选择 2k（当前官方 0 积分限次）、4k 或 8k（需 Ultra 套餐）。",
        });
      }
      const outDir = assertCleanArg(input.outDir ?? "", "输出目录");
      argv = ["image", "upscale", mediaId, "--scale", scale, "--out", outDir];
      if (input.project?.trim()) argv.push("--project", assertCleanArg(input.project, "Flow 项目标识"));
      if (input.profile?.trim()) argv.push("--profile", assertCleanArg(input.profile, "Flow 配置名"));
      argv.push("--json");
      break;
    }

    case "extract_layers": {
      const source = assertCleanArg(input.sourceRef ?? input.mediaId ?? "", "分层源图路径或媒体编号");
      const outDir = assertCleanArg(input.outDir ?? "", "分层输出目录");
      argv = ["image", "layers", source];
      if (input.prompt?.trim()) {
        argv.push("--prompt", assertCleanArg(input.prompt, "分层提示词"));
      }
      argv.push("--out-dir", outDir);
      if (input.project?.trim()) argv.push("--project", assertCleanArg(input.project, "Flow 项目标识"));
      if (input.profile?.trim()) argv.push("--profile", assertCleanArg(input.profile, "Flow 配置名"));
      argv.push("--json");
      break;
    }

    case "export_svg": {
      const prompt = assertCleanArg(input.prompt ?? "", "SVG 导出提示词");
      const outDir = assertCleanArg(input.outDir ?? "", "SVG 输出目录");
      argv = ["image", "svg", prompt];
      if (input.aspect?.trim()) {
        const aspect = input.aspect.trim();
        if (!REAL_SVG_ASPECT_SET.has(aspect)) {
          throw new HubError({
            code: HUB_ERROR_CODES.INVALID_INPUT,
            message: `image svg 不支持画幅「${sanitizeDisplayText(aspect, 16)}」（0.124.0 仅支持 1:1 / 9:16 / 16:9 / 3:4 / 4:3）。`,
            retryable: false,
            possibleCharge: false,
            nextAction: "请将 SVG 画幅调整为受支持的值。",
          });
        }
        argv.push("--aspect", aspect);
      }
      if (input.sourceRef?.trim()) {
        argv.push("--image", assertCleanArg(input.sourceRef, "SVG 源图引用"));
      }
      for (const extra of input.extraRefs ?? []) {
        if (extra.trim()) {
          argv.push("--ref", assertCleanArg(extra, "SVG 参考图"));
        }
      }
      if (input.embedSvg === true) {
        argv.push("--embed");
      } else if (input.embedSvg === false) {
        argv.push("--no-embed");
      }
      argv.push("--out-dir", outDir);
      if (input.project?.trim()) argv.push("--project", assertCleanArg(input.project, "Flow 项目标识"));
      if (input.profile?.trim()) argv.push("--profile", assertCleanArg(input.profile, "Flow 配置名"));
      argv.push("--json");
      break;
    }

    case "svg_to_pptx": {
      const svgPath = assertCleanArg(input.sourceRef ?? "", "输入 SVG 文件路径");
      const outFile = assertCleanArg(input.outFile ?? "", "输出 PPTX 文件路径");
      argv = ["image", "pptx", svgPath, "--out-file", outFile, "--json"];
      break;
    }
  }

  // Hard guard against R03 verified 0.124.0 contract!
  assertFlowArgsMatchRealContract(argv);
  return argv;
}

/**
 * 严格的 SVG 安全净化与结构校验（复用 V14 inspectEditedImageBytes + 额外活跃脚本/外链拦截）。
 */
export function sanitizeAndValidateSvgOutput(bytes: Uint8Array): {
  ok: boolean;
  issues: string[];
  sha256: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  summary: string;
} {
  const base = inspectEditedImageBytes(bytes);
  const issues = [...base.issues];
  if (base.format !== "svg") {
    issues.push(`输出格式为 ${base.format}，不是合法 SVG 矢量文件。`);
  }
  const text = Buffer.from(bytes).toString("utf-8");
  for (const rule of EXTRA_UNSAFE_SVG_PATTERNS) {
    if (rule.pattern.test(text)) {
      issues.push(`SVG 安全校验未通过：${rule.reason}。`);
    }
  }
  const ok = base.ok && base.format === "svg" && issues.length === 0;
  return {
    ok,
    issues,
    sha256: base.sha256,
    sizeBytes: base.sizeBytes,
    width: base.width,
    height: base.height,
    summary: ok
      ? `SVG 安全净化校验通过（${base.width ?? "?"}×${base.height ?? "?"} · SHA-256 ${base.shortSha256}）。`
      : issues.join(" "),
  };
}

// --- Lightweight PNG RGBA decoder for genuine pixel-level local mask diff verification ---
function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export interface DecodedPngRgba {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export function decodePngRgbaPixels(bytes: Uint8Array): DecodedPngRgba | null {
  if (bytes.length < 33) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== sig[i]) return null;
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idats: Uint8Array[] = [];

  while (offset + 12 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 4);
    const len = view.getUint32(0, false);
    const type = Buffer.from(bytes.subarray(offset + 4, offset + 8)).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) return null;

    if (type === "IHDR" && len === 13) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset + dataStart, 13);
      width = dv.getUint32(0, false);
      height = dv.getUint32(4, false);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      interlace = bytes[dataStart + 12]!;
    } else if (type === "IDAT") {
      idats.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0 || idats.length === 0) {
    return null;
  }

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (bpp === 0) return null;

  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idats));
  } catch {
    return null;
  }

  const rowBytes = width * bpp;
  if (inflated.length !== height * (1 + rowBytes)) {
    return null;
  }

  const raw = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const f = inflated[y * (1 + rowBytes)]!;
    const srcStart = y * (1 + rowBytes) + 1;
    const dstStart = y * rowBytes;
    const prevStart = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const s = inflated[srcStart + x]!;
      const a = x >= bpp ? raw[dstStart + x - bpp]! : 0;
      const b = y > 0 ? raw[prevStart + x]! : 0;
      const c = y > 0 && x >= bpp ? raw[prevStart + x - bpp]! : 0;
      let val = s;
      if (f === 1) val = (s + a) & 0xff;
      else if (f === 2) val = (s + b) & 0xff;
      else if (f === 3) val = (s + ((a + b) >> 1)) & 0xff;
      else if (f === 4) val = (s + paethPredictor(a, b, c)) & 0xff;
      raw[dstStart + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    if (colorType === 6) {
      rgba[i * 4] = raw[i * 4]!;
      rgba[i * 4 + 1] = raw[i * 4 + 1]!;
      rgba[i * 4 + 2] = raw[i * 4 + 2]!;
      rgba[i * 4 + 3] = raw[i * 4 + 3]!;
    } else if (colorType === 2) {
      rgba[i * 4] = raw[i * 3]!;
      rgba[i * 4 + 1] = raw[i * 3 + 1]!;
      rgba[i * 4 + 2] = raw[i * 3 + 2]!;
      rgba[i * 4 + 3] = 255;
    } else if (colorType === 4) {
      const g = raw[i * 2]!;
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = raw[i * 2 + 1]!;
    } else {
      const g = raw[i]!;
      rgba[i * 4] = g;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = 255;
    }
  }

  return { width, height, rgba };
}

export interface LocalMaskVerifyResult {
  verified: boolean;
  actualEditScope: FlowImageEditActualScope;
  stats: FlowImageEditMaskDiffStats | null;
  reason: string;
}

/**
 * 局部编辑像素级遮罩差异校验：
 * - 若未提供遮罩区域或尺寸不一致，直接拒绝。
 * - 若遮罩外像素变化比例超过 maxOutsideChangeRatio（默认 0.005，即 0.5%），
 *   判定为 `full_image_redraw` 并返回 `verified: false`（硬性禁止冒充局部编辑）。
 * - 若遮罩内无任何变化，同样返回 `verified: false`。
 */
export function verifyLocalMaskEditDiff(params: {
  sourceBytes: Uint8Array;
  outputBytes: Uint8Array;
  maskRegion?: FlowImageEditMaskRegion;
  maskPngBytes?: Uint8Array;
  channelTolerance?: number;
  maxOutsideChangeRatio?: number;
}): LocalMaskVerifyResult {
  const src = decodePngRgbaPixels(params.sourceBytes);
  const out = decodePngRgbaPixels(params.outputBytes);
  if (!src || !out) {
    return {
      verified: false,
      actualEditScope: "full_image_redraw",
      stats: null,
      reason: "无法解码 PNG 像素用于局部遮罩差异校验，已拒绝将其标为局部编辑成功。",
    };
  }
  if (src.width !== out.width || src.height !== out.height) {
    return {
      verified: false,
      actualEditScope: "full_image_redraw",
      stats: null,
      reason: `局部编辑输出尺寸（${out.width}×${out.height}）与原图（${src.width}×${src.height}）不一致，无法证明局部修改边界。`,
    };
  }

  const tol = params.channelTolerance ?? 2;
  const maxOutsideRatio = params.maxOutsideChangeRatio ?? 0.005;

  let maskPng: DecodedPngRgba | null = null;
  if (params.maskPngBytes) {
    maskPng = decodePngRgbaPixels(params.maskPngBytes);
    if (!maskPng || maskPng.width !== src.width || maskPng.height !== src.height) {
      return {
        verified: false,
        actualEditScope: "full_image_redraw",
        stats: null,
        reason: "遮罩 PNG 无法解码或与原图尺寸不一致。",
      };
    }
  } else if (!params.maskRegion) {
    return {
      verified: false,
      actualEditScope: "full_image_redraw",
      stats: null,
      reason: "局部修改缺少显式遮罩区域（maskRegion 或 maskPngBytes），禁止无遮罩执行。",
    };
  }

  const region = params.maskRegion;
  let totalMaskPixels = 0;
  let totalOutsidePixels = 0;
  let changedPixelsInMask = 0;
  let changedPixelsOutsideMask = 0;

  for (let y = 0; y < src.height; y += 1) {
    for (let x = 0; x < src.width; x += 1) {
      const idx = (y * src.width + x) * 4;
      const inMask = maskPng
        ? maskPng.rgba[idx + 3]! > 0 &&
          (maskPng.rgba[idx]! > 127 || maskPng.rgba[idx + 1]! > 127 || maskPng.rgba[idx + 2]! > 127)
        : Boolean(
            region &&
              x >= region.x &&
              x < region.x + region.width &&
              y >= region.y &&
              y < region.y + region.height,
          );

      const dr = Math.abs(src.rgba[idx]! - out.rgba[idx]!);
      const dg = Math.abs(src.rgba[idx + 1]! - out.rgba[idx + 1]!);
      const db = Math.abs(src.rgba[idx + 2]! - out.rgba[idx + 2]!);
      const da = Math.abs(src.rgba[idx + 3]! - out.rgba[idx + 3]!);
      const changed = dr > tol || dg > tol || db > tol || da > tol;

      if (inMask) {
        totalMaskPixels += 1;
        if (changed) changedPixelsInMask += 1;
      } else {
        totalOutsidePixels += 1;
        if (changed) changedPixelsOutsideMask += 1;
      }
    }
  }

  if (totalMaskPixels === 0) {
    return {
      verified: false,
      actualEditScope: "full_image_redraw",
      stats: null,
      reason: "显式遮罩有效像素为空，无法执行局部修改。",
    };
  }

  const outsideChangeRatio =
    totalOutsidePixels > 0 ? changedPixelsOutsideMask / totalOutsidePixels : 0;

  const stats: FlowImageEditMaskDiffStats = {
    changedPixelsInMask,
    changedPixelsOutsideMask,
    totalMaskPixels,
    totalOutsidePixels,
    outsideChangeRatio: Number(outsideChangeRatio.toFixed(6)),
    maskVerified: false,
  };

  if (outsideChangeRatio > maxOutsideRatio) {
    return {
      verified: false,
      actualEditScope: "full_image_redraw",
      stats,
      reason: `检测到整图重画越界修改：遮罩外 ${changedPixelsOutsideMask}/${totalOutsidePixels} 像素（${(
        outsideChangeRatio * 100
      ).toFixed(2)}%）被改动，已硬性拒绝冒充局部编辑成功。`,
    };
  }

  if (changedPixelsInMask === 0) {
    return {
      verified: false,
      actualEditScope: "original",
      stats,
      reason: "遮罩区域内没有任何像素变化，未完成有效局部修改。",
    };
  }

  stats.maskVerified = true;
  return {
    verified: true,
    actualEditScope: "masked_local_verified",
    stats,
    reason: `已校验局部遮罩修改：遮罩内变更 ${changedPixelsInMask}/${totalMaskPixels} 像素，遮罩外变更 ${changedPixelsOutsideMask}/${totalOutsidePixels} 像素（${(
      outsideChangeRatio * 100
    ).toFixed(2)}% ≤ ${(maxOutsideRatio * 100).toFixed(2)}%）。`,
  };
}

// --- Persistent lineage schema (idempotent, outside src/storage/migrations.ts) ---
function resolveConnection(dbOrConn: HubDatabase | DatabaseSync): DatabaseSync {
  return "getConnection" in dbOrConn && typeof dbOrConn.getConnection === "function"
    ? dbOrConn.getConnection()
    : (dbOrConn as DatabaseSync);
}

export function ensureFlowImageEditR15Schema(dbOrConn: HubDatabase | DatabaseSync): void {
  const conn = resolveConnection(dbOrConn);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS flow_image_edit_r15_lineage (
      version_id TEXT PRIMARY KEY,
      lineage_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      version_number INTEGER NOT NULL,
      version_label TEXT NOT NULL,
      parent_version_id TEXT NULL,
      original_version_id TEXT NOT NULL,
      original_sha256 TEXT NOT NULL,
      output_sha256 TEXT NULL,
      op_id TEXT NOT NULL,
      actual_edit_scope TEXT NOT NULL,
      execution_locality TEXT NOT NULL,
      uploads_to_cloud INTEGER NOT NULL DEFAULT 0,
      model_id TEXT NOT NULL DEFAULT '',
      quota_source TEXT NOT NULL,
      status TEXT NOT NULL,
      relative_path TEXT NULL,
      extra_files_json TEXT NOT NULL DEFAULT '[]',
      format TEXT NULL,
      width INTEGER NULL,
      height INTEGER NULL,
      size_bytes INTEGER NULL,
      mask_diff_json TEXT NULL,
      error_code TEXT NULL,
      error_reason TEXT NULL,
      request_key TEXT NOT NULL,
      job_id TEXT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_flow_edit_r15_lineage
      ON flow_image_edit_r15_lineage (project_id, lineage_id, version_number ASC);

    CREATE INDEX IF NOT EXISTS idx_flow_edit_r15_reqkey
      ON flow_image_edit_r15_lineage (project_id, request_key);
  `);
}

interface StoredR15LineageRow {
  version_id: string;
  lineage_id: string;
  project_id: string;
  version_number: number;
  version_label: string;
  parent_version_id: string | null;
  original_version_id: string;
  original_sha256: string;
  output_sha256: string | null;
  op_id: FlowImageEditOpId | "original";
  actual_edit_scope: FlowImageEditActualScope;
  execution_locality: FlowImageEditLocality;
  uploads_to_cloud: number;
  model_id: string;
  quota_source: FlowImageEditQuotaSource;
  status: FlowImageEditLineageStatus;
  relative_path: string | null;
  extra_files_json: string;
  format: string | null;
  width: number | null;
  height: number | null;
  size_bytes: number | null;
  mask_diff_json: string | null;
  error_code: string | null;
  error_reason: string | null;
  request_key: string;
  job_id: string | null;
  created_at: string;
}

function mapLineageRow(row: StoredR15LineageRow): FlowImageEditLineageRecord {
  let extraFiles: FlowImageEditExtraFile[] = [];
  try {
    const parsed = JSON.parse(row.extra_files_json) as unknown;
    if (Array.isArray(parsed)) extraFiles = parsed as FlowImageEditExtraFile[];
  } catch {
    extraFiles = [];
  }
  let maskDiffStats: FlowImageEditMaskDiffStats | null = null;
  if (row.mask_diff_json) {
    try {
      maskDiffStats = JSON.parse(row.mask_diff_json) as FlowImageEditMaskDiffStats;
    } catch {
      maskDiffStats = null;
    }
  }
  return {
    versionId: row.version_id,
    lineageId: row.lineage_id,
    versionNumber: Number(row.version_number),
    versionLabel: row.version_label,
    parentVersionId: row.parent_version_id,
    originalVersionId: row.original_version_id,
    originalSha256: row.original_sha256,
    outputSha256: row.output_sha256,
    opId: row.op_id,
    actualEditScope: row.actual_edit_scope,
    actualEditScopeLabel: FLOW_IMAGE_EDIT_SCOPE_LABELS[row.actual_edit_scope] ?? row.actual_edit_scope,
    executionLocality: row.execution_locality,
    executionLocalityLabel: FLOW_IMAGE_EDIT_LOCALITY_LABELS[row.execution_locality] ?? row.execution_locality,
    uploadsToCloud: Boolean(row.uploads_to_cloud),
    modelId: row.model_id,
    quotaSource: row.quota_source,
    quotaSourceLabel: FLOW_IMAGE_EDIT_QUOTA_SOURCE_LABELS[row.quota_source] ?? row.quota_source,
    status: row.status,
    statusLabel: FLOW_IMAGE_EDIT_STATUS_LABELS[row.status] ?? row.status,
    relativePath: row.relative_path,
    extraFiles,
    format: row.format,
    width: row.width !== null ? Number(row.width) : null,
    height: row.height !== null ? Number(row.height) : null,
    sizeBytes: row.size_bytes !== null ? Number(row.size_bytes) : null,
    maskDiffStats,
    errorCode: row.error_code,
    errorReason: row.error_reason,
    requestKey: row.request_key,
    jobId: row.job_id,
    createdAt: row.created_at,
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function writeNewFileExclusiveAtomic(targetPath: string, bytes: Uint8Array): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "目标版本文件已存在，为保护不可变原图与历史版本已拒绝覆盖写入。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请使用新版本号或新输出文件名保存衍生版本。",
    });
  }
  const tmpPath = `${targetPath}.part-${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, bytes, { flag: "wx" });
    fs.linkSync(tmpPath, targetPath);
    fs.unlinkSync(tmpPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export interface FlowRealEditDriverInvocation {
  opId: FlowImageEditOpId;
  argv: string[];
  parentPath: string;
  parentSha256: string;
  prompt: string;
  modelId: string;
  aspect: string;
  scale?: string;
  maskRegion?: FlowImageEditMaskRegion;
  maskPngBytes?: Uint8Array;
  requestKey: string;
}

export interface FlowRealEditDriverOutput {
  outcome: "completed" | "failed" | "cancelled" | "outcome_unknown";
  bytes?: Uint8Array;
  layerFiles?: Array<{ role: string; fileName: string; bytes: Uint8Array }>;
  claimedActualScope?: FlowImageEditActualScope;
  remoteRef?: string | null;
  errorMessage?: string;
}

export interface FlowRealEditDriver {
  execute(invocation: FlowRealEditDriverInvocation): Promise<FlowRealEditDriverOutput>;
}

export interface FlowRealImageEditRunnerOptions {
  db: HubDatabase;
  outRootDir: string;
  driver?: FlowRealEditDriver | null;
  submissionGuard?: SubmissionGuardLedger;
  now?: () => Date;
}

export interface RegisterOriginalImageInput {
  projectId: string;
  sourceFilePath: string;
  lineageId?: string;
  modelId?: string;
  jobId?: string | null;
}

export interface RunRealFlowImageEditInput {
  projectId: string;
  parentVersionId: string;
  opId: FlowImageEditOpId;
  prompt: string;
  requestKey: string;
  modelId?: string;
  aspect?: string;
  resolution?: string;
  scale?: string;
  mediaId?: string;
  extraRefs?: readonly string[];
  maskRegion?: FlowImageEditMaskRegion;
  maskPngBytes?: Uint8Array;
  embedSvg?: boolean;
  provider?: string;
  jobId?: string | null;
  maxOutsideChangeRatio?: number;
}

export interface RunRealFlowImageEditResult {
  ok: boolean;
  record: FlowImageEditLineageRecord;
  originalUntouched: true;
  previousVersionsUntouched: true;
  resubmitBlocked: boolean;
  errorCode?: string;
  message: string;
}

export class FlowRealImageEditRunner {
  private readonly db: HubDatabase;
  private readonly outRootDir: string;
  private driver: FlowRealEditDriver | null;
  private readonly guard: SubmissionGuardLedger;
  private readonly now: () => Date;

  constructor(options: FlowRealImageEditRunnerOptions) {
    this.db = options.db;
    this.outRootDir = options.outRootDir;
    this.driver = options.driver ?? null;
    this.guard = options.submissionGuard ?? new SubmissionGuardLedger(options.db);
    this.now = options.now ?? (() => new Date());
    ensureFlowImageEditR15Schema(this.db);
  }

  setDriver(driver: FlowRealEditDriver | null): void {
    this.driver = driver;
  }

  private getRow(versionId: string): StoredR15LineageRow | undefined {
    return this.db
      .getConnection()
      .prepare("SELECT * FROM flow_image_edit_r15_lineage WHERE version_id = ?")
      .get(versionId) as unknown as StoredR15LineageRow | undefined;
  }

  private getByRequestKey(projectId: string, requestKey: string): StoredR15LineageRow | undefined {
    return this.db
      .getConnection()
      .prepare(
        "SELECT * FROM flow_image_edit_r15_lineage WHERE project_id = ? AND request_key = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(projectId, requestKey) as unknown as StoredR15LineageRow | undefined;
  }

  private nextVersionNumber(projectId: string, lineageId: string): number {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT COALESCE(MAX(version_number), 0) AS max_num FROM flow_image_edit_r15_lineage WHERE project_id = ? AND lineage_id = ?",
      )
      .get(projectId, lineageId) as { max_num: number };
    return Number(row.max_num) + 1;
  }

  private insertRecord(row: StoredR15LineageRow): FlowImageEditLineageRecord {
    this.db
      .getConnection()
      .prepare(
        `INSERT INTO flow_image_edit_r15_lineage (
          version_id, lineage_id, project_id, version_number, version_label,
          parent_version_id, original_version_id, original_sha256, output_sha256,
          op_id, actual_edit_scope, execution_locality, uploads_to_cloud,
          model_id, quota_source, status, relative_path, extra_files_json,
          format, width, height, size_bytes, mask_diff_json,
          error_code, error_reason, request_key, job_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.version_id,
        row.lineage_id,
        row.project_id,
        row.version_number,
        row.version_label,
        row.parent_version_id,
        row.original_version_id,
        row.original_sha256,
        row.output_sha256,
        row.op_id,
        row.actual_edit_scope,
        row.execution_locality,
        row.uploads_to_cloud,
        row.model_id,
        row.quota_source,
        row.status,
        row.relative_path,
        row.extra_files_json,
        row.format,
        row.width,
        row.height,
        row.size_bytes,
        row.mask_diff_json,
        row.error_code,
        row.error_reason,
        row.request_key,
        row.job_id,
        row.created_at,
      );
    return mapLineageRow(row);
  }

  /**
   * 登记不可变原图基线 v0（复制至受管版本目录，绝不修改源文件）。
   */
  registerOriginal(input: RegisterOriginalImageInput): FlowImageEditLineageRecord {
    const absSrc = path.resolve(input.sourceFilePath);
    if (!fs.existsSync(absSrc)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "原图文件不存在，无法建立不可变 v0 基线。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择有效的本地原图文件。",
      });
    }
    const bytes = fs.readFileSync(absSrc);
    const inspected = inspectEditedImageBytes(bytes);
    if (!inspected.ok || inspected.format === "unknown") {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `原图校验未通过：${inspected.summary}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择完整可解码的 PNG / JPEG / WebP 或安全 SVG。",
      });
    }

    const lineageId = input.lineageId?.trim() || `flin_${crypto.randomBytes(6).toString("hex")}`;
    const versionId = `fver_${crypto.randomBytes(6).toString("hex")}`;
    const ext = inspected.format === "jpeg" ? ".jpg" : `.${inspected.format}`;
    const relPath = `${lineageId}/v0-original${ext}`;
    const targetPath = path.join(this.outRootDir, relPath);
    writeNewFileExclusiveAtomic(targetPath, bytes);

    const nowIso = this.now().toISOString();
    return this.insertRecord({
      version_id: versionId,
      lineage_id: lineageId,
      project_id: input.projectId,
      version_number: 0,
      version_label: "v0",
      parent_version_id: null,
      original_version_id: versionId,
      original_sha256: inspected.sha256,
      output_sha256: inspected.sha256,
      op_id: "original",
      actual_edit_scope: "original",
      execution_locality: "local_only",
      uploads_to_cloud: 0,
      model_id: input.modelId ?? "original",
      quota_source: "local_free",
      status: "saved",
      relative_path: relPath,
      extra_files_json: "[]",
      format: inspected.format,
      width: inspected.width,
      height: inspected.height,
      size_bytes: inspected.sizeBytes,
      mask_diff_json: null,
      error_code: null,
      error_reason: null,
      request_key: `orig_${lineageId}`,
      job_id: input.jobId ?? null,
      created_at: nowIso,
    });
  }

  private assertFileMatchesSha(relPath: string, expectedSha: string, label: string): Uint8Array {
    const abs = path.join(this.outRootDir, relPath);
    const bytes = fs.readFileSync(abs);
    const actualSha = sha256Hex(bytes);
    if (actualSha !== expectedSha) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `${label}完整性异常（预期 ${expectedSha.slice(0, 12)}，实测 ${actualSha.slice(0, 12)}），已停止写入。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先核对本地原图与历史版本文件，不要覆盖恢复。",
      });
    }
    return bytes;
  }

  /**
   * R06 + 不可变原图 + 局部遮罩校验 + 非覆盖原子写入：
   * 执行连续改图、局部修改、放大、提层或导出 SVG。
   */
  async runEdit(input: RunRealFlowImageEditInput): Promise<RunRealFlowImageEditResult> {
    if (input.provider && input.provider.trim().toLowerCase() !== "flow") {
      throw new HubError({
        code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        message: `已拦截非 Flow 供应商（${sanitizeDisplayText(input.provider, 32)}），禁止切换 Gemini Developer API。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "图像编辑必须锁定 Flow 渠道。",
      });
    }

    const requestKey = input.requestKey.trim();
    if (!requestKey) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "缺少 requestKey，无法执行 R06 幂等防重保护。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请为本次编辑提供唯一 requestKey。",
      });
    }

    // R06 anti-resubmit check: if same requestKey is already outcome_unknown, HARD BLOCK!
    const existingByReq = this.getByRequestKey(input.projectId, requestKey);
    if (existingByReq && existingByReq.status === "outcome_unknown") {
      const mapped = mapLineageRow(existingByReq);
      return {
        ok: false,
        record: mapped,
        originalUntouched: true,
        previousVersionsUntouched: true,
        resubmitBlocked: true,
        errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: `R06 防重投守卫已拦截：请求 ${requestKey} 当前状态为「结果不明」，严禁盲目重投，请先核对原记录。`,
      };
    }

    const parentRow = this.getRow(input.parentVersionId);
    if (!parentRow || parentRow.project_id !== input.projectId || parentRow.status !== "saved" || !parentRow.relative_path) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "所选父版本不存在、尚未保存或不属于当前项目。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择已校验保存的原图或衍生版本（v0 / v1 / v2）继续编辑。",
      });
    }

    const originalRow = this.getRow(parentRow.original_version_id);
    if (!originalRow || !originalRow.relative_path) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "未能定位不可变原图基线 v0，已阻止编辑。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请重新登记有效原图。",
      });
    }

    // Verify both immutable v0 and selected parent file integrity BEFORE running edit
    this.assertFileMatchesSha(originalRow.relative_path, originalRow.original_sha256, "不可变原图 v0");
    const parentBytes = this.assertFileMatchesSha(
      parentRow.relative_path,
      parentRow.output_sha256 ?? parentRow.original_sha256,
      `父版本 ${parentRow.version_label}`,
    );

    const matrixEntry = getFlowImageEditMatrixEntry(input.opId);
    const modelId = input.modelId ?? (input.opId === "reference_edit" ? "nano-banana" : matrixEntry.cliCommand ?? "flow-edit");
    const effectiveQuotaSource: FlowImageEditQuotaSource =
      input.opId === "upscale" && (input.scale ?? "2k").toLowerCase() !== "2k"
        ? "unverified_cloud_op"
        : matrixEntry.quotaSource;

    // Never allow local_inpaint without explicit mask!
    if (input.opId === "local_inpaint" && !input.maskRegion && !input.maskPngBytes) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "局部修改必须提供显式遮罩区域（maskRegion 或 maskPngBytes），禁止无遮罩执行。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请绘制局部遮罩或改用「连续改图」。",
      });
    }

    // Build real 0.124.0 argv for CLI-backed ops (local_inpaint uses mask-verified driver path)
    const parentAbsPath = path.join(this.outRootDir, parentRow.relative_path);
    const stageOutDir = path.join(this.outRootDir, parentRow.lineage_id, "stage");
    const argv: string[] =
      input.opId === "local_inpaint"
        ? []
        : buildRealFlowImageEditArgv({
            opId: input.opId,
            prompt: input.prompt,
            modelId,
            aspect: input.aspect ?? "1:1",
            resolution: input.resolution,
            scale: input.scale,
            sourceRef: parentAbsPath,
            mediaId: input.mediaId ?? `media_${parentRow.version_id}`,
            extraRefs: input.extraRefs,
            outDir: stageOutDir,
            outFile: path.join(stageOutDir, "deck.pptx"),
            embedSvg: input.embedSvg,
            provider: input.provider,
          });

    if (!this.driver) {
      throw new HubError({
        code: HUB_ERROR_CODES.ADAPTER_UNAVAILABLE,
        message: "当前未注入真实 Flow 图像编辑执行驱动（线上执行尚未授权或未启用）。",
        retryable: false,
        possibleCharge: false,
        nextAction: "可先查看 real 0.124.0 支持矩阵与命令契约；禁止在无驱动时伪造成功。",
      });
    }

    const jobId = input.jobId?.trim() || `job_r15_${requestKey}`;
    const stepId = `edit_${input.opId}`;
    const nowIso = this.now().toISOString();
    const versionNumber = this.nextVersionNumber(input.projectId, parentRow.lineage_id);
    const versionLabel = `v${versionNumber}`;
    const versionId = `fver_${crypto.randomBytes(6).toString("hex")}`;

    // Durable R06 pre-submit commitment BEFORE invoking external driver
    this.guard.recordPreSubmitCommitment({
      jobId,
      stepId,
      projectId: input.projectId,
      requestKey,
      platform: "flow",
      submissionPhase: "outcome_unknown",
      evidenceSummary: `已固化编辑请求 ${requestKey}（${input.opId} · 基于 ${parentRow.version_label} -> ${versionLabel}），未确认完成前禁止重投。`,
      updatedAt: nowIso,
    });

    const driverOut = await this.driver.execute({
      opId: input.opId,
      argv,
      parentPath: parentAbsPath,
      parentSha256: parentRow.output_sha256 ?? parentRow.original_sha256,
      prompt: input.prompt,
      modelId,
      aspect: input.aspect ?? "1:1",
      scale: input.scale,
      maskRegion: input.maskRegion,
      maskPngBytes: input.maskPngBytes,
      requestKey,
    });

    // Re-verify immutable v0 untouched regardless of driver outcome
    this.assertFileMatchesSha(originalRow.relative_path, originalRow.original_sha256, "不可变原图 v0");

    if (driverOut.outcome === "outcome_unknown") {
      const rec = this.insertRecord({
        version_id: versionId,
        lineage_id: parentRow.lineage_id,
        project_id: input.projectId,
        version_number: versionNumber,
        version_label: versionLabel,
        parent_version_id: parentRow.version_id,
        original_version_id: originalRow.version_id,
        original_sha256: originalRow.original_sha256,
        output_sha256: null,
        op_id: input.opId,
        actual_edit_scope: input.opId === "local_inpaint" ? "full_image_redraw" : "full_image_redraw",
        execution_locality: matrixEntry.executionLocality,
        uploads_to_cloud: matrixEntry.uploadsToCloud ? 1 : 0,
        model_id: modelId,
        quota_source: effectiveQuotaSource,
        status: "outcome_unknown",
        relative_path: null,
        extra_files_json: "[]",
        format: null,
        width: null,
        height: null,
        size_bytes: null,
        mask_diff_json: null,
        error_code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        error_reason: sanitizeDisplayText(driverOut.errorMessage ?? "远端编辑回执中断，结果不明；已锁定防重投。", 220),
        request_key: requestKey,
        job_id: jobId,
        created_at: nowIso,
      });
      return {
        ok: false,
        record: rec,
        originalUntouched: true,
        previousVersionsUntouched: true,
        resubmitBlocked: true,
        errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: `编辑结果不明，已保留原图 ${originalRow.version_label} 与父版本 ${parentRow.version_label} 并启用 R06 锁定（严禁盲目重投）。`,
      };
    }

    if (driverOut.outcome === "failed" || driverOut.outcome === "cancelled") {
      this.guard.transitionLifecycle({
        jobId,
        stepId,
        submissionPhase: "unsubmitted",
        evidenceSummary: driverOut.outcome === "cancelled" ? "用户已取消，原图与旧版完好保留。" : "执行失败，原图与旧版完好保留。",
        updatedAt: nowIso,
      });
      const rec = this.insertRecord({
        version_id: versionId,
        lineage_id: parentRow.lineage_id,
        project_id: input.projectId,
        version_number: versionNumber,
        version_label: versionLabel,
        parent_version_id: parentRow.version_id,
        original_version_id: originalRow.version_id,
        original_sha256: originalRow.original_sha256,
        output_sha256: null,
        op_id: input.opId,
        actual_edit_scope: "original",
        execution_locality: matrixEntry.executionLocality,
        uploads_to_cloud: matrixEntry.uploadsToCloud ? 1 : 0,
        model_id: modelId,
        quota_source: effectiveQuotaSource,
        status: driverOut.outcome === "cancelled" ? "cancelled_preserved" : "failed_preserved",
        relative_path: null,
        extra_files_json: "[]",
        format: null,
        width: null,
        height: null,
        size_bytes: null,
        mask_diff_json: null,
        error_code: driverOut.outcome === "cancelled" ? "CANCELLED" : "EDIT_FAILED",
        error_reason: sanitizeDisplayText(driverOut.errorMessage ?? "编辑未完成，已保留原图与旧版。", 220),
        request_key: requestKey,
        job_id: jobId,
        created_at: nowIso,
      });
      return {
        ok: false,
        record: rec,
        originalUntouched: true,
        previousVersionsUntouched: true,
        resubmitBlocked: false,
        errorCode: rec.errorCode ?? undefined,
        message: `${rec.statusLabel}：${rec.errorReason}`,
      };
    }

    // --- Validation gates by operation type ---
    if (input.opId === "extract_layers") {
      const files = driverOut.layerFiles ?? [];
      if (files.length === 0) {
        const rec = this.recordFailurePreserved({
          versionId,
          parentRow,
          originalRow,
          versionNumber,
          versionLabel,
          opId: input.opId,
          executionLocality: matrixEntry.executionLocality,
          uploadsToCloud: matrixEntry.uploadsToCloud,
          modelId,
          quotaSource: effectiveQuotaSource,
          errorCode: "LAYERS_EMPTY",
          errorReason: "图层提取未返回任何有效 PNG 图层文件。",
          requestKey,
          jobId,
          stepId,
          nowIso,
        });
        return {
          ok: false,
          record: rec,
          originalUntouched: true,
          previousVersionsUntouched: true,
          resubmitBlocked: false,
          errorCode: "LAYERS_EMPTY",
          message: rec.errorReason ?? "图层提取失败。",
        };
      }

      const verifiedLayers: FlowImageEditExtraFile[] = [];
      for (let i = 0; i < files.length; i += 1) {
        const lf = files[i]!;
        const inspected = inspectEditedImageBytes(lf.bytes);
        if (!inspected.ok || inspected.format !== "png") {
          const rec = this.recordFailurePreserved({
            versionId,
            parentRow,
            originalRow,
            versionNumber,
            versionLabel,
            opId: input.opId,
            executionLocality: matrixEntry.executionLocality,
            uploadsToCloud: matrixEntry.uploadsToCloud,
            modelId,
            quotaSource: effectiveQuotaSource,
            errorCode: "LAYER_INVALID_PNG",
            errorReason: `图层 ${sanitizeDisplayText(lf.fileName, 48)} 校验未通过：${inspected.summary}`,
            requestKey,
            jobId,
            stepId,
            nowIso,
          });
          return {
            ok: false,
            record: rec,
            originalUntouched: true,
            previousVersionsUntouched: true,
            resubmitBlocked: false,
            errorCode: "LAYER_INVALID_PNG",
            message: rec.errorReason ?? "图层 PNG 校验失败。",
          };
        }
        const safeRole = lf.role.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || `layer_${i}`;
        const rel = `${parentRow.lineage_id}/${versionLabel}-layer-${i}-${safeRole}.png`;
        writeNewFileExclusiveAtomic(path.join(this.outRootDir, rel), lf.bytes);
        verifiedLayers.push({
          role: lf.role,
          relativePath: rel,
          sha256: inspected.sha256,
          format: inspected.format,
          width: inspected.width,
          height: inspected.height,
          sizeBytes: inspected.sizeBytes,
        });
      }

      this.guard.transitionLifecycle({
        jobId,
        stepId,
        submissionPhase: "saved",
        remoteRef: driverOut.remoteRef ?? null,
        evidenceSummary: `已校验保存 ${verifiedLayers.length} 个提取图层（原图 v0 完好保留）。`,
        updatedAt: nowIso,
      });

      const primary = verifiedLayers[0]!;
      const rec = this.insertRecord({
        version_id: versionId,
        lineage_id: parentRow.lineage_id,
        project_id: input.projectId,
        version_number: versionNumber,
        version_label: versionLabel,
        parent_version_id: parentRow.version_id,
        original_version_id: originalRow.version_id,
        original_sha256: originalRow.original_sha256,
        output_sha256: primary.sha256,
        op_id: input.opId,
        actual_edit_scope: "layer_extraction",
        execution_locality: matrixEntry.executionLocality,
        uploads_to_cloud: matrixEntry.uploadsToCloud ? 1 : 0,
        model_id: modelId,
        quota_source: effectiveQuotaSource,
        status: "saved",
        relative_path: primary.relativePath,
        extra_files_json: JSON.stringify(verifiedLayers),
        format: "png",
        width: primary.width,
        height: primary.height,
        size_bytes: primary.sizeBytes,
        mask_diff_json: null,
        error_code: null,
        error_reason: null,
        request_key: requestKey,
        job_id: jobId,
        created_at: nowIso,
      });
      return {
        ok: true,
        record: rec,
        originalUntouched: true,
        previousVersionsUntouched: true,
        resubmitBlocked: false,
        message: `图层提取已校验保存 ${versionLabel}（共 ${verifiedLayers.length} 个 PNG 图层，原图 v0 未改动）。`,
      };
    }

    const outBytes = driverOut.bytes;
    if (!outBytes || outBytes.byteLength === 0) {
      const rec = this.recordFailurePreserved({
        versionId,
        parentRow,
        originalRow,
        versionNumber,
        versionLabel,
        opId: input.opId,
        executionLocality: matrixEntry.executionLocality,
        uploadsToCloud: matrixEntry.uploadsToCloud,
        modelId,
        quotaSource: effectiveQuotaSource,
        errorCode: "EMPTY_OUTPUT",
        errorReason: "编辑输出为空字节，已保留原图与旧版。",
        requestKey,
        jobId,
        stepId,
        nowIso,
      });
      return {
        ok: false,
        record: rec,
        originalUntouched: true,
        previousVersionsUntouched: true,
        resubmitBlocked: false,
        errorCode: "EMPTY_OUTPUT",
        message: rec.errorReason ?? "输出为空。",
      };
    }

    // SVG export strict XSS sanitization
    if (input.opId === "export_svg") {
      const svgCheck = sanitizeAndValidateSvgOutput(outBytes);
      if (!svgCheck.ok) {
        const rec = this.recordFailurePreserved({
          versionId,
          parentRow,
          originalRow,
          versionNumber,
          versionLabel,
          opId: input.opId,
          executionLocality: matrixEntry.executionLocality,
          uploadsToCloud: matrixEntry.uploadsToCloud,
          modelId,
          quotaSource: effectiveQuotaSource,
          errorCode: "SVG_XSS_BLOCKED",
          errorReason: `SVG 导出被安全净化拦截：${svgCheck.summary}`,
          requestKey,
          jobId,
          stepId,
          nowIso,
        });
        return {
          ok: false,
          record: rec,
          originalUntouched: true,
          previousVersionsUntouched: true,
          resubmitBlocked: false,
          errorCode: "SVG_XSS_BLOCKED",
          message: rec.errorReason ?? "SVG 安全校验未通过。",
        };
      }
      const rel = `${parentRow.lineage_id}/${versionLabel}-export.svg`;
      writeNewFileExclusiveAtomic(path.join(this.outRootDir, rel), outBytes);
      this.guard.transitionLifecycle({
        jobId,
        stepId,
        submissionPhase: "saved",
        remoteRef: driverOut.remoteRef ?? null,
        evidenceSummary: `SVG 安全校验通过并保存为 ${versionLabel}（SHA-256 ${svgCheck.sha256.slice(0, 12)}）。`,
        updatedAt: nowIso,
      });
      const rec = this.insertRecord({
        version_id: versionId,
        lineage_id: parentRow.lineage_id,
        project_id: input.projectId,
        version_number: versionNumber,
        version_label: versionLabel,
        parent_version_id: parentRow.version_id,
        original_version_id: originalRow.version_id,
        original_sha256: originalRow.original_sha256,
        output_sha256: svgCheck.sha256,
        op_id: input.opId,
        actual_edit_scope: "svg_export",
        execution_locality: matrixEntry.executionLocality,
        uploads_to_cloud: matrixEntry.uploadsToCloud ? 1 : 0,
        model_id: modelId,
        quota_source: effectiveQuotaSource,
        status: "saved",
        relative_path: rel,
        extra_files_json: "[]",
        format: "svg",
        width: svgCheck.width,
        height: svgCheck.height,
        size_bytes: svgCheck.sizeBytes,
        mask_diff_json: null,
        error_code: null,
        error_reason: null,
        request_key: requestKey,
        job_id: jobId,
        created_at: nowIso,
      });
      return {
        ok: true,
        record: rec,
        originalUntouched: true,
        previousVersionsUntouched: true,
        resubmitBlocked: false,
        message: svgCheck.summary,
      };
    }

    // Binary image validation (reference_edit, local_inpaint, upscale)
    const inspected = inspectEditedImageBytes(outBytes);
    if (!inspected.ok || inspected.format === "unknown") {
      const rec = this.recordFailurePreserved({
        versionId,
        parentRow,
        originalRow,
        versionNumber,
        versionLabel,
        opId: input.opId,
        executionLocality: matrixEntry.executionLocality,
        uploadsToCloud: matrixEntry.uploadsToCloud,
        modelId,
        quotaSource: effectiveQuotaSource,
        errorCode: "INVALID_IMAGE_OUTPUT",
        errorReason: `输出图像校验未通过：${inspected.summary}`,
        requestKey,
        jobId,
        stepId,
        nowIso,
      });
      return {
        ok: false,
        record: rec,
        originalUntouched: true,
        previousVersionsUntouched: true,
        resubmitBlocked: false,
        errorCode: "INVALID_IMAGE_OUTPUT",
        message: rec.errorReason ?? "输出图像损坏。",
      };
    }

    let actualEditScope: FlowImageEditActualScope =
      input.opId === "upscale" ? "upscale" : input.opId === "svg_to_pptx" ? "local_convert" : "full_image_redraw";
    let maskDiffStats: FlowImageEditMaskDiffStats | null = null;

    // HARD GUARD: local_inpaint NEVER accepts full_image_redraw substitution!
    if (input.opId === "local_inpaint") {
      if (driverOut.claimedActualScope === "full_image_redraw") {
        const rec = this.recordRejectedFullRedraw({
          versionId,
          parentRow,
          originalRow,
          versionNumber,
          versionLabel,
          modelId,
          quotaSource: effectiveQuotaSource,
          maskDiffStats: null,
          reason: "驱动回报实际操作为整图重画（full_image_redraw），严禁冒充局部遮罩编辑成功。",
          requestKey,
          jobId,
          stepId,
          nowIso,
        });
        return {
          ok: false,
          record: rec,
          originalUntouched: true,
          previousVersionsUntouched: true,
          resubmitBlocked: false,
          errorCode: LOCAL_EDIT_FULL_REDRAW_REJECTED,
          message: rec.errorReason ?? "已拒绝整图重画冒充局部编辑。",
        };
      }

      const maskCheck = verifyLocalMaskEditDiff({
        sourceBytes: parentBytes,
        outputBytes: outBytes,
        maskRegion: input.maskRegion,
        maskPngBytes: input.maskPngBytes,
        maxOutsideChangeRatio: input.maxOutsideChangeRatio,
      });
      maskDiffStats = maskCheck.stats;
      if (!maskCheck.verified) {
        const rec = this.recordRejectedFullRedraw({
          versionId,
          parentRow,
          originalRow,
          versionNumber,
          versionLabel,
          modelId,
          quotaSource: effectiveQuotaSource,
          maskDiffStats,
          reason: maskCheck.reason,
          requestKey,
          jobId,
          stepId,
          nowIso,
        });
        return {
          ok: false,
          record: rec,
          originalUntouched: true,
          previousVersionsUntouched: true,
          resubmitBlocked: false,
          errorCode: LOCAL_EDIT_FULL_REDRAW_REJECTED,
          message: rec.errorReason ?? "局部遮罩差异校验未通过。",
        };
      }
      actualEditScope = "masked_local_verified";
    }

    // Upscale must not shrink dimensions
    if (
      input.opId === "upscale" &&
      parentRow.width !== null &&
      parentRow.height !== null &&
      inspected.width !== null &&
      inspected.height !== null &&
      (inspected.width < parentRow.width || inspected.height < parentRow.height)
    ) {
      const rec = this.recordFailurePreserved({
        versionId,
        parentRow,
        originalRow,
        versionNumber,
        versionLabel,
        opId: input.opId,
        executionLocality: matrixEntry.executionLocality,
        uploadsToCloud: matrixEntry.uploadsToCloud,
        modelId,
        quotaSource: effectiveQuotaSource,
        errorCode: "UPSCALE_DIMENSION_REGRESSION",
        errorReason: `放大结果尺寸（${inspected.width}×${inspected.height}）小于原图（${parentRow.width}×${parentRow.height}），已拒绝保存。`,
        requestKey,
        jobId,
        stepId,
        nowIso,
      });
      return {
        ok: false,
        record: rec,
        originalUntouched: true,
        previousVersionsUntouched: true,
        resubmitBlocked: false,
        errorCode: "UPSCALE_DIMENSION_REGRESSION",
        message: rec.errorReason ?? "放大尺寸异常。",
      };
    }

    // Non-overwrite atomic write of new version file
    const ext = inspected.format === "jpeg" ? ".jpg" : `.${inspected.format}`;
    const relPath = `${parentRow.lineage_id}/${versionLabel}-${input.opId}${ext}`;
    writeNewFileExclusiveAtomic(path.join(this.outRootDir, relPath), outBytes);

    // Final invariant verification: original v0 untouched
    this.assertFileMatchesSha(originalRow.relative_path, originalRow.original_sha256, "不可变原图 v0");

    this.guard.transitionLifecycle({
      jobId,
      stepId,
      submissionPhase: "saved",
      remoteRef: driverOut.remoteRef ?? null,
      evidenceSummary: `已保存 ${versionLabel}（${FLOW_IMAGE_EDIT_SCOPE_LABELS[actualEditScope]} · SHA-256 ${inspected.shortSha256}；原图 v0 未改动）。`,
      updatedAt: nowIso,
    });

    const rec = this.insertRecord({
      version_id: versionId,
      lineage_id: parentRow.lineage_id,
      project_id: input.projectId,
      version_number: versionNumber,
      version_label: versionLabel,
      parent_version_id: parentRow.version_id,
      original_version_id: originalRow.version_id,
      original_sha256: originalRow.original_sha256,
      output_sha256: inspected.sha256,
      op_id: input.opId,
      actual_edit_scope: actualEditScope,
      execution_locality: matrixEntry.executionLocality,
      uploads_to_cloud: matrixEntry.uploadsToCloud ? 1 : 0,
      model_id: modelId,
      quota_source: effectiveQuotaSource,
      status: "saved",
      relative_path: relPath,
      extra_files_json: "[]",
      format: inspected.format,
      width: inspected.width,
      height: inspected.height,
      size_bytes: inspected.sizeBytes,
      mask_diff_json: maskDiffStats ? JSON.stringify(maskDiffStats) : null,
      error_code: null,
      error_reason: null,
      request_key: requestKey,
      job_id: jobId,
      created_at: nowIso,
    });

    return {
      ok: true,
      record: rec,
      originalUntouched: true,
      previousVersionsUntouched: true,
      resubmitBlocked: false,
      message: `已校验保存 ${versionLabel}（${FLOW_IMAGE_EDIT_SCOPE_LABELS[actualEditScope]} · ${inspected.width ?? "?"}×${inspected.height ?? "?"} · SHA-256 ${inspected.shortSha256}；原图 v0 完好保留）。`,
    };
  }

  private recordFailurePreserved(params: {
    versionId: string;
    parentRow: StoredR15LineageRow;
    originalRow: StoredR15LineageRow;
    versionNumber: number;
    versionLabel: string;
    opId: FlowImageEditOpId;
    executionLocality: FlowImageEditLocality;
    uploadsToCloud: boolean;
    modelId: string;
    quotaSource: FlowImageEditQuotaSource;
    errorCode: string;
    errorReason: string;
    requestKey: string;
    jobId: string;
    stepId: string;
    nowIso: string;
  }): FlowImageEditLineageRecord {
    this.guard.transitionLifecycle({
      jobId: params.jobId,
      stepId: params.stepId,
      submissionPhase: "unsubmitted",
      evidenceSummary: params.errorReason,
      updatedAt: params.nowIso,
    });
    return this.insertRecord({
      version_id: params.versionId,
      lineage_id: params.parentRow.lineage_id,
      project_id: params.parentRow.project_id,
      version_number: params.versionNumber,
      version_label: params.versionLabel,
      parent_version_id: params.parentRow.version_id,
      original_version_id: params.originalRow.version_id,
      original_sha256: params.originalRow.original_sha256,
      output_sha256: null,
      op_id: params.opId,
      actual_edit_scope: "original",
      execution_locality: params.executionLocality,
      uploads_to_cloud: params.uploadsToCloud ? 1 : 0,
      model_id: params.modelId,
      quota_source: params.quotaSource,
      status: "failed_preserved",
      relative_path: null,
      extra_files_json: "[]",
      format: null,
      width: null,
      height: null,
      size_bytes: null,
      mask_diff_json: null,
      error_code: params.errorCode,
      error_reason: sanitizeDisplayText(params.errorReason, 260),
      request_key: params.requestKey,
      job_id: params.jobId,
      created_at: params.nowIso,
    });
  }

  private recordRejectedFullRedraw(params: {
    versionId: string;
    parentRow: StoredR15LineageRow;
    originalRow: StoredR15LineageRow;
    versionNumber: number;
    versionLabel: string;
    modelId: string;
    quotaSource: FlowImageEditQuotaSource;
    maskDiffStats: FlowImageEditMaskDiffStats | null;
    reason: string;
    requestKey: string;
    jobId: string;
    stepId: string;
    nowIso: string;
  }): FlowImageEditLineageRecord {
    this.guard.transitionLifecycle({
      jobId: params.jobId,
      stepId: params.stepId,
      submissionPhase: "unsubmitted",
      evidenceSummary: `已拦截整图重画冒充局部编辑：${params.reason}`,
      updatedAt: params.nowIso,
    });
    return this.insertRecord({
      version_id: params.versionId,
      lineage_id: params.parentRow.lineage_id,
      project_id: params.parentRow.project_id,
      version_number: params.versionNumber,
      version_label: params.versionLabel,
      parent_version_id: params.parentRow.version_id,
      original_version_id: params.originalRow.version_id,
      original_sha256: params.originalRow.original_sha256,
      output_sha256: null,
      op_id: "local_inpaint",
      actual_edit_scope: "full_image_redraw",
      execution_locality: "unsupported_unverified",
      uploads_to_cloud: 0,
      model_id: params.modelId,
      quota_source: params.quotaSource,
      status: "rejected_full_redraw",
      relative_path: null,
      extra_files_json: "[]",
      format: null,
      width: null,
      height: null,
      size_bytes: null,
      mask_diff_json: params.maskDiffStats ? JSON.stringify(params.maskDiffStats) : null,
      error_code: LOCAL_EDIT_FULL_REDRAW_REJECTED,
      error_reason: sanitizeDisplayText(params.reason, 260),
      request_key: params.requestKey,
      job_id: params.jobId,
      created_at: params.nowIso,
    });
  }

  /** 只读查询 requestKey 结果（绝不触发重新生成）。 */
  checkOutcomeByRequestKey(projectId: string, requestKey: string): FlowImageEditLineageRecord | null {
    const row = this.getByRequestKey(projectId, requestKey.trim());
    return row ? mapLineageRow(row) : null;
  }

  listLineage(projectId: string, lineageId?: string, limit = 30): FlowImageEditLineageRecord[] {
    const conn = this.db.getConnection();
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = lineageId?.trim()
      ? (conn
          .prepare(
            "SELECT * FROM flow_image_edit_r15_lineage WHERE project_id = ? AND lineage_id = ? ORDER BY version_number ASC LIMIT ?",
          )
          .all(projectId, lineageId.trim(), safeLimit) as unknown as StoredR15LineageRow[])
      : (conn
          .prepare(
            "SELECT * FROM flow_image_edit_r15_lineage WHERE project_id = ? ORDER BY created_at DESC, version_number DESC LIMIT ?",
          )
          .all(projectId, safeLimit) as unknown as StoredR15LineageRow[]);
    return rows.map(mapLineageRow);
  }

  buildMatrixSummary(projectId?: string | null): FlowImageEditMatrixSummary {
    const recentVersions = projectId ? this.listLineage(projectId, undefined, 20) : [];
    return {
      cliVersion: GFLOW_BASELINE_VERSION,
      entries: FLOW_IMAGE_EDIT_0_124_0_MATRIX.map((e) => ({
        ...e,
        requiredFlags: [...e.requiredFlags],
      })),
      unverifiedCloudNeverMarkedLocalFree: true,
      localEditRejectsFullRedraw: true,
      originalNeverOverwritten: true,
      r06AntiResubmitGuardActive: true,
      lastLineageCount: recentVersions.length,
      recentVersions,
      realOnlineStatus: "NOT_RUN",
      summaryNote:
        "已对照真实 gflow-cli 0.124.0 帮助契约列出图像编辑、局部遮罩守卫、放大、分层提取与 SVG 导出矩阵；未核实云端操作绝不计为本机免费，结果不明受防重投锁保护。",
    };
  }
}
