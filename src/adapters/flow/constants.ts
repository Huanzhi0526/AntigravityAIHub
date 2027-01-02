export const FLOW_OFFICIAL_URL = "https://labs.google/fx/tools/flow";

export const FLOW_CREDITS_DOCS_URL = "https://support.google.com/flow/answer/16526234?hl=en";

export const GFLOW_TOOL_NAME = "gflow-cli";

export const GFLOW_BASELINE_VERSION = "0.124.0";

export const GFLOW_RECOMMENDED_PYTHON = "3.13";

export const GFLOW_DEFAULT_TIMEOUT_MS = 8000;

export const GFLOW_DEFAULT_RATE_LIMIT_BACKOFF_SECONDS = 60;

export const GFLOW_ISOLATED_INSTALL_HINT =
  '建议使用 uv 配合 Python 3.13 在隔离环境安装固定版本：uv tool install --python 3.13 "gflow-cli==0.124.0"（或在独立虚拟环境中安装 gflow-cli==0.124.0，并通过 AI_HUB_GFLOW_BIN / AI_HUB_GFLOW_DIR 指定可执行路径）。切勿覆盖或劫持日常浏览器配置。';

export const FLOW_UNOFFICIAL_RISK_NOTICE =
  "非官方接入与风控声明：gflow-cli（评估基线 v0.124.0，MIT）依赖 Google Flow 非官方网页接口，上游改版可能导致字段缺失或失效，并存在触发账号风控、人机验证或限流的风险。当前仅开放严格只读查询（仅 Flow 渠道，零生成/零上传/零替代付费渠道），您可随时通过 AI_HUB_FLOW_DISABLED=true 单独禁用 Flow 接入，或直接前往 Flow 官方网页核对实时积分与活动记录。";

export const FLOW_OFFICIAL_ACTIVITY_ITEM = "Flow 官网完整活动明细与跨设备实时消费记录";

export const FLOW_AI_CREDITS_POLICY_NOTE =
  "来源为 Google One / 其他 AI 积分；默认不作为自动补扣池，防止误花未授权积分。";

export const FLOW_IMAGE_QUOTA_NOTE =
  "上游观测中部分图片模型可能显示 0 积分但受按模型每日次数限制，请结合 Flow 官网活动页核对。";

export const FLOW_ENV_KEYS = {
  BIN: "AI_HUB_GFLOW_BIN",
  DIR: "AI_HUB_GFLOW_DIR",
  DISABLED: "AI_HUB_FLOW_DISABLED",
  ENABLED: "AI_HUB_FLOW_ENABLED",
  DISABLE_PATH_LOOKUP: "AI_HUB_FLOW_DISABLE_PATH_LOOKUP",
  CLI_SCRIPT: "AI_HUB_FLOW_CLI_SCRIPT",
  LEGACY_COMPAT_MODE: "AI_HUB_FLOW_LEGACY_COMPAT_MODE",
  IMAGE_CLI_SCRIPT: "AI_HUB_FLOW_IMAGE_CLI_SCRIPT",
  VIDEO_CLI_SCRIPT: "AI_HUB_FLOW_VIDEO_CLI_SCRIPT",
  VIDEO_DISABLED: "AI_HUB_FLOW_VIDEO_DISABLED",
  VIDEO_ENABLED: "AI_HUB_FLOW_VIDEO_ENABLED",
  VIDEO_POLL_INTERVAL_MS: "AI_HUB_FLOW_VIDEO_POLL_INTERVAL_MS",
  VIDEO_MAX_POLLS: "AI_HUB_FLOW_VIDEO_MAX_POLLS",
} as const;

export const ALLOWED_FLOW_IMAGE_MODELS = [
  "nano-banana",
  "nano-banana-pro",
  "nano3",
  "nano-3",
  "nano_banana_3",
  "nano2",
  "nano2-lite",
  "nano2.1",
  "imagen-3",
  "imagen-4",
  "flow-image-default",
] as const;

export type AllowedFlowImageModel = (typeof ALLOWED_FLOW_IMAGE_MODELS)[number];

