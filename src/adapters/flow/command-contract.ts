import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  FLOW_COMMAND_CONTRACT_STATUS_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type FlowCommandContractStatus,
  type FlowCommandContractSummary,
  type FlowContractActionCheck,
  type FlowContractActionStatus,
  type FlowContractBlockedEntry,
} from "../../shared/index.js";
import { GFLOW_BASELINE_VERSION, GFLOW_DEFAULT_TIMEOUT_MS, GFLOW_TOOL_NAME } from "./constants.js";
import type { FlowExecutableProbeResult } from "./types.js";

const MAX_HELP_OUTPUT_BYTES = 2 * 1024 * 1024;
const SEMVER_RE = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/;
const SHELL_META_RE = /(?:[;&|`$<>]|\r|\n|\u0000)/;
const OUTPUT_FORMAT_VALUES = new Set(["id", "json", "table"]);

export const FLOW_HELP_ONLY_DISCLAIMER =
  "帮助契约核对仅证明本地 CLI 暴露对应命令与参数，绝不代表已登录、账号可用、额度充足或可线上执行。检查过程零登录、零上传、零生成、零修改日常配置。";

export type FlowContractGroup = "auth" | "credits" | "image" | "video" | "data" | "media" | "scene";

export interface FlowContractCommandSpec {
  readonly actionId: string;
  readonly label: string;
  readonly group: FlowContractGroup;
  readonly path: readonly string[];
  readonly spendsCredits: boolean;
  readonly expectedFlags: readonly string[];
  readonly forbiddenFlags?: readonly string[];
  readonly allowedChoices?: Readonly<Record<string, readonly string[]>>;
  readonly notes: string;
}

/**
 * 基于真实未登录隔离版 gflow-cli v0.124.0（`--help --json`, schema=1, 共 105 条命令）
 * 核对生成的权威命令契约。
 */
export const GFLOW_0_124_0_CONTRACT: Readonly<{
  toolName: string;
  version: string;
  schemaVersion: number;
  commands: readonly FlowContractCommandSpec[];
}> = Object.freeze({
  toolName: GFLOW_TOOL_NAME,
  version: GFLOW_BASELINE_VERSION,
  schemaVersion: 1,
  commands: Object.freeze<readonly FlowContractCommandSpec[]>([
    // --- auth ---
    {
      actionId: "auth.login",
      label: "账号登录（交互式）",
      group: "auth",
      path: ["auth", "login"],
      spendsCredits: false,
      expectedFlags: ["--profile", "--browser", "--account", "--music"],
      notes: "由本人在独立浏览器完成登录；契约检查绝不调用。",
    },
    {
      actionId: "auth.status",
      label: "登录会话状态探测",
      group: "auth",
      path: ["auth", "status"],
      spendsCredits: false,
      expectedFlags: ["--profile"],
      forbiddenFlags: ["--json", "-o", "--output"],
      notes: "实测 v0.124.0 无 --json 参数（仅支持 --profile），输出为文本，需与 0.2 旧调用区分。",
    },
    {
      actionId: "auth.list",
      label: "已保存配置列表",
      group: "auth",
      path: ["auth", "list"],
      spendsCredits: false,
      expectedFlags: ["-o", "--output", "--json"],
      notes: "只读列出隔离目录内的 profile。",
    },
    {
      actionId: "auth.renew",
      label: "会话无头续期",
      group: "auth",
      path: ["auth", "renew"],
      spendsCredits: false,
      expectedFlags: ["--profile", "--all", "-o", "--output", "--json"],
      notes: "会拉起无头浏览器，不属于只读状态探测白名单。",
    },
    // --- credits ---
    {
      actionId: "credits.user",
      label: "单账号 Flow 总积分查询",
      group: "credits",
      path: ["credits", "user"],
      spendsCredits: false,
      expectedFlags: ["--profile", "--refresh", "-o", "--output", "--json"],
      notes: "仅返回总量 credits；flow.google.com 不返回分池余额，禁止把总量冒充每日/月度分池。",
    },
    {
      actionId: "credits.list",
      label: "全部账号 Flow 总积分列表",
      group: "credits",
      path: ["credits", "list"],
      spendsCredits: false,
      expectedFlags: ["--refresh", "-o", "--output", "--json"],
      notes: "只读查询所有 profile，禁止自动传入 --refresh。",
    },
    // --- image ---
    {
      actionId: "image.upload",
      label: "上传本地参考图",
      group: "image",
      path: ["image", "upload"],
      spendsCredits: false,
      expectedFlags: ["--project", "--profile", "--transport", "-o", "--output", "--json"],
      notes: "参数 PATH 为位置参数；上传会写入云端项目，需用户授权。",
    },
    {
      actionId: "image.t2i",
      label: "文字生图",
      group: "image",
      path: ["image", "t2i"],
      spendsCredits: true,
      expectedFlags: [
        "--provider",
        "--model",
        "--aspect",
        "-n",
        "--count",
        "--out",
        "--out-file",
        "--profile",
        "--project",
        "--transport",
        "-o",
        "--output",
        "--json",
        "--resolution",
      ],
      forbiddenFlags: ["--max-credits", "--no-max-credits", "--pool", "--item-index", "--idempotency-key", "--prompt"],
      allowedChoices: {
        "--provider": ["flow", "gemini"],
        "--model": ["nano2", "nano21", "nano2.1", "nano-2.1", "nano2-lite", "nano3", "nano-3"],
        "--resolution": ["1k", "2k"],
      },
      notes: "无 --max-credits；提示词为位置参数；必须锁定 --provider flow（禁止 gemini）。",
    },
    {
      actionId: "image.i2i",
      label: "参考图生图/改图",
      group: "image",
      path: ["image", "i2i"],
      spendsCredits: true,
      expectedFlags: [
        "--ref",
        "--provider",
        "--model",
        "--aspect",
        "-n",
        "--count",
        "--out",
        "--out-file",
        "--profile",
        "--project",
        "--transport",
        "-o",
        "--output",
        "--json",
        "--resolution",
      ],
      forbiddenFlags: ["--max-credits", "--no-max-credits", "--pool", "--item-index", "--idempotency-key", "--prompt"],
      allowedChoices: {
        "--provider": ["flow", "gemini"],
        "--model": ["nano2", "nano21", "nano2.1", "nano-2.1", "nano2-lite", "nano3", "nano-3"],
        "--resolution": ["1k", "2k"],
      },
      notes: "无 --max-credits；提示词为位置参数；必须锁定 --provider flow（禁止 gemini）。",
    },
    {
      actionId: "image.upscale",
      label: "图片放大（2K/4K/8K）",
      group: "image",
      path: ["image", "upscale"],
      spendsCredits: true,
      expectedFlags: ["--scale", "--out", "--project", "--profile", "--transport", "-o", "--output", "--json"],
      forbiddenFlags: ["--max-credits", "--pool", "--item-index", "--idempotency-key"],
      notes: "2K 官方当前为 0 积分，4K/8K 仅 Ultra 订阅可用；无 --max-credits。",
    },
    {
      actionId: "image.layers",
      label: "图片分层提取",
      group: "image",
      path: ["image", "layers"],
      spendsCredits: true,
      expectedFlags: ["--prompt", "--project", "--out-dir", "--profile", "--browser-visibility", "-o", "--output", "--json"],
      forbiddenFlags: ["--max-credits", "--pool", "--item-index", "--idempotency-key"],
      notes: "仅 image layers 接受 --prompt 选项；需要付费 Google AI 计划。",
    },
    {
      actionId: "image.svg",
      label: "结构化分层 SVG 生成",
      group: "image",
      path: ["image", "svg"],
      spendsCredits: true,
      expectedFlags: ["--aspect", "--image", "--ref", "--embed", "--no-embed", "--project", "--out-dir", "--profile", "-o", "--output", "--json"],
      forbiddenFlags: ["--max-credits", "--pool", "--item-index", "--idempotency-key", "--prompt"],
      notes: "提示词为位置参数；需要付费 Google AI 计划。",
    },
    {
      actionId: "image.pptx",
      label: "本地 SVG 转 PPTX（离线免费）",
      group: "image",
      path: ["image", "pptx"],
      spendsCredits: false,
      expectedFlags: ["--out-file", "-o", "--output", "--json"],
      notes: "纯本地转换，不联网不耗积分；需可选依赖 python-pptx。",
    },
    // --- video ---
    {
      actionId: "video.t2v",
      label: "文字生视频",
      group: "video",
      path: ["video", "t2v"],
      spendsCredits: true,
      expectedFlags: [
        "--aspect",
        "--model",
        "--duration",
        "--resolution",
        "--count",
        "--profile",
        "--max-credits",
        "--no-max-credits",
        "--project",
        "--out-dir",
        "--out-file",
        "-o",
        "--output",
        "--json",
      ],
      forbiddenFlags: ["--provider", "--pool", "--item-index", "--idempotency-key", "--prompt", "--input-mode"],
      allowedChoices: {
        "--aspect": ["9:16", "16:9"],
        "--model": ["omni-1.2-flash", "omni-1.2", "veo-lite", "veo-lite-lp"],
        "--resolution": ["360p", "720p"],
      },
      notes: "支持 --max-credits；提示词为位置参数；无 --provider；分辨率仅 360p/720p，画幅仅 9:16/16:9。",
    },
    {
      actionId: "video.i2v",
      label: "图片/首尾帧生视频",
      group: "video",
      path: ["video", "i2v"],
      spendsCredits: true,
      expectedFlags: [
        "--initial-frame",
        "-i",
        "--end-frame",
        "-e",
        "--aspect",
        "--model",
        "--duration",
        "--resolution",
        "--count",
        "--profile",
        "--max-credits",
        "--no-max-credits",
        "--project",
        "--out-dir",
        "--out-file",
        "-o",
        "--output",
        "--json",
      ],
      forbiddenFlags: [
        "--provider",
        "--pool",
        "--item-index",
        "--idempotency-key",
        "--prompt",
        "--start-frame",
        "--input-mode",
      ],
      allowedChoices: {
        "--aspect": ["9:16", "16:9"],
        "--model": ["omni-1.2-flash", "omni-1.2", "veo-lite", "veo-lite-lp"],
        "--resolution": ["360p", "720p"],
      },
      notes: "首帧使用 --initial-frame（不是 --start-frame），尾帧使用 --end-frame；无 --input-mode。",
    },
    {
      actionId: "video.r2v",
      label: "参考素材生视频",
      group: "video",
      path: ["video", "r2v"],
      spendsCredits: true,
      expectedFlags: [
        "--ref",
        "--aspect",
        "--model",
        "--duration",
        "--resolution",
        "--count",
        "--profile",
        "--max-credits",
        "--no-max-credits",
        "--project",
        "--out-dir",
        "--out-file",
        "-o",
        "--output",
        "--json",
      ],
      forbiddenFlags: ["--provider", "--pool", "--item-index", "--idempotency-key", "--prompt", "--input-mode"],
      allowedChoices: {
        "--aspect": ["9:16", "16:9"],
        "--model": ["omni-1.2-flash", "omni-1.2", "veo-lite", "veo-lite-lp"],
        "--resolution": ["360p", "720p"],
      },
      notes: "多图参考独立走 video r2v，不支持 0.2 虚构的 --input-mode reference_assets。",
    },
    {
      actionId: "video.edit",
      label: "视频编辑（改片）",
      group: "video",
      path: ["video", "edit"],
      spendsCredits: true,
      expectedFlags: [
        "--ref",
        "--model",
        "--aspect",
        "--resolution",
        "--count",
        "-n",
        "--profile",
        "--max-credits",
        "--no-max-credits",
        "--project",
        "--out-dir",
        "--out-file",
        "-o",
        "--output",
        "--json",
      ],
      forbiddenFlags: ["--provider", "--source", "--prompt", "--pool", "--item-index", "--idempotency-key"],
      allowedChoices: {
        "--model": ["omni-1.2", "omni-1.2-flash"],
        "--aspect": ["9:16", "16:9"],
        "--resolution": ["360p", "720p"],
      },
      notes: "SOURCE 与 PROMPT 为位置参数；仅限 omni-1.2 / omni-1.2-flash。",
    },
    {
      actionId: "video.extend",
      label: "视频续写（延长）",
      group: "video",
      path: ["video", "extend"],
      spendsCredits: true,
      expectedFlags: [
        "--aspect",
        "--duration",
        "--ref",
        "--segments",
        "-n",
        "--out-file",
        "--project",
        "--scene",
        "--resume-from",
        "--dry-run",
        "--profile",
        "--max-credits",
        "--no-max-credits",
        "-o",
        "--output",
        "--json",
      ],
      forbiddenFlags: [
        "--provider",
        "--source",
        "--model",
        "--resolution",
        "--count",
        "--prompt",
        "--pool",
        "--item-index",
        "--idempotency-key",
      ],
      notes: "实测无 --provider/--source/--model/--resolution/--count/--prompt；SOURCE 与 PROMPTS 为位置参数。",
    },
    {
      actionId: "video.upscale",
      label: "视频放大（4K/1080p/720p/270p）",
      group: "video",
      path: ["video", "upscale"],
      spendsCredits: true,
      expectedFlags: ["--scale", "--out", "--project", "--profile", "--browser-visibility", "-o", "--output", "--json"],
      allowedChoices: {
        "--scale": ["4k", "1080p", "720p", "270p"],
      },
      notes: "仅 4K Ultra 耗积分；1080p/720p/270p 为 0 积分。",
    },
    {
      actionId: "video.assemble",
      label: "本地视频与音轨拼接（离线免费）",
      group: "video",
      path: ["video", "assemble"],
      spendsCredits: false,
      expectedFlags: ["--music", "--voiceover", "--out-file", "--profile", "-o", "--output", "--json"],
      notes: "纯本地合成，不耗 Flow 积分。",
    },
    // --- scene ---
    {
      actionId: "scene.create",
      label: "Flow 场景编排（Add Clip）",
      group: "scene",
      path: ["scene", "create"],
      spendsCredits: false,
      expectedFlags: ["--project", "--out-file", "--force", "--profile", "-o", "--output", "--json"],
      notes: "位于顶层 scene 命令组（不是 video scene）；服务端编排不扣积分。",
    },
    {
      actionId: "scene.show",
      label: "读取 Flow 场景信息",
      group: "scene",
      path: ["scene", "show"],
      spendsCredits: false,
      expectedFlags: ["--scene", "--project", "--profile", "-o", "--output", "--json"],
      notes: "只读查询场景镜头顺序与裁剪。",
    },
    // --- data ---
    {
      actionId: "data.media",
      label: "查询媒体元数据与状态",
      group: "data",
      path: ["data", "media"],
      spendsCredits: false,
      expectedFlags: ["--profile", "--check", "-o", "--output", "--json"],
      notes: "替代 0.2 虚构的 media status；传 --check 可只读核对生成状态（别名 generations show）。",
    },
    {
      actionId: "data.download",
      label: "补下载已生成视频（仅视频）",
      group: "data",
      path: ["data", "download"],
      spendsCredits: false,
      expectedFlags: ["--out", "--profile", "-o", "--output", "--json"],
      notes: "替代 0.2 虚构的 media download；仅支持视频 media_id，图片会直接退出 11（别名 download）。",
    },
    {
      actionId: "data.list.images",
      label: "浏览本地图片记录",
      group: "data",
      path: ["data", "list", "images"],
      spendsCredits: false,
      expectedFlags: ["--profile", "--limit", "--offset", "--all-copies", "-o", "--output", "--json"],
      notes: "只读读取本地 provenance 库。",
    },
    {
      actionId: "data.list.videos",
      label: "浏览本地视频记录",
      group: "data",
      path: ["data", "list", "videos"],
      spendsCredits: false,
      expectedFlags: ["--profile", "--limit", "--offset", "--all-copies", "-o", "--output", "--json"],
      notes: "只读读取本地 provenance 库。",
    },
    {
      actionId: "data.usage",
      label: "本机 24 小时图片生成计数",
      group: "data",
      path: ["data", "usage"],
      spendsCredits: false,
      expectedFlags: ["--profile", "-o", "--output", "--json"],
      notes: "仅反映本机 gflow 生成计数，不代表跨设备官方剩余配额。",
    },
    // --- media ---
    {
      actionId: "media.trash",
      label: "移入回收站",
      group: "media",
      path: ["media", "trash"],
      spendsCredits: false,
      expectedFlags: ["--project", "--profile", "-y", "--yes", "-o", "--output", "--json"],
      notes: "gflow media 组仅含 trash 与 restore，不含 status 或 download。",
    },
    {
      actionId: "media.restore",
      label: "从回收站恢复",
      group: "media",
      path: ["media", "restore"],
      spendsCredits: false,
      expectedFlags: ["--project", "--profile", "-o", "--output", "--json"],
      notes: "gflow media 组仅含 trash 与 restore，不含 status 或 download。",
    },
  ]),
});

/**
 * 0.2 中虚构/上游 v0.124.0 不存在的命令清单（运行时硬性拦截）。
 */
export const FORBIDDEN_FAKE_FLOW_COMMANDS: readonly FlowContractBlockedEntry[] = Object.freeze([
  {
    kind: "command",
    token: "image quote",
    reason: "gflow-cli 0.124.0 不存在 image quote 子命令（0.2 虚构）。",
    replacement: "图片按模型每日限次计量，无法通过 CLI 报价；请依据官方限次规则与本机 data usage 记录展示。",
  },
  {
    kind: "command",
    token: "video quote",
    reason: "gflow-cli 0.124.0 不存在 video quote 子命令（0.2 虚构）。",
    replacement: "仅在支持的视频生成命令上使用 --max-credits 由提交前报价守卫拦截（超限退出 45）。",
  },
  {
    kind: "command",
    token: "media status",
    reason: "gflow-cli 0.124.0 的 media 命令组仅含 trash / restore，不存在 media status。",
    replacement: "改用 gflow data media <MEDIA_ID> --check --json（别名 generations show）。",
  },
  {
    kind: "command",
    token: "media download",
    reason: "gflow-cli 0.124.0 的 media 命令组不存在 media download。",
    replacement: "仅视频补下载改用 gflow data download <MEDIA_ID> --out <DIR> --json（图片不支持）。",
  },
  {
    kind: "command",
    token: "video status",
    reason: "gflow-cli 0.124.0 不存在 video status 子命令（0.2 虚构）。",
    replacement: "改用 gflow data media <MEDIA_ID> --check --json 查询原媒体状态。",
  },
  {
    kind: "command",
    token: "video scene",
    reason: "gflow-cli 0.124.0 中 scene 为顶层命令组，不存在 video scene。",
    replacement: "改用顶层 gflow scene create / gflow scene show。",
  },
]);

/**
 * 0.2 中虚构/错配的参数清单（运行时硬性拦截）。
 */
export const FORBIDDEN_FAKE_FLOW_FLAGS: readonly FlowContractBlockedEntry[] = Object.freeze([
  {
    kind: "flag",
    token: "--pool",
    scope: "*",
    reason: "gflow-cli 0.124.0 没有任何命令支持 --pool（Flow 总余额无法按 CLI 参数分池）。",
    replacement: "在 Hub 内部账本记录授权池；不得向 gflow CLI 传 --pool。",
  },
  {
    kind: "flag",
    token: "--item-index",
    scope: "*",
    reason: "gflow-cli 0.124.0 没有任何命令支持 --item-index（0.2 虚构）。",
    replacement: "逐项编号仅保留在 Hub 任务账本内部。",
  },
  {
    kind: "flag",
    token: "--idempotency-key",
    scope: "*",
    reason: "gflow-cli 0.124.0 没有任何命令支持 --idempotency-key（0.2 虚构）。",
    replacement: "可使用顶层 gflow request-key -- <CMD> 生成本地请求键（不保证平台去重）。",
  },
  {
    kind: "flag",
    token: "--max-credits",
    scope: "image",
    reason: "gflow-cli 0.124.0 的全部 image 子命令均不接受 --max-credits（仅 video 生成命令支持）。",
    replacement: "图片按模型限次管理，移除 image 命令上的 --max-credits / --no-max-credits。",
  },
  {
    kind: "flag",
    token: "--json",
    scope: "auth status",
    reason: "gflow-cli 0.124.0 的 auth status 仅接受 --profile，不支持 --json。",
    replacement: "后续 R13/R14 适配改为解析 auth status 文本输出或使用 auth list --json。",
  },
  {
    kind: "flag",
    token: "--start-frame",
    scope: "video i2v",
    reason: "gflow-cli 0.124.0 不存在 --start-frame。",
    replacement: "改用 --initial-frame / -i（尾帧用 --end-frame / -e）。",
  },
  {
    kind: "flag",
    token: "--input-mode",
    scope: "video",
    reason: "gflow-cli 0.124.0 不存在 --input-mode 参数。",
    replacement: "按模式分别路由到 video t2v / video i2v / video r2v。",
  },
  {
    kind: "flag",
    token: "--provider",
    scope: "video",
    reason: "gflow-cli 0.124.0 的 video 命令组不接受 --provider。",
    replacement: "移除 video 命令上的 --provider；仅 image t2i/i2i 传 --provider flow。",
  },
  {
    kind: "flag",
    token: "--prompt",
    scope: "image t2i / image i2i / video t2v / video i2v / video r2v / video edit / video extend",
    reason: "gflow-cli 0.124.0 中仅 image layers 接受 --prompt，其余生成命令使用位置参数。",
    replacement: "将提示词作为位置参数传入（严禁放在选项 --prompt 后）。",
  },
]);

/**
 * 0.2 未迁改前仍存在的虚拟/旧契约动作提示，确保两端透明告知「哪些动作现在不能执行」。
 */
const LEGACY_0_2_UNEXECUTED_ACTIONS: readonly FlowContractActionCheck[] = Object.freeze([
  {
    actionId: "legacy.image_quote",
    label: "图片 CLI 报价（0.2 旧调用 image quote）",
    group: "image",
    status: "unsupported_by_cli",
    commandPath: "image quote",
    reason: "gflow-cli 0.124.0 不存在 image quote；已拦截，不能执行。",
    spendsCredits: false,
    contractNotes: "改用官方图片按模型每日限次规则与本机 data usage 提示。",
  },
  {
    actionId: "legacy.video_quote",
    label: "视频 CLI 报价（0.2 旧调用 video quote）",
    group: "video",
    status: "unsupported_by_cli",
    commandPath: "video quote",
    reason: "gflow-cli 0.124.0 不存在 video quote；已拦截，不能执行。",
    spendsCredits: false,
    contractNotes: "须在 video 生成命令通过 --max-credits 做提交前拦截（待 R16/R17 迁改）。",
  },
  {
    actionId: "legacy.media_status",
    label: "媒体状态查询（0.2 旧调用 media status）",
    group: "media",
    status: "unsupported_by_cli",
    commandPath: "media status",
    reason: "gflow-cli 0.124.0 的 media 命令组仅含 trash/restore，不存在 media status；已拦截。",
    spendsCredits: false,
    contractNotes: "须改为 data media <MEDIA_ID> --check --json。",
  },
  {
    actionId: "legacy.media_download",
    label: "媒体补下载（0.2 旧调用 media download）",
    group: "media",
    status: "unsupported_by_cli",
    commandPath: "media download",
    reason: "gflow-cli 0.124.0 不存在 media download；且真实 data download 仅支持视频，不支持图片。",
    spendsCredits: false,
    contractNotes: "视频补下载改为 data download <MEDIA_ID>；图片补下载上游 CLI 暂不支持。",
  },
  {
    actionId: "legacy.image_max_credits",
    label: "图片硬上限参数（0.2 image --max-credits）",
    group: "image",
    status: "unsupported_by_cli",
    commandPath: "image t2i --max-credits",
    reason: "上游 gflow-cli 0.124.0 图片命令不接受 --max-credits；已拦截。",
    spendsCredits: null,
    contractNotes: "不能将 Hub 内部张数/积分上限伪装为 image CLI 参数。",
  },
  {
    actionId: "legacy.auth_status_json",
    label: "会话探测 JSON 参数（0.2 auth status --json）",
    group: "auth",
    status: "drifted",
    commandPath: "auth status --json",
    reason: "实测 gflow-cli 0.124.0 的 auth status 无 --json 选项（仅 --profile），0.2 既有调用存在参数漂移。",
    spendsCredits: false,
    driftedFlags: ["--json"],
    contractNotes: "待后续 R13 迁改为文本解析或 auth list --json，契约检查已显式告警。",
  },
]);

export interface ParsedHelpParam {
  name: string;
  opts: string[];
  required?: boolean;
  choices?: string[];
}

export interface ParsedHelpCommand {
  path: string[];
  summary: string;
  aliases: string[];
  spendsCredits: boolean | null;
  deprecated: boolean;
  replacedBy: string[] | null;
  params: ParsedHelpParam[];
}

export interface ParsedGflowHelpTree {
  source: "help_json" | "help_text";
  schemaVersion: number | null;
  detectedVersion: string | null;
  totalCommands: number;
  commands: ParsedHelpCommand[];
  rawDigest: string;
  parseWarnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function computeHelpDigest(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16);
}

export function parseGflowHelpJson(
  rawStdout: string,
  versionFallback: string | null = null,
): ParsedGflowHelpTree | null {
  const cleaned = rawStdout.replace(/^\uFEFF/, "").trim();
  if (!cleaned) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const first = cleaned.indexOf("{");
    const last = cleaned.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        parsed = JSON.parse(cleaned.slice(first, last + 1));
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }

  if (!isRecord(parsed) || !Array.isArray(parsed.commands)) {
    return null;
  }

  const schemaVersion =
    typeof parsed.schema === "number" && Number.isFinite(parsed.schema) ? parsed.schema : null;
  const detectedVersion =
    typeof parsed.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : versionFallback;

  const commands: ParsedHelpCommand[] = [];
  for (const item of parsed.commands) {
    if (!isRecord(item) || !Array.isArray(item.path)) {
      continue;
    }
    const cmdPath = item.path.filter((p): p is string => typeof p === "string" && p.length > 0);
    if (cmdPath.length === 0) {
      continue;
    }
    const params: ParsedHelpParam[] = [];
    if (Array.isArray(item.params)) {
      for (const p of item.params) {
        if (!isRecord(p) || typeof p.name !== "string") {
          continue;
        }
        const opts = Array.isArray(p.opts)
          ? p.opts.filter((o): o is string => typeof o === "string")
          : [];
        const choices = Array.isArray(p.choices)
          ? p.choices.filter((c): c is string => typeof c === "string")
          : undefined;
        params.push({
          name: p.name,
          opts,
          ...(typeof p.required === "boolean" ? { required: p.required } : {}),
          ...(choices && choices.length > 0 ? { choices } : {}),
        });
      }
    }
    commands.push({
      path: cmdPath,
      summary: typeof item.summary === "string" ? sanitizeDisplayText(item.summary, 140) : "",
      aliases: Array.isArray(item.aliases)
        ? item.aliases.filter((a): a is string => typeof a === "string")
        : [],
      spendsCredits: typeof item.spends_credits === "boolean" ? item.spends_credits : null,
      deprecated: Boolean(item.deprecated),
      replacedBy: Array.isArray(item.replaced_by)
        ? item.replaced_by.filter((r): r is string => typeof r === "string")
        : null,
      params,
    });
  }

  return {
    source: "help_json",
    schemaVersion,
    detectedVersion,
    totalCommands: commands.length,
    commands,
    rawDigest: computeHelpDigest(cleaned),
    parseWarnings:
      schemaVersion !== null && schemaVersion !== GFLOW_0_124_0_CONTRACT.schemaVersion
        ? [
            `--help --json 的 schema 版本为 ${schemaVersion}，与已评估基线 schema ${GFLOW_0_124_0_CONTRACT.schemaVersion} 不一致。`,
          ]
        : [],
  };
}

/**
 * 文本 `--help` 回退解析器（仅当老版或漂移版不支持 `--help --json` 时使用）。
 */
export function parseGflowHelpText(
  rootHelpText: string,
  subcommandHelpTexts: Readonly<Record<string, string>> = {},
  versionFallback: string | null = null,
): ParsedGflowHelpTree {
  const versionMatch = SEMVER_RE.exec(rootHelpText);
  const detectedVersion = versionFallback ?? versionMatch?.[1] ?? null;
  const commands: ParsedHelpCommand[] = [];

  for (const [cmdKey, helpText] of Object.entries(subcommandHelpTexts)) {
    const cmdPath = cmdKey.trim().split(/\s+/).filter(Boolean);
    if (cmdPath.length === 0) {
      continue;
    }
    const opts = new Set<string>();
    const optRe = /(?:^|[\s,\[])(--[a-z][a-z0-9-]*|-[a-zA-Z])\b/g;
    let m: RegExpExecArray | null;
    while ((m = optRe.exec(helpText)) !== null) {
      if (m[1]) {
        opts.add(m[1]);
      }
    }
    commands.push({
      path: cmdPath,
      summary: "",
      aliases: [],
      spendsCredits: null,
      deprecated: /\bdeprecated\b/i.test(helpText),
      replacedBy: null,
      params: [...opts].map((opt) => ({ name: opt, opts: [opt] })),
    });
  }

  return {
    source: "help_text",
    schemaVersion: null,
    detectedVersion,
    totalCommands: commands.length,
    commands,
    rawDigest: computeHelpDigest(`${rootHelpText}\n${JSON.stringify(subcommandHelpTexts)}`),
    parseWarnings: ["未能读取 --help --json，已回退解析文本 --help，契约置信度降低。"],
  };
}

export function buildMissingFlowCommandContractSummary(
  reason?: string,
  checkedAt: string | null = null,
): FlowCommandContractSummary {
  const missingReason =
    reason ?? `未在隔离配置或本机 PATH 中检测到 ${GFLOW_TOOL_NAME}（基线 v${GFLOW_BASELINE_VERSION}）。`;
  const actions: FlowContractActionCheck[] = GFLOW_0_124_0_CONTRACT.commands.map((spec) => ({
    actionId: spec.actionId,
    label: spec.label,
    group: spec.group,
    status: "missing_cli" as FlowContractActionStatus,
    commandPath: spec.path.join(" "),
    reason: missingReason,
    spendsCredits: spec.spendsCredits,
    contractNotes: spec.notes,
  }));

  const unsupportedActions: FlowContractActionCheck[] = [
    ...LEGACY_0_2_UNEXECUTED_ACTIONS.map((a) => ({ ...a })),
    ...actions,
  ];

  return {
    status: "missing",
    statusLabel: FLOW_COMMAND_CONTRACT_STATUS_LABELS.missing,
    toolName: GFLOW_TOOL_NAME,
    expectedVersion: GFLOW_BASELINE_VERSION,
    detectedVersion: null,
    schemaVersion: null,
    totalCommands: 0,
    helpDigest: null,
    helpSource: "none",
    checkedAt,
    isolatedHomeUsed: false,
    helpVerifiedDoesNotImplyOnlineReady: true,
    onlineReadyClaimed: false,
    offlineOnlyDisclaimer: FLOW_HELP_ONLY_DISCLAIMER,
    driftDetails: [missingReason],
    blockedFakeCommands: [...FORBIDDEN_FAKE_FLOW_COMMANDS],
    blockedFakeFlags: [...FORBIDDEN_FAKE_FLOW_FLAGS],
    actions,
    unsupportedActions,
    summaryNote: `命令契约状态：缺失（missing）。${missingReason} 已静态拦截 ${FORBIDDEN_FAKE_FLOW_COMMANDS.length} 项虚构命令与 ${FORBIDDEN_FAKE_FLOW_FLAGS.length} 项虚构/错配参数。`,
  };
}

function collectCommandFlagSet(cmd: ParsedHelpCommand): Set<string> {
  const flags = new Set<string>();
  for (const p of cmd.params) {
    for (const o of p.opts) {
      flags.add(o);
    }
    if (p.name.startsWith("-")) {
      flags.add(p.name);
    }
  }
  return flags;
}

export function evaluateFlowCommandContract(
  parsed: ParsedGflowHelpTree,
  options: { expectedVersion?: string; checkedAt?: string; isolatedHomeUsed?: boolean } = {},
): FlowCommandContractSummary {
  const expectedVersion = options.expectedVersion ?? GFLOW_BASELINE_VERSION;
  const checkedAt = options.checkedAt ?? new Date().toISOString();
  const isolatedHomeUsed = options.isolatedHomeUsed ?? true;
  const driftDetails: string[] = [...parsed.parseWarnings];

  const byPath = new Map<string, ParsedHelpCommand>();
  for (const cmd of parsed.commands) {
    byPath.set(cmd.path.join(" "), cmd);
  }

  let hasDrift = parsed.parseWarnings.length > 0;
  if (parsed.detectedVersion !== expectedVersion) {
    hasDrift = true;
    driftDetails.push(
      parsed.detectedVersion
        ? `检测到版本 v${parsed.detectedVersion}，与已评估基线 v${expectedVersion} 不一致（version_drift）。`
        : `未能从帮助输出确认版本号（预期基线 v${expectedVersion}）。`,
    );
  }

  const actions: FlowContractActionCheck[] = [];
  for (const spec of GFLOW_0_124_0_CONTRACT.commands) {
    const cmdKey = spec.path.join(" ");
    const actual = byPath.get(cmdKey);

    if (!actual) {
      hasDrift = true;
      const reason = `真实帮助树中缺失子命令「${cmdKey}」。`;
      driftDetails.push(reason);
      actions.push({
        actionId: spec.actionId,
        label: spec.label,
        group: spec.group,
        status: "drifted",
        commandPath: cmdKey,
        reason,
        spendsCredits: spec.spendsCredits,
        contractNotes: spec.notes,
      });
      continue;
    }

    const actualFlags = collectCommandFlagSet(actual);
    const missingFlags = spec.expectedFlags.filter((f) => !actualFlags.has(f));
    const unexpectedForbidden = (spec.forbiddenFlags ?? []).filter((f) => actualFlags.has(f));
    const choiceDrifts: string[] = [];
    if (spec.allowedChoices) {
      for (const [optName, expectedChoices] of Object.entries(spec.allowedChoices)) {
        const param = actual.params.find((p) => p.opts.includes(optName) || p.name === optName);
        if (param?.choices && param.choices.length > 0) {
          const actualSet = new Set(param.choices);
          const missingChoices = expectedChoices.filter((c) => !actualSet.has(c));
          if (missingChoices.length > 0) {
            choiceDrifts.push(`${optName} 缺少枚举值 ${missingChoices.join("/")}`);
          }
        }
      }
    }

    const driftedReasons: string[] = [];
    if (missingFlags.length > 0) {
      driftedReasons.push(`缺少预期参数：${missingFlags.join("、")}`);
    }
    if (unexpectedForbidden.length > 0) {
      driftedReasons.push(`意外出现受禁旧参数：${unexpectedForbidden.join("、")}`);
    }
    if (choiceDrifts.length > 0) {
      driftedReasons.push(choiceDrifts.join("；"));
    }
    if (actual.deprecated) {
      driftedReasons.push(
        actual.replacedBy && actual.replacedBy.length > 0
          ? `上游已标记弃用，替代命令：${actual.replacedBy.join(" ")}`
          : "上游已标记弃用",
      );
    }

    if (driftedReasons.length > 0) {
      hasDrift = true;
      const reason = `子命令「${cmdKey}」存在契约漂移：${driftedReasons.join("；")}。`;
      driftDetails.push(reason);
      actions.push({
        actionId: spec.actionId,
        label: spec.label,
        group: spec.group,
        status: "drifted",
        commandPath: cmdKey,
        reason,
        spendsCredits: actual.spendsCredits ?? spec.spendsCredits,
        deprecated: actual.deprecated,
        replacedBy: actual.replacedBy ? actual.replacedBy.join(" ") : null,
        driftedFlags: unexpectedForbidden,
        missingFlags,
        contractNotes: spec.notes,
      });
    } else {
      actions.push({
        actionId: spec.actionId,
        label: spec.label,
        group: spec.group,
        status: "supported",
        commandPath: cmdKey,
        reason: "帮助契约已匹配（仅证明命令与参数存在，不代表已登录或可线上执行）。",
        spendsCredits: actual.spendsCredits ?? spec.spendsCredits,
        deprecated: actual.deprecated,
        replacedBy: actual.replacedBy ? actual.replacedBy.join(" ") : null,
        contractNotes: spec.notes,
      });
    }
  }

  const status: FlowCommandContractStatus = hasDrift ? "drifted" : "verified";
  const unsupportedActions: FlowContractActionCheck[] = [
    ...LEGACY_0_2_UNEXECUTED_ACTIONS.map((a) => ({ ...a })),
    ...actions.filter((a) => a.status !== "supported"),
  ];

  const versionTag = parsed.detectedVersion ? `v${parsed.detectedVersion}` : "未知版本";
  const summaryNote =
    status === "verified"
      ? `命令契约状态：已识别真实帮助契约（verified · ${versionTag} · ${parsed.totalCommands} 条命令 · 摘要 ${parsed.rawDigest}）。仍须拦截 ${FORBIDDEN_FAKE_FLOW_COMMANDS.length} 项虚构命令与 ${FORBIDDEN_FAKE_FLOW_FLAGS.length} 项虚构/错配参数；且仅凭 --help 绝不代表已登录或可线上执行。`
      : `命令契约状态：漂移（drifted · ${versionTag} · 检测到 ${driftDetails.length} 处差异）。已阻止按旧契约盲目调用，请先核对漂移明细。`;

  return {
    status,
    statusLabel: FLOW_COMMAND_CONTRACT_STATUS_LABELS[status],
    toolName: GFLOW_TOOL_NAME,
    expectedVersion,
    detectedVersion: parsed.detectedVersion,
    schemaVersion: parsed.schemaVersion,
    totalCommands: parsed.totalCommands,
    helpDigest: parsed.rawDigest,
    helpSource: parsed.source,
    checkedAt,
    isolatedHomeUsed,
    helpVerifiedDoesNotImplyOnlineReady: true,
    onlineReadyClaimed: false,
    offlineOnlyDisclaimer: FLOW_HELP_ONLY_DISCLAIMER,
    driftDetails,
    blockedFakeCommands: [...FORBIDDEN_FAKE_FLOW_COMMANDS],
    blockedFakeFlags: [...FORBIDDEN_FAKE_FLOW_FLAGS],
    actions,
    unsupportedActions,
    summaryNote,
  };
}

/**
 * 生产/0.3 硬性运行时守卫：在执行任何 gflow 命令前拦截 0.2 虚构命令与错配参数。
 * 绝不允许静默回退到付费 API 或绕过校验。
 */
export function assertFlowArgsMatchRealContract(argv: readonly string[]): void {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "Flow 命令参数为空，已按真实契约守卫拦截。",
      retryable: false,
      possibleCharge: false,
      nextAction: "仅允许调用 gflow-cli 0.124.0 真实帮助契约中已核对的命令与参数。",
    });
  }

  for (const token of argv) {
    if (typeof token !== "string" || SHELL_META_RE.test(token)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "Flow 命令参数包含非法控制字符或 Shell 元字符，已拦截。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请移除异常字符后重试。",
      });
    }
  }

  const head2 = argv.length >= 2 ? `${argv[0]} ${argv[1]}` : argv[0] ?? "";
  const head3 = argv.length >= 3 ? `${argv[0]} ${argv[1]} ${argv[2]}` : head2;
  const cmdGroup = argv[0] ?? "";

  // 1. Block known hallucinated 0.2 commands
  for (const entry of FORBIDDEN_FAKE_FLOW_COMMANDS) {
    if (head2 === entry.token || head3 === entry.token) {
      throw new HubError({
        code: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
        message: `真实契约守卫已拦截虚构命令「${sanitizeDisplayText(entry.token, 48)}」：${entry.reason}`,
        retryable: false,
        possibleCharge: false,
        nextAction: entry.replacement,
      });
    }
  }

  // 2. Block globally hallucinated flags (--pool, --item-index, --idempotency-key)
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]!;
    if (raw === "--") break;
    const flag = raw.split("=", 1)[0] ?? raw;

    if (flag === "--pool" || flag === "--item-index" || flag === "--idempotency-key") {
      const def = FORBIDDEN_FAKE_FLOW_FLAGS.find((f) => f.token === flag)!;
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `真实契约守卫已拦截虚构参数「${flag}」：${def.reason}`,
        retryable: false,
        possibleCharge: false,
        nextAction: def.replacement,
      });
    }

    // image commands NEVER accept --max-credits / --no-max-credits
    if (cmdGroup === "image" && (flag === "--max-credits" || flag === "--no-max-credits")) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `真实契约守卫已拦截参数「${head2} ${flag}」：gflow-cli 0.124.0 的全部 image 命令均不接受 ${flag}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "图片按模型每日限次计量，请移除 image 命令上的 --max-credits。",
      });
    }

    // auth status has NO --json / -o / --output
    if (head2 === "auth status" && (flag === "--json" || flag === "-o" || flag === "--output")) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `真实契约守卫已拦截参数「auth status ${flag}」：gflow-cli 0.124.0 的 auth status 仅接受 --profile。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请改用无 --json 的 auth status --profile <NAME> 或 auth list --json。",
      });
    }

    // video commands reject --start-frame / --input-mode / --provider
    if (cmdGroup === "video" && (flag === "--start-frame" || flag === "--input-mode" || flag === "--provider")) {
      const def = FORBIDDEN_FAKE_FLOW_FLAGS.find((f) => f.token === flag);
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `真实契约守卫已拦截参数「${head2} ${flag}」：${def?.reason ?? "上游不支持该参数。"}`,
        retryable: false,
        possibleCharge: false,
        nextAction: def?.replacement ?? "请按真实 gflow-cli 0.124.0 帮助定义传参。",
      });
    }

    // video extend rejects 0.2 fabricated flags (--source, --model, --resolution, --count, --prompt)
    if (
      head2 === "video extend" &&
      (flag === "--source" ||
        flag === "--model" ||
        flag === "--resolution" ||
        flag === "--count" ||
        flag === "--prompt")
    ) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `真实契约守卫已拦截参数「video extend ${flag}」：gflow-cli 0.124.0 的 video extend 不存在 ${flag}。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "SOURCE 与 PROMPTS 必须作为位置参数传入，延长段数用 --segments / -n。",
      });
    }

    // --prompt is ONLY valid on `image layers`
    if (flag === "--prompt" && head2 !== "image layers") {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `真实契约守卫已拦截参数「${head2} --prompt」：仅 image layers 接受 --prompt。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请将提示词作为位置参数传入，不要使用 --prompt。",
      });
    }

    // --output / -o in gflow 0.124.0 is output FORMAT (id|json|table), NEVER a file path
    if (flag === "--output" || flag === "-o") {
      const value = raw.includes("=") ? raw.slice(raw.indexOf("=") + 1) : argv[i + 1];
      if (value && !OUTPUT_FORMAT_VALUES.has(value.toLowerCase())) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `真实契约守卫已拦截「${flag}」误用：gflow-cli 0.124.0 中 -o/--output 仅接受输出格式（id|json|table），不接受文件路径。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "输出目录请使用 --out 或 --out-dir，指定文件路径请使用 --out-file。",
        });
      }
    }

    // Lock --provider to `flow` wherever present (never gemini / paid API)
    if (flag === "--provider") {
      const value = raw.includes("=") ? raw.slice(raw.indexOf("=") + 1) : argv[i + 1];
      if (!value || value.toLowerCase() !== "flow") {
        throw new HubError({
          code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
          message: `真实契约守卫已拦截非 Flow 渠道「--provider ${sanitizeDisplayText(value ?? "", 32)}」，禁止切换至 Gemini API 或其他付费渠道。`,
          retryable: false,
          possibleCharge: false,
          nextAction: "仅允许使用 --provider flow 渠道。",
        });
      }
    }
  }

  // 3. Reject hallucinated video models / resolutions / aspects on video t2v/i2v/r2v
  if (head2 === "video t2v" || head2 === "video i2v" || head2 === "video r2v") {
    const spec = GFLOW_0_124_0_CONTRACT.commands.find((c) => c.path.join(" ") === head2);
    if (spec?.allowedChoices) {
      for (const [optName, allowed] of Object.entries(spec.allowedChoices)) {
        const idx = argv.indexOf(optName);
        if (idx >= 0 && idx + 1 < argv.length) {
          const val = argv[idx + 1]!.toLowerCase();
          if (!allowed.includes(val)) {
            throw new HubError({
              code: HUB_ERROR_CODES.INVALID_INPUT,
              message: `真实契约守卫已拦截「${head2} ${optName} ${sanitizeDisplayText(val, 32)}」：gflow-cli 0.124.0 仅支持 ${allowed.join(" / ")}。`,
              retryable: false,
              possibleCharge: false,
              nextAction: `请将 ${optName} 调整为受支持的值（${allowed.join(" / ")}）。`,
            });
          }
        }
      }
    }
  }
}

