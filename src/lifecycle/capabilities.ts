import type {
  CapabilityMatrixEntry,
  LifecyclePackageInfo,
} from "../shared/index.js";

export const LIFECYCLE_PLUGIN_NAME = "ai-hub";
export const LIFECYCLE_PLUGIN_VERSION = "0.2.0";
export const COMPATIBLE_SCHEMA_CEILING = 5;

/**
 * Single source of truth describing what this packaged version (v0.2.0) has verified
 * via automated / read-only / strict validation vs what remains NOT_ENABLED or NOT_RUN.
 */
export const HUB_PACKAGE_CAPABILITY_MATRIX: readonly CapabilityMatrixEntry[] = [
  {
    target: "desktop_host",
    displayName: "Antigravity 插件包、原生四页右侧栏与全局工具箱",
    currentStageLabel: "0.2.0 打包、桥接与升级回退已自动化验证 · 真实桌面交互与 5 人试用待实测（NOT_RUN）",
    verifiedCapabilities: [
      "V01–V08 / V25 / V27：build/plugin 目录与 dist/ai-hub-0.2.0.zip 均通过 agy plugin validate --strict --json（0 error / 0 warning）与确定性 SHA-256 清单核验",
      "无头 Chromium + 严格默认 CSP（default-src 'none'）+ SEP-1865 postMessage 桥接验证原生四页右侧栏（总览/Colab/Flow/AI Studio + 顶栏任务中心/设置）、320–1000px 响应式、深浅色主题、键盘导航、输入法/焦点/选区保护、消除已连接面板 text_only 误报与日常页面零工程墙",
      "全局工具箱（proj_000000000000）零向导直入、按任务工作区绑定与单次复制不改默认位置、4 选 2 产物与单条消息受限交接（零新增消费授权）、双入口统一预算/任务中心与 5 类执行渠道真值防误提交",
      "隔离目录安装、0.1.0（schema v4）→ 0.2.0（schema v5）迁移前一致性备份（同名旧项目不合并、旧权限不扩至全局）、迁移失败封锁与防重安全回退、卸载前 RELEASE_PENDING 交还守卫自动化闭环",
    ],
    notEnabledOrNotRun: [
      "真实 Antigravity 桌面 App 主配置目录冷启动/重开/账号与工作区切换/320–1000px/明暗主题/125% 与 150% 缩放真机交互核验（NOT_RUN）",
      "5 位未参与开发者的陌生用户试用（10/30/90 秒指标与模拟/扣用风险识别）（NOT_RUN）",
    ],
    externalToolBoundary:
      "严禁自动修改用户日常主配置目录（~/.gemini/config/plugins 或 config.json），正式安装由用户按手册手动或在独立测试工作区隔离验证后执行。",
  },
  {
    target: "colab",
    displayName: "Google Colab（4 项能力：用量、独立开停、脚本/Notebook、文件传输与复用）",
    currentStageLabel: "只读本机对照已验证 · 独立开停/文件传输/实例复用/长短任务仅隔离假 CLI 验证 · 真实云端算力待授权（NOT_RUN）",
    verifiedCapabilities: [
      "T02 / V09：本机 google-colab-cli 0.8.1 只读查询对照一致，5 态数据状态、最多 48 点真实历史曲线（不足 2 点不画假折线）、混合总 CU（非纯赠额）与三态实例归属",
      "V10 / T09 / T10：隔离假 CLI 验证无脚本独立启动/释放运行时（含 highMem/倒计时/sessions 防重与释放核实）、受监督短任务五步闭环与长任务检查点监管及 RELEASE_PENDING 持续告警",
      "V11 / V12：隔离假 CLI 验证指定实例文件浏览与原子 SHA-256 校验收发（execCount=0、Drive 权限独立）、Agent 通过 reuseRuntimeId 复用手动自建实例（newCalls=0、不突破原回收期限）及 interrupt_job/restart_kernel 诚实探测",
    ],
    notEnabledOrNotRun: [
      "真实 Windows 云端算力独立开机、文件收发、短/长任务运行、实例复用与实际 CU 扣费/后端释放实测：NOT_RUN（需单独测试预算与本人核准 windowsExecutionVerified）",
    ],
    externalToolBoundary:
      "沿用本机 colab CLI 独立授权；AI Hub 卸载绝不删除 colab OAuth 凭据，清理登录由原工具完成。",
  },
  {
    target: "flow",
    displayName: "Google Flow（5 项能力：生图、改图放大、生视频、场景编排、失联补下载）",
    currentStageLabel: "只读解析、按张生图/改图、四维报价生视频/场景与失联补下载仅隔离假 CLI 验证 · 真实平台实测待授权（NOT_RUN）",
    verifiedCapabilities: [
      "T03 / V13 / V14：隔离固定版 gflow-cli v0.124.0 只读解析多积分池、Nano Banana/Pro/imagen-4 同名不跨平台、按张核价与双约束（积分池+张数）、原图谱系链与 5 类改图/放大/提取诚实路由及 SVG XSS 防护",
      "T12 / V15 / V16：四输入模式视频生成与 specKey 防复用图片/其他规格报价、提交前变价/换号/过期拦截、MP4/WebM 二进制容器核验、本机 0 积分抽帧/场景编排导出一致性与网页编辑/云端重生成严格分层",
      "V17 / T08：失联项三分支远端证据判定（待核对保预留禁重投 / 零重生成单张补下载 / 仅重试已证实未提交项）、commandId 跨重启幂等与双端对称 FlowRecoverySummary",
    ],
    notEnabledOrNotRun: [
      "隔离安装真实 gflow-cli v0.124.0、官网余额对照与真实生图/改图/生视频扣分及补下载实测：NOT_RUN（需用户授权与独立测试预算）",
    ],
    externalToolBoundary:
      "gflow-cli 不随插件分发；未核实的剪辑/批量命令不默认开放给 Agent；卸载绝不触碰 gflow 配置或浏览器登录态。",
  },
  {
    target: "aistudio",
    displayName: "Google AI Studio（按用途 9 类工具与跨平台串联协作）",
    currentStageLabel: "全 9 类用途面板/草稿/网页接手与受控离线跨平台闭环已验证 · 真实在线自动提交安全关闭且真实消费待授权（NOT_RUN）",
    verifiedCapabilities: [
      "T04 / T13 / T14 / V18：Fail-Closed 四态计费与页面核验（含 specialized_tool 净化入口、零付费 API 回退）、按用途草稿与附件预检、四重防注入导入、默认 bridge=null 安全保持 handoff_required 与 127.0.0.1 离线 DOM 一次性许可验证",
      "V19–V24：完整覆盖 Gemini 多轮对话与干净分支、AI Studio Nano Banana 连续改图（锁定 ai_studio_web）、单/多人配音（planHash 预览、WAV/MP3/OGG 校验）、录音转写与时间点边界核验（缺失/越界标未知）、普通推理 vs 专门决策示例（Gemini Decision 不设发布门槛）及工具不扩权、Lyria/视频/Live/Build/Agents 五项实验可用性矩阵（硬锁麦克风/摄像头/部署/发布）",
      "T15 / T17 / V26：跨平台多进程自动化验证「Flow 4 选 2 → V08 选择性交接 → Gemini 分析 → Colab 复用手动实例（newCalls=0）」与自主 4 图门禁闭环、四类故障冷重启零重投恢复及四层防伪终验裁决",
    ],
    notEnabledOrNotRun: [
      "真实在线 aistudio.google.com 网页接手与全 9 类工具逐账号可用性实测：NOT_RUN（默认自动提交安全关闭）",
      "主观语音自然度与角色区分度人工试听评审（V21 voiceQualityAudit）：NOT_RUN",
      "真实单平台与真实跨平台三平台最小闭环在线消费终验（V26 real_single_platform / real_three_platform_autonomous）：NOT_RUN（缺少独立测试预算与用户单独消费授权，严禁以模拟/假 CLI 冒充实测）",
    ],
    externalToolBoundary:
      "登录完全在宿主或用户浏览器中完成；AI Hub 数据库不保存 Cookie/API Key，卸载绝不触碰浏览器资料。",
  },
];

export function buildLifecyclePackageInfo(databaseSchemaVersion: number): LifecyclePackageInfo {
  return {
    pluginName: LIFECYCLE_PLUGIN_NAME,
    version: LIFECYCLE_PLUGIN_VERSION,
    databaseSchemaVersion,
    packageFormat: "Antigravity Native Plugin (build/plugin + dist/ai-hub-0.2.0.zip)",
    compatibleSchemaCeiling: COMPATIBLE_SCHEMA_CEILING,
    realDesktopHostLoadStatus: "NOT_RUN",
    realPlatformSpendStatus: "NOT_RUN",
  };
}