export const DEFAULT_FLOW_IMAGE_MODEL: AllowedFlowImageModel = "nano3";

// V13 (#33): Canonical model alias normalization shared by Flow tab UI, PolicyEngine, and FlowImageStepDriver.
export const FLOW_IMAGE_MODEL_ALIAS_MAP: Readonly<Record<string, AllowedFlowImageModel>> = {
  "nano banana": "nano-banana",
  "nano-banana": "nano-banana",
  "nano_banana": "nano-banana",
  "nano banana pro": "nano-banana-pro",
  "nano-banana-pro": "nano-banana-pro",
  "nano_banana_pro": "nano-banana-pro",
  "imagen 4": "imagen-4",
  "imagen-4": "imagen-4",
  "imagen_4": "imagen-4",
  "imagen 3": "imagen-3",
  "imagen-3": "imagen-3",
  "imagen_3": "imagen-3",
  "nano3": "nano3",
  "nano-3": "nano-3",
  "nano_banana_3": "nano_banana_3",
  "nano2": "nano2",
  "nano2-lite": "nano2-lite",
  "nano-2-lite": "nano2-lite",
  "nano2.1": "nano2.1",
  "nano21": "nano2.1",
  "nano-2.1": "nano2.1",
  "flow-image-default": "flow-image-default",
};

export function normalizeFlowImageModelAlias(raw: string): string {
  const collapsed = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return FLOW_IMAGE_MODEL_ALIAS_MAP[collapsed] ?? collapsed;
}

export const MAX_FLOW_IMAGE_COUNT_PER_REQUEST = 8;

export const ALLOWED_FLOW_ASPECT_RATIOS = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "21:9",
  "5:4",
  "4:5",
] as const;

export type AllowedFlowAspectRatio = (typeof ALLOWED_FLOW_ASPECT_RATIOS)[number];

export const DEFAULT_FLOW_ASPECT_RATIO: AllowedFlowAspectRatio = "1:1";

export const ALLOWED_FLOW_VIDEO_MODELS = [
  // Real gflow-cli 0.124.0 models
  "omni-1.2-flash",
  "omni-1.2",
  "veo-lite",
  "veo-lite-lp",
  // Legacy 0.2 compatibility models (kept for legacy_0_2 opt-in tests)
  "veo-2",
  "veo-2-fast",
  "veo-3",
  "veo-3-fast",
  "veo-3-quality",
  "flow-video-default",
] as const;

export type AllowedFlowVideoModel = (typeof ALLOWED_FLOW_VIDEO_MODELS)[number];

export const DEFAULT_FLOW_VIDEO_MODEL: AllowedFlowVideoModel = "veo-3-fast";

export const ALLOWED_FLOW_VIDEO_DURATIONS_SECONDS = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
] as const;

export type AllowedFlowVideoDurationSeconds =
  (typeof ALLOWED_FLOW_VIDEO_DURATIONS_SECONDS)[number];

export const DEFAULT_FLOW_VIDEO_DURATION_SECONDS: AllowedFlowVideoDurationSeconds = 5;

export const ALLOWED_FLOW_VIDEO_RESOLUTIONS = ["360p", "720p", "1080p"] as const;

export type AllowedFlowVideoResolution = (typeof ALLOWED_FLOW_VIDEO_RESOLUTIONS)[number];

export const DEFAULT_FLOW_VIDEO_RESOLUTION: AllowedFlowVideoResolution = "720p";

export const ALLOWED_FLOW_VIDEO_ASPECT_RATIOS = ["16:9", "9:16", "1:1"] as const;

export type AllowedFlowVideoAspectRatio = (typeof ALLOWED_FLOW_VIDEO_ASPECT_RATIOS)[number];

export const DEFAULT_FLOW_VIDEO_ASPECT_RATIO: AllowedFlowVideoAspectRatio = "16:9";

// V15 (#35): Four Flow video input modes & model compatibility matrix
export const FLOW_VIDEO_INPUT_MODES = [
  "text_to_video",
  "image_to_video",
  "first_last_frame",
  "reference_assets",
] as const;

