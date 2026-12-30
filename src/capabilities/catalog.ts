import {
  classifyCapabilityReadiness,
  summarizeReadinessStates,
} from "./next-step-router.js";
import {
  CAPABILITY_ACTION_KIND_LABELS,
  CAPABILITY_EXECUTION_STATUS_LABELS,
  type AiStudioOverviewDetail,
  type CapabilityActionKind,
  type CapabilityAvailabilityStatus,
  type CapabilityCatalogSummary,
  type CapabilityCatalogView,
  type CapabilityDescriptor,
  type CapabilityEntryView,
  type CapabilityExecutionStatus,
  type CapabilitySameNameGroup,
  type PlatformId,
  type PlatformStatusSummary,
  type PolicyOverviewSummary,
} from "../shared/types.js";

const PLATFORM_LABELS: Record<PlatformId, string> = {
  colab: "Colab",
  flow: "Flow",
  aistudio: "AI Studio",
};

/**
 * Single source of truth for all three platforms' capability descriptors.
 * Covers Colab (4), Flow (5), and AI Studio (all 9 categories).
 * Additional capabilities can be appended via `extraDescriptors` during reviews
 * without hardcoding limits.
 */
export const CAPABILITY_CATALOG_DESCRIPTORS: readonly CapabilityDescriptor[] = [
  // ---- Colab (4) ----
  {
    id: "colab:usage",
    platform: "colab",
    title: "算力与会话查看",
    subtitle: "CU 余额、消耗速率、采样时间与活动实例归属",
    purposeTags: ["算力", "余额", "CU", "用量", "会话", "实例", "查询", "状态", "GPU", "TPU", "CPU"],
    modelAliases: ["Colab CU", "计算单元", "运行时列表"],
    models: ["CPU", "T4", "L4", "A100", "TPU"],
    inputs: ["已登录 Colab CLI 账号"],
    outputs: ["CU 余额", "消耗速率", "活动会话与归属明细"],
    accountRequirement: "本机 Colab CLI 已登录对应 Google 账号",
    unitKey: "cu",
    unitLabel: "CU（计算单元）",
    verifiedAt: null,
    platformOffers: true,
    panelRoute: { tab: "colab" },
    defaultBlockedReason: null,
    defaultRetestCondition: "完成 Colab CLI 只读连接并刷新采样后复测。",
    defaultNextAction: "前往 Colab 页查看实时或最近只读快照。",
    icon: "gpu",
  },
  {
    id: "colab:runtime",
    platform: "colab",
    title: "独立启动与释放运行时",
    subtitle: "按可用性选择 CPU / GPU / TPU / 高内存并核实释放",
    purposeTags: ["开机", "启动", "申请", "释放", "停机", "运行时", "算力", "机器", "GPU", "TPU", "高内存", "实例"],
    modelAliases: ["CPU", "T4", "L4", "A100", "V100", "TPU", "High-RAM"],
    models: ["cpu", "t4", "l4", "a100", "v100", "tpu"],
    inputs: ["硬件规格", "最长运行时限", "回收余量"],
    outputs: ["活动实例", "后端释放核验证据（sessions）"],
    accountRequirement: "Colab 会员账号且已完成 Windows 执行校准核验",
    unitKey: "cu",
    unitLabel: "CU（计算单元）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "默认保持只读，未核验 Windows 执行与释放路径前不会自动创建或停止云端实例。",
    panelRoute: { tab: "colab" },
    defaultBlockedReason: "Windows 独立启动与后端释放核验尚未开启，默认保持只读。",
    defaultRetestCondition: "在当前 Colab 任务内确认账号、最小预算与允许硬件，完成首次受监督开停验证后复测。",
    defaultNextAction: "查看 Colab 连接与校准状态。",
    icon: "gpu",
  },
  {
    id: "colab:script",
    platform: "colab",
    title: "脚本与 Notebook 运行",
    subtitle: "在指定实例上运行已核准脚本或 .ipynb，监管检查点与回收",
    purposeTags: ["脚本", "Notebook", "ipynb", "Python", "运行", "训练", "试跑", "算力", "批处理", "检查点", "日志"],
    modelAliases: ["Python", "Jupyter", "Notebook", "Colab Exec"],
    models: ["python_script", "notebook_ipynb"],
    inputs: ["已核准脚本 / .ipynb 模板", "可选输入文件", "时限与预算"],
    outputs: ["增量日志", "输出文件", "检查点与释放证据"],
    accountRequirement: "已核准脚本 SHA-256、设定预算上限并开启 Windows 受监督执行核验",
    unitKey: "cu",
    unitLabel: "CU（计算单元）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "仅运行经用户核准且 SHA-256 匹配的脚本或 Notebook 模板。",
    panelRoute: { tab: "colab" },
    defaultBlockedReason: "尚未开启 Windows 受监督执行核验或缺少已核准脚本/预算。",
    defaultRetestCondition: "完成脚本授权、预算设定与 Windows 短任务校准后复测。",
    defaultNextAction: "前往 Colab 查看执行核验要求。",
    icon: "code",
  },
  {
    id: "colab:files",
    platform: "colab",
    title: "运行时文件浏览与传输",
    subtitle: "浏览指定实例目录、上传输入与下载校验输出",
    purposeTags: ["文件", "上传", "下载", "传输", "目录", "Drive", "归档", "算力", "SHA-256"],
    modelAliases: ["Colab Files", "Drive 归档"],
    models: ["colab-cli-files"],
    inputs: ["目标自建实例", "本地允许输入路径或远端文件路径"],
    outputs: ["目录列表", "校验后的本地下载文件"],
    accountRequirement: "本机 Colab CLI 支持对应运行时文件传输且完成 Windows 实测",
    unitKey: "cu",
    unitLabel: "CU（计算单元）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "仅限经核实的指定实例与授权目录；Drive 归档与本地工作区权限相互独立。",
    panelRoute: { tab: "colab" },
    defaultBlockedReason: "Windows 环境下的运行时文件浏览与收发尚未完成实测核验。",
    defaultRetestCondition: "完成 Colab CLI 文件列表、上传、下载与 SHA-256 校验探测后复测。",
    defaultNextAction: "前往 Colab 了解文件传输核验状态。",
    icon: "folder",
  },

  // ---- Flow (5) ----
  {
    id: "flow:image",
    platform: "flow",
    title: "文生图与参考生图",
    subtitle: "Flow · Nano Banana · 多画幅与批量参考生图",
    purposeTags: ["生图", "图片", "壁纸", "文生图", "参考生图", "海报", "插画", "绘画", "图像", "创作"],
    modelAliases: ["Nano Banana", "Nano Banana Pro", "Imagen", "Flow Image"],
    models: ["Nano Banana", "Nano Banana Pro"],
    inputs: ["提示词", "可选参考图", "画幅与数量"],
    outputs: ["PNG/JPG 图片文件", "来源与版本记录"],
    accountRequirement: "隔离版 gflow-cli 已连接对应 Google 会员账号且已核价",
    unitKey: "flow_credits",
    unitLabel: "Flow 积分",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "Flow 中的 Nano Banana 使用 Flow 独立积分池，不与 AI Studio 同名模型自动切换或跨渠道补扣。",
    panelRoute: { tab: "flow", flowMode: "image" },
    defaultBlockedReason: "未检测到隔离版 gflow-cli 或 Flow 尚未连接。",
    defaultRetestCondition: "安装并连接固定版本 gflow-cli、核验账号与积分报价后复测。",
    defaultNextAction: "在当前 Flow 任务内安装并连接隔离版 gflow-cli。",
    icon: "image",
  },
  {
    id: "flow:image_edit",
    platform: "flow",
    title: "原图编辑与放大提取",
    subtitle: "局部修改、图生图、放大、提取素材与 SVG 编辑",
    purposeTags: ["改图", "编辑", "原图", "局部修改", "放大", "提取", "SVG", "图片", "生图"],
    modelAliases: ["Flow Edit", "Nano Banana Edit", "Upscale"],
    models: ["Flow Editor", "Nano Banana"],
    inputs: ["已有原图", "编辑说明或局部区域"],
    outputs: ["新版本图片", "保留原件与版本关联"],
    accountRequirement: "Flow 网页账号可见编辑工具及对应每日/积分限额",
    unitKey: "flow_credits",
    unitLabel: "Flow 积分 / 网页次数",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "明确区分网页编辑、云端再次生成与本地处理；未核实的 CLI 命令不默认开放给 Agent。",
    panelRoute: { tab: "flow", flowMode: "edit" },
    defaultBlockedReason: "局部编辑、放大与提取尚未接入自动化执行，当前需在 Flow 网页完成。",
    defaultRetestCondition: "核实 Flow 账号编辑权限、每日次数上限与可用非破坏回读后复测。",
    defaultNextAction: "前往 Flow 编辑页查看说明或去网页完成。",
    icon: "image",
  },
  {
    id: "flow:video",
    platform: "flow",
    title: "视频生成",
    subtitle: "Flow · Veo · 文生视频、图生视频、首尾帧与角色参考",
    purposeTags: ["视频", "生视频", "文生视频", "图生视频", "首尾帧", "分镜", "镜头", "动画", "短片", "Veo"],
    modelAliases: ["Veo", "Veo 2", "Veo 3", "Flow Video"],
    models: ["Veo"],
    inputs: ["提示词", "可选首尾帧/参考图/角色", "时长与分辨率"],
    outputs: ["MP4 视频文件", "容器与时长校验摘要"],
    accountRequirement: "Flow 已连接且当前模型/时长/分辨率组合已完成独立报价核验",
    unitKey: "flow_credits",
    unitLabel: "Flow 积分（按组合独立报价）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "视频必须按型号、时长与分辨率独立核价，严禁套用图片报价；不与 AI Studio 视频自动切换。",
    panelRoute: { tab: "flow", flowMode: "video" },
    defaultBlockedReason: "未检测到隔离版 gflow-cli 或视频组合报价尚未核实。",
    defaultRetestCondition: "连接 Flow 并确认目标模型/时长/分辨率独立报价且未禁用视频开关后复测。",
    defaultNextAction: "在当前 Flow 视频任务内安装并连接隔离版 gflow-cli 后再核价准备参数。",
    icon: "video",
  },
  {
    id: "flow:video_edit",
    platform: "flow",
    title: "视频编辑与场景交付",
    subtitle: "延长片段、修改视频、提取帧、排列场景与导出",
    purposeTags: ["视频编辑", "剪辑", "延长", "修改视频", "提取帧", "场景", "导出", "视频"],
    modelAliases: ["Flow Scene", "Extend Video", "Frame Extract"],
    models: ["Flow Scenebuilder"],
    inputs: ["已有视频片段", "延长或场景排列要求"],
    outputs: ["编辑后视频片段", "提取关键帧或场景导出"],
    accountRequirement: "Flow 网页账号可见场景与编辑工具",
    unitKey: "flow_credits",
    unitLabel: "Flow 积分 / 网页操作",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "明确区分本地抽帧与云端再次生成；当前不自动开放未核实的剪辑命令给 Agent。",
    panelRoute: { tab: "flow", flowMode: "edit" },
    defaultBlockedReason: "视频延长与场景编排尚未完成自动化验收，当前需在 Flow 网页完成。",
    defaultRetestCondition: "核实 Flow 场景工具可用性、报价与结果回读后复测。",
    defaultNextAction: "定位原素材后前往 Flow 网页完成编辑。",
    icon: "video",
  },
  {
    id: "flow:assets",
    platform: "flow",
    title: "素材与交付管理",
    subtitle: "查看素材、复用角色、核对逐项状态与零重生成补下载",
    purposeTags: ["素材", "交付", "下载", "补下载", "资产", "角色", "重命名", "额度"],
    modelAliases: ["Flow Assets", "原图补下载"],
    models: ["flow-assets"],
    inputs: ["已有任务编号或素材记录"],
    outputs: ["本地校验文件", "逐项生成/下载状态"],
    accountRequirement: "本地已有产物记录，或已连接 Flow 同步活动",
    unitKey: "flow_credits",
    unitLabel: "零重生成（仅查询/补下载）",
    verifiedAt: null,
    platformOffers: true,
    panelRoute: { tab: "flow" },
    defaultBlockedReason: "尚未连接 Flow，暂只能查看已有本地交付记录。",
    defaultRetestCondition: "连接隔离版 gflow-cli 后可同步远端素材与原文件补下载。",
    defaultNextAction: "前往 Flow 或任务中心查看已有素材与补下载入口。",
    icon: "doc",
  },

  // ---- AI Studio (all 9 categories) ----
  {
    id: "aistudio:chat",
    platform: "aistudio",
    title: "对话与分析",
    subtitle: "Gemini · 文字、图片、文档多模态分析与多轮追问",
    purposeTags: ["聊天", "对话", "问答", "文本", "文档", "图片", "多模态", "分析", "总结", "Gemini"],
    modelAliases: ["Gemini", "Gemini 2.5 Pro", "Gemini 2.5 Flash", "Chat"],
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    inputs: ["系统指令", "文字提示词", "可选图片/文档"],
    outputs: ["文本回答", "表格或结构化摘要", "会话引用"],
    accountRequirement: "AI Studio 普通非付费 Playground 会话（无关联付费 API Key）",
    unitKey: "model:gemini-2.5-pro",
    unitLabel: "网页会话次数（非付费核验）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "关联付费 API Key 可能产生开发者计费；插件绝不自动切换到开发者付费 API。",
    panelRoute: { tab: "aistudio", toolId: "chat" },
    defaultBlockedReason: "当前网页账号与计费状态尚未核实，仅开放本地草稿与人工网页接手。",
    defaultRetestCondition: "同步普通非付费 Playground 会话核验并确认无付费 Key 后复测。",
    defaultNextAction: "进入工具准备本地草稿，或打开普通 Playground 网页完成。",
    icon: "chat",
  },
  {
    id: "aistudio:image",
    platform: "aistudio",
    title: "Nano Banana 生图与改图",
    subtitle: "AI Studio · 文生图、连续改图与多版本保留",
    purposeTags: ["生图", "改图", "图片", "绘画", "视觉", "壁纸", "图像", "创作", "Nano Banana"],
    modelAliases: ["Nano Banana", "Nano Banana Pro", "Gemini Image", "生图", "改图"],
    models: ["Nano Banana", "Nano Banana Pro"],
    inputs: ["画面描述", "可选原图与参考图", "画幅与尺寸"],
    outputs: ["生成图片", "修改版本与参考图记录"],
    accountRequirement: "AI Studio 账号具备对应图像模型网页权益且无付费 API Key",
    unitKey: "model:nano-banana",
    unitLabel: "AI Studio 网页权益 / 次数",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "AI Studio 中的 Nano Banana 使用 AI Studio 独立账号与额度，不与 Flow 同名模型自动切换或跨渠道补扣。",
    panelRoute: { tab: "aistudio", toolId: "image" },
    defaultBlockedReason: "AI Studio 图像模型网页可用性与计费状态待核实，当前仅支持本地草稿。",
    defaultRetestCondition: "在普通 Playground 核实目标 Nano Banana 型号、张数限制与非付费状态后复测。",
    defaultNextAction: "准备提示词草稿，或手动对比 Flow 同名渠道后再选择。",
    icon: "image",
  },
  {
    id: "aistudio:reasoning",
    platform: "aistudio",
    title: "推理与决策",
    subtitle: "普通推理比较方案，与专用决策模型（如 Gemini Decision）分开标识",
    purposeTags: ["推理", "思考", "决策", "评分", "分类", "评估", "比较", "方案", "权重", "排序"],
    modelAliases: ["Gemini Thinking", "Gemini Decision", "思考模式", "决策模型", "Reasoning"],
    models: ["gemini-2.5-pro", "gemini-decision (示例·待单独核验)"],
    inputs: ["候选方案或待评素材", "约束条件、分类或评分标准"],
    outputs: ["分析依据", "比较表", "分类或评分结果"],
    accountRequirement: "普通推理需核实 AI Studio 会话；专用决策模型需按实际开放渠道独立核验",
    unitKey: "model:gemini-2.5-pro",
    unitLabel: "网页会话次数（按模型独立核验）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "普通推理（Gemini 思考模式）与专用决策模型（Gemini Decision 示例）分开标识；后者仅作能力发现参考，不承诺所有账号可用。",
    panelRoute: { tab: "aistudio", toolId: "reasoning" },
    defaultBlockedReason: "当前网页计费与模型开放状态待核实，仅支持本地准备分析条件与草稿。",
    defaultRetestCondition: "核实账号可见的思考/决策模型、输入格式与计费边界后复测。",
    defaultNextAction: "进入工具整理候选方案与评分标准草稿。",
    icon: "compare",
  },
  {
    id: "aistudio:speech",
    platform: "aistudio",
    title: "语音合成",
    subtitle: "单人旁白、多人对白、角色音色与朗读风格",
    purposeTags: ["配音", "旁白", "TTS", "语音", "朗读", "声音", "多人", "对白", "音色", "合成"],
    modelAliases: ["TTS", "Gemini TTS", "Generate Speech", "配音"],
    models: ["gemini-tts"],
    inputs: ["旁白正文或分角色台词", "音色选择", "朗读风格"],
    outputs: ["音频试听与下载文件"],
    accountRequirement: "AI Studio generate-speech 网页可见语音权限与非付费核验",
    unitKey: "model:gemini-tts",
    unitLabel: "网页语音次数（非付费核验）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "网页可选音色、长度限制与下载方式须逐账号核实；不会自动切换至付费 API。",
    panelRoute: { tab: "aistudio", toolId: "speech" },
    defaultBlockedReason: "尚未核实当前账号的网页语音合成权限与长度限制，当前仅支持本地草稿。",
    defaultRetestCondition: "核实 AI Studio 语音入口可用性、音色列表与导出格式后复测。",
    defaultNextAction: "进入工具保存台词草稿，或前往 AI Studio 语音页面完成。",
    icon: "mic",
  },
  {
    id: "aistudio:audio",
    platform: "aistudio",
    title: "音频理解",
    subtitle: "录音转写、内容摘要、提取字幕与时间点",
    purposeTags: ["录音", "转写", "时间点", "音频", "识别", "字幕", "摘要", "会议纪要", "听写"],
    modelAliases: ["Audio Understanding", "ASR", "转写", "时间点"],
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    inputs: ["录音文件", "转写/摘要/时间点提取指令"],
    outputs: ["带时间点的转写文本", "摘要或行动项"],
    accountRequirement: "AI Studio 网页支持对应音频大小与时长且无付费 API Key",
    unitKey: "model:gemini-2.5-pro",
    unitLabel: "网页会话次数（非付费核验）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "网页文件大小限制、时间点精度与费用须单独测试，默认仅本地准备清单不自动上传。",
    panelRoute: { tab: "aistudio", toolId: "audio" },
    defaultBlockedReason: "音频上传大小限制与计费状态尚未核实，当前仅支持本地草稿。",
    defaultRetestCondition: "核实普通 Playground 音频上传回读及非付费状态后复测。",
    defaultNextAction: "进入工具记录音频文件与提取要求草稿。",
    icon: "wave",
  },
  {
    id: "aistudio:music",
    platform: "aistudio",
    title: "音乐创作",
    subtitle: "Lyria · 原创配乐、曲风与器乐草稿准备",
    purposeTags: ["音乐", "配乐", "作曲", "Lyria", "器乐", "歌曲", "BGM", "旋律"],
    modelAliases: ["Lyria", "Lyria RealTime", "Music"],
    models: ["lyria"],
    inputs: ["曲风、节奏、情绪与使用场景描述"],
    outputs: ["音频试听与保存文件（依网页权限）"],
    accountRequirement: "账号与地区具备 Playground Lyria 会员权限",
    unitKey: "model:lyria",
    unitLabel: "网页实验额度（待核实）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "Lyria 账号、地区可用性与下载交付渠道须独立核实，不自动切换付费 API。",
    panelRoute: { tab: "aistudio", toolId: "music" },
    defaultBlockedReason: "当前未核实账号与地区的 Lyria 网页权限，仅开放本地创作草稿。",
    defaultRetestCondition: "在对应账号的 AI Studio Playground 确认 Lyria 可见性与导出能力后复测。",
    defaultNextAction: "进入工具准备曲风与场景草稿。",
    icon: "music",
  },
  {
    id: "aistudio:video",
    platform: "aistudio",
    title: "视频创作与理解",
    subtitle: "镜头提示、分镜分析与已有片段理解（待核实网页渠道）",
    purposeTags: ["视频", "视频理解", "分镜", "镜头", "片段", "Veo", "AI Studio 视频"],
    modelAliases: ["Veo", "Gemini Video", "视频理解"],
    models: ["veo", "gemini-2.5-pro"],
    inputs: ["视频片段或参考图", "镜头提示或分析要求"],
    outputs: ["片段分析摘要", "分镜提示（生成依网页权限）"],
    accountRequirement: "需核实当前网页会员是否开放视频生成/理解，与 Flow 积分完全独立",
    unitKey: "model:veo-aistudio",
    unitLabel: "AI Studio 独立额度（待核实）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "开发者接口有视频能力，但当前网页会员可用性待核；严禁自动切换到 Flow 消费积分。",
    panelRoute: { tab: "aistudio", toolId: "video" },
    defaultBlockedReason: "AI Studio 网页端视频生成权限尚未核实，且绝不自动切换至 Flow 扣积分。",
    defaultRetestCondition: "分别核实 AI Studio 网页视频理解与视频生成权益及计费后复测。",
    defaultNextAction: "进入工具保存分镜草稿，或手动查看 Flow 视频入口。",
    icon: "video",
  },
  {
    id: "aistudio:tools",
    platform: "aistudio",
    title: "开发与工具",
    subtitle: "搜索、代码执行、函数调用与 JSON 结构化输出",
    purposeTags: ["搜索", "代码执行", "函数调用", "JSON", "结构化输出", "开发", "工具", "Schema", "Grounding"],
    modelAliases: ["Function Calling", "Code Execution", "Search Grounding", "Structured Output", "JSON Schema"],
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    inputs: ["任务指令", "JSON Schema 或工具声明"],
    outputs: ["结构化 JSON", "引用来源或代码结果"],
    accountRequirement: "AI Studio 网页会话支持对应工具开关且无付费 API Key",
    unitKey: "model:gemini-2.5-pro",
    unitLabel: "网页会话次数（非付费核验）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "模型提出函数调用或代码片段不等于授权 Hub 执行外部操作或写入本地文件。",
    panelRoute: { tab: "aistudio", toolId: "tools" },
    defaultBlockedReason: "网页工具开关回读与计费状态待核实，当前仅支持本地准备指令与 Schema 草稿。",
    defaultRetestCondition: "核实普通 Playground 中搜索、代码执行、JSON 输出的可用性与导出结果后复测。",
    defaultNextAction: "进入工具编写 JSON Schema 或任务草稿。",
    icon: "code",
  },
  {
    id: "aistudio:experiments",
    platform: "aistudio",
    title: "实时交互与开发实验",
    subtitle: "Live 实时交互、Build 应用原型与 Agents 实验入口",
    purposeTags: ["Live", "Build", "Agents", "实时", "交互", "原型", "应用", "实验", "流式"],
    modelAliases: ["Gemini Live", "AI Studio Build", "AI Studio Agents", "实时交互"],
    models: ["gemini-live", "aistudio-build", "aistudio-agents"],
    inputs: ["实验目标", "输入材料与测试要求"],
    outputs: ["实验说明草稿或网页核验结果"],
    accountRequirement: "分别核验设备权限、运行环境、项目计费与退出条件",
    unitKey: "model:gemini-experimental",
    unitLabel: "独立实验额度（待核实）",
    verifiedAt: null,
    platformOffers: true,
    channelDisclaimer: "普通对话权限绝不包含发布应用、部署外部服务或访问麦克风/摄像头的许可。",
    panelRoute: { tab: "aistudio", toolId: "experiments" },
    defaultBlockedReason: "实验入口涉及独立运行环境、设备或项目计费条件，当前仅支持本地准备草稿。",
    defaultRetestCondition: "逐项核实 Live / Build / Agents 的账号权限、计费与安全退出条件后复测。",
    defaultNextAction: "进入工具准备实验目标草稿，或自行查看官方实验页。",
    icon: "link",
  },
];

