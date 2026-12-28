# Antigravity AI Hub

面向 Windows 桌面版 Antigravity App 的原生插件，旨在让对话中的 Agent 与原生会话右侧栏共享同一套本地任务与状态接口，在用户明确设定的授权与预算边界内统一管理 Google Colab、Flow 和 AI Studio 的会员权益。

- [唯一主方案](./反重力三平台插件制造方案.md)
- [项目交接记录](./HANDOFF.md)
- [技术选型与复用依据](./方案附件/技术选型与复用依据.md)
- [第三方开源组件与许可声明](./THIRD_PARTY_NOTICES.md)
- [GitHub 总规格 Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)

## 当前进展（Wave 1 + Wave 2 + Wave 3 全量闭环 · T01–T08 / Issues #2–#9）

当前主干已全量合入 **T01–T08（Issues #2–#9）** 并通过联合回归验证（版本 `0.1.0`）：

- **T01（Issue #2）原生插件骨架、MCP 服务与单文件右侧栏**：
  - 生成自包含的 `build/plugin/` 与 `dist/ai-hub-0.1.0.zip`，通过 `agy plugin validate --strict --json` 零错误零警告校验。
  - 声明 `resources` 与 `tools` 能力，提供 `ui://ai-hub/panel.html`（`text/html;profile=mcp-app`，默认 CSP `default-src 'none'`），支持深浅色主题联动、全键盘导航与 `320px`/`375px`/`860px` 全标签页零水平溢出。
  - 公开工具（9 个）：`hub_open`（含 `aux_pane` 入口且全参数可选）、`hub_status`、`hub_handoff`、`hub_policy`、`hub_plan`、`hub_submit`、`hub_control`、`hub_jobs`、`hub_artifacts`；仅面板可见工具（5 个，`_meta.ui.visibility = ["app"]`）：`hub_app_poll`、`hub_app_select_project`、`hub_app_set_tab`、`hub_app_aistudio_draft`、`hub_app_confirm_policy`。
  - 基于 Node 24 内置 `node:sqlite` 实现版本化 SQL 迁移（主库 schema v4 + 幂等自举对账表 + AI Studio 独立隔离库 `aistudio-state.sqlite`）与严格项目隔离；空参数 `{}` 首次启动且无法唯一确定项目时强制要求选择项目，绝不暴露其他项目数据。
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
- **后续阶段（已解锁）**：第 4 波三平台执行模块（#10 Colab、#12 Flow、#14 AI Studio）以及 #17、#19；当前所有真实平台消费与桌面主目录安装均保持 `NOT_RUN`。

## 目录结构

```text
plugin/                  插件静态清单、mcp_config.json、logo.svg、SKILL.md 与插件 README
src/
  shared/                公共类型、统一错误码、深度脱敏工具、项目上下文校验
  storage/               node:sqlite 迁移框架（v1 → v2 → v3 → v4）与跨进程原子事务状态库
  adapters/              PlatformAdapter 统一接口与故障隔离注册表
    colab/               T02 本机 Colab CLI 只读适配器（白名单、自动定位、三态归属、陈旧缓存）
    flow/                T03 隔离 gflow-cli 只读适配器（版本固定、多积分池、429 退避、风控停试）
    aistudio/            T04 AI Studio 计费风险核验、URL 净化、附件预检与项目本地草稿库
  policy/                T05 授权边界、四级分单位预算引擎、安全路径/脚本校验与零消费预检
  worker/                T06–T08 WorkerEngine、JobControlController、SupervisionGuard、ReconcileCoordinator 与受控模拟驱动
  server/                MCP stdio 服务端（启动先对账、退出先回收）、状态快照、同源文字摘要与面板加载器
  panel/                 MCP Apps 右侧栏前端（总览 / 任务 / 预算，打包为单文件 HTML）
docs/tickets/            逐票脱敏验收记录（T02 / T03 / T04 / T05 / T06 / T07 / T08）
scripts/                 esbuild 打包脚本、agy 严格校验脚本与本机 Colab 只读对照核验脚本
tests/                   单元测试、stdio MCP 集成测试、无头浏览器桥接测试与打包校验测试
build/plugin/            构建产出的独立插件目录（已 gitignore）
dist/ai-hub-0.1.0.zip    构建产出的版本化插件压缩包（已 gitignore）
```

## 本地构建、测试与严格校验

运行前提：Node.js 24+、已安装 `agy` CLI，以及本机已安装 Chrome 或 Edge（用于 `tests/ui/` 无头浏览器测试，可通过环境变量 `AI_HUB_BROWSER_PATH` 指定浏览器路径）。

```powershell
# 1. 安装锁定依赖
npm ci

# 2. 静态类型检查
npm run typecheck

# 3. 构建独立插件目录（build/plugin/）与版本包（dist/ai-hub-0.1.0.zip）
npm run build

# 4. 使用本机 agy 对插件目录与 ZIP 执行严格校验（要求 0 error、0 warning）
npm run validate:plugin

# 5. 运行全量自动化测试（单元测试 + stdio MCP 集成测试 + 无头浏览器 SEP-1865 桥接测试 + 插件包校验）
npm test
```

## 隔离环境桌面验收步骤（待用户授权后手动执行）

为严守“未经单独授权不修改用户日常主配置目录”的红线，本项目自动化流程不会自动安装到 `%USERPROFILE%\.gemini\config\plugins`。当您希望在真实 Antigravity 桌面 App 中人工核验原生右侧栏时，可按以下隔离或受控步骤操作：

1. 先运行 `npm run build` 与 `npm run validate:plugin`，确认产物最新且 0 错误 0 警告。
2. 若希望先在工作区隔离目录试用，可将 `build/plugin/` 复制到独立测试工作区的 `.agents/plugins/ai-hub/` 目录（或经您确认后通过 `agy plugin install .\dist\ai-hub-0.1.0.zip` 安装）。
3. 在 Antigravity 桌面 App 打开该测试工作区，依次核验：
   - 从侧栏「＋」手动点击 **AI Hub**（空参数 `{}` 启动）：确认弹出项目选择视图，未泄露其他项目数据。
   - 用键盘选择或登记项目后，确认顶部项目名更新且 Colab / Flow / AI Studio 均显示「未连接」与「未知」指标。
   - 在对话中让 Agent 连续调用两次 `hub_open`：确认复用同一侧栏标签页，状态版本递增且无重复任务。
   - 关闭右侧栏标签后重新打开：确认恢复刚才选定的项目与活动标签页。
4. 验收完成后，在 Antigravity **Customizations / Plugins** 页面禁用或卸载测试插件，或直接删除测试工作区内的 `.agents/plugins/ai-hub/` 目录。
