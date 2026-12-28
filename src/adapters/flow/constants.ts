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
  IMAGE_CLI_SCRIPT: "AI_HUB_FLOW_IMAGE_CLI_SCRIPT",
} as const;

export const ALLOWED_FLOW_IMAGE_MODELS = [
  "nano3",
  "nano-3",
  "nano_banana_3",
  "nano2",
  "nano2-lite",
  "imagen-3",
  "imagen-4",
  "flow-image-default",
] as const;

export type AllowedFlowImageModel = (typeof ALLOWED_FLOW_IMAGE_MODELS)[number];

export const DEFAULT_FLOW_IMAGE_MODEL: AllowedFlowImageModel = "nano3";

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

export const GFLOW_EXIT_CODE_CREDIT_CAP = 45;
