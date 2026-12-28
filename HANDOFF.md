# Antigravity AI Hub 项目交接

## 2026-12-28 20:46 +08:00 · 开始规划

本次交付是根目录 [反重力三平台插件制造方案](./反重力三平台插件制造方案.md)。验收看是否讲清 Agent 能自行完成的操作、右侧栏怎么用、平台接入依据、失败处理、分期与验证。已建立 AGENTS.md 和方案初稿，自动执行范围待沟通，未进入开发。

当前目录 <WORKSPACE_ROOT> 初查为空，无 Git 仓库。Windows PowerShell 中 Get-Command 找到本机 agy.exe 和用户 .local\bin\colab.exe。引用对话 <HISTORICAL_SESSION_ID> 已读取。旧评估目录为 <USER_HOME>\Documents\Codex\2026-12-28\https-github-com-ffroliva-gflow-cli，核过该处 HANDOFF.md 和 outputs\Antigravity-会员工具集成方案.md。其记录的 agy 1.5.30、Colab CLI 0.8.1、Node 24.16.0 和只读 MCP 测试仅作历史依据。

接手先读主方案，核对实际宿主是否能承载常驻右栏，复查三项服务接口后补齐方案。旧目录 work\probe 和 outputs\membership-check-0.1.0.zip 仅供参考。当前任务安装、登录、运行时申请、生成、插件测试均 NOT_RUN，无本次启动的服务需要停止。

## 2026-12-28 20:51 +08:00 · 调研和权限已明确

用户选择“预算内完全自主”，已更新主方案。独立核对 Windows 本机 Antigravity.exe 文件版本 2.43.1、agy --version 为 1.5.30、Node v24.16.0，PATH 未找到 gflow 和 gemini-api。已查 Google 官方 MCP Apps 右栏协议、上游示例、Colab CLI 和 gflow-cli 版本源码、Playground 计费。下一步补接入细节、预算与故障验收、侧栏设计。真实加载和权益实测保持 NOT_RUN。

## 2026-12-28 20:53 +08:00 · 侧栏设计稿

已保存 `方案附件/右侧栏交互示意.html` 和同目录 `右侧栏预览.png`。在独立离线 Playwright / Chrome 159.0.8154.113 上查看 1250×865 截图，测试暂停、断线、解除手动暂停后仍待对账、找回原任务、报价升高、非法上限、修改上限及重置。320、375、860 px 下三页均无水平溢出。均为模拟数据，未连接宿主。下一步将示意和技术验收条件并入主方案。

## 2026-12-28 20:58 +08:00 · 本地方案完成

规划已交付，待用户审阅。用户仅确认预算内完全自主，未授权实施或任何具体额度。根目录主方案含任务案例、右栏、预算、工具契约、数据与恢复、P0 至 P6、验收场景。新增 [技术选型与复用依据](./方案附件/技术选型与复用依据.md)，图稿可从[离线交互示意](./方案附件/右侧栏交互示意.html)和[静态预览](./方案附件/右侧栏预览.png)查看。AGENTS.md 已同步目录。已回读文档、检查相对链接、代码围栏和七阶段工时合计 19 至 33 人日，工时属于规划估计。

主路径为本机 Antigravity App 2.43.1 的 MCP Apps 会话侧栏，拟以一个本地服务管理三项适配器。尚未实现。实际插件安装、握手及渲染、账号绑定、余额核对、Windows 上 Colab 任务与释放、Flow 登录和核价、AI Studio 网页自动提交、计费及端到端测试均 NOT_RUN。无本次部署、Git 提交或运行中的后台资源。上方阶段记录仅供追溯。

接手先在项目根目录执行 `Get-Content -Encoding UTF8 -LiteralPath .\反重力三平台插件制造方案.md`。可用 `Invoke-Item -LiteralPath .\方案附件\右侧栏交互示意.html` 查看纯离线稿。用户明确要求开发后，先按主方案 P0 复核本机版本、旧样例和官方协议，验证空参数手动启动、重复打开与恢复。再做 P1 只读总览。真实消耗测试使用用户设定的独立测试预算，禁止沿用示例数值。

## 2026-12-28 21:05 +08:00 · GitHub Spec 已发布

用户要求使用 to-spec 发布到公开仓库 Huanzhi0526/AntigravityAIHub。发布前仓库无分支、代码、现有 Issue 或测试套件。已创建 [Spec · Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)，包含七节、40 条用户故事、10 组验收场景和 P0–P6 交付顺序。以 Agent 和侧栏共享的 Hub 公开任务接口为主要测试入口，桌面与平台实测补足外部行为验证。该测试设计为方案建议。