/**
 * Explicit same-name model groups across platforms.
 * Used to remind users & Agents that identical model names stay strictly separated by platform.
 */
export const SAME_NAME_MODEL_GROUPS: readonly CapabilitySameNameGroup[] = [
  {
    alias: "Nano Banana",
    entryIds: ["aistudio:image", "flow:image"],
    platforms: ["aistudio", "flow"],
    note: "同名图像模型在 AI Studio 与 Flow 使用各自独立的账号、渠道与额度单位；搜索并列展示，绝不自动切换或跨渠道补扣。",
  },
  {
    alias: "Veo",
    entryIds: ["aistudio:video", "flow:video"],
    platforms: ["aistudio", "flow"],
    note: "同名视频模型在 AI Studio 与 Flow 权益与报价相互独立；严禁在某一路受限时自动跨平台扣用。",
  },
];

export interface EvaluateCapabilityCatalogInput {
  platforms: readonly PlatformStatusSummary[];
  aistudio?: AiStudioOverviewDetail;
  policy?: PolicyOverviewSummary;
  extraDescriptors?: readonly CapabilityDescriptor[];
  evaluatedAt?: string;
  query?: string | null;
  platformFilter?: PlatformId | null;
}

function makeEntry(
  desc: CapabilityDescriptor,
  patch: {
    accountAvailable: CapabilityAvailabilityStatus;
    manualExecutable: CapabilityExecutionStatus;
    agentExecutable: CapabilityExecutionStatus;
    actionKind: CapabilityActionKind;
    blockedReason: string | null;
    retestCondition: string | null;
    nextAction: string;
    verifiedAt?: string | null;
    degraded?: boolean;
    degradationReason?: string | null;
  },
): CapabilityEntryView {
  const canRunDirect =
    patch.actionKind === "run_direct" &&
    patch.manualExecutable === "direct" &&
    patch.accountAvailable === "yes";

  return {
    id: desc.id,
    platform: desc.platform,
    platformLabel: PLATFORM_LABELS[desc.platform],
    title: desc.title,
    subtitle: desc.subtitle,
    purposeTags: [...desc.purposeTags],
    modelAliases: [...desc.modelAliases],
    models: [...desc.models],
    inputs: [...desc.inputs],
    outputs: [...desc.outputs],
    accountRequirement: desc.accountRequirement,
    unitKey: desc.unitKey,
    unitLabel: desc.unitLabel,
    verifiedAt: patch.verifiedAt !== undefined ? patch.verifiedAt : desc.verifiedAt,
    platformOffers: desc.platformOffers,
    accountAvailable: patch.accountAvailable,
    manualExecutable: patch.manualExecutable,
    manualExecutableLabel: CAPABILITY_EXECUTION_STATUS_LABELS[patch.manualExecutable],
    agentExecutable: patch.agentExecutable,
    agentExecutableLabel: CAPABILITY_EXECUTION_STATUS_LABELS[patch.agentExecutable],
    actionKind: patch.actionKind,
    actionLabel: CAPABILITY_ACTION_KIND_LABELS[patch.actionKind],
    canRunDirect,
    blockedReason: patch.blockedReason,
    retestCondition: patch.retestCondition,
    nextAction: patch.nextAction,
    ...(desc.channelDisclaimer ? { channelDisclaimer: desc.channelDisclaimer } : {}),
    panelRoute: { ...desc.panelRoute },
    degraded: Boolean(patch.degraded),
    ...(patch.degradationReason ? { degradationReason: patch.degradationReason } : {}),
    ...(desc.icon ? { icon: desc.icon } : {}),
  };
}

