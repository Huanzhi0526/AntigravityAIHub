import type {
  CapabilityMatrixEntry,
  LifecyclePackageInfo,
} from "../shared/index.js";

export const LIFECYCLE_PLUGIN_NAME = "ai-hub";
export const LIFECYCLE_PLUGIN_VERSION = "0.1.0";
export const COMPATIBLE_SCHEMA_CEILING = 5;

/**
 * Single source of truth describing what this packaged version (v0.1.0) has verified
 * via automated / read-only / strict validation vs what remains NOT_ENABLED or NOT_RUN.
 */
export const HUB_PACKAGE_CAPABILITY_MATRIX: readonly CapabilityMatrixEntry[] = [
  {
    target: "desktop_host",
    displayName: "Antigravity 插件包与右侧栏",
    currentStageLabel: "打包与桥接已验证 · 真实桌面主环境待授权实测（NOT_RUN）",
    verifiedCapabilities: [
      "build/plugin 目录与 dist/ai-hub-0.1.0.zip 均通过 agy plugin validate --strict --json（0 error / 0 warning）",
      "无头 Chromium + 严格默认 CSP + SEP-1865 postMessage 桥接验证原生四栏右侧栏（总览/Colab/Flow/AI Studio + 任务中心/设置）、深浅色与窄栏零水平溢出",
      "隔离目录安装、0.1.0（schema v4）→ 0.2 全局工具箱（schema v5）迁移前一致性备份（不合并重名旧项目、不扩大旧权限至全局）、迁移失败封锁与防重安全回退、卸载前 RELEASE_PENDING 交还守卫自动化闭环",
    ],
    notEnabledOrNotRun: [
      "真实 Antigravity 桌面 App 主配置目录安装、aux_pane 实时渲染与人工点击交互（NOT_RUN）",
      "陌生用户 5 人可用性试用（NOT_RUN）",
    ],
    externalToolBoundary:
      "严禁自动修改用户日常主配置目录（~/.gemini/config/plugins 或 config.json），正式安装由用户按手册手动或隔离验证后执行。",
  },
  {
    target: "colab",
    displayName: "Google Colab",
    currentStageLabel: "只读本机对照已验证 · 短/长任务监管与检查点仅隔离假 CLI 验证 · 真实云端算力待授权（NOT_RUN）",
    verifiedCapabilities: [
      "T02：本机 google-colab-cli 0.8.1 只读查询对照一致，展示混合总 CU（非纯赠额）、三态实例归属与陈旧降级",
      "T09：隔离假 CLI 子进程验证受监督短任务五步闭环（new→upload→exec→download→stop→sessions）与 RELEASE_PENDING 告警",
      "T10：隔离假 CLI 子进程验证 .py/.ipynb 模板门禁、阈值前主动保存检查点、暂停续监、四类故障受限回收与三态交付报告",
    ],
    notEnabledOrNotRun: [
      "真实 Windows 云端算力开机、长/短任务脚本运行与实际 CU 扣费/释放实测：NOT_RUN（需单独测试预算与本人核准 windowsExecutionVerified）",
    ],
    externalToolBoundary:
      "沿用本机 colab CLI 独立授权；AI Hub 卸载绝不删除 colab OAuth 凭据，清理登录由原工具完成。",
  },
  {
    target: "flow",
    displayName: "Google Flow",
    currentStageLabel: "只读解析、按张生图与按报价生视频仅隔离假 CLI 验证 · 真实平台实测待授权（NOT_RUN）",
    verifiedCapabilities: [
      "T03：隔离版本固定（gflow-cli v0.124.0）只读解析多积分池、默认不补扣 AI credits、429 退避与风控停试",
      "T11：隔离假 gflow 子进程验证按张独立核价、单次积分硬上限、四项二进制图像核验与单张补下载（禁止整批重跑）",
      "T12：隔离假 gflow 子进程验证四维独立视频核价（禁复用图片报价）、防盲目退款取消、MP4/WebM 容器校验与视频独立禁用隔离",
    ],
    notEnabledOrNotRun: [
      "隔离安装真实 gflow-cli v0.124.0、官网余额对照与真实生图/生视频扣分实测：NOT_RUN（需用户授权与独立测试预算）",
    ],
    externalToolBoundary:
      "gflow-cli 不随插件分发；AI Hub 卸载绝不触碰 gflow 配置或浏览器登录态。",
  },
  {
    target: "aistudio",
    displayName: "Google AI Studio",
    currentStageLabel: "计费核验、草稿、人工接手与离线模拟 DOM 许可框架已验证 · 真实在线自动提交安全关闭（NOT_RUN）",
    verifiedCapabilities: [
      "T04：Fail-Closed 三态计费风险识别、纯净普通 Playground URL 净化、项目内本地草稿与附件 SHA-256 预检（零上传零付费 API）",
      "T13：waiting_handoff 人工网页接手、四重校验纯数据结果导入（防越权注入）与幂等单次下游推进",
      "T14：默认 bridge=null 诚实保持 handoff_required；本地 127.0.0.1 离线 Chromium 模拟 DOM 验证一次性许可、双阶段复查、付费突变无损降级与失联对账防重交",
      "T15：多进程协议级自动化验证“AI Studio 接手分析 → Flow 逐张生成 4 张参考图 → Colab 4 图互异硬门禁试跑 → delivery-manifest.json”（允许人工接手的三平台集成验收）",
      "T17：多进程受控离线（127.0.0.1 模拟 Playground DOM + 假 gflow + 假 colab）零人工接手三平台自动贯通、四大故障注入（换号/超预算/回执丢失/冷重启）零重复恢复与真实自主四门槛硬拦截已验证",
    ],
    notEnabledOrNotRun: [
      "真实在线 aistudio.google.com 宿主浏览器自动提交与人工跑通闭环：NOT_RUN（默认自动提交安全关闭；需真实账号授权）",
      "T17（#18）真实在线三平台自主终验：NOT_RUN（缺少独立真实测试预算与 AI Studio / Flow / Colab 三平台真实在线最小闭环实测，严禁以模拟/假 CLI 冒充实测）",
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
    packageFormat: "Antigravity Native Plugin (build/plugin + dist/ai-hub-0.1.0.zip)",
    compatibleSchemaCeiling: COMPATIBLE_SCHEMA_CEILING,
    realDesktopHostLoadStatus: "NOT_RUN",
    realPlatformSpendStatus: "NOT_RUN",
  };
}
