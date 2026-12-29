# Antigravity AI Hub 插件（v0.2.0）

Antigravity AI Hub 是面向 Windows 桌面版 Antigravity App 的原生全局工具箱插件：通过统一的本地 MCP 服务与原生四页 MCP Apps 会话右侧栏，让用户手动操作或由 Agent 在统一授权和预算边界内协同管理 Google Colab、Flow 与 AI Studio 会员权益。

## 当前版本范围（0.2.0 · 全部 27/27 子票本地闭环：V01–V27 / Issues #21–#47）

- **统一 MCP 接口（23 个工具）**：
  - **10 个共享公开接口**：`hub_open`、`hub_status`、`hub_policy`、`hub_plan`、`hub_submit`、`hub_control`、`hub_jobs`、`hub_artifacts`、`hub_diagnostics`、`hub_handoff`。
  - **13 个仅面板可见接口（`_meta.ui.visibility = ["app"]`）**：`hub_app_poll`、`hub_app_select_project`、`hub_app_set_tab`、`hub_app_confirm_policy`、`hub_app_submit_manual`、`hub_app_agent_share`、`hub_app_global_draft`、`hub_app_aistudio_draft`、`hub_app_aistudio_chat`、`hub_app_aistudio_image`、`hub_app_aistudio_speech`、`hub_app_aistudio_audio`、`hub_app_aistudio_reasoning`。
- **全局工具箱与原生四页右侧栏（V01–V08）**：
  - **免建项目直入（V01）**：SQLite Schema **v5**（`proj_000000000000` 全局归属 + `global_drafts` 会话隔离），空参、有工作区、无工作区均直接进入可用工具箱，不猜测目录或合并旧项目。
  - **执行渠道真值防误提交（V02）**：5 类渠道（`simulated` / `readonly` / `draft_only` / `web_handoff` / `real_exec`）提交前复核与 `CHANNEL_CHANGED` 拦截，绝不把演示标为真实，也不把真实任务误标为模拟。
  - **原生四页侧栏（V03）**：主导航「总览 / Colab / Flow / AI Studio」，顶栏「任务中心 / 设置」，消除已连接面板 `text_only` 误报，支持 `320–1000 px`、明暗双主题、`125%/150%` 缩放、全键盘导航与后台轮询 IME/焦点/选区/`scrollTop` 保护。
  - **按用途搜索 18 项能力（V04）**：覆盖 Colab（4）、Flow（5）与 AI Studio（9），搜索「开机」「生图」「配音」「推理」等直达用途；同名模型（`Nano Banana`、`Veo`）跨平台并列展示绝不自动切换；单平台离线独立降级。
  - **工作区按需关联与选择性交接（V05 / V08）**：可配置默认保存目录、单次原子复制副本不改默认位置、按任务绑定可信工作区；支持 4 选 2 产物与单条消息交接给 Agent（`grantsNewSpendAuth = 0`、可随时收回）。
  - **统一双入口预算与全局任务中心（V06 / V07）**：手动与 Agent 共享分单位原子预留上限，本人面板确认提额/换号/扩权，单次手动执行不扩大 Agent 后续权限；全局任务中心 4 维筛选与双端对称控制。
- **Google Colab（V09–V12 · 承接 T02/T09/T10）**：
  - 本机 `google-colab-cli 0.8.1` 只读核对 5 态用量指标、最多 48 点真实历史曲线（不足 2 点不画假折线）与三态实例归属；
  - 隔离验证无脚本独立开机/释放（`highMem`/倒计时/`sessions` 核实与 `RELEASE_PENDING` 持续提醒）、文件浏览与 `.part`+SHA-256 校验收发（`execCount = 0`、Drive 归档独立）、手动自建实例通过 `reuseRuntimeId` 交由 Agent 复用（`newCalls = 0`、不突破原回收期限）及 `interrupt_job`/`restart_kernel` 诚实探测。
- **Google Flow（V13–V17 · 承接 T03/T11/T12）**：
  - 隔离固定版 `gflow-cli v0.124.0` 多积分池与次数双约束、按张生图与不可覆盖原图谱系（5 类编辑路由与 SVG XSS 防护）；
  - 四输入模式视频生成与 `specKey` 独立组合报价（禁复用图片价）及 MP4/WebM 二进制容器校验；本机 0 积分抽帧/场景编排导出一致性 vs 网页/云端分层；失联三分支判定与零重生成单张补下载。
- **Google AI Studio（V18–V24 · 承接 T04/T13/T14）**：
  - Fail-Closed 四态计费与表面核验（含 `specialized_tool` 净化入口、默认 `bridge = null` 保持 `handoff_required`、零付费 API 回退）、按用途草稿与四重防注入导入；
  - 完整覆盖 Gemini 多轮对话与干净分支、AI Studio Nano Banana 连续改图（锁定 `aistudio_web`）、单/多人配音（WAV/MP3/OGG 核验、失败保脚本）、录音转写与 `[0, durationMs]` 时间点校验、普通推理 vs 专门决策示例（`Gemini Decision` 非门槛）与工具禁扩权、Lyria/视频/Live/Build/Agents 5 项实验可用性矩阵（硬锁设备与部署/发布权限）。
- **跨平台串联、集中维护与生命周期（V25–V27）**：
  - 跨平台受控闭环（Flow 4 选 2 → Gemini 分析 → Colab 复用手动实例零重复开机 + 自主 4 图硬门禁 + 四类故障冷重启零重投 + 四层防伪终验裁决）；
  - 设置 → 维护区集中承载依赖检查、脱敏诊断导出（屏蔽 `global_drafts` 原文）、两步安全清理及 `0.1.0 (v4) → 0.2.0 (v5)` 迁移前备份、迁移失败封锁/防重回退与 `RELEASE_PENDING` 卸载守卫（日常四页零工程验收墙）。

## 诚实边界（重要）

- 除本机 `google-colab-cli 0.8.1` 只读查询外，**真实 Antigravity 桌面宿主交互、5 位陌生用户试用、主观语音人工试听以及 Colab / Flow / AI Studio 真实在线消费实测均严格标记为 `NOT_RUN`**。未核实的动作在工具箱中诚实展示阻塞原因与复测条件，绝不虚报为可直接执行。

## 运行前提

- 本机已安装 Node.js 24 或更高版本（内置 `node:sqlite`）。
- 仅在受信任的本地环境加载；安装、升级、回退与数据目录管理请参考仓库内 `docs/INSTALL_UPGRADE_ROLLBACK.md` 与 `docs/RELEASE_ACCEPTANCE_0.2.md`。