function evaluateColabEntry(
  desc: CapabilityDescriptor,
  plat: PlatformStatusSummary | undefined,
  policy: PolicyOverviewSummary | undefined,
): CapabilityEntryView {
  if (!plat) {
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "repair_required",
      agentExecutable: "repair_required",
      actionKind: "repair_connection",
      blockedReason: "未获取到 Colab 状态摘要。",
      retestCondition: desc.defaultRetestCondition,
      nextAction: "刷新状态并检查 Colab CLI 连接。",
      degraded: true,
      degradationReason: "状态摘要缺失",
    });
  }

  const isDisabled = plat.disabled || plat.guardState === "disabled";
  const isMissingCli = plat.dependency?.installed === false;
  const isDisconnected = plat.connectionStatus === "disconnected";
  const isUnconfigured = plat.connectionStatus === "unconfigured";
  const isStale = plat.freshness === "stale" || plat.guardState === "stale_snapshot";
  const isHalted =
    plat.guardState === "verification_halted" || plat.guardState === "rate_limited";
  const hasReleasePending = Boolean(
    plat.colabReleasePendingAlerts && plat.colabReleasePendingAlerts.length > 0,
  );
  const winVerified = plat.colabStartEligibility
    ? plat.colabStartEligibility.canLaunchNormal
    : plat.colabSupervisedVerify
      ? plat.colabSupervisedVerify.evidenceSatisfiedForExecution
      : Boolean(policy?.colabWindowsExecutionVerified);
  const allowRunScript = Boolean(policy?.allowedActions.includes("colab:run_script"));

  if (isDisabled) {
    return makeEntry(desc, {
      accountAvailable: "no",
      manualExecutable: "unavailable",
      agentExecutable: "unavailable",
      actionKind: "view_only",
      blockedReason: plat.error?.message ?? "Colab 接入已禁用。",
      retestCondition: "重新启用 Colab 接入并完成只读刷新后复测。",
      nextAction: "在当前 Colab 页查看禁用原因并重新检查。",
      degraded: true,
      degradationReason: "平台已禁用",
    });
  }

  if (isMissingCli || isDisconnected || isUnconfigured) {
    const reason =
      plat.error?.message ??
      (isMissingCli
        ? "未检测到本机 Colab CLI。"
        : "Colab 尚未连接或无法读取账号状态。");
    return makeEntry(desc, {
      accountAvailable: isMissingCli || isUnconfigured ? "unknown" : "no",
      manualExecutable: "repair_required",
      agentExecutable: "repair_required",
      actionKind: "repair_connection",
      blockedReason: reason,
      retestCondition: desc.defaultRetestCondition,
      nextAction: isMissingCli
        ? "在当前 Colab 页安装并连接本机兼容 CLI。"
        : "在当前 Colab 页登录账号并重新检查。",
      degraded: isDisconnected || isMissingCli,
      degradationReason: isDisconnected ? "连接已断开" : isMissingCli ? "依赖缺失" : null,
    });
  }

  if (isHalted) {
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "repair_required",
      agentExecutable: "repair_required",
      actionKind: "repair_connection",
      blockedReason:
        plat.error?.message ??
        (plat.guardState === "rate_limited"
          ? "Colab 当前受限流保护，暂缓新操作。"
          : "Colab 当前处于核验停机保护状态。"),
      retestCondition: "待限流恢复或完成人工核验后刷新复测。",
      nextAction: "前往 Colab 查看具体告警与官方管理页。",
      verifiedAt: plat.sampledAt,
      degraded: true,
      degradationReason: plat.guardState === "rate_limited" ? "限流保护" : "核验暂停",
    });
  }

  if (desc.id === "colab:usage") {
    return makeEntry(desc, {
      accountAvailable: "yes",
      manualExecutable: "direct",
      agentExecutable: "direct",
      actionKind: "open_tool",
      blockedReason: hasReleasePending
        ? "存在尚未证实释放的自建实例，消耗速率未证实归零。"
        : isStale
          ? plat.staleReason ?? "当前只读采样已过期，请刷新核对最新用量。"
          : null,
      retestCondition: isStale || hasReleasePending ? "刷新状态并核对远端会话后复测。" : null,
      nextAction: hasReleasePending ? "立即核对未释放实例。" : "进入 Colab 查看算力与会话明细。",
      verifiedAt: plat.sampledAt,
      degraded: isStale || hasReleasePending,
      degradationReason: hasReleasePending
        ? "存在待释放核实实例"
        : isStale
          ? plat.staleReason ?? "只读数据已过期"
          : null,
    });
  }

  if (isStale) {
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "repair_required",
      agentExecutable: "repair_required",
      actionKind: "repair_connection",
      blockedReason:
        plat.staleReason ?? "Colab 只读数据已过期，为避免依据陈旧额度派发，暂缓写操作。",
      retestCondition: "刷新 Colab 只读快照并确认采样新鲜后复测。",
      nextAction: "先刷新 Colab 状态，再决定是否启动或运行。",
      verifiedAt: plat.sampledAt,
      degraded: true,
      degradationReason: plat.staleReason ?? "只读数据已过期",
    });
  }

  if (desc.id === "colab:files") {
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "unavailable",
      agentExecutable: "unavailable",
      actionKind: "view_only",
      blockedReason: desc.defaultBlockedReason,
      retestCondition: desc.defaultRetestCondition,
      nextAction: desc.defaultNextAction,
      verifiedAt: plat.sampledAt,
    });
  }

  if (hasReleasePending) {
    return makeEntry(desc, {
      accountAvailable: "yes",
      manualExecutable: "repair_required",
      agentExecutable: "unavailable",
      actionKind: "view_only",
      blockedReason: "存在尚未确认释放的自建实例（RELEASE_PENDING），暂缓新增开机或脚本运行。",
      retestCondition: "前往官方管理页确认实例停机并完成对账后复测。",
      nextAction: "进入 Colab 核对待释放实例。",
      verifiedAt: plat.sampledAt,
      degraded: true,
      degradationReason: "存在待释放核实实例",
    });
  }

  if (desc.id === "colab:script" && winVerified && allowRunScript) {
    return makeEntry(desc, {
      accountAvailable: "yes",
      manualExecutable: "direct",
      agentExecutable: "direct",
      actionKind: "run_direct",
      blockedReason: null,
      retestCondition: null,
      nextAction: "在 Colab 或通过已核准计划提交受监督脚本任务。",
      verifiedAt: plat.sampledAt,
    });
  }

  if (desc.id === "colab:script" && winVerified && !allowRunScript) {
    return makeEntry(desc, {
      accountAvailable: "yes",
      manualExecutable: "repair_required",
      agentExecutable: "repair_required",
      actionKind: "repair_connection",
      blockedReason: "已核验 Windows 执行，但当前策略尚未允许 colab:run_script 或缺少预算。",
      retestCondition: "完成当前 Colab 任务内脚本运行授权与预算上限确认后复测。",
      nextAction: "在当前 Colab 页确认授权范围并重新检查。",
      verifiedAt: plat.sampledAt,
    });
  }

  // Default honest state for colab:runtime and unverified colab:script
  return makeEntry(desc, {
    accountAvailable: winVerified ? "yes" : "unknown",
    manualExecutable: winVerified ? "unavailable" : "repair_required",
    agentExecutable: "unavailable",
    actionKind: "view_only",
    blockedReason:
      desc.id === "colab:runtime" && winVerified
        ? "独立开机/释放表单将在后续版本接入，当前请通过受监督短任务核验路径使用。"
        : desc.defaultBlockedReason,
    retestCondition: desc.defaultRetestCondition,
    nextAction: desc.defaultNextAction,
    verifiedAt: plat.sampledAt,
  });
}