通过 GitHub 重新读取 Issue，标题与全文逐字匹配，状态 open，标签 ready-for-agent 已在 Issue 和仓库标签列表中确认。已同步本地 AGENTS.md 的规格入口。未推送本地文件、未创建分支或提交，未拆分子任务。开发与三平台实测仍为 NOT_RUN。接手先读 #1 最新正文与评论，再核对主方案。后续如需修改规格，沿用 #1，避免重复建单。等待用户另行指示开发或拆票。

## 2026-12-28 21:09 +08:00 · 拆票审批与发布准备

重新读取 #1 全文及评论，正文与原规格相同，暂无评论、分支及已有子任务。用户已明确批准 T01 至 T18 和依赖表，要求发布并提供 Gemini 派工方法。发布开始，先按标题前缀查重，再按顺序补建，勿盲目重跑。需核实每张票的 ready-for-agent 标签、#1 子任务关系与直接阻塞关系。尚未授权实际开发、向 Gemini 发送任务或调用平台。

## 2026-12-28 21:14 +08:00 · 当前交接 · 子任务已发布并核验

[GitHub 总规格 #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1) 下已发布 T01–T18，对应 #2–#19。通过 GitHub 原生子任务和阻塞接口建立关联，逐票回读标题、全文、open 状态、ready-for-agent 标签、父任务及 Blocked by 列表，18 张全部匹配，直接阻塞关系共 27 条。#1 标题、正文和 open 状态未变，子任务进度 0/18。不要重新创建。

已新增 [Gemini 派工指南](./Gemini派工指南.md) 并核对工单索引，更新 AGENTS.md。唯一无前置子票为 [#2 右侧栏](https://github.com/Huanzhi0526/AntigravityAIHub/issues/2)。用户可以从反重力桌面版打开当前本地目录，用指南内首单指令派给 Gemini。验收 #2 后 #3、#4、#5、#6 方可开始。不同时间接手需重新检查 GitHub 关系和代码状态。

当前只有规格与工单发布，未向 Gemini 发送任务、未上传本地文件、未创建 Git 分支或提交。用户目录尚无插件源码，开发及真实平台测试 NOT_RUN。后续有开发指令再按工单执行，真实用量另行设预算。本次没有留下后台任务。


## 2026-12-28 21:45 +08:00 · T01（Issue #2）实现与自动化验收完成

本次按工单只实现 **T01（[GitHub Issue #2](https://github.com/Huanzhi0526/AntigravityAIHub/issues/2)）：打开原生右侧栏并核对当前项目**，未提前实现 Colab/Flow/AI Studio 外部命令调用、预算扣减调度或任何生成操作；同时为 Wave 2 并行子票（#3、#4、#5、#6）建立了解耦的 TypeScript 模块骨架。

### 关键实现与目录变化

- `plugin/`：新增严格清单 `plugin.json`（零未知顶层字段）、`mcp_config.json`（使用 `${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}`）、高对比度深浅色适配图标 `assets/logo.svg`、`skills/ai-hub/SKILL.md` 及插件 `README.md`。
- `src/shared/`：公共类型、统一错误码（`AUTH_REQUIRED`、`COST_UNKNOWN`、`BUDGET_BLOCKED`、`SUBMISSION_UNKNOWN`、`RELEASE_PENDING`、`PROJECT_REQUIRED`、`PROJECT_NOT_FOUND`、`INVALID_INPUT` 等）、敏感信息脱敏工具及工作区路径严格校验。
- `src/storage/`：基于 Node 24 内置 `node:sqlite`（`DatabaseSync`）实现版本化 SQL 迁移、项目注册表（仅存脱敏别名与路径指纹）、会话项目绑定、单调递增 `stateVersion` 与按 `project_id` 严格隔离的审计记录。
- `src/adapters/`（含 `colab/`、`flow/`、`aistudio/` 独立子目录）、`src/policy/`、`src/worker/`：统一 `PlatformAdapter` 接口、单平台故障隔离注册表、三平台 T01 默认未连接适配器（全部未核实额度标记为「未知」，零虚假数字）以及只读策略/任务占位实现。
- `src/server/`：基于官方 `@modelcontextprotocol/server@2.6.0` 与 `@modelcontextprotocol/ext-apps@2.2.0` 的 MCP stdio 服务端，声明 `resources` 与 `tools` 能力，握手检测 `io.modelcontextprotocol/ui` 与 `com.google.antigravity/ui`（`aux_pane`），提供 `ui://ai-hub/panel.html`（`text/html;profile=mcp-app`）、全参数可选的 `hub_open` / `hub_status` 与仅面板可见的 `hub_app_poll` / `hub_app_select_project` / `hub_app_set_tab`，保证结构化快照与中文文字摘要同源一致。
- `src/panel/`：基于 `@modelcontextprotocol/ext-apps` 的 `App` 类构建单文件自包含 HTML 面板（满足默认 CSP `default-src 'none'`），支持 `总览`/`任务`/`预算` 标签页、项目选择/切换/登记视图、深浅色主题变量联动、全键盘导航与窄屏自适应。
- `scripts/` 与 `tests/`：新增 `esbuild` 打包脚本、插件严格校验脚本及 6 组共 11 项自动化测试；同步建立 `.gitignore`、根目录 `README.md`、`THIRD_PARTY_NOTICES.md` 并更新 `AGENTS.md`，初始化本地 `main` 分支首个提交（未执行 `git push`）。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（含 `bin/ai-hub-server.mjs` 914.9 KiB 与单文件 `bin/panel.html` 246.7 KiB，无需外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（262.3 KiB，7 个白名单文件，已校验不含交接文档、源码、测试及敏感信息）
- 复现命令：
  1. `npm run typecheck`
  2. `npm run build`
  3. `npm run validate:plugin`
  4. `npm test`

### T01 验收证据分级记录

1. **本机只读 / 严格校验实测（PASS）**：
   - `agy plugin validate build/plugin --strict --json`：退出码 0，`mcpServers: 1`、`skills: 1`、`findings: []`（0 error、0 warning）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 0，`mcpServers: 1`、`skills: 1`、`findings: []`（0 error、0 warning）。
2. **自动化测试验证（PASS — 11/11 通过，0 跳过）**：
   - 单元测试（`tests/unit/`）：SQLite 迁移幂等、重开保持与 `stateVersion` 单调递增、双项目审计事件严格隔离、非法 URL/越界路径拦截、敏感路径/凭据脱敏、三平台零虚假余额与单平台故障隔离。
   - 独立打包服务端 stdio MCP 集成测试（`tests/integration/mcp-stdio.test.ts`）：从隔离空目录直接用 `node` 启动 `build/plugin/bin/ai-hub-server.mjs`，实测带 UI 扩展 vs 无 UI 客户端握手诊断、Agent 打开与重复打开复用会话、空参数 `{}` 启动返回 `selection_required` 且零跨项目泄露、项目切换隔离、未知字段/非法路径拒绝、以及子进程重启后从同一 `--data-dir` 恢复状态。
   - 本机无头 Chromium + SEP-1865 `postMessage` 桥接测试（`tests/ui/panel-bridge.test.ts`）：驱动本机已安装的 Chrome/Edge 在严格默认 CSP 下加载真实打包的 `panel.html` iframe 并桥接至真实运行中的 MCP Server 子进程，实测 `ui/initialize` 握手、空参数项目选择、键盘选择与登记新项目别名、方向键切换三标签页、暗色主题通知、销毁并重建 iframe 恢复服务端项目与标签状态、切换项目零泄露，以及 `320×700`/`375×700`/`860×700` 全视图零水平溢出与零控制台/CSP 报错。
   - 插件包卫生与严格校验测试（`tests/plugin/validate-package.test.ts`）：核实打包内容白名单与零敏感信息泄露。
3. **待授权实测（NOT_RUN）**：
   - **真实 Antigravity 桌面主环境安装与人工点击渲染**：`NOT_RUN`（严格遵守不擅自写入用户日常插件目录的约束；隔离桌面验收步骤已写入根目录 `README.md`，待用户确认授权后核验真实桌面 `aux_pane` 渲染、侧栏「＋」入口与重复打开更新标签行为）。
   - **三平台账号登录、余额实测、算力开机及生成调用**：`NOT_RUN`（超出 T01 范围且未获消费授权，当前对外提交次数为 0）。

### 未决风险与下一步

- 桌面真实 `aux_pane` 握手与 UI 渲染仍需用户在隔离测试工作区或授权目录完成人工确认，不可仅凭打包校验或模拟宿主桥接宣称桌面主环境已实测通过。
- 完成 #2 桌面人工核验并在 GitHub 确认状态后，即可并行启动 Wave 2 的 #3（Colab 只读）、#4（Flow 只读）、#5（AI Studio 计费风险与草稿）与 #6（授权与预算预检）。本次无遗留后台进程。


## 2026-12-28 22:20 +08:00 · Wave 2A 主干合入与联合回归完成（T02/#3 + T03/#4 + T05/#6）

本次在根目录 `main` 分支按顺序完成三个已验收分支的主干合入、共享契约精细对齐与全量联合回归：

1. `feat/issue-6-t05`（**T05 / Issue #6**：SQLite Migration v2、授权边界、四级分单位预算引擎、本人可信核准提案与零消费 `hub_plan` 预检）；
2. `feat/issue-3-t02`（**T02 / Issue #3**：本机 `google-colab-cli` 只读适配器、三态实例归属、非纯赠额声明与独立 JSON 陈旧缓存）；
3. `feat/issue-4-t03`（**T03 / Issue #4**：隔离 `gflow-cli v0.124.0` 只读适配器、多积分池区分、默认不自动补扣 AI credits、429 限流退避与风控验证停试）。

全程严格遵守隔离与安全边界：未触碰 `.worktrees/` 并行工作树，未修改用户日常主配置目录，未执行 `git push`，未触发账号登录、素材外发、生成、开机或付费 API 调用；所有公开交接与验收记录（`docs/tickets/T02-issue-3.md`、`docs/tickets/T03-issue-4.md`、`docs/tickets/T05-issue-6.md`）均保持严格脱敏。

### 共享契约整合与联合修复要点

- **错误码与类型对齐（`src/shared/errors.ts`、`src/shared/types.ts`）**：完整保留 #6 新增错误码（`CONFIRMATION_REQUIRED`、`POLICY_CONFLICT`、`PATH_FORBIDDEN`、`SCRIPT_CHANGED`）与 #4 新增错误码（`VERIFICATION_REQUIRED`、`RATE_LIMITED`、`READ_ONLY_BLOCKED`）；向后兼容统一 `PlatformDependencyInfo`、`PlatformMetric` 与 `PlatformStatusSummary`，同时覆盖 Colab 依赖/实例归属/非纯赠额/陈旧数据与 Flow 版本固定/分池重置/`autoFallbackAllowed`/风险声明/核对边界。
- **默认适配器注册与离线测试隔离（`src/adapters/index.ts`、`src/server/index.ts`、`tests/`）**：默认服务端同时注册真实 `ColabReadOnlyAdapter`（持久化只读缓存至 `--data-dir/colab-readonly-cache.json`）与 `FlowReadOnlyAdapter`（AI Studio 暂保留未连接占位待 #5 合入）；统一隔离所有离线 stdio 与单元测试的环境（隔离 `PATH`/`USERPROFILE`/`HOME`/`LOCALAPPDATA`/`APPDATA` 及 `AI_HUB_GFLOW_*`/`AI_HUB_FLOW_*`，并在纯单测/UI 桥接测试注入确定性适配器），防止离线回归测试意外依赖本机实时 CLI 或外网状态。
- **同源文字摘要与单文件右侧栏整合（`src/server/snapshot.ts`、`src/panel/state.ts`、`src/panel/main.ts`、`src/panel/styles.css`）**：「总览」标签页与 `formatSnapshotAsText` 同步呈现 Colab 三态归属/非纯赠额/陈旧数据与 Flow 多积分池/默认不自动补扣/非官方风险/官网核对边界；「预算」标签页完整保留 T05 四级预算、待核准提案本人确认、变更历史与零消费预检计划视图。
- **文档与第三方声明同步**：同步更新 `README.md`、`AGENTS.md`、`plugin/README.md` 与 `THIRD_PARTY_NOTICES.md`（补充外部本机 CLI 复用与不随包分发说明）。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 1233.8 KiB、`bin/panel.html` 287.4 KiB，零外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（339.2 KiB，7 个白名单文件，零源码/测试/敏感信息）
- 复现命令：
  1. `npm run typecheck`
  2. `npm run build`
  3. `npm run validate:plugin`
  4. `npm test`

### Wave 2A 联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - 本机只读基线沿用各票实测记录：`google-colab-cli 0.8.1` 只读对照逐字段一致（详见 `docs/tickets/T02-issue-3.md`，敏感余额与邮箱已脱敏）；本机 PATH 未安装 `gflow`，独立打包服务端探测安全返回未安装与官网入口（详见 `docs/tickets/T03-issue-4.md`）。
2. **模拟 / 自动化测试验证（PASS — 43/43 通过，18 套件，0 失败，0 跳过）**：
   - 覆盖 T01 + T02 + T03 + T05 全部单元测试（SQLite v1→v2 迁移、项目隔离、路径/脱敏校验、Colab 白名单/定位/解析/三态归属/超时陈旧缓存、Flow 版本固定/多池解析/白名单零消费/429 退避/风控停试、PolicyEngine 四级预算/本人核准/防注入/零消费 DAG 预检）、独立打包服务端 stdio MCP 集成测试（`mcp-stdio`、`flow-mcp-stdio`、`policy-and-plan-stdio`）、本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（`panel-bridge`、`colab-card-ui`、`flow-panel-bridge`、`policy-panel-bridge`，全部验证 `320px`/`375px`/`860px` 全标签页零水平溢出与零控制台/CSP 报错）及插件包卫生与严格校验测试。
3. **待授权实测（NOT_RUN）**：
   - **真实 Antigravity 桌面 App 主环境安装、`aux_pane` 渲染及「预算」页人工核准**：`NOT_RUN`（严守不修改用户日常主配置目录红线）。
   - **隔离安装 `gflow-cli v0.124.0` 与真实账号 Flow 官网读数对照**：`NOT_RUN`（严守不自行登录与零真实调用红线）。
   - **三平台真实算力创建、生成、外发素材与实际扣费闭环**：`NOT_RUN`（超出只读/预检阶段且需另行设定的独立测试预算与授权）。

### 下一步衔接

- 等待并行子代理完成 **T04（Issue #5：AI Studio 网页计费风险识别与草稿）** 与 **T06（Issue #7：任务状态机、事务预留与并发控制）** 后，继续合入 `main` 并执行 Wave 2B 联合回归。本次无遗留后台进程。


## 2026-12-28 22:30 +08:00 · Wave 2 全量主干闭环完成（T02/#3 + T03/#4 + T04/#5 + T05/#6）

在 Wave 2A（`008d98c`）基础上，已将 **`feat/issue-5-t04`（commit `996146c`，T04 / Issue #5：识别 AI Studio 计费风险并准备本地草稿）** 干净合入根目录 `main` 分支，实现 **Wave 2（#3 + #4 + #5 + #6）全量主干闭环与联合回归**。

全程严格遵守隔离与安全红线：未触碰 `.worktrees/issue-7-t06` 等并行工作树，未执行 `git worktree remove` 或 `git push`，未修改用户日常主配置目录，未发起账号登录、外发素材、网页运行或开发者付费 API 调用；保留全部四份逐票脱敏验收记录（`docs/tickets/T02-issue-3.md`、`T03-issue-4.md`、`T04-issue-5.md`、`T05-issue-6.md`）。

### 本次合入整合要点（T04 与 Wave 2A 联合对齐）

- **真实三平台适配器全量默认注册（`src/adapters/aistudio/`、`src/adapters/index.ts`、`src/server/index.ts`、`src/server/snapshot.ts`）**：默认服务端实例化共享的 `AiStudioStore(config.dataDir)` 与 `AiStudioAdapter`（同实例注入 `AdapterRegistry` 与 `HubService`，关闭时同步释放 `service.close()`、`aiStudioStore.close()` 与 `db.close()`），与 `ColabReadOnlyAdapter`、`FlowReadOnlyAdapter` 共同运行于单进程隔离架构中。
- **公共错误码、脱敏与类型全量对齐（`src/shared/errors.ts`、`src/shared/redact.ts`、`src/shared/types.ts`）**：合并保留全部 22 个结构化错误码（含 T04 新增 `BILLING_RISK_BLOCKED`、`PAGE_STRUCTURE_CHANGED`、`ACCOUNT_MISMATCH`、`DRAFT_NOT_FOUND`、`SENSITIVE_ATTACHMENT_BLOCKED`）、深度脱敏增强（OAuth `ya29.` / JWT / `Cookie:` 头 / 凭证赋值 / 邮箱指纹别名）与 `AiStudioOverviewDetail` 等类型，同时 100% 保留 T02/T03/T05 既有类型契约。
- **MCP 共享工具与单文件右侧栏全功能整合（`src/server/mcp-server.ts`、`src/server/snapshot.ts`、`src/panel/`）**：
  - 服务端同时暴露 `hub_open`、`hub_status`、`hub_handoff`、`hub_policy`、`hub_plan` 公开工具及 `hub_app_poll`、`hub_app_select_project`、`hub_app_set_tab`、`hub_app_aistudio_draft`、`hub_app_confirm_policy` 面板私有工具（`_meta.ui.visibility = ["app"]`）。
  - 「总览」页并列呈现 Colab 只读卡片、Flow 多积分池与风控卡片、以及升级版 AI Studio 卡片（三态计费风险、网页限额与本机计数分栏、纯净普通 Playground 入口与项目内本地草稿工作台）；「预算」页完整保留 T05 四级预算、待核准提案本人确认与零消费预检视图。
- **离线测试环境全隔离与文档同步**：为 T04 新增的 `tests/integration/aistudio-handoff-mcp.test.ts` 与 `tests/ui/aistudio-panel.test.ts` 补齐离线环境变量隔离，避免误探测本机 `colab.exe`/`gflow.exe`；同步更新 `AGENTS.md`、`README.md`、`plugin/README.md`、`plugin/skills/ai-hub/SKILL.md` 与 `HANDOFF.md`。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 1328.4 KiB、`bin/panel.html` 305.6 KiB，零外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（362.3 KiB，7 个白名单文件，零源码/测试/敏感信息）
- 复现命令：`npm run typecheck` → `npm run build` → `npm run validate:plugin` → `npm test`

### Wave 2 全量联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - 本机脱敏静态扫描：全仓库源码、测试与新增文档零个人路径、邮箱、凭据、Token 或真实余额泄露。
2. **模拟 / 自动化测试验证（PASS — 51/51 通过，22 套件，0 失败，0 跳过）**：
   - 覆盖 T01 + T02 + T03 + T04 + T05 全部单元测试（38 项）、独立打包服务端 stdio MCP 集成测试（6 项：`mcp-stdio`、`flow-mcp-stdio`、`aistudio-handoff-mcp`、`policy-and-plan-stdio`）、本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（5 项：`panel-bridge`、`colab-card-ui`、`flow-panel-bridge`、`aistudio-panel`、`policy-panel-bridge`，全部验证 `320px`/`375px`/`860px` 全标签页零水平溢出与零控制台/CSP 报错）及插件包卫生与严格校验测试（2 项）。
3. **待授权实测（NOT_RUN）**：
   - 真实 Antigravity 桌面主环境安装、`aux_pane` 渲染及「预算」页人工点击核准：`NOT_RUN`。
   - 隔离安装 `gflow-cli v0.124.0` 与真实账号 Flow 官网读数对照、以及真实 AI Studio 网页登录后的在线 DOM 核验：`NOT_RUN`。
   - 三平台真实算力创建、图片/视频生成、附件上传、网页提交与扣费闭环：`NOT_RUN`（需另行设定的独立测试预算与明确授权）。

### 下一步衔接

- 待并行工单 **T06（Issue #7：任务状态机、事务性预算预留与并发控制）** 验收完成后合入 `main`，进入 Wave 3 任务调度与执行阶段。本次无遗留后台进程。


## 2026-12-28 22:40 +08:00 · T06（Issue #7）主干合入与全量联合回归完成（解锁 #8 与 #9）

在 Wave 2 全量主干（`be1f45e`）基础上，已将 **`feat/issue-7-t06`（commit `7280ddf`，T06 / GitHub Issue #7：在预算内自主执行模拟任务并阻止超额）** 干净合入根目录 `main` 分支，并完成 T01–T06 全量联合构建、严格校验与自动化回归测试，正式解锁 **T07（Issue #8）** 与 **T08（Issue #9）**。

全程严守安全与隔离边界：未触碰 `.worktrees/`，未执行 `git worktree remove` 或 `git push`，未修改用户日常主配置目录，未发起账号登录、外发素材或真实外部平台调用；保留全部五份逐票脱敏验收记录（`docs/tickets/T02-issue-3.md`、`T03-issue-4.md`、`T04-issue-5.md`、`T05-issue-6.md`、`T06-issue-7.md`）。

### 本次合入整合要点（T06 与 T01–T05 联合对齐）

- **SQLite Migration v3 与原子并发事务（`src/storage/migrations.ts`、`src/storage/database.ts`）**：落地 `003_worker_jobs_reservations_and_settlements`（新增 `jobs`、`job_steps`、`step_attempts`、`budget_ledger_entries` 含 `BEFORE UPDATE` 不可篡改触发器与 `job_artifacts`，以及 `task_plans.plan_input_json` 本地私有列）；强化 `runInTransaction` 应对跨进程 `SQLITE_BUSY` 有界退避重试。
- **WorkerEngine 与受控模拟驱动（`src/worker/`、`src/policy/engine.ts`）**：合入 `WorkerEngine`、`SimulatedStepDriver` 及可插拔 `StepExecutionDriver` 抽象，复用 `PolicyEngine` 同源策略状态与四级预算边界；严格落实请求唯一键幂等防重（同键异载拒绝 `IDEMPOTENCY_CONFLICT`）、派发前二次重核（报价涨价/撤权/换号/调低上限/付费 Key/未授权积分池硬拦截）、仅确认未提交才退回预留、成功单次结算且真实外部平台调用恒为 `0`。
- **公共错误码、类型与 8+5 全量 MCP 工具整合（`src/shared/`、`src/server/`）**：
  - 完整保留 25 个结构化错误码（含 T06 新增 `IDEMPOTENCY_CONFLICT`、`PLAN_NOT_FOUND`、`JOB_NOT_FOUND`）与全部平台/策略/任务类型。
  - MCP 服务端统一提供 **8 个公开工具**（`hub_open`、`hub_status`、`hub_handoff`、`hub_policy`、`hub_plan`、`hub_submit`、`hub_jobs`、`hub_artifacts`）与 **5 个面板私有工具**（`hub_app_poll`、`hub_app_select_project`、`hub_app_set_tab`、`hub_app_aistudio_draft`、`hub_app_confirm_policy`）以及同源中文摘要格式化器。
- **单文件右侧栏三页全功能整合（`src/panel/`）**：「总览」页完整保留 Colab 只读、Flow 多积分池与风控、AI Studio 计费核验与本地草稿及顶部超额/预算联动摘要；「任务」页升级展示工作流步骤进展、模拟产物、账本流水、一键模拟提交与预算实时占用；「预算」页完整保留四级预算、本人核准与实时已用/预留/可再分配联动。
- **离线测试隔离与工程文档同步**：为 `tests/integration/worker-submit-stdio.test.ts` 与 `tests/ui/worker-panel-bridge.test.ts` 补齐离线环境变量隔离（剥离本机 `PATH`/`USERPROFILE` 等与 Flow 环境变量），同步更新 `AGENTS.md`、`README.md`、`plugin/README.md`、`plugin/skills/ai-hub/SKILL.md` 与 `HANDOFF.md`。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 1458.3 KiB、单文件 `bin/panel.html` 316.0 KiB，零外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（389.2 KiB，7 个白名单文件，零源码/测试/敏感信息）
- 复现命令：`npm run typecheck` → `npm run build` → `npm run validate:plugin` → `npm test`

### T01–T06 全量联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - 脱敏静态扫描：全仓源码、测试、插件文档与交接增量零个人路径、邮箱、凭据、Token 或真实余额泄露。
2. **模拟 / 自动化测试验证（PASS — 58/58 通过，25 套件，0 失败，0 跳过）**：
   - 涵盖 T01 + T02 + T03 + T04 + T05 + T06 全部单元测试（42 项）、独立打包服务端 stdio MCP 集成测试（8 项，含双独立进程并发 SQLite 抢占预算）、本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（6 项：`panel-bridge`、`colab-card-ui`、`flow-panel-bridge`、`aistudio-panel`、`policy-panel-bridge`、`worker-panel-bridge`，全部验证 `320px`/`375px`/`860px` 全标签页零水平溢出与零控制台/CSP 报错）及插件包卫生与严格校验测试（2 项）。
3. **待授权实测（NOT_RUN）**：
   - 真实 Antigravity 桌面主环境安装、`aux_pane` 渲染与人工交互：`NOT_RUN`。
   - 隔离安装 `gflow-cli v0.124.0` 与官网读数对照、AI Studio 真账号登录页面 DOM 探查：`NOT_RUN`。
   - 三平台真实算力创建、生成、外发素材与真实扣费闭环：`NOT_RUN`（当前全部任务由受控 `SimulatedStepDriver` 模拟，真实外部调用次数恒为 `0`，不可代替真实平台实测）。

### 下一步衔接

- 已解锁 **T07（Issue #8：手动暂停、恢复、取消与提前停机控制）** 与 **T08（Issue #9：重启自动对账与中断恢复）**，可在隔离工作树推进。本次无遗留后台进程。


## 2026-12-28 23:20 +08:00 · 当前交接 · Wave 3 全量主干闭环完成（T06/#7 + T07/#8 + T08/#9）

在 T06 主干（`6aab747`）基础上，已依次将 **`feat/issue-8-t07`（commit `3ec29db`，T07 / Issue #8：从对话和右侧栏暂停、恢复及取消任务）** 与 **`feat/issue-9-t08`（commit `0ef4c35`，T08 / Issue #9：提交失联后找回原任务并核对用量）** 干净合入根目录 `main` 分支，实现 **T01–T08（Issues #2–#9）全量主干闭环与联合回归**，正式解锁第 4 波三平台执行模块（#10、#12、#14）以及 #17、#19。

全程严守隔离与安全红线：未触碰 `.worktrees/issue-17-t16` 等并行工作树，未执行 `git worktree remove` 或 `git push`，未修改用户日常主配置目录，未发起账号登录、外发素材或真实外部平台调用；保留全部七份逐票脱敏验收记录（`docs/tickets/T02-issue-3.md` 至 `T08-issue-9.md`）。

### 本次 Wave 3B 融合整合要点（T07 + T08 深度协同）

- **零冲突数据库架构并存（`src/storage/migrations.ts`、`src/worker/reconcile.ts`）**：T07 SQLite Migration v4（`004_job_control_and_supervision`：`project_dispatch_controls`、`job_logs`、`job_runtimes`、`control_commands` 与 `jobs` 控制列）与 T08 幂等自举 `ensureReconcileSchema(db)`（`reconcile_attempt_records`、`reconcile_remote_artifacts`、`reconcile_audit_log`）零冲突并存，`schemaVersion === 4`。
- **`WorkerEngine` 与 `SimulatedStepDriver` 双向融合（`src/worker/`）**：
  - 统一 `hub_control` 全部 9 项动作路由：在 `WorkerEngine` 构造时通过 `JobControlController.registerReservedActionHandler` 默认挂接 T08 的 `reconcile`、`retry_unsubmitted`、`redownload_artifact` 处理器，同时完整保留 T07 的 `pause_project`、`resume_project`、`pause_job`、`resume_job`、`cancel_job`、`early_stop_runtime`，并兼容 `expectedVersion`/`expectedJobVersion`/`expectedStateVersion` 乐观并发校验。
  - 修复并加固两项深度集成边界：① `SimulatedStepDriver` 对 `unknown_submission`（模拟提交失联）严禁触发 `onSubmitted`，确保落库保持 `status='submitting'` / `submission_state='unknown'` 供真实杀进程重启对账；② **暂停与对账联动守卫**：当项目或任务处于暂停/取消/宿主退出状态时，`reconcile` 或 `redownload_artifact` 核清原步骤后严禁自动推进下游等待步骤，且 `refreshJobSummaryInTx` 正确标注 `pause_source='project'`，确保后续 `resume_project` 重核条件后可平滑恢复下游步骤（并新增专项联动单测覆盖）。
- **服务端全生命周期与单文件右侧栏三页整合（`src/server/`、`src/panel/`）**：
  - `src/server/index.ts` 启动服务前先执行 `await service.reconcileOnStartup()`，退出/stdio EOF 时先执行 `await service.handleHostExiting()` 停派并回收在途步骤再关闭句柄与数据库；服务端统一暴露 **9 个公开工具**与 **5 个 app-only 工具**及全部同源中文格式化器。
  - 「总览」页并列展示项目级暂停/恢复控制卡片、三平台完整只读/计费草稿卡片与预算预警；「任务」页完整整合暂停/恢复/取消、自建实例提前停机内联风险二次确认、步骤/监管日志展开、以及待对账原因、官方核对入口、结算来源徽章（`平台实测凭证` vs `保守估计`）、外部设备消费隔离说明与「核对原任务 / 重试已证实未提交项 / 补下载原产物」按钮。

### 构建产物与复现命令

- 构建产物（均已 `.gitignore`，可通过 `npm run build` 确定性复现）：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 1740.7 KiB、单文件 `bin/panel.html` 342.6 KiB，零外部 `node_modules`）
  - 版本化压缩包：`dist/ai-hub-0.1.0.zip`（447.0 KiB，7 个白名单文件，零源码/测试/敏感信息）
- 复现命令：`npm run typecheck` → `npm run build` → `npm run validate:plugin` → `npm test`

### T01–T08 全量联合验收证据（严格分级）

1. **本机只读 / 严格校验实测（PASS）**：
   - `npm run typecheck`：退出码 `0`（0 错误）。
   - `agy plugin validate build/plugin --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json`：退出码 `0`（`errors=0, warnings=0, notes=0`）。
   - 脱敏静态扫描：全仓源码、测试、插件文档与交接增量零个人路径、邮箱、凭据、Token 或真实余额泄露。
2. **模拟 / 自动化测试验证（PASS — 74/74 通过，31 套件，0 失败，0 跳过）**：
   - 涵盖 T01–T08 全部单元测试（52 项，含 T07+T08 暂停与对账联动用例、SQLite v1→v4 升级及幂等对账表验证）、独立打包服务端 stdio MCP 集成测试（12 项，含真实杀进程重启对账、跨日单次结算、真实 stdio EOF 宿主退出回收与双进程并发抢占预算）、本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试（8 项：`panel-bridge`、`colab-card-ui`、`flow-panel-bridge`、`aistudio-panel`、`policy-panel-bridge`、`worker-panel-bridge`、`control-panel-bridge`、`reconcile-panel-bridge`，全部验证 `320px`/`375px`/`860px` 全标签页零水平溢出与零控制台/CSP 报错）及插件包卫生与严格校验测试（2 项）。
3. **待授权实测（NOT_RUN）**：
   - 真实 Antigravity 桌面主环境安装、`aux_pane` 渲染与人工交互：`NOT_RUN`。
   - 隔离安装 `gflow-cli v0.124.0` 与官网读数对照、AI Studio 真账号登录页面 DOM 探查：`NOT_RUN`。
   - 三平台真实算力创建、生成、外发素材与真实扣费闭环：`NOT_RUN`（当前全部任务由受控 `SimulatedStepDriver` 模拟，真实外部调用次数恒为 `0`）。

### 下一步衔接

- 已正式解锁第 4 波三平台执行模块（#10 Colab、#12 Flow、#14 AI Studio）以及 #17（进行中）与 #19。本次无遗留后台进程。