export interface FlowHelpExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  errorMessage?: string;
}

export interface FlowHelpRunner {
  run(
    executablePath: string,
    argv: readonly string[],
    options: { timeoutMs: number; isolatedHomeDir: string },
  ): Promise<FlowHelpExecResult>;
}

export interface FlowCommandContractInspector {
  inspect(probe: FlowExecutableProbeResult): Promise<FlowCommandContractSummary>;
}

const INSPECT_SUBCOMMAND_GROUPS: readonly string[] = Object.freeze([
  "auth status",
  "credits user",
  "image t2i",
  "image i2i",
  "image upscale",
  "image layers",
  "image svg",
  "video t2v",
  "video i2v",
  "video r2v",
  "video edit",
  "video extend",
  "data media",
  "data download",
  "scene create",
]);

/**
 * 严格的只读帮助命令白名单：仅允许版本与帮助探测，绝不允许登录、续期、查询账号或生成。
 */
export function assertContractInspectionArgv(argv: readonly string[]): void {
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "--help")) {
    return;
  }
  if (argv.length === 2 && argv[0] === "--help" && argv[1] === "--json") {
    return;
  }
  if (
    argv.length >= 2 &&
    argv[argv.length - 1] === "--help" &&
    argv.slice(0, -1).every((t) => /^[a-z][a-z0-9-]*$/.test(t))
  ) {
    return;
  }
  throw new HubError({
    code: HUB_ERROR_CODES.READ_ONLY_BLOCKED,
    message: `契约检查白名单已拦截非帮助命令：${sanitizeDisplayText(argv.join(" "), 80)}`,
    retryable: false,
    possibleCharge: false,
    nextAction: "契约检查器仅允许执行 --version、--help --json 与子命令 --help，严禁登录/上传/生成。",
  });
}

