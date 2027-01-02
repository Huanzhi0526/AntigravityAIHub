# Antigravity AI Hub 插件（v0.4.0）

Antigravity AI Hub 是面向 Windows 桌面版 Antigravity App 的原生四页全局工具箱插件：按用途判断下一步、按需准备受管组件（优先复用本机兼容工具），支持在原生右侧栏直用或委托 Agent 在既有授权和预算边界内自主协作使用 Google Colab、Flow 与 AI Studio 会员权益。

## 当前版本范围（0.4.0 · 右栏打开即用、Colab/Flow 正式包受管安装与热绑定、AI Studio 九类草稿工作台与跨平台受控成片：#82）

- **统一 MCP 接口（51 个工具，右栏与 Agent 共用同一本地 Hub 服务）**：
  - 完整保留 0.2 的 10 个共享核心接口（`hub_open`、`hub_status`、`hub_policy`、`hub_plan`、`hub_submit`、`hub_control`、`hub_jobs`、`hub_artifacts`、`hub_diagnostics`、`hub_handoff`）与原有面板专用接口，并在 0.3 新增面向 R01–R31 的双入口共享工具（覆盖用途引导、授权接续、防重提交、Colab 受管安装/首次受监督开停验证/日常开停/真实 0.8.1 文件往返/脚本 Notebook/复用长任务、Flow 受管安装登录/按模型生图/改图放大/四模式生视频/场景编排/真实 0.124.0 补下载、AI Studio R04 可行性门禁/R20 无自建服务器连接器与 9 类工具会员通道、组件维护回退及 R31 跨平台成片）。
- **核心架构、安全边界与防重护栏（R01 / R05 / R06 / R30）**：
  - **按用途 5 态就绪路由（R01）**：先选任务再在原处按需准备，草稿按账号隔离、保留原输入，未就绪绝不提供假发送按钮，也不将用户丢去诊断页。
  - **统一授权与零消费接续（R05）**：`quoteOnly` 预估请求绝不因安装或登录完成自动转为真实提交；支持一次性与持续授权（`once` / `standing`）、即时撤权与零扩权。
  - **失联防重提交与总览优先级提醒（R06）**：6 阶段提交生命周期 + 原子去重锁，失联必先核对原远端记录，仅允许重试已证实未提交项；总览按 P1 > P2 > P3 优先置顶运行中机器、未决扣量与待办动作。
  - **三平台组件维护与安全回退（R30）**：集中展示受管与外部复用组件清单，使用中资源或未决结算锁止卸载/破坏性变更；SQLite 主库保持 **Schema v5**（全部 0.3 扩展表幂等自举，无损承接 0.1.0 v4 与 0.2.0 v5 账本）。
- **Google Colab（R02 / R07–R12）**：
  - 本机 `google-colab-cli 0.8.1` 严格只读实测对照通过（`colab version / usage / sessions`），5 态诊断区分 `log_not_writable` 与 `not_found`，三态用量（`no_record` / `zero` / `query_failed`）与三态实例归属；
  - 锁定 `google-colab-cli==0.8.1`（SHA-256 校验与暂存回滚）受管安装、首次受监督开停验证独立授权、日常多档位开停、真实 0.8.1 顶层 `ls -s` 纯文本解析（缺失大小/哈希/软链接诚实标未知）与 `.part` 原子往返、已批准 `.py`/`.ipynb` SHA-256 运行与错误定位、指定实例复用移交（`newRuntimeCalls = 0`、`externalReleaseCalls = 0`）及长任务断点恢复（`duplicateStageExecutions = 0`）。
- **Google Flow（R03 / R13–R19）**：
  - 在隔离环境中实跑未登录真实 `gflow-cli 0.124.0 --help --json` 锁定真实契约（移除上游不存在的 `image/video quote`、`--pool`、`--max-credits`、`--provider`、`auth status --json` 等假参数）；
  - 锁定 `gflow-cli==0.124.0` 按需安装与独立登录（剥离供应商 Key 与 `.env`、换号确认）、按模型限次与共享池生图（首次使用后 24 小时重置、逐张保存与部分失败恢复）、连续改图/放大/SVG XSS 净化、文字/图片/首尾帧/角色参考四模式生视频（`omni-1.2-flash` / `omni-1.2` / `veo-lite` / `veo-lite-lp`、`360p/720p`、`9:16/16:9`）、本机 0 积分抽帧与顶层 `scene` 编排，以及真实 `data media <id> --check --json` / `data download <id> --out` 补下载。
- **Google AI Studio 与跨平台成片（R04 / R20–R29 / R31）**：
  - **R04 生产门禁严格 Fail-Closed**：生产默认保持 `overallVerdict = "blocked"`、`liveMemberExecutionUnlocked = false`，明确拒绝以回环测试桥、网页接力或开发者付费 API 替代会员通道；
  - **R20 无自建服务器本地 Native Messaging 连接器**（Windows Named Pipe / POSIX IPC + 32 位 Chrome Native Messaging 帧）及 R21–R29 全 9 类工具会员通道均在隔离 IPC 环境下完成自动化验证；
  - **R31 跨平台成片**：Flow 选图选择性移交（零扩权）→ AI Studio 旁白 → AI Studio 配音 → Colab 合成成片校验取回与授权释放，覆盖断线/额度不足断点零重复提交恢复与外部实例保护。

## 诚实边界（重要）

- **已实测**：全套静态检查、确定性打包、`agy plugin validate --strict --json`、全仓自动化测试（含无头 Chromium 320–1000 px / 明暗 / 125%–150% 缩放 / IME / 键盘）、本机 `google-colab-cli 0.8.1` 严格只读对照、以及隔离未登录真实 `gflow-cli 0.124.0 --help --json` 契约采样。
- **保持受阻 / `NOT_RUN`**：**AI Studio R04 生产门禁（条款合规、Chrome Web Store 分发与 7 项最小在线验证未完成，保持 `BLOCKED`）、真实 Antigravity 桌面宿主人工验收、5 位陌生用户试用（10/30/90s）、主观语音人工试听，以及 Colab / Flow / AI Studio / 跨平台真实在线登录、上传、开机与消费实测均严格标记为 `NOT_RUN`**。

## 运行前提

- 本机已安装 Node.js 24 或更高版本（内置 `node:sqlite`）。
- 仅在受信任的本地环境加载；安装、升级、回退与验收证据请参考仓库内 `docs/INSTALL_UPGRADE_ROLLBACK.md` 与 `docs/RELEASE_ACCEPTANCE_0.3.md`。
