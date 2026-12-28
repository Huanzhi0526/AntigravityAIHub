# T07（GitHub Issue #8）验收与交付记录：从对话和右侧栏暂停、恢复及取消任务

- **对应工单**：[Issue #8 — [T07] 从对话和右侧栏暂停、恢复及取消任务](https://github.com/Huanzhi0526/AntigravityAIHub/issues/8)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)）
- **实现分支**：`feat/issue-8-t07`（本地分支，未执行 `git push`）
- **安全与零消费声明**：全程在隔离临时目录构建与自动化测试，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未登录任何 Google / Colab / Flow / AI Studio 账号，未外发任何本地素材，未触发任何真实生成、扣费、创建云端实例、自动充值或切换到开发者付费 API。所有任务步骤与模拟运行实例均由受控 `SimulatedStepDriver` 执行，真实外部平台调用次数恒为 `0`。

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增运行依赖）

本次未引入任何新增第三方 npm 依赖，完全复用既定锁定版本及 Node.js 24 原生能力（与根目录 `THIRD_PARTY_NOTICES.md` 保持一致）：

| 组件 | 版本 | 许可 | 在 T07 中的复用方式 |
|---|---:|---|---|
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | SQLite Migration v4（`004_job_control_and_supervision`），持久化项目级派发控制、任务控制版本号、步骤/监管日志、自建模拟实例归属及控制命令幂等去重表 |
| Node.js `AbortController` / `node:crypto` | Node 24 内置 | MIT | 协作式中止可取消模拟步骤与提前停机等待、生成脱敏唯一标识 |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 注册对话与右侧栏共享公开控制工具 `hub_control`（`visibility: ["model", "app"]`）并接入 stdio EOF / 信号退出保护 |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 右侧栏通过 `app.callServerTool("hub_control", ...)` 与对话共用同一控制入口与状态快照 |
| `zod` | `4.6.7` | MIT | `.strict()` 白名单入参校验，覆盖 T07 核心动作并预留 T08（Issue #9）扩展位 |

### 1.2 核心模块变更清单

- **`src/shared/errors.ts` / `src/shared/types.ts`**：
  - 新增结构化错误码 `STALE_COMMAND`、`SUPERVISION_UNAVAILABLE`、`RUNTIME_NOT_FOUND`、`RUNTIME_OWNERSHIP_FORBIDDEN`。
  - 新增并扩展控制与监管公开契约：`HUB_CONTROL_ACTIONS`（核心实现 `pause_project` / `resume_project` / `pause_job` / `resume_job` / `cancel_job` / `early_stop_runtime`，并预留 `reconcile` / `retry_unsubmitted` / `redownload_artifact` 供 T08 无缝接入）、`JobLogEntryView`、`JobRuntimeView`、`ProjectDispatchControlView`、`SupervisionStatusSummary`、`EarlyStopConfirmationDetails`、`InFlightControlNotice`、`HubControlResult`；扩展 `JobDetailView` 与 `TaskOverviewSummary` 呈现控制版本、在途风险提示、步骤日志、关联运行实例与后台监管状态。
- **`src/storage/migrations.ts`**：
  - 新增 SQLite Migration **`version: 4`（`004_job_control_and_supervision`）**：扩展 `jobs`（`control_version`、`pause_requested_at`、`pause_source`、`pause_reason`、`cancel_requested_at`、`cancel_reason`、`unattended_long_task`、`simulation_options_json`），新建 `project_dispatch_controls`、`job_logs`、`job_runtimes` 与 `control_commands` 四张表及索引。
- **`src/worker/control.ts`（新建）**：
  - 独立封装 `SupervisionGuard` 与 `JobControlController`，实现：
    - **项目级与单任务暂停**：仅阻止新任务/后续步骤提交派发，不中断已在途步骤的监管、自动回收与结算，并输出明确在途风险提示；
    - **恢复前完整重核**：`resume_job` / `resume_project` 解除手动暂停后，强制重新核验项目级暂停状态、宿主退出状态、可靠监管门禁、策略撤销、账号一致性、实时报价、剩余预算、允许目录与脚本 SHA-256，任意阻塞即精准拦截且不派发新步骤；
    - **取消语义区分**：立即阻止未提交下游步骤并对已预留但确认未提交的尝试安全退回预留；对在途步骤调用 `StepExecutionDriver.cancelStep`，可取消且远端确认时停止并按已发生部分核对结算，不可中断或未获远端确认时明确提示「已阻止后续步骤，但该已提交操作无法中断/仍可能扣用（或进入待释放核实 `RELEASE_PENDING`）」并保持监管核对；
    - **手动提前停止自建实例**：严格校验 `ownership === "hub_owned"`（严禁停止 `external_owned` 或 `ownership_unknown`，直接抛出 `RUNTIME_OWNERSHIP_FORBIDDEN`）；强制校验 `confirmedTargetRuntimeId === runtimeId && confirmUnsavedDataLoss === true`，缺失确认时抛出 `CONFIRMATION_REQUIRED` 并附带目标实例、未保存文件与检查点丢失影响评估；按计划自动到期回收（`mode: "scheduled"`）则无需再次人工确认；
    - **乐观版本并发保护与重复点击幂等**：严格核对 `expectedVersion` / `expectedJobVersion`，过期版本拒绝 `STALE_COMMAND`；同 `commandId` 重放或目标已处于目标状态且携带当前有效版本号时幂等返回 `idempotent: true`（零报错、零重复副作用）；
    - **宿主退出与无人值守长任务可靠监管门禁**：`handleHostExiting` 立即阻止一切新派发，优先等待在途步骤完成回收与单次结算；当 `reliableSupervisionAvailable === false` 时，对显式 `unattendedLongTask: true` 或单步超阈值时长（默认 `> 60` 分钟）的任务在提交与恢复时均明确拒绝并返回 `SUPERVISION_UNAVAILABLE`；
    - **T08 预留扩展点**：提供 `registerReservedActionHandler` 注册 `reconcile` / `retry_unsubmitted` / `redownload_artifact`。
- **`src/worker/types.ts` / `src/worker/simulated-driver.ts` / `src/worker/engine.ts` / `src/worker/index.ts`**：
  - 扩展 `StepExecutionDriver` 与 `SimulatedStepDriver` 支持 `onSubmitted`、`AbortSignal`、`cancelStep`、`stopRuntime` 及丰富的受控模拟选项（真实外部调用次数恒为 `0`）。
  - 在 `WorkerEngine` 中统一 `runJobLoop`（同时支持向后兼容的 `dispatchMode: "sync"` 与非阻塞后台监管的 `dispatchMode: "async"`），并在派发前 `BEGIN IMMEDIATE` 原子事务内加入暂停/取消/宿主退出 TOCTOU 复核。
- **`src/server/snapshot.ts` / `src/server/mcp-server.ts` / `src/server/index.ts`**：
  - 暴露公开工具 `hub_control`（`visibility: ["model", "app"]`）与同源中文文字摘要 `formatControlResultAsText`；在 `src/server/index.ts` 的 `SIGINT` / `SIGTERM` / `stdin end (EOF)` 退出钩子中优先调用 `service.handleHostExiting()` 完成停派与在途回收后再关闭连接与数据库。
- **`src/panel/state.ts` / `src/panel/main.ts` / `src/panel/styles.css`**：
  - 「总览」顶部新增「项目派发与监管控制」卡片，支持一键「暂停本项目新派发 / 恢复派发」及在途风险与后台监管提示；
  - 「任务」页每张任务卡片新增「暂停后续步骤」「恢复」「取消任务」、键盘可展开的「步骤与监管日志」、在途风险横幅以及自建运行实例的「提前停止实例」内联目标与未保存数据风险二次确认（非自建/归属未知实例显式禁止停机）；保持 `320px`/`375px`/`860px` 零水平溢出与全键盘焦点保持。
- **`plugin/plugin.json` / `plugin/skills/ai-hub/SKILL.md`**：同步 `hub_control` 能力说明与安全红线。
- **`tests/`**：更新 `tests/unit/storage-and-isolation.test.ts`（v1 → v4 升级校验），新增 `tests/unit/worker-control-supervision.test.ts`、`tests/integration/worker-control-stdio.test.ts` 与 `tests/ui/control-panel-bridge.test.ts`。

## 2. 完整复现命令

```powershell
# 1. 静态类型检查
npm run typecheck

# 2. 构建独立插件目录（build/plugin/）与版本压缩包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 宿主严格校验（对 build/plugin 与 dist/ai-hub-0.1.0.zip 执行 --strict --json）
npm run validate:plugin

# 4. 全量自动化测试（65/65 通过，28 套件，0 失败，0 跳过）
npm test
```

## 3. 逐条 Acceptance Criteria 验收证据（严格分级）

| Issue #8 验收条目 | 证据分级 | 具体验证证据 |
|---|---|---|
| AC1：对话中启动，侧栏中暂停，再从对话恢复。关闭和重开侧栏后仍指向同一任务，能查看步骤、日志和在途状态 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-control-supervision.test.ts`（AC1 用例）、`tests/integration/worker-control-stdio.test.ts` 与 `tests/ui/control-panel-bridge.test.ts`：在真实无头 Chromium + 严格默认 CSP + SEP-1865 `postMessage` 桥接 + 独立打包 MCP Server 环境下，由对话端 MCP Client 调用 `hub_submit(dispatchMode: "async")` 启动两步模拟长任务 → 右侧栏 UI 通过键盘点击「暂停后续步骤」调用公开工具 `hub_control` 并即时呈现「已停止新派发；已在途步骤…」提示 → 在途步骤 1 正常完成结算、步骤 2 进入暂停 → 销毁并重建侧栏 iframe 模拟关闭重开 → 重开后自动从本地服务恢复同一 `jobId`、步骤进展（`1/2`）、持久化「步骤与监管日志」与暂停状态 → 再由对话端调用 `hub_control(resume_job)` 恢复并完成全部步骤（`2/2`）。 |
| AC2：暂停期间不提交新项，已有任务继续监管与结算。恢复重新检查授权、报价和其他阻塞条件 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-control-supervision.test.ts`（AC1 & AC2 用例）、`tests/integration/worker-control-stdio.test.ts` 与 `tests/ui/control-panel-bridge.test.ts`：实测暂停期间未派发任何后续步骤（`executeCalls` 严格保持不变），已在途步骤继续完成监管、按计划自动回收自建模拟实例（无需人工二次确认）与单次结算；验证暂停期间报价从 `2 -> 5` 涨价后调用 `resume_job` 被 `BUDGET_BLOCKED` 精准拦截且零新派发；验证暂停期间撤权后恢复被 `AUTH_REQUIRED` 精准拦截；验证项目级 `pause_project` 阻止新提交并阻断单任务绕过恢复（`POLICY_CONFLICT`），总览页一键暂停/恢复联动正常。 |
| AC3：取消时尝试终止允许取消的远端步骤，不能终止时明确提示仍可能扣用。手动提前停机需确认目标与数据风险 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-control-supervision.test.ts`（AC3 用例）、`tests/integration/worker-control-stdio.test.ts` 与 `tests/ui/control-panel-bridge.test.ts`：实测取消可取消 Colab 步骤调用 `driver.cancelStep` 并确认停止回收；实测取消确认未提交（`not_submitted`）步骤全额安全退回预留（`possibleCharge: false`）；实测取消不可中断 Flow 步骤立即阻止下游并明确提示「无法中途终止、仍可能产生扣用」同时继续监管结算；实测 `early_stop_runtime` 缺少确认或目标不匹配时返回 `CONFIRMATION_REQUIRED` 与未保存文件清单（驱动停机调用 0 次），右侧栏内联确认框展示具体 `runtimeId` 及未保存文件并在勾选确认后方可执行；实测 `external_owned` 与 `ownership_unknown` 实例硬性拒绝停机（`RUNTIME_OWNERSHIP_FORBIDDEN`，驱动停机调用恒为 0）。 |
| AC4：用模拟长任务验证过期操作、重复点击及宿主退出后停止新派发。没有可靠监管时拒绝无人值守长任务 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-control-supervision.test.ts`（AC4 用例）与 `tests/integration/worker-control-stdio.test.ts`：实测携带过期 `expectedVersion` 的 `hub_control` 请求被硬性拒绝（`STALE_COMMAND`）；实测重复点击（同 `commandId` 重放及同目标当前版本幂等重复）返回 `idempotent: true` 且零报错零重复副作用；实测真实独立子进程在步骤 1 在途期间收到 stdio EOF 退出信号触发 `handleHostExiting`，优先完成步骤 1 回收结算并阻止步骤 2 派发，重启新进程查询持久化日志与状态完全一致；实测设置 `AI_HUB_RELIABLE_SUPERVISION=false` / `reliableSupervisionAvailable: false` 时，显式 `unattendedLongTask: true` 及超阈值时长（`> 60` 分钟）任务在提交与恢复阶段均被 `SUPERVISION_UNAVAILABLE` 明确拒绝（预留 0、执行 0）。 |
| AC5：提交可复现的验收记录，区分模拟、实测和未验证项。公开证据须脱敏，真实消耗须有另行设定的测试预算 | **本机只读/严格校验实测（PASS）** + **待授权实测（NOT_RUN）** | **本机只读/严格校验实测（PASS）**：`npm run typecheck` 退出码 0；`agy plugin validate build/plugin --strict --json` 与 `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` 均返回 `errors=0, warnings=0, notes=0`；全量测试 65/65 通过（28 套件，0 失败，0 跳过）；本机无头 Chrome SEP-1865 桥接实测 `320px`/`375px`/`860px` 全三页零水平溢出、全键盘操作与零控制台/CSP 报错；全仓库源码、测试、打包产物与本文档脱敏扫描零命中。<br>**待授权实测（NOT_RUN）**：真实 Antigravity 桌面 App 主环境安装后的 `aux_pane` 人工点击交互与真实窗口关闭重开实测、以及三平台真实云端算力/生成取消与停机实测均保持 `NOT_RUN`（严守不擅自改动用户日常配置目录与零真实消费红线，需用户另行授权与独立测试预算）。 |

## 4. 未决风险与后续衔接

1. **真实桌面宿主 `aux_pane` 与系统休眠/进程树强杀实测（`NOT_RUN`）**：本票已通过真实打包子进程 stdio EOF 钩子与无头 Chromium SEP-1865 桥接验证了协议层、状态持久化与优雅退出回收逻辑，但真实 Windows 桌面宿主强杀进程树或整机休眠后的行为仍需在 T08（Issue #9 重启自动对账）及后续受控桌面实测阶段进一步核验。
2. **与 T08（Issue #9）无缝合并预留**：SQLite Migration 使用 `version: 4`；`hub_control` 公开工具与 `JobControlController` 已为 `reconcile` / `retry_unsubmitted` / `redownload_artifact` 预留动作枚举、入参槽位（`stepId` / `artifactId`）及 `registerReservedActionHandler` 注册接口，便于并行分支平滑整合。
3. **受控模拟边界**：当前全部步骤、远端取消与自建实例停机均由 `SimulatedStepDriver` 受控模拟（`externalRealCalls === 0`），绝不以模拟结果替代 T09–T14 的真实三平台小额实测。
