# T06（GitHub Issue #7）验收与交付记录：在预算内自主执行模拟任务并阻止超额

- **对应工单**：[Issue #7 — [T06] 在预算内自主执行模拟任务并阻止超额](https://github.com/Huanzhi0526/AntigravityAIHub/issues/7)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)）
- **实现分支**：`feat/issue-7-t06`（本地分支，未执行 `git push`）
- **安全与零消费声明**：全程在隔离临时目录构建与测试，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未登录任何 Google / Colab / Flow / AI Studio 账号，未外发任何本地素材，未触发任何真实生成、扣费、开机、自动充值或切换至开发者付费 API。所有任务步骤均由受控 `SimulatedStepDriver` 执行，真实外部平台调用次数恒为 `0`。

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增运行依赖）

本次未引入任何新增第三方 npm 依赖，完全复用既定锁定版本及 Node.js 24 原生能力（与根目录 `THIRD_PARTY_NOTICES.md` 一致）：

| 组件 | 版本 | 许可 | 在 T06 中的复用方式 |
|---|---:|---|---|
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | SQLite Migration v3（`003_worker_jobs_reservations_and_settlements`），基于 WAL + `BEGIN IMMEDIATE` 实现跨进程原子预算预留、单次结算、不可篡改账本流水与唯一幂等键防重 |
| Node.js `node:crypto` | Node 24 内置 | MIT | 规范化提交载荷 SHA-256 指纹计算（防同键篡改载荷）、模拟产物确定性校验摘要与随机唯一标识 |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 注册 Agent 与右侧栏共享的公开工具 `hub_submit`、`hub_jobs`、`hub_artifacts` |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 在单文件右侧栏内通过 `app.callServerTool` 调用公开工具 `hub_submit` 触发受控模拟执行，并同步展示账本与拦截原因 |
| `zod` | `4.6.7` | MIT | 严格 `.strict()` 白名单入参校验，阻断未知字段与伪造参数 |

### 1.2 核心模块变更清单

- **`src/shared/errors.ts` / `src/shared/types.ts`**：
  - 新增结构化错误码 `IDEMPOTENCY_CONFLICT`、`PLAN_NOT_FOUND`、`JOB_NOT_FOUND`。
  - 定义工作流与账本完整公开视图类型：`JobDetailView`、`JobStepView`、`StepAttemptView`、`BudgetLedgerEntryView`、`JobArtifactView`、`JobSafetyAudit`，并扩充 `TaskOverviewSummary`（区分 `externalSubmissionCount` 真实外部提交次数恒为 0 与 `simulatedStepExecutionCount` 模拟步骤执行次数）。
- **`src/storage/migrations.ts` / `src/storage/database.ts`**：
  - 新增 Migration v3（`003_worker_jobs_reservations_and_settlements`）：在 `task_plans` 新增本地私有列 `plan_input_json`（仅用于派发前重核附件/脚本/参数，绝不对外透出）；新建 `jobs`（含 `UNIQUE(project_id, request_key)`）、`job_steps`（复合主键 `(job_id, step_id)`）、`step_attempts`（含 `idempotency_token UNIQUE` 与 `UNIQUE(job_id, step_id, attempt_no)`）、`budget_ledger_entries`（含 `idempotency_key UNIQUE` 与 `BEFORE UPDATE` 不可篡改触发器）和 `job_artifacts`。
  - 强化 `HubDatabase.runInTransaction`：在跨进程并发竞争 `BEGIN IMMEDIATE` 写锁遇瞬时 `SQLITE_BUSY` 时进行有界退避重试并确保仅对已开启事务执行 `ROLLBACK`。
- **`src/policy/engine.ts`**：
  - `previewPlan` 同步保存原始 `plan_input_json`；新增只读辅助方法 `getStoredPolicyState`、`getStoredPlan`、`resolveUnitTier`、`hasConfiguredBudget`、`getClock` 供 `WorkerEngine` 同源复用策略校验，严禁绕过策略引擎。
- **`src/worker/`**：
  - `types.ts`：定义可插拔的 `StepExecutionDriver` 抽象接口（含 `quoteStep`、`executeStep` 及 `succeeded` / `failed_before_submit` / `failed_after_submit` / `unknown_submission` 四态输出），为 T07/T08（暂停/取消/失联对账）与 T09–T14（真实三平台受控适配器）预留无缝接入点。
  - `simulated-driver.ts`：实现零外部网络/CLI 调用的 `SimulatedStepDriver`，支持动态实时报价覆写、模拟执行延迟、提交前失败、失联待对账、低于预留的实际消耗比例及脱敏模拟产物生成。
  - `engine.ts`：实现 `WorkerEngine` 核心调度与原子账本引擎：
    - 入口原子事务校验 `(project_id, request_key)` 与载荷 SHA-256 指纹（同键同载幂等返回原 `jobId`；同键异载硬拒 `IDEMPOTENCY_CONFLICT`）；
    - 按 DAG 拓扑顺序连续自动执行已授权预算内步骤（无需逐步弹窗审批）；
    - 每步真正派发前获取实时报价并在单一 `BEGIN IMMEDIATE` 事务中二次复核策略撤销、绑定账号一致、平台/动作白名单、输出目录边界、附件 `realpath` 白名单、脚本 SHA-256、Colab 活跃并发数、积分池授权、非付费状态、涨价检测与四级最小可用余额（含跨项目同账号共享周期上限、跨日保留未决预留、单任务累计占用与安全余量），全有或全无原子预留；
    - 严格执行“仅已确认未提交（`submission_state === 'not_submitted'`）才允许退回预留”与“成功步骤单次结算（`settle:<attemptId>:<platform>:<unitKey>` 唯一键防双结，低于预留自动释放差额，未知实耗保持保守预留冻结）”。
- **`src/server/snapshot.ts` / `src/server/mcp-server.ts`**：
  - 接入 `WorkerEngine`；注册公开工具 `hub_submit`、`hub_jobs`、`hub_artifacts`（`visibility: ["model", "app"]`），提供与右侧栏同源的中文文字摘要与脱敏结构化响应。
- **`src/panel/state.ts` / `src/panel/main.ts` / `src/panel/styles.css`**：
  - 升级「任务」标签页与「总览」/「预算」联动：展示执行中/已完成/已拦截/待对账任务卡片、步骤进度、模拟产物清单、可键盘展开的预算账本流水、实时联动的 **已用 / 在途预留 / 可再分配** 数值与明确中文拦截原因；支持在面板对已预检计划一键模拟提交。
- **`plugin/skills/ai-hub/SKILL.md` / `plugin/plugin.json`**：同步 `hub_submit`、`hub_jobs`、`hub_artifacts` 协作指引与安全红线。
- **`tests/`**：更新存储迁移测试并新增 `tests/unit/worker-budget-execution.test.ts`、`tests/integration/worker-submit-stdio.test.ts`（含双独立 MCP Server 子进程并发抢占 SQLite 预算测试）与 `tests/ui/worker-panel-bridge.test.ts`。

## 2. 完整复现命令

```powershell
# 1. 静态类型检查
npm run typecheck

# 2. 构建独立插件目录（build/plugin/）与版本压缩包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 宿主严格校验（对 build/plugin 与 dist/ai-hub-0.1.0.zip 执行 --strict --json）
npm run validate:plugin

# 4. 全量自动化测试（25/25 通过，0 跳过）
npm test
```

## 3. 逐条 Acceptance Criteria 验收证据（严格分级）

| Issue #7 验收条目 | 证据分级 | 具体验证证据 |
|---|---|---|
| AC1：同账号多项目并发时共享上限，平台和单位独立核算。上限 8、已用 4、预留 2 时，两笔各需 2 的并发请求最多放行一笔 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-budget-execution.test.ts`（AC1 用例）与 `tests/integration/worker-submit-stdio.test.ts`（双独立 MCP Server 子进程并发抢占同一 SQLite 数据库用例）：实测两项目同绑共享账号且 Flow 上限 8、已用 4、在途预留 2 时，两笔各需 2 积分的并发 `hub_submit` 经 `BEGIN IMMEDIATE` 原子序列化后恰好放行 1 笔（`completed`），另 1 笔被精准拦截（`BUDGET_BLOCKED`，零预留零派发），最终 `accountUsed = 6, accountReserved = 2, allocatable = 0`；同时验证 Flow 满额后同账号 AI Studio 独立模型计次单位仍正常执行，绝不跨单位换算。 |
| AC2：用量检查与预留不可被并发绕过。派发前再次核验报价、账号、授权与策略版本，报价涨至 5、撤权或调低上限均拦截 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-budget-execution.test.ts`（AC2 用例）与 `tests/integration/worker-submit-stdio.test.ts`：在多步任务执行中途分别注入 **下一项实时报价从 2 涨至 5**（`BUDGET_BLOCKED`）、**中途撤销授权**（`AUTH_REQUIRED`）、**中途切换绑定账号**（`AUTH_REQUIRED`）、**中途调低项目/单任务上限**（`BUDGET_BLOCKED`）、**过期 `policyVersion`**（`POLICY_CONFLICT`）、**派发前检测付费 Key** 与 **未授权 `ai_credits`**，全部在当前步骤派发前精准拦截，保留前序已完成步骤的结算与模拟产物，且被拦截步骤及下游步骤驱动执行次数恒为 `0`。 |
| AC3：重复提交返回同一任务编号，不同内容复用请求键被拒绝。确认未提交才退回对应预留，成功只结算一次 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-budget-execution.test.ts`（AC3 用例）与 `tests/integration/worker-submit-stdio.test.ts`：验证同一项目下相同 `requestKey` + 相同载荷重放返回同一 `jobId`（`idempotentReplay: true`）且零重复预留/扣减；相同 `requestKey` + 不同 `planId` 硬性拒绝并返回 `IDEMPOTENCY_CONFLICT`；验证 `fail_before_submit`（已确认未提交）全额退回预留且二次退回幂等；验证已提交成功或 `unknown_submission` 尝试调用 `releaseAttemptReservation` 被 `POLICY_CONFLICT` 严词拒绝；验证对已成功尝试重复调用 `settleAttemptOnce` 返回 `alreadySettled: true`（只结算一次，零双结）；验证实际消耗低于预留时差额通过 `excess_release_on_settle` 安全退回；验证 `budget_ledger_entries` 的 SQLite `BEFORE UPDATE` 触发器阻止篡改。 |
| AC4：演示多步预算内自动完成与超限中断。所有外部动作均为模拟，无付费回退、自动充值或跨池补扣 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-budget-execution.test.ts`（AC4 用例）、`tests/integration/worker-submit-stdio.test.ts` 与 `tests/ui/worker-panel-bridge.test.ts`：完整演示 AI Studio 分析 → Flow 生成 2–4 张参考图 → Colab 试跑在预算内无需逐步审批连续自动完成并产出脱敏模拟产物（含相对路径与 SHA-256），同时演示报价涨至 5 与超限场景中途安全中断并保留前序成果；全部任务审计断言 `executionMode === "simulated"`、`externalRealCalls === 0`、`paidApiFallbacks === 0`、`autoTopups === 0`、`unauthorizedPoolCharges === 0`；验证 `hub_jobs` / `hub_artifacts` 游标分页、严格项目隔离与进程重启恢复。 |
| AC5：提交可复现的验收记录，区分模拟、实测和未验证项。公开证据须脱敏，真实消耗须有另行设定的测试预算 | **本机只读/严格校验实测（PASS）** + **待授权实测（NOT_RUN）** | **本机只读/严格校验实测（PASS）**：`agy plugin validate build/plugin --strict --json` 与 `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` 均返回 `errors=0, warnings=0, notes=0`；全量测试 25/25 通过（0 失败、0 跳过）；本机无头 Chrome SEP-1865 桥接实测面板提交模拟任务、账本展开、预算联动及 `320px`/`375px`/`860px` 全标签页零水平溢出、零 CSP/控制台报错；全仓库与打包产物脱敏扫描零命中。<br>**待授权实测（NOT_RUN）**：真实 Antigravity 桌面 App 安装后的 `aux_pane` 人工交互验收、以及三平台真实账号余额与真实消费任务均保持 `NOT_RUN`（需用户另行授权与独立测试预算，且真实执行适配器按规划在 T09–T14 接入）。 |

## 4. 未决风险与后续演进

1. **真实桌面宿主 `aux_pane` 人工点击验收（`NOT_RUN`）**：本轮已通过本机无头 Chrome + SEP-1865 `postMessage` 桥接验证了真实打包 `panel.html` 与 `ai-hub-server.mjs` 的端到端交互与窄屏排版，但真实 Antigravity 桌面客户端内的 `aux_pane` 渲染仍待用户在隔离测试工作区授权后人工核验。
2. **长任务异步中途暂停/取消与失联自动对账留待 T07–T08**：当前 `WorkerEngine` 已在数据库 Schema（`jobs.status` 支持 `paused`/`cancelled`/`reconciling`，`step_attempts.submission_state` 支持 `not_submitted`/`submitted`/`unknown`）与 `StepExecutionDriver` 接口层面预留完整扩展位；面向用户的 `hub_control`（暂停/恢复/取消/提前停机）与重启自动对账机制将按计划在 T07（Issue #8）与 T08（Issue #9）落地。
3. **三平台真实受控执行适配器留待 T09–T14**：当前所有外部平台动作严格由 `SimulatedStepDriver` 受控模拟（`externalRealCalls === 0`），绝不将模拟结果冒充真实平台实测。