export type FlowVideoInputMode = (typeof FLOW_VIDEO_INPUT_MODES)[number];

export const DEFAULT_FLOW_VIDEO_INPUT_MODE: FlowVideoInputMode = "text_to_video";

export const FLOW_VIDEO_INPUT_MODE_LABELS: Record<FlowVideoInputMode, string> = {
  text_to_video: "文字生成",
  image_to_video: "图片生视频",
  first_last_frame: "首尾帧过渡",
  reference_assets: "角色/素材参考",
};

export const FLOW_VIDEO_SUPPORTED_IMAGE_EXTENSIONS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
] as const;

export const FLOW_VIDEO_MAX_REFERENCE_ASSETS = 3;

export const FLOW_VIDEO_QUOTE_DEFAULT_TTL_MS = 10 * 60 * 1000;

export interface FlowVideoModelCapability {
  inputModes: readonly FlowVideoInputMode[];
  durations: readonly number[];
  resolutions: readonly AllowedFlowVideoResolution[];
  aspectRatios: readonly AllowedFlowVideoAspectRatio[];
  maxReferenceAssets: number;
}

export const FLOW_VIDEO_MODEL_CAPABILITIES: Record<
  AllowedFlowVideoModel,
  FlowVideoModelCapability
> = {
  "omni-1.2-flash": {
    inputModes: ["text_to_video", "image_to_video", "first_last_frame", "reference_assets"],
    durations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    resolutions: ["360p", "720p"],
    aspectRatios: ["16:9", "9:16"],
    maxReferenceAssets: 3,
  },
  "omni-1.2": {
    inputModes: ["text_to_video", "image_to_video", "first_last_frame", "reference_assets"],
    durations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    resolutions: ["360p", "720p"],
    aspectRatios: ["16:9", "9:16"],
    maxReferenceAssets: 3,
  },
  "veo-lite": {
    inputModes: ["text_to_video", "image_to_video", "first_last_frame"],
    durations: [5, 8],
    resolutions: ["360p", "720p"],
    aspectRatios: ["16:9", "9:16"],
    maxReferenceAssets: 0,
  },
  "veo-lite-lp": {
    inputModes: ["text_to_video", "image_to_video", "first_last_frame"],
    durations: [5, 8],
    resolutions: ["360p", "720p"],
    aspectRatios: ["16:9", "9:16"],
    maxReferenceAssets: 0,
  },
  "veo-3-fast": {
    inputModes: ["text_to_video", "image_to_video", "first_last_frame"],
    durations: [4, 5, 8],
    resolutions: ["720p", "1080p"],
    aspectRatios: ["16:9", "9:16", "1:1"],
    maxReferenceAssets: 0,
  },
  "veo-3": {
    inputModes: ["text_to_video", "image_to_video", "first_last_frame", "reference_assets"],
    durations: [4, 5, 8],
    resolutions: ["720p", "1080p"],
    aspectRatios: ["16:9", "9:16", "1:1"],
    maxReferenceAssets: 3,
  },
  "veo-3-quality": {
    inputModes: ["text_to_video", "image_to_video", "first_last_frame", "reference_assets"],
    durations: [5, 8],
    resolutions: ["720p", "1080p"],
    aspectRatios: ["16:9", "9:16", "1:1"],
    maxReferenceAssets: 3,
  },
  "veo-2": {
    inputModes: ["text_to_video", "image_to_video", "first_last_frame", "reference_assets"],
    durations: [4, 5, 8],
    resolutions: ["720p"],
    aspectRatios: ["16:9", "9:16", "1:1"],
    maxReferenceAssets: 3,
  },
  "veo-2-fast": {
    inputModes: ["text_to_video", "image_to_video"],
    durations: [4, 5],
    resolutions: ["720p"],
    aspectRatios: ["16:9", "9:16"],
    maxReferenceAssets: 0,
  },
  "flow-video-default": {
    inputModes: ["text_to_video", "image_to_video", "first_last_frame", "reference_assets"],
    durations: [4, 5, 8],
    resolutions: ["720p", "1080p"],
    aspectRatios: ["16:9", "9:16", "1:1"],
    maxReferenceAssets: 3,
  },
};