function evaluateFlowEntry(
  desc: CapabilityDescriptor,
  plat: PlatformStatusSummary | undefined,
): CapabilityEntryView {
  if (!plat) {
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "repair_required",
      agentExecutable: "repair_required",
      actionKind: "repair_connection",
      blockedReason: "未获取到 Flow 状态摘要。",
      retestCondition: desc.defaultRetestCondition,
      nextAction: "刷新状态并检查隔离版 gflow-cli。",
      degraded: true,
      degradationReason: "状态摘要缺失",
    });
  }

  const isDisabled = plat.disabled || plat.guardState === "disabled";
  const isMissingCli = plat.dependency?.installed === false;
  const isDisconnected = plat.connectionStatus === "disconnected";
  const isUnconfigured = plat.connectionStatus === "unconfigured";
  const isStale = plat.freshness === "stale" || plat.guardState === "stale_snapshot";
  const isHalted =
    plat.guardState === "verification_halted" || plat.guardState === "rate_limited";
  const isVideoEntry = desc.id === "flow:video" || desc.id === "flow:video_edit";
  const videoDisabled = Boolean(plat.flowVideoDisabled);
  const hasLocalAssets = Boolean(
    (plat.flowImageItems && plat.flowImageItems.length > 0) ||
      (plat.flowVideoItems && plat.flowVideoItems.length > 0),
  );

  if (isDisabled) {
    return makeEntry(desc, {
      accountAvailable: "no",
      manualExecutable: "unavailable",
      agentExecutable: "unavailable",
      actionKind: "view_only",
      blockedReason: plat.error?.message ?? "Flow 接入已禁用。",
      retestCondition: "重新启用 Flow 接入并完成连接核验后复测。",
      nextAction: "在当前 Flow 页查看阻塞原因并重新检查。",
      degraded: true,
      degradationReason: "平台已禁用",
    });
  }

  if (desc.id === "flow:assets" && (isMissingCli || isDisconnected || isUnconfigured)) {
    return makeEntry(desc, {
      accountAvailable: hasLocalAssets ? "yes" : "unknown",
      manualExecutable: hasLocalAssets ? "direct" : "repair_required",
      agentExecutable: hasLocalAssets ? "direct" : "repair_required",
      actionKind: hasLocalAssets ? "open_tool" : "repair_connection",
      blockedReason: hasLocalAssets
        ? "当前离线，仅可查看已有本地产物；补下载需先恢复 Flow 连接。"
        : "未检测到隔离版 gflow-cli 或 Flow 尚未连接。",
      retestCondition: desc.defaultRetestCondition,
      nextAction: hasLocalAssets ? "前往 Flow 查看本地素材。" : "在当前 Flow 页安装并连接隔离版 gflow-cli。",
      degraded: isDisconnected || isMissingCli,
      degradationReason: isDisconnected ? "连接已断开" : isMissingCli ? "依赖缺失" : null,
    });
  }

  if (isMissingCli || isDisconnected || isUnconfigured) {
    const reason =
      plat.error?.message ??
      (isMissingCli
        ? "未检测到隔离版 gflow-cli。"
        : "Flow 尚未连接或无法核实账号与报价。");
    return makeEntry(desc, {
      accountAvailable: isMissingCli || isUnconfigured ? "unknown" : "no",
      manualExecutable: "repair_required",
      agentExecutable: "repair_required",
      actionKind: "repair_connection",
      blockedReason: reason,
      retestCondition: desc.defaultRetestCondition,
      nextAction: isMissingCli
        ? "在当前 Flow 页安装并连接隔离版 gflow-cli。"
        : "在当前 Flow 页登录账号或修复连接。",
      degraded: isDisconnected || isMissingCli,
      degradationReason: isDisconnected ? "连接已断开" : isMissingCli ? "依赖缺失" : null,
    });
  }

  if (isHalted) {
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "repair_required",
      agentExecutable: "repair_required",
      actionKind: "repair_connection",
      blockedReason:
        plat.error?.message ??
        (plat.guardState === "rate_limited"
          ? "Flow 当前受限流保护，暂缓新生成。"
          : "Flow 当前处于核验暂停状态。"),
      retestCondition: "待限流解除或完成人工核验后复测。",
      nextAction: "前往 Flow 查看具体告警。",
      verifiedAt: plat.sampledAt,
      degraded: true,
      degradationReason: plat.guardState === "rate_limited" ? "限流保护" : "核验暂停",
    });
  }

  // Independent video downgrade: leaves flow:image and flow:assets fully usable!
  if (isVideoEntry && videoDisabled) {
    return makeEntry(desc, {
      accountAvailable: "no",
      manualExecutable: "unavailable",
      agentExecutable: "unavailable",
      actionKind: "view_only",
      blockedReason:
        plat.flowVideoDisabledReason ??
        "Flow 视频功能已单独降级关闭；按张生图与只读查询不受影响。",
      retestCondition: "解除视频禁用开关并核实当前型号/时长/分辨率独立报价后复测。",
      nextAction: "如需图片生成可继续使用 Flow 文生图；视频待重新核验后开放。",
      verifiedAt: plat.sampledAt,
      degraded: true,
      degradationReason: "视频功能已单独禁用",
    });
  }

  if (isStale) {
    if (desc.id === "flow:assets") {
      return makeEntry(desc, {
        accountAvailable: "yes",
        manualExecutable: "direct",
        agentExecutable: "direct",
        actionKind: "open_tool",
        blockedReason: plat.staleReason ?? "Flow 额度采样已过期，仅可查看已有素材与本地记录。",
        retestCondition: "刷新 Flow 状态并重新核价后复测。",
        nextAction: "先刷新 Flow 状态再发起新生成。",
        verifiedAt: plat.sampledAt,
        degraded: true,
        degradationReason: plat.staleReason ?? "只读数据已过期",
      });
    }
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "repair_required",
      agentExecutable: "repair_required",
      actionKind: "repair_connection",
      blockedReason: plat.staleReason ?? "Flow 额度与报价数据已过期，为避免按陈旧报价扣用已暂缓生成。",
      retestCondition: "刷新 Flow 只读状态并重新获取最新报价后复测。",
      nextAction: "刷新 Flow 状态后再发起生成。",
      verifiedAt: plat.sampledAt,
      degraded: true,
      degradationReason: plat.staleReason ?? "只读数据已过期",
    });
  }

  if (desc.id === "flow:image" || desc.id === "flow:video") {
    return makeEntry(desc, {
      accountAvailable: "yes",
      manualExecutable: "direct",
      agentExecutable: "direct",
      actionKind: "run_direct",
      blockedReason: null,
      retestCondition: null,
      nextAction:
        desc.id === "flow:video"
          ? "前往 Flow 视频页选择模型、时长与分辨率并先核价。"
          : "前往 Flow 图片页输入描述、选择画幅与数量。",
      verifiedAt: plat.sampledAt,
    });
  }

  if (desc.id === "flow:assets") {
    return makeEntry(desc, {
      accountAvailable: "yes",
      manualExecutable: "direct",
      agentExecutable: "direct",
      actionKind: "open_tool",
      blockedReason: null,
      retestCondition: null,
      nextAction: "前往 Flow 或任务中心查看素材与补下载原文件。",
      verifiedAt: plat.sampledAt,
    });
  }

  // flow:image_edit & flow:video_edit -> explicit web handoff (no fake Run button!)
  return makeEntry(desc, {
    accountAvailable: "unknown",
    manualExecutable: "web_handoff",
    agentExecutable: "unavailable",
    actionKind: "web_handoff",
    blockedReason: desc.defaultBlockedReason,
    retestCondition: desc.defaultRetestCondition,
    nextAction: desc.defaultNextAction,
    verifiedAt: plat.sampledAt,
  });
}