class NodeFlowHelpRunner implements FlowHelpRunner {
  async run(
    executablePath: string,
    argv: readonly string[],
    options: { timeoutMs: number; isolatedHomeDir: string },
  ): Promise<FlowHelpExecResult> {
    assertContractInspectionArgv(argv);

    return new Promise<FlowHelpExecResult>((resolve) => {
      const isNodeScript = /\.(?:mjs|js|cjs)$/i.test(executablePath);
      const spawnExe = isNodeScript ? process.execPath : executablePath;
      const spawnArgs = isNodeScript ? [executablePath, ...argv] : [...argv];
      const safeContractEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v !== "string") continue;
        if (
          /(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|COOKIE|DOTENV)/i.test(k) ||
          k.toUpperCase() === "GOOGLE_APPLICATION_CREDENTIALS" ||
          k.toUpperCase() === "HF_TOKEN"
        ) {
          continue;
        }
        safeContractEnv[k] = v;
      }
      safeContractEnv.GFLOW_CLI_HOME = options.isolatedHomeDir;
      safeContractEnv.GFLOW_CLI_UPDATE_CHECK = "0";
      safeContractEnv.GFLOW_CLI_DISABLE_DOTENV = "1";
      safeContractEnv.PYTHONNOUSERSITE = "1";
      safeContractEnv.NO_COLOR = "1";
      safeContractEnv.PYTHONUTF8 = "1";

      execFile(
        spawnExe,
        spawnArgs,
        {
          shell: false,
          windowsHide: true,
          timeout: options.timeoutMs,
          maxBuffer: MAX_HELP_OUTPUT_BYTES,
          encoding: "utf-8",
          env: safeContractEnv,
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
            errorMessage: errObj.message,
          });
        },
      );
    });
  }
}

