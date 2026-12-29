# Antigravity AI Hub

面向 Windows 桌面版 Antigravity App 的原生插件，旨在让对话中的 Agent 与原生会话右侧栏共享同一套本地任务与状态接口，在用户明确设定的授权与预算边界内统一管理 Google Colab、Flow 和 AI Studio 的会员权益。

## 0.2 开发入口

0.2 的目标是提供全局工具箱，支持右栏手动操作与 Agent 自动化，按需关联工作区。以下为设计与派工资料，当前插件实现仍以 0.1.0 为准。

- [总规格 #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20) · [迭代方案](./AI-Hub-0.2-迭代方案.md) · [27 张子票和多 Agent 派工指南](./AI-Hub-0.2-多Agent派工指南.md)
- [原生风格预览](./方案附件/AI-Hub-0.2-原生风格预览.png) · [离线交互稿](./方案附件/AI-Hub-0.2-原生风格体验稿.html)（下载后用浏览器打开，示例不连接平台）

## 项目资料

- [初版制造方案](./反重力三平台插件制造方案.md)
- [项目交接记录](./HANDOFF.md)
- [技术选型与复用依据](./方案附件/技术选型与复用依据.md)
- [第三方开源组件与许可声明](./THIRD_PARTY_NOTICES.md)
- [本地安装、升级、回退与卸载手册](./docs/INSTALL_UPGRADE_ROLLBACK.md)
- [0.1 历史规格 Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)

## 当前进展（全部 18/18 工单本地闭环：T01–T18 / Issues #2–#19）

当前主干已全量合入 **全部 18 / 18 张工单（T01–T18 / Issues #2–#19）** 并通过全量自动化测试与本机只读严格校验闭环（版本 `0.1.0`）：

- **T01（Issue #2）原生插件骨架、MCP 服务与单文件右侧栏（[验收记录](./docs/tickets/T01-issue-2.md)）**：
  - 生成自包含的 `build/plugin/` 与 `dist/ai-hub-0.1.0.zip`，通过 `agy plugin validate --strict --json` 零错误零警告校验。
  - 声明 `resources` 与 `tools` 能力，提供 `ui://ai-hub/panel.html`（`text/html;profile=mcp-app`，默认 CSP `default-src 'none'`），支持深浅色主题联动、全键盘导航与 `320px`/`375px`/`860px` 全标签页零水平溢出。
  - 公开工具（10 个）：`hub_open`（含 `aux_pane` 入口且全参数可选）、`hub_status`、`hub_handoff`、`hub_policy`、`hub_plan`、`hub_submit`、`hub_control`、`hub_jobs`、`hub_artifacts`、`hub_diagnostics`；仅面板可见工具（5 个，`_meta.ui.visibility = ["app"]`）：`hub_app_poll`、`hub_app_select_project`、`hub_app_set_tab`、`hub_app_aistudio_draft`、`hub_app_confirm_policy`。
  - 基于 Node 24 内置 `node:sqlite` 实现版本化 SQL 迁移（主库 schema v4 + 幂等自举对账/诊断/Colab 运行时/Flow 图片账本扩展表 + AI Studio 独立隔离库 `aistudio-state.sqlite`）与严格项目隔离；空参数 `{}` 首次启动且无法唯一确定项目时强制要求选择项目，绝不暴露其他项目数据。
- **T02（Issue #3）本机 Colab CLI 只读适配（[验收记录](./docs/tickets/T02-issue-3.md)）**：
  - 无硬编码路径自动探测 `google-colab-cli`，双层只读白名单拦截全部 22 个变更/交互动词。
  - 展示依赖版本、脱敏账号别名、混合总 CU（显式标注“非纯赠额”）、总 CU/h、三态实例归属（本任务自建 / 其他来源 / 归属未知禁停）、精确采样时间与超时降级陈旧快照（含 `--data-dir/colab-readonly-cache.json` 重启恢复）；能力级别严格锁定 `readonly`。
- **T03（Issue #4）隔离 `gflow-cli` 只读适配（[验收记录](./docs/tickets/T03-issue-4.md)）**：
  - 通过 `AI_HUB_GFLOW_BIN` / `AI_HUB_GFLOW_DIR` 隔离定位并核对固定版本 `gflow-cli v0.124.0`，支持 `AI_HUB_FLOW_DISABLED=true` 单独禁用；拒绝 URL、路径穿越与脚本包装器。
  - 按来源区分每日 Flow 积分、月度 Flow 积分、其他 AI 积分（标为默认不自动补扣）与图片用量及重置时间，缺项诚实标为「未知」；内置非官方风险提示、CLI/官网核对边界、429 限流退避保留陈旧快照与风控验证停试锁定；严格白名单硬禁生成、上传与付费渠道切换。
- **T04（Issue #5）AI Studio 计费风险核验与本地草稿（[验收记录](./docs/tickets/T04-issue-5.md)）**：
  - Fail-Closed 计费三态判定（`free_tier_verified` / `paid_key_detected` / `billing_unknown`）与四类风险硬阻塞（付费 API Key 或付费项目、页面结构变化/API Key 页/Agents 模式、账号切换、登录挑战/会话过期），严格分离网页可见限额与本机今日按模型计数。
  - 提供 `hub_handoff` 与面板私有 `hub_app_aistudio_draft`，强制净化普通 Playground 入口 URL（`https://aistudio.google.com/prompts/new_chat`，不含提示词或凭据），支持项目级本地草稿保存/关闭/找回与本地拟外发附件 SHA-256 预检（硬拦截 `.env`/密钥/Cookie/URL/穿越路径）；全程零上传、零运行、零付费 API 回退。
- **T05（Issue #6）授权边界、四级分单位预算与零消费预检（[验收记录](./docs/tickets/T05-issue-6.md)）**：
  - SQLite Migration v2 持久化策略版本、四级分单位预算（账号周期 / 项目 / 单任务 / 安全余量，绝不跨单位换算）、授权目录（含 `realpath`/`lstat` 软链接防逃逸与敏感文件黑名单）、已核准脚本 SHA-256 校验、待本人核准提案与 `BEFORE UPDATE` 不可篡改变更历史。
  - 放宽权限、提额、换号及新增外发授权均生成待确认提案（对模型屏蔽 `challengeToken`），必须由本人在右侧栏「预算」页确认生效；收紧上限与一键撤销立即生效。
  - `hub_plan` 提供零消费 DAG 拓扑与成本上界预检（`zeroSpendAudit` 保证不建任务、不扣预留、外部调用为 `0`），准确识别 `BUDGET_BLOCKED`、`COST_UNKNOWN`、`PATH_FORBIDDEN` 与 `SCRIPT_CHANGED`。
- **T06（Issue #7）预算内自主模拟执行与超额拦截（[验收记录](./docs/tickets/T06-issue-7.md)）**：
  - SQLite Migration v3（`003_worker_jobs_reservations_and_settlements`）及跨进程 `SQLITE_BUSY` 退避重试事务，实现同账号多项目并发共享周期上限的原子预留、请求唯一键幂等防重（同键异载返回 `IDEMPOTENCY_CONFLICT`）、仅确认未提交才退回预留、成功单次结算与不可篡改账本流水。
  - 每步派发前动态重核报价、账号、授权、脚本 SHA-256 与策略版本，精准拦截涨价/撤权/调低上限/付费 Key/未授权积分池；全程使用受控 `SimulatedStepDriver`，真实外部调用次数恒为 `0`。
- **T07（Issue #8）暂停、恢复、取消任务与自建实例受控停机（[验收记录](./docs/tickets/T07-issue-8.md)）**：
  - SQLite Migration v4（`004_job_control_and_supervision`）持久化项目级派发控制、乐观版本号（过期指令返回 `STALE_COMMAND`）、命令幂等去重、步骤/监管日志与自建实例归属。
  - `hub_control` 支持 `pause_project`、`resume_project`、`pause_job`、`resume_job`、`cancel_job`、`early_stop_runtime`：暂停仅阻止新派发并保留在途监管回收，恢复前重核全量条件，手动提前停机仅限 `hub_owned` 且须确认目标实例与未保存数据风险，宿主退出优先回收在途步骤并禁用无人值守长任务（缺乏可靠监管时拒绝 `SUPERVISION_UNAVAILABLE`）。
- **T08（Issue #9）提交失联对账、跨日单次结算与原产物补下载（[验收记录](./docs/tickets/T08-issue-9.md)）**：
  - 通过 `ensureReconcileSchema(db)` 幂等自举对账表并与 v4 无冲突并存；发送前事务持久化尝试指纹与期望远端引用，服务端启动先执行 `reconcileOnStartup()` 再开放调度。
  - `hub_control` 同步支持 `reconcile`、`retry_unsubmitted`（硬拒未知状态防双扣，仅安全重试已证实未提交项）与 `redownload_artifact`（`.part` 临时文件 + 长度/SHA-256 校验 + 原子改名，重新生成次数恒为 `0`），并与 T07 项目/任务暂停守卫联动（对账核清后若处于暂停状态绝不自动派发下游步骤），支持跨日预留单次结算、`platform_verified` vs `estimated` 结算来源区分与外部设备余额消费隔离。
- **T09（Issue #10）Colab 受控短任务执行与释放核验（[验收记录](./docs/tickets/T09-issue-10.md)）**：
  - 默认锁定只读模式，Windows 执行渠道未由本人确认 `windowsExecutionVerified` 时硬禁开机并给出受监督最小校准入口；执行前逐项复核同账号（`whoami`）、允许硬件白名单、已核准脚本实时 SHA-256、保守费率上界、最长时长与最低回收余量。
  - 通过 `CompositeStepDriver` 挂载 `ColabShortJobDriver` 与 `ColabRuntimeLedger`（幂等自举 `colab_owned_runtimes`），严格按 `new → upload → exec → download → stop → sessions` 五步闭环运行：创建超时先查 `sessions` 复用/防重开，下载失败仅补下载不重跑 `exec`，全路径（成功/失败/取消/超时）强制释放并查后端 `sessions` 核实且绝不触碰非自建实例；未证实释放持久化发出 `RELEASE_PENDING` 告警并禁止标为完成或速率归零。
- **T11（Issue #12）Flow 按张生图与部分成果恢复（[验收记录](./docs/tickets/T11-issue-12.md)）**：
  - 通过 `CompositeStepDriver` 挂载 `FlowImageStepDriver` 与 `FlowImageLedger`（幂等自举 `flow_image_items`），自动将多张图请求展开为独立单张步骤，严格限制白名单模型/比例/像素尺寸与项目已授权目录参考图（`realpath` 校验）。
  - 强制锁定 `--provider flow`、`--count 1` 与 Hub 计算的有效单次积分硬上限（`--max-credits` / `GFLOW_CLI_MAX_CREDITS`，严禁模型覆盖），同步受积分池与 `image_count` 双重限制（即使 `0` 积分仍计次）；落盘执行二进制可解码性（PNG/JPEG/WebP）、像素尺寸、SHA-256 摘要与跨张完全重复四项核验，损坏仅单张补下载且硬禁整批重跑恢复。
- **T13（Issue #14）AI Studio 人工网页接手与结果导入（[验收记录](./docs/tickets/T13-issue-14.md)）**：
  - 浏览器自动提交未开放或账号/非付费状态未确认时自动停在 `waiting_handoff`，保留草稿与预检附件清单（外发上传 0、自动提交 0、付费 API 回退 0），下游依赖步骤保持排队。
  - `hub_handoff` 扩展 `list_handoffs` / `get_handoff` / `import_result` / `cancel_handoff`：导入普通 Playground JSON 时强制执行任务归属、结构、必填字段与精确条数、纯数据防越权注入四重校验（绝不修改 `policyVersion` 或授权）；重复导入原子幂等保护仅触发一次下游步骤，并在历史/产物/账本中显式标注 `manual_handoff` 与 `local_counter`。
- **T16（Issue #17）脱敏排错诊断导出与安全历史清理（[验收记录](./docs/tickets/T16-issue-17.md)）**：
  - 新增第 10 个公开接口 `hub_diagnostics`（`export_diagnostics`、`preview_cleanup`、`execute_cleanup`）及 `src/diagnostics/` 模块；导出当前项目结构化脱敏诊断至安全相对路径 `AIHub/outputs/diagnostics/`（0 凭据、0 Cookie、0 `challengeToken`、0 提示词原文、0 绝对路径、0 跨项目数据）。
  - 清理历史前必须先预览范围并核对状态指纹，执行后完整保留本地磁盘用户素材（零删除并写入永久归档索引）、活动与待接手任务、未结算预留、当期已用预算账目、未释放远端资源（含 T07 `job_runtimes` 与 T09 `colab_owned_runtimes` `RELEASE_PENDING`）及防重 `requestKey` 墓碑。
- **T10（Issue #11）Colab 长任务监管与检查点保存（[验收记录](./docs/tickets/T10-issue-11.md)）**：
  - 在 `CompositeStepDriver` 的 Colab 通道升级挂载 `ColabCombinedStepDriver`（自动在 T09 `ColabShortJobDriver` 与 T10 `ColabLongJobDriver` 间精准路由），扩展 `colab_long_job_monitors` 与 `colab_checkpoints` 幂等表，并将活跃/保存/待释放长任务监控记录接入 `src/diagnostics/schema.ts` 未释放资源清理保护。
  - 支持 `.py`/`.ipynb` 已核准模板门禁、全周期预算（启动+运行+下载+回收余量向上取整）、实时进度/增量日志/检查点摘要/停止时限监控、阈值前主动保存检查点与安全释放、暂停不中断已在途长任务监管、四类故障（断网/休眠时钟跳变/磁盘不足与下载失败/重启）受限窗口回收与三态交付报告（`训练试跑通过` / `完整训练完成` / `中断检查点恢复`）。
- **T12（Issue #13）Flow 按报价生成和归档视频（[验收记录](./docs/tickets/T12-issue-13.md)）**：
  - 在 `CompositeStepDriver` 的 Flow 通道升级挂载 `FlowCombinedStepDriver`（解耦路由 T11 `FlowImageStepDriver` 与 T12 `FlowVideoStepDriver`）并幂等自举 `flow_video_items` 表；按视频模型、时长、分辨率、宽高比四维独立核价，严禁复用图片报价（尤其是图片的 0 积分观测）。
  - 双重约束 `video_count` 与授权 `flow_credits` 并强制下发 `--max-credits` / `GFLOW_CLI_MAX_CREDITS`；取消或断线后进入三分支防盲目退款核对（必须先查远端任务，仅证实未扣费时才释放预留）；落盘执行真实 MP4（ISO BMFF `ftyp`/`moov`/非空 `mdat`）与 WebM（EBML）二进制容器校验及 SHA-256 核验，下载中断仅补下载原视频（0 重新生成）；支持 `AI_HUB_FLOW_VIDEO_DISABLED=true` 单独关闭视频而不影响图片生成与只读状态。
- **T14（Issue #15）可核实 AI Studio Playground 自动分析与无损降级（[验收记录](./docs/tickets/T14-issue-15.md)）**：
  - 在 `CompositeStepDriver` 的 AI Studio 通道挂载 `AiStudioAutoPlaygroundDriver`（默认 `bridge: null`，诚实保持 `handoff_required` 且 `liveOnlinePlaygroundVerified: false`，绝不谎称真实在线自动运行已启用），幂等自举 `aistudio_step_permits` 与 `aistudio_step_permit_events` 表并将活跃许可绑定的草稿纳入清理保护。
  - 在 `hub_handoff` 扩展 7 项一次性四要素步骤许可协议动作，强制执行上传前（`pre_upload`）与提交前（`pre_submit`）双阶段复查；遇付费/换号/登录或人机挑战/DOM 结构漂移/防重锁缺失时在点击提交前拦截（提交 0 次、付费 API 回退 0 次）并原地保留预留无损降级回 T13 `waiting_handoff`；提交后失联转 `reconciling` 严禁盲目重交；自动回读与人工导入共用同源四重校验并清晰区分 `automated` 与 `manual_handoff` 来源。
- **T15（Issue #16）串联 AI Studio 分析、Flow 4 张参考图与 Colab 试跑（[验收记录](./docs/tickets/T15-issue-16.md)）**：
  - 新增 `src/workflow/`（`plan-detector.ts`、`schema.ts`、`pipeline.ts`、`delivery-manifest.ts`），保持 SQLite `schemaVersion === 4`（幂等自举 `workflow_stage_contexts` 与 `workflow_deliveries`）；`hub_plan` 返回三平台串联摘要 `workflowSummary`。
  - AI Studio 分析完成（同时支持 T13 人工网页接手导入与 T14 经核实自动回读）后自动向 Flow 第 1–4 步注入分张提示词与角色特征；Colab 开机前强制执行 `evaluateAndPrepareColabUpstreamGate` 硬门禁（必须集齐 4 张可解码、无损坏且 SHA-256 互不重复参考图 + 已核准脚本 SHA-256 + 输出目录校验，未齐时 Colab 开机数恒为 `0`），并将通过校验的上游参考图通过受控 `ctx.workflowStageUploads`（严格限定于本项目任务输出目录，同时兼容 T09 短任务与 T10 长任务驱动）安全上传至 Colab。
  - 工作流终态、取消或对账收敛自动生成并原子落盘 `AIHub/outputs/<jobId>/delivery-manifest.json`（同步登记 `job_artifacts` 确保 T16 历史清理零删除且索引永久保留），清晰展示可核验产物、分平台真实单位用量与估算误差、人工 vs 自动步数、诚实的 `"训练试跑通过"` 结论边界、后端释放证据与 `"允许人工接手的三平台集成验收"` 层级标注；右侧栏同步呈现三平台串联进度条、4 图门禁提示与交付清单卡片。
- **T17（Issue #18）受控零人工接手三平台工作流验证与双层诚实终验裁决（[验收记录](./docs/tickets/T17-issue-18.md)）**：
  - 新增 `src/workflow/autonomy-verdict.ts`（`AutonomyVerificationVerdict` 不可伪造硬代码门禁）与仅限多进程离线测试使用的 `src/adapters/aistudio/loopback-http-bridge.ts`（硬锁定 `http://127.0.0.1:<port>` 且默认生产环境 `bridge: null` 保持 `autoRunEnabled=false`、`handoff_required`）。
  - 在受控本地多进程环境（`127.0.0.1` 离线无头 Chromium 模拟 Playground DOM + 假 `gflow` CLI + 假 `colab` CLI）验证单次 `hub_submit` 零人工接手、零逐步审批贯通三平台，以及账号切换（含三平台全链路 `ACCOUNT_MISMATCH`）、超预算、三重真实杀进程冷重启对账零重复开机/生图与宿主退出回收。
  - 任一步回落人工接手时自动显式降级为管理版（`handoff_assisted_three_platform`，`paidApiFallbacks === 0`）；同时在 `delivery-manifest.json`、同源文字摘要与右侧栏三页严格区分“受控本地零人工接手验证通过”与“真实在线三平台自主终验”，未满足独立真实测试预算与三平台真实在线最小闭环硬门槛前，`realOnlineAutonomousVerified` 恒为 `false`（`NOT_RUN`）并列出 4 项具体阻塞，绝不以模拟/假 CLI 冒充实测。
- **T18（Issue #19）本地安装、升级、安全回退与卸载验证（[验收记录](./docs/tickets/T18-issue-19.md) · [操作手册](./docs/INSTALL_UPGRADE_ROLLBACK.md)）**：
  - 升级 `scripts/build.mjs` 与 `scripts/validate-plugin.mjs` 支持固定时间戳确定性 `.zip` 打包与 `dist/ai-hub-0.1.0.manifest.json` 逐文件 SHA-256 校验；新增 `src/lifecycle/` 与 `scripts/lifecycle-cli.mjs`（硬拦截任何指向 `%USERPROFILE%\.gemini\config` 或 `config.json` 的路径）。
  - 实现隔离目录安装、升级前全项目自动暂停 + `node:sqlite` 一致性备份（覆盖 `ai-hub.sqlite` 与 `aistudio-state.sqlite` 及 `PRAGMA integrity_check`）+ 兼容包归档、迁移失败 `MIGRATION_LOCKDOWN` 封锁与防盲覆盖安全回退（严禁覆盖未决尝试记录，回退重启先自动对账再解锁）、以及卸载前未释放远端资源（含 T09 `colab_owned_runtimes`、T10 `colab_long_job_monitors`、T07 `job_runtimes` 与 T14 活跃许可）审计与交还守卫，100% 保留用户项目产物与外部工具凭据。
  - 在 `hub_diagnostics` 扩展 `lifecycle_preflight` 并在右侧栏「预算」页展示版本、已验证 vs `NOT_RUN` 能力验证矩阵、真实在线三平台自主四项硬门槛与升级/卸载预检状态。
- **诚实分级与待授权终验边界**：全部 18 张工单的本地研发与自动化/本机只读严格校验均已 100% 闭环；经用户明确授权后，已通过 `agy plugin install .\build\plugin` 安装至本机主插件目录（`%USERPROFILE%\.gemini\config\plugins\ai-hub`），`agy plugin list` 与语言服务器 `GetAllPlugins` 均确认 `ai-hub 0.1.0` 为 `enabled`（组件：`1 skill (ai-hub), 1 MCP server (ai-hub_hub)`）。**仍严格保持 `NOT_RUN`**：桌面窗口内 `aux_pane` 右侧栏人工点击交互核验，以及独立小额真实测试预算下的三平台真实在线最小闭环消费实测（后续按 [操作手册](./docs/INSTALL_UPGRADE_ROLLBACK.md) 与 [T17 检查表](./docs/tickets/T17-issue-18.md) 执行）。

## 目录结构

```text
plugin/                  插件静态清单、mcp_config.json、logo.svg、SKILL.md 与插件 README
src/
  shared/                公共类型、统一错误码、深度脱敏工具、项目上下文校验
  storage/               node:sqlite 迁移框架（v1 → v2 → v3 → v4，支持测试额外迁移注入）与跨进程原子事务状态库
  adapters/              PlatformAdapter 统一接口与故障隔离注册表
    colab/               T02 只读适配器 + T09 短任务驱动 + T10 长任务监管/检查点校验与组合驱动
    flow/                T03 只读适配器 + T11 按张生图驱动 + T12 按报价生视频/MP4-WebM 校验与组合驱动
    aistudio/            T04 计费风险与草稿库 + T13 人工网页接手导入 + T14 一次性步骤许可与自动分析驱动 + T17 127.0.0.1 离线测试桥接
  policy/                T05 授权边界、四级分单位预算引擎、安全路径/脚本与模板校验、零消费预检
  worker/                T06–T17 WorkerEngine、CompositeStepDriver、JobControlController、SupervisionGuard、ReconcileCoordinator 与模拟驱动
  workflow/              T15/T17 三平台串联探测、Flow 分张提示词传播、4 图互异 Colab 硬门禁、delivery-manifest.json 与 AutonomyVerificationVerdict 双层终验裁决
  diagnostics/           T16 脱敏诊断导出器、两步式安全历史清理引擎、防重墓碑与保留素材归档索引
  lifecycle/             T18 隔离安装/升级前一致性备份/迁移失败封锁/防重安全回退/卸载前资源交还守卫与能力验证矩阵
  server/                MCP stdio 服务端（同步保护态、启动先对账、退出先回收）、状态快照、同源文字摘要与面板加载器
  panel/                 MCP Apps 右侧栏前端（总览 / 任务 / 预算，打包为单文件 HTML）
docs/                    INSTALL_UPGRADE_ROLLBACK.md 与 tickets/（逐票脱敏验收记录 T01–T18，共 18 份完备档案）
scripts/                 确定性 esbuild 打包、agy 严格校验、lifecycle-cli.mjs 与本机 Colab 只读核验脚本
tests/                   单元测试、stdio MCP/本地离线 Chromium 集成测试、无头浏览器桥接测试与确定性打包校验测试
build/plugin/            构建产出的独立插件目录（已 gitignore）
dist/ai-hub-0.1.0.zip    构建产出的确定性版本化插件压缩包（含 .manifest.json，已 gitignore）
```

## 本地构建、测试与严格校验

运行前提：Node.js 24+、已安装 `agy` CLI，以及本机已安装 Chrome 或 Edge（用于 `tests/ui/` 无头浏览器测试，可通过环境变量 `AI_HUB_BROWSER_PATH` 指定浏览器路径）。

```powershell
# 1. 安装锁定依赖
npm ci

# 2. 静态类型检查
npm run typecheck

# 3. 确定性构建独立插件目录（build/plugin/）、版本包（dist/ai-hub-0.1.0.zip）与 SHA-256 清单
npm run build

# 4. 使用本机 agy 对插件目录与 ZIP 执行严格校验（要求 0 error、0 warning）并核对 manifest SHA-256
npm run validate:plugin

# 5. 使用生命周期脚本核验压缩包白名单、脱敏扫描与逐文件 SHA-256
node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip

# 6. 运行全量自动化测试（单元测试 + stdio/离线 Chromium 集成测试 + 无头浏览器 SEP-1865 桥接测试 + 插件包确定性校验）
npm test
```

## 桌面环境验收步骤（本机 CLI 已授权安装；`aux_pane` 人工点击核验仍为 `NOT_RUN`）

本项目自动化测试流程严守红线，绝不自行修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。经用户明确授权后，本机已通过官方 `agy plugin install .\build\plugin` 完成安装至 `%USERPROFILE%\.gemini\config\plugins\ai-hub`（`ai-hub 0.1.0, enabled`，语言服务器已发现 `ai-hub` 技能与 `ai-hub_hub` MCP 服务）。如需复现安装或在真实 Antigravity 桌面 App 中人工核验原生右侧栏（当前 **`NOT_RUN`**），可按以下步骤操作：

1. 先运行 `npm run build` 与 `npm run validate:plugin`，确认产物最新且 0 错误 0 警告。
2. 若希望先在工作区隔离目录试用，可将 `build/plugin/` 复制到独立测试工作区的 `.agents/plugins/ai-hub/` 目录；若授权安装到主插件目录，请使用 `agy plugin install .\build\plugin`（`agy 1.5.30` 接收插件目录而非 `.zip` 文件本身）。
3. 在 Antigravity 桌面 App 打开该测试工作区，依次核验：
   - 从侧栏「＋」手动点击 **AI Hub**（空参数 `{}` 启动）：确认弹出项目选择视图，未泄露其他项目数据。
   - 用键盘选择或登记项目后，确认顶部项目名更新且 Colab / Flow / AI Studio 均显示「未连接」与「未知」指标。
   - 在对话中让 Agent 连续调用两次 `hub_open`：确认复用同一侧栏标签页，状态版本递增且无重复任务。
   - 关闭右侧栏标签后重新打开：确认恢复刚才选定的项目与活动标签页。
4. 验收完成后，在 Antigravity **Customizations / Plugins** 页面禁用或卸载测试插件，或直接删除测试工作区内的 `.agents/plugins/ai-hub/` 目录。