function evaluateAiStudioEntry(
  desc: CapabilityDescriptor,
  plat: PlatformStatusSummary | undefined,
  ai: AiStudioOverviewDetail | undefined,
): CapabilityEntryView {
  const isDisabled = plat?.disabled || plat?.guardState === "disabled";
  const isDisconnected = plat?.connectionStatus === "disconnected";
  const isStale = plat?.freshness === "stale" || plat?.guardState === "stale_snapshot";
  const isHalted =
    plat?.guardState === "verification_halted" || plat?.guardState === "rate_limited";
  const domChanged = ai?.pageMode === "dom_changed";
  const paidKeyDetected = ai?.billingState === "paid_key_detected";
  const hasRiskBlocks = Boolean(ai && ai.riskBlocks.length > 0);
  const freeTierVerified = ai?.billingState === "free_tier_verified";
  const verifiedAt = ai?.sampledAt ?? plat?.sampledAt ?? desc.verifiedAt;
  const isExperimentalOrSpecialized =
    desc.id === "aistudio:music" ||
    desc.id === "aistudio:video" ||
    desc.id === "aistudio:experiments";

  if (isDisabled) {
    return makeEntry(desc, {
      accountAvailable: "no",
      manualExecutable: "draft_only",
      agentExecutable: "unavailable",
      actionKind: "save_draft",
      blockedReason: plat?.error?.message ?? "AI Studio 外部核验已禁用，仅保留本地草稿。",
      retestCondition: "重新启用 AI Studio 并完成普通非付费会话核验后复测。",
      nextAction: "仅可保存本地草稿，不会自动外发。",
      verifiedAt,
      degraded: true,
      degradationReason: "平台已禁用",
    });
  }

  if (isDisconnected) {
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "draft_only",
      agentExecutable: "unavailable",
      actionKind: "repair_connection",
      blockedReason:
        plat?.error?.message ?? "AI Studio 状态读取失败，已保留本地草稿能力。",
      retestCondition: "恢复 AI Studio 连接与计费状态读取后复测。",
      nextAction: "在当前 AI Studio 页修复连接或重新检查，期间可继续保存本地草稿。",
      verifiedAt,
      degraded: true,
      degradationReason: "连接已断开",
    });
  }

  if (paidKeyDetected) {
    return makeEntry(desc, {
      accountAvailable: "no",
      manualExecutable: "draft_only",
      agentExecutable: "unavailable",
      actionKind: "save_draft",
      blockedReason:
        "检测到关联付费 API Key，已阻止自动外发与付费回退；可仅准备本地草稿。",
      retestCondition: "切换回无付费 Key 的普通 Playground 会话并重新同步核验后复测。",
      nextAction: "进入工具仅保存本地草稿，切勿自动切换付费 API。",
      verifiedAt,
      degraded: true,
      degradationReason: "检测到付费 Key 风险",
    });
  }

  if (domChanged) {
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "web_handoff",
      agentExecutable: "unavailable",
      actionKind: "web_handoff",
      blockedReason:
        "检测到 AI Studio 网页结构变更（上游 DOM 改版），自动通道已停止；请使用本地草稿或人工网页接手。",
      retestCondition: "适配新页面结构并重新核验控件与非付费计费指示后复测。",
      nextAction: "保存草稿并前往官方网页人工完成，或等待适配更新。",
      verifiedAt,
      degraded: true,
      degradationReason: "上游页面结构变更",
    });
  }

  if (isHalted) {
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "draft_only",
      agentExecutable: "unavailable",
      actionKind: "save_draft",
      blockedReason:
        plat?.error?.message ??
        (plat?.guardState === "rate_limited"
          ? "AI Studio 当前受限流保护，暂缓自动提交。"
          : "AI Studio 当前处于核验暂停状态，仅保留本地草稿。"),
      retestCondition: "解除限流或完成人工验证后重新同步状态复测。",
      nextAction: "先准备本地草稿或前往官方网页核验。",
      verifiedAt,
      degraded: true,
      degradationReason: plat?.guardState === "rate_limited" ? "限流保护" : "核验暂停",
    });
  }

  if (isStale) {
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "draft_only",
      agentExecutable: "unavailable",
      actionKind: "save_draft",
      blockedReason:
        plat?.staleReason ?? "AI Studio 核验数据已过期，暂缓自动外发，仅支持本地草稿。",
      retestCondition: "重新同步普通非付费 Playground 会话状态后复测。",
      nextAction: "先刷新核验状态，或继续编辑本地草稿。",
      verifiedAt,
      degraded: true,
      degradationReason: plat?.staleReason ?? "核验数据已过期",
    });
  }

  if (freeTierVerified && !hasRiskBlocks) {
    if (desc.id === "aistudio:chat") {
      const cap = ai?.automationCapability;
      const autoReady = Boolean(
        cap &&
          cap.autoRunEnabled &&
          cap.bridgeConnected &&
          cap.permitBindingReliable &&
          cap.antiDuplicateGuardAvailable,
      );
      return makeEntry(desc, {
        accountAvailable: "yes",
        manualExecutable: "web_handoff",
        agentExecutable: autoReady ? "direct" : "web_handoff",
        actionKind: "web_handoff",
        blockedReason: autoReady
          ? null
          : "已核实非付费会话；侧栏内多轮直聊尚未验收，当前支持人工网页接手与结果导入。",
        retestCondition: autoReady
          ? null
          : "完成侧栏多轮追问上下文、附件范围与计费来源实测后开放直接对话。",
        nextAction: autoReady
          ? "Agent 可通过一次性许可分析，手动可打开普通 Playground 接手。"
          : "打开普通 Playground 网页完成并导入结果。",
        verifiedAt,
      });
    }

    if (!isExperimentalOrSpecialized) {
      return makeEntry(desc, {
        accountAvailable: "yes",
        manualExecutable: "web_handoff",
        agentExecutable: "web_handoff",
        actionKind: "web_handoff",
        blockedReason: `${desc.title}的侧栏原生直连执行尚未完成实测，当前支持本地草稿与人工网页接手。`,
        retestCondition: desc.defaultRetestCondition,
        nextAction: "准备参数草稿，或打开 AI Studio 网页完成。",
        verifiedAt,
      });
    }
  }

  if (hasRiskBlocks) {
    const firstBlock = ai!.riskBlocks[0]!;
    return makeEntry(desc, {
      accountAvailable: "unknown",
      manualExecutable: "draft_only",
      agentExecutable: "unavailable",
      actionKind: "save_draft",
      blockedReason: `${firstBlock.title}：${firstBlock.reason}`,
      retestCondition: desc.defaultRetestCondition,
      nextAction: "仅保存本地草稿，或手动前往网页核实后操作。",
      verifiedAt,
      degraded: true,
      degradationReason: firstBlock.title,
    });
  }

  // Default honest state on fresh install / unverified billing
  return makeEntry(desc, {
    accountAvailable: "unknown",
    manualExecutable: "draft_only",
    agentExecutable: isExperimentalOrSpecialized ? "unavailable" : "draft_only",
    actionKind: "save_draft",
    blockedReason: desc.defaultBlockedReason,
    retestCondition: desc.defaultRetestCondition,
    nextAction: desc.defaultNextAction,
    verifiedAt,
  });
}