export function checkFlowVideoSpecCompatibility(params: {
  modelId: string;
  durationSeconds: number;
  resolution: string;
  aspectRatio: string;
  videoInputMode: FlowVideoInputMode;
}): { ok: true } | { ok: false; reason: string; nextAction: string } {
  const normModel = params.modelId.trim().toLowerCase() as AllowedFlowVideoModel;
  const cap = FLOW_VIDEO_MODEL_CAPABILITIES[normModel];
  if (!cap) {
    return {
      ok: false,
      reason: `视频模型「${params.modelId}」不在支持矩阵内。`,
      nextAction: `请选用允许的 Flow 视频模型（${ALLOWED_FLOW_VIDEO_MODELS.join(" / ")}）。`,
    };
  }
  if (!cap.inputModes.includes(params.videoInputMode)) {
    const allowedLabels = cap.inputModes.map((m) => FLOW_VIDEO_INPUT_MODE_LABELS[m]).join(" / ");
    return {
      ok: false,
      reason: `模型「${normModel}」不支持「${FLOW_VIDEO_INPUT_MODE_LABELS[params.videoInputMode]}」（${params.videoInputMode}）输入模式（支持：${allowedLabels}）。`,
      nextAction:
        params.videoInputMode === "reference_assets"
          ? "请切换至支持角色/素材多图参考的模型（如 veo-3 或 veo-2），或改用其他输入模式。"
          : `请改用该模型支持的输入模式（${allowedLabels}）或切换至 veo-3。`,
    };
  }
  if (!cap.durations.includes(params.durationSeconds)) {
    return {
      ok: false,
      reason: `模型「${normModel}」不支持 ${params.durationSeconds}s 时长（支持：${cap.durations.map((d) => `${d}s`).join(" / ")}）。`,
      nextAction: `请选择支持的时长（${cap.durations.map((d) => `${d}s`).join(" / ")}）并重新核价。`,
    };
  }
  const normRes = params.resolution.trim().toLowerCase() as AllowedFlowVideoResolution;
  if (!cap.resolutions.includes(normRes)) {
    return {
      ok: false,
      reason: `模型「${normModel}」不支持 ${params.resolution} 分辨率（支持：${cap.resolutions.join(" / ")}）。`,
      nextAction: `请选择 ${cap.resolutions.join(" / ")} 分辨率，然后重新核价。`,
    };
  }
  const normAspect = params.aspectRatio.trim() as AllowedFlowVideoAspectRatio;
  if (!cap.aspectRatios.includes(normAspect)) {
    return {
      ok: false,
      reason: `模型「${normModel}」不支持 ${params.aspectRatio} 宽高比（支持：${cap.aspectRatios.join(" / ")}）。`,
      nextAction: `请选择支持的宽高比（${cap.aspectRatios.join(" / ")}）并重新核价。`,
    };
  }
  return { ok: true };
}

export function computeFlowVideoSpecKey(params: {
  modelId: string;
  durationSeconds: number;
  resolution: string;
  aspectRatio: string;
  videoInputMode: FlowVideoInputMode;
}): string {
  return `${params.modelId.trim().toLowerCase()}|${params.durationSeconds}s|${params.resolution.trim().toLowerCase()}|${params.aspectRatio.trim()}|${params.videoInputMode}`;
}

export const DEFAULT_FLOW_VIDEO_POLL_INTERVAL_MS = 1500;

export const DEFAULT_FLOW_VIDEO_MAX_POLLS = 6;

export const FLOW_VIDEO_IN_FLIGHT_RISK_NOTICE =
  "在途扣费风险提示：Flow 视频提交进入远端排队或渲染后通常无法即时撤回，取消或断线后绝不假定已自动退款；必须先查原远端任务状态，仅当远端明确证实从未受理或全额未扣费时才释放预留。";

export const GFLOW_EXIT_CODE_CREDIT_CAP = 45;
