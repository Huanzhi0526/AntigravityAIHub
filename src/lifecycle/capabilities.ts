import type {
  CapabilityMatrixEntry,
  LifecyclePackageInfo,
} from "../shared/index.js";

export const LIFECYCLE_PLUGIN_NAME = "ai-hub";
export const LIFECYCLE_PLUGIN_VERSION = "0.4.0";
export const COMPATIBLE_SCHEMA_CEILING = 5;

/**
 * Single source of truth describing what this packaged version (v0.4.0) has verified
 * via automated / read-only / strict validation vs what remains BLOCKED or NOT_RUN.
 */
export const HUB_PACKAGE_CAPABILITY_MATRIX: readonly CapabilityMatrixEntry[] = [
  {
    target: "desktop_host",
    displayName: "Antigravity 插件包、原生四页右侧栏、全局工具箱与组件维护",
    currentStageLabel: "0.4.0 打包、桥接、防重提交、组件维护与升级回退已自动化及隔离桌面联测验证 · 5 人试用待实测（NOT_RUN）",
    verifiedCapabilities: [
      "R01 / R05 / R06 / R30 / R32 / #82：build/plugin 目录与 dist/ai-hub-0.4.0.zip 均通过 agy plugin validate --strict --json（0 error / 0 warning / 0 notes）与确定性 SHA-256 清单核验",
      "按用途 5 态就绪路由（R01）与账号隔离草稿、消除未就绪假发送/诊断跳转；统一授权与预算接续（R05，零消费 quoteOnly 屏障不因安装/登录完成自动转为真实提交）与 6 阶段失联防重提交守卫（R06，仅重试已证实未提交项）",
      "无头 Chromium + 严格默认 CSP（default-src 'none'）+ SEP-1865 postMessage 桥接验证原生四页侧栏（总览/Colab/Flow/AI Studio + 顶栏任务中心/设置）、320–1000 px、明暗双主题、125%/150% 缩放、全键盘与 IME/焦点/选区保护，日常四页零字面量 NOT_RUN 工程墙",
      "三平台受管组件维护与安全回退（R30，含 v5 范围任务盘点与项目暂停拦截、使用中资源/未决结算锁止、仅删受管件绝不碰外部用户工具与凭据）、0.1.0 (v4) → 0.2.0 / 0.3.0 / 0.4.0 (v5) 迁移前一致性备份、迁移失败封锁回退与 RELEASE_PENDING 卸载守卫",
    ],
    notEnabledOrNotRun: [
      "真实 Antigravity 桌面 App 主配置目录冷启动/连续唤起/换号/跨工作区/关闭重开/刷新/320–1000 px/明暗主题/125% 与 150% 缩放人工真机核验（NOT_RUN）",
      "5 位未参与开发者的陌生用户试用（10 秒识别用途 / 30 秒找下一步 / 90 秒到准备完成或本人确认，4/5 独立完成且 5/5 辨认费用与停止方式）（NOT_RUN）",
    ],
    externalToolBoundary:
      "严禁自动修改用户日常主配置目录（~/.gemini/config/plugins 或 config.json），正式安装由用户按手册手动或在独立测试工作区隔离验证后执行。",
  },
  {
    target: "colab",
    displayName: "Google Colab（R02 / R07–R12：本机识别、受管安装、开停验证、文件往返、脚本与复用长任务）",
    currentStageLabel: "本机 0.8.1 只读实测已通过 · 受管安装/开停/真实 0.8.1 文件往返/脚本 Notebook/复用长任务已隔离自动化验证 · 真实云端算力待授权（NOT_RUN）",
    verifiedCapabilities: [
      "R02：本机 google-colab-cli 0.8.1 严格只读实测对照一致（colab version / usage / sessions），5 态诊断清晰区分 log_not_writable 与 not_found，三态用量（no_record / zero / query_failed）与三态实例归属，mutatingCommandsExecuted = 0",
      "R07 / R08 / R09：锁定 google-colab-cli==0.8.1（SHA-256 校验与暂存回滚、兼容跳过与并发安装锁）、首次受监督开停验证独立授权（单次限额/后端复查/禁用未核实动作）与日常多档位硬件开机、实际规格核对及全路径 RELEASE_PENDING 告警",
      "R10 / R11 / R12：按真实 0.8.1 顶层 ls -s 纯文本解析（大小/哈希/软链接诚实标未知）与 .part 原子往返校验（Drive 授权独立）、已批准 .py/.ipynb SHA-256 指纹核验与单元格错位定位、指定实例复用移交（newRuntimeCalls = 0、externalReleaseCalls = 0）及长任务心跳/检查点/睡眠/重启/撤销/无检查点零重复恢复",
    ],
    notEnabledOrNotRun: [
      "真实 Windows 云端算力首次受监督开停、日常开机、真实文件上传下载、脚本/Notebook 云端运行、复用长任务与实际 CU 扣费/后端释放实测：NOT_RUN（需单独测试预算与本人授权）",
    ],
    externalToolBoundary:
      "优先复用本机兼容官方 colab CLI；受管安装隔离于独立受管目录且支持干净移除，卸载绝不删除用户既有工具或 colab OAuth 凭据。",
  },
  {
    target: "flow",
    displayName: "Google Flow（R03 / R13–R19：真实 0.124.0 契约、按需安装登录、生图改图、四模式生视频、场景与补下载）",
    currentStageLabel: "隔离未登录 gflow-cli 0.124.0 真实 --help --json 契约已实测 · 安装登录/生图改图/生视频/场景/补下载已隔离自动化验证 · 真实线上消费待授权（NOT_RUN）",
    verifiedCapabilities: [
      "R03 / R13：在独立隔离环境中实跑未登录真实 gflow-cli 0.124.0 --help --json 核实真实命令契约（移除上游不存在的 image/video quote、--pool、--max-credits、--provider、auth status --json 等假参数）；按需受管安装锁定 gflow-cli==0.124.0、剥离供应商 Key/.env、独立登录入口、纯文本 auth status 解析与换号确认",
      "R14 / R15：按模型限次与共享模型池（首次使用后 24 小时重置、绝不将官方限额或本机计数冒充跨设备剩余）、逐张保存原图谱系（部分失败保留成功张、按项恢复零整批重跑）及连续改图/局部修改/放大/提层/SVG XSS 净化",
      "R16 / R17 / R18 / R19：严格按真实 0.124.0 视频参数（omni-1.2-flash / omni-1.2 / veo-lite / veo-lite-lp、360p/720p、9:16/16:9）执行文字、图片、首尾帧、角色参考生视频与规格价格核对；本机 0 积分抽帧/场景编排（顶层 scene 契约）与云端步骤分层；真实 data media <id> --check --json / data download <id> --out 补下载（区分视频可补下与图片限制，绝不覆盖原文件或重生成）",
    ],
    notEnabledOrNotRun: [
      "真实登录 Google Flow 官网账号并执行真实按模型生图、改图放大、四模式生视频扣分与远端原编号补下载实测：NOT_RUN（需用户授权与独立测试预算）",
    ],
    externalToolBoundary:
      "gflow-cli 不随插件分发；受管安装严格隔离 GFLOW_CLI_HOME，卸载仅移除受管目录，绝不触碰用户浏览器登录态或外部自建配置。",
  },
  {
    target: "aistudio",
    displayName: "Google AI Studio（R04 / R20–R29 + R31：可行性门禁、无自建服务器本地会员连接器、9 类工具与跨平台成片）",
    currentStageLabel: "R04 生产门禁保持受阻（BLOCKED）· 本地 Native Messaging IPC 与 9 类工具/跨平台成片已隔离自动化验证 · 真实在线会员执行待合规与 7 项实测（NOT_RUN）",
    verifiedCapabilities: [
      "R04 / R20：完成 5 条接入路线条款/分发评估与 7 项最小在线核验清单定义，默认生产门禁严格 Fail-Closed（overallVerdict = blocked、liveMemberExecutionUnlocked = false、拒绝回环测试桥/网页接力/开发者付费 API 替代）；实现零自建服务器 Windows Named Pipe / POSIX IPC + Chrome 32 位 Native Messaging 协议连接器与每步发送前身份/计费核对",
      "R21–R29：9 类工具全部对接 R04/R20 门禁与受控隔离 IPC 验证——Gemini 连续对话与干净分支、Nano Banana 连续改图（锁定 aistudio_web）、单/多人配音（WAV/MP3/OGG 核验，人工试听明确 NOT_RUN）、录音转写与 [0, durationMs] 时间点核对、普通推理与专门决策对比、开发工具（搜索/JSON/函数调用/代码执行不扩权）、Lyria 音乐、视频分析与生成双轨分离、Live/Build/Agents 实验边界硬锁",
      "R31：四阶段跨平台受控成片（Flow 选图选择性移交零扩权 → AI Studio 旁白 → AI Studio 配音 → Colab 合成校验取回与授权释放），覆盖生产默认 R04 阻断、断线/额度不足断点零重复提交恢复、外部 Colab 实例保留与完整成果谱系/回收记录",
    ],
    notEnabledOrNotRun: [
      "R04 生产门禁阻塞：需完成 Google AI Studio 条款合规复核、Chrome Web Store 扩展分发核准及 7 项最小在线验证（identity / billing_detection / submit / current_turn_readback / stop / reopen / account_switch）真实通过后方可解锁（当前全部 NOT_RUN，overallVerdict = blocked）",
      "主观语音自然度与角色区分度人工真实试听评审（R24 / V21）：NOT_RUN",
      "真实三平台在线跨平台成片（R31）实际登录、上传、合成与扣费实测：NOT_RUN",
    ],
    externalToolBoundary:
      "零自建服务器；会员会话仅在用户本地受限站点扩展与本机 Hub 间受控通信，数据库不存 Cookie 或 API Key，绝不自动切换开发者付费 API。",
  },
];

export function buildLifecyclePackageInfo(databaseSchemaVersion: number): LifecyclePackageInfo {
  return {
    pluginName: LIFECYCLE_PLUGIN_NAME,
    version: LIFECYCLE_PLUGIN_VERSION,
    databaseSchemaVersion,
    packageFormat: "Antigravity Native Plugin (build/plugin + dist/ai-hub-0.4.0.zip)",
    compatibleSchemaCeiling: COMPATIBLE_SCHEMA_CEILING,
    realDesktopHostLoadStatus: "NOT_RUN",
    realPlatformSpendStatus: "NOT_RUN",
  };
}