function summarizeEntries(entries: readonly CapabilityEntryView[]): CapabilityCatalogSummary {
  const byPlatform: Record<PlatformId, number> = { colab: 0, flow: 0, aistudio: 0 };
  let directManualCount = 0;
  let webHandoffCount = 0;
  let draftOnlyCount = 0;
  let repairRequiredCount = 0;
  let unavailableCount = 0;

  for (const entry of entries) {
    byPlatform[entry.platform] += 1;
    switch (entry.manualExecutable) {
      case "direct":
        directManualCount += 1;
        break;
      case "web_handoff":
        webHandoffCount += 1;
        break;
      case "draft_only":
        draftOnlyCount += 1;
        break;
      case "repair_required":
        repairRequiredCount += 1;
        break;
      case "unavailable":
        unavailableCount += 1;
        break;
    }
  }

  return {
    total: entries.length,
    byPlatform,
    directManualCount,
    webHandoffCount,
    draftOnlyCount,
    repairRequiredCount,
    unavailableCount,
    byReadiness: summarizeReadinessStates(entries),
  };
}

/**
 * Dynamically evaluates the unified three-platform capability catalog from live
 * platform summaries, AI Studio billing/DOM observations, and policy permissions.
 *
 * Each platform degrades independently — faults/stale data/missing CLI/disabled video
 * on one platform never block or hide the other two platforms.
 */
