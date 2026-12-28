# Antigravity AI Hub 插件

Antigravity AI Hub 为 Windows 桌面版 Antigravity App 提供统一的本地 MCP 服务与 MCP Apps 会话右侧栏，用于在单一面板中核对当前项目并查看 Google Colab、Flow 与 AI Studio 的连接状态、能力级别与后续任务摘要。

## 当前版本范围（0.1.0 · Wave 1–3 全量：T01–T08 / Issues #2–#9）

- 提供 **9 个共享公开接口**（`hub_open`、`hub_status`、`hub_handoff`、`hub_policy`、`hub_plan`、`hub_submit`、`hub_control`、`hub_jobs`、`hub_artifacts`）与 **5 个仅面板可见接口**（`hub_app_poll`、`hub_app_select_project`、`hub_app_set_tab`、`hub_app_aistudio_draft`、`hub_app_confirm_policy`）。
- 支持从对话由 Agent 调用或从侧栏「＋」空参数手动启动；重复打开复用同一会话状态。
- 严格执行项目隔离：项目未明确时提示选择项目，不默认展示或泄露其他项目的记录、草稿、任务或路径。
- **三平台只读适配、计费核验与风险边界（T02–T04）**：
  - **Google Colab（T02）**：自动探测用户本机已安装的官方 `colab` CLI 并仅执行只读命令，展示依赖状态、脱敏账号、混合总 CU（非纯赠额说明）、总消耗速率、三态实例归属（本任务自建 / 其他来源 / 归属未知禁停）与陈旧数据降级；只读阶段硬禁创建/执行/停机。
  - **Google Flow（T03）**：支持隔离定位固定版 `gflow-cli v0.124.0` 与环境变量单独禁用，区分每日/月度 Flow 积分、其他 AI 积分（默认不自动补扣）与图片用量，并实施 429 限流退避、风控验证停试与非官方风险提示；只读阶段硬禁生成、上传与渠道切换。
  - **Google AI Studio（T04）**：实现 Fail-Closed 计费三态核验（普通非付费网页 / 付费风险已拦截 / 未知）与四类风险硬阻塞（付费 Key 或付费项目、页面结构变化/非普通模式、账号切换、登录挑战），严格区分网页可见限额与本机今日按模型计数，提供纯净普通 Playground 入口及项目级本地草稿与拟外发附件 SHA-256 预检清单（零上传、零运行、零付费 API 回退）。
- **授权、四级预算与零消费预检（T05）**：按平台真实单位独立核算账号周期/项目/单任务上限与安全余量（绝不跨单位换算）；提额、换号、放宽权限或新增授权目录/脚本须由本人在右侧栏「预算」页确认生效；`hub_plan` 仅执行零消费 DAG 预检与成本上界估算。
- **自主模拟执行、控制监管与失联恢复（T06–T08）**：
  - 通过 `hub_submit`、`hub_jobs`、`hub_artifacts` 实现 SQLite 原子预算预留、单次结算、不可篡改账本流水与请求唯一键幂等防重；
  - 通过统一的 `hub_control` 支持 9 项动作：`pause_project` / `resume_project` / `pause_job` / `resume_job` / `cancel_job` / `early_stop_runtime`（暂停仅阻新派发、恢复重核全条件、提前停机仅限自建实例且须风险二次确认、无可靠监管拒绝无人值守长任务、宿主退出优先回收）以及 `reconcile` / `retry_unsubmitted` / `redownload_artifact`（启动先对账、按原远端编号找回并区分实测与保守估计单次结算、仅重试已证实未提交项、`.part` + SHA-256 原子补下载零重新生成）。
  - 当前所有任务执行均由受控 `SimulatedStepDriver` 完成，真实外部平台调用次数恒为 `0`，不触发自动充值、跨未授权池补扣或付费 API 回退。

## 运行前提

- 本机已安装 Node.js 24 或更高版本（内置 `node:sqlite`）。
- 仅在受信任的本地环境加载；升级、回退与数据目录管理请参考项目仓库文档。