export class DefaultFlowCommandContractInspector implements FlowCommandContractInspector {
  private readonly expectedVersion: string;
  private readonly timeoutMs: number;
  private readonly runner: FlowHelpRunner;
  private readonly now: () => Date;

  constructor(options: {
    expectedVersion?: string;
    timeoutMs?: number;
    runner?: FlowHelpRunner;
    now?: () => Date;
  } = {}) {
    this.expectedVersion = options.expectedVersion ?? GFLOW_BASELINE_VERSION;
    this.timeoutMs = options.timeoutMs ?? GFLOW_DEFAULT_TIMEOUT_MS;
    this.runner = options.runner ?? new NodeFlowHelpRunner();
    this.now = options.now ?? (() => new Date());
  }

  async inspect(probe: FlowExecutableProbeResult): Promise<FlowCommandContractSummary> {
    const checkedAt = this.now().toISOString();

    if (probe.disabled) {
      return buildMissingFlowCommandContractSummary(
        "Flow 接入已单独禁用，未执行命令契约检查。",
        checkedAt,
      );
    }

    if (!probe.found || !probe.executablePath) {
      return buildMissingFlowCommandContractSummary(
        probe.warning ??
          `未在隔离配置或本机 PATH 中检测到 ${GFLOW_TOOL_NAME}（基线 v${this.expectedVersion}）。`,
        checkedAt,
      );
    }

    const isolatedHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "aihub-gflow-contract-"));
    try {
      // 1. Read version (never touches user config or network auth)
      const versionRes = await this.runner.run(probe.executablePath, ["--version"], {
        timeoutMs: this.timeoutMs,
        isolatedHomeDir,
      });
      const versionMatch = SEMVER_RE.exec(`${versionRes.stdout}\n${versionRes.stderr}`);
      const detectedVersion = versionMatch?.[1] ?? null;

      if (versionRes.timedOut) {
        return {
          ...buildMissingFlowCommandContractSummary(
            "读取 gflow --version 超时，未能完成真实命令契约核对。",
            checkedAt,
          ),
          status: "drifted",
          statusLabel: FLOW_COMMAND_CONTRACT_STATUS_LABELS.drifted,
          detectedVersion,
          isolatedHomeUsed: true,
        };
      }

      // 2. Primary authoritative check: `gflow --help --json`
      const helpJsonRes = await this.runner.run(probe.executablePath, ["--help", "--json"], {
        timeoutMs: Math.max(this.timeoutMs, 15_000),
        isolatedHomeDir,
      });

      if (!helpJsonRes.timedOut && helpJsonRes.exitCode === 0) {
        const parsedJson = parseGflowHelpJson(helpJsonRes.stdout, detectedVersion);
        if (parsedJson) {
          return evaluateFlowCommandContract(parsedJson, {
            expectedVersion: this.expectedVersion,
            checkedAt,
            isolatedHomeUsed: true,
          });
        }
      }

      // 3. Fallback: read root `--help` + key subcommand `--help` text
      const rootHelpRes = await this.runner.run(probe.executablePath, ["--help"], {
        timeoutMs: this.timeoutMs,
        isolatedHomeDir,
      });
      const subTexts: Record<string, string> = {};
      for (const cmdKey of INSPECT_SUBCOMMAND_GROUPS) {
        const parts = cmdKey.split(" ");
        const subRes = await this.runner.run(probe.executablePath, [...parts, "--help"], {
          timeoutMs: this.timeoutMs,
          isolatedHomeDir,
        });
        if (!subRes.timedOut && subRes.exitCode === 0 && subRes.stdout.trim()) {
          subTexts[cmdKey] = subRes.stdout;
        }
      }

      const parsedText = parseGflowHelpText(rootHelpRes.stdout, subTexts, detectedVersion);
      return evaluateFlowCommandContract(parsedText, {
        expectedVersion: this.expectedVersion,
        checkedAt,
        isolatedHomeUsed: true,
      });
    } finally {
      try {
        fs.rmSync(isolatedHomeDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures in ephemeral temp dirs
      }
    }
  }
}