export function evaluateCapabilityCatalog(
  input: EvaluateCapabilityCatalogInput,
): CapabilityCatalogView {
  const byPlatform = new Map<PlatformId, PlatformStatusSummary>();
  for (const plat of input.platforms) {
    byPlatform.set(plat.id, plat);
  }

  const allDescriptors: CapabilityDescriptor[] = [
    ...CAPABILITY_CATALOG_DESCRIPTORS,
    ...(input.extraDescriptors ?? []),
  ];

  // Deduplicate by id while letting extraDescriptors override or extend cleanly
  const deduped = new Map<string, CapabilityDescriptor>();
  for (const desc of allDescriptors) {
    deduped.set(desc.id, desc);
  }

  const entries: CapabilityEntryView[] = [];
  for (const desc of deduped.values()) {
    const colabPlat = byPlatform.get("colab");
    const flowPlat = byPlatform.get("flow");
    const aiPlat = byPlatform.get("aistudio");
    let rawEntry: CapabilityEntryView;
    if (desc.platform === "colab") {
      rawEntry = evaluateColabEntry(desc, colabPlat, input.policy);
    } else if (desc.platform === "flow") {
      rawEntry = evaluateFlowEntry(desc, flowPlat);
    } else {
      rawEntry = evaluateAiStudioEntry(desc, aiPlat, input.aistudio);
    }
    const readiness = classifyCapabilityReadiness(rawEntry, {
      platform:
        desc.platform === "colab"
          ? colabPlat
          : desc.platform === "flow"
            ? flowPlat
            : aiPlat,
      aistudio: input.aistudio,
      policy: input.policy,
    });
    entries.push({
      ...rawEntry,
      readinessState: readiness.readinessState,
      readinessLabel: readiness.readinessLabel,
      primaryNextStep: readiness.primaryNextStep,
    });
  }

  return {
    schemaVersion: 1,
    evaluatedAt: input.evaluatedAt ?? new Date().toISOString(),
    query: input.query?.trim() || null,
    platformFilter: input.platformFilter ?? null,
    entries,
    summary: summarizeEntries(entries),
    sameNameGroups: SAME_NAME_MODEL_GROUPS.map((g) => ({
      alias: g.alias,
      entryIds: [...g.entryIds],
      platforms: [...g.platforms],
      note: g.note,
    })),
  };
}
