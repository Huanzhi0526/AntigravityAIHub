# R09（Issue #57）· 0.3 Colab 日常开机与回收 · 验收报告

- **工单编号**：`#57` / `R09`（父规格 `#48`，用户故事 19、25–28）
- **分支 / 基线**：`feat/r09-57`（基于 `main`，包含 0.2.0、R06 `#54`、R07 `#55` 与 R08 `#56`）
- **日期**：2026-12-30
- **状态**：离线 / 受控 / 隔离自动化验证与严格包校验全部 `PASS`；真实云端 Colab 0.8.1 日常开停、真实睡眠/断网/桌面重启联调、Antigravity 真实桌面端侧栏交互与 5 位陌生用户试用保持 `NOT_RUN`。
- **架构与安全边界核验**：
  - `src/storage/migrations.ts` **零修改**（使用幂等 `CREATE TABLE IF NOT EXISTS colab_daily_runtimes` 持久化日常实例生命周期与对账计数）。
  - `HANDOFF.md` **零修改**（由集成负责人合入主干时统一更新）。
  - 未修改 `%USERPROFILE%\.gemini\config`、`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。
  - 未执行任何真实云端登录、文件上传、Colab 开机/停机、消费或 `git push`。
  - 全链路硬拦截 `stop --all` / `-a` / `--all=*`；开机前固化现有会话基线（`external_owned`），永久保护外部实例不被误停。

## 一、变更摘要

1. **Colab 日常开机与回收核心模块（新增 `src/adapters/colab/daily-runtime.ts`）**
   - 经 `src/adapters/colab/index.ts` 统一导出 `ColabDailyRuntimeManager` 及辅助函数，供右栏、`HubService`、MCP 服务及后续 `R10 (#58)`、`R11 (#59)` 共用。
   - **免脚本选硬件 / 内存 / 时长与用量依据预检（`buildDailyLaunchPrecheck`）**：
     - 支持按账号资格与授权允许范围选择 `CPU / T4 / L4 / A100 / V100 / TPU`，内存支持 `standard` / `high_mem`。
     - 与 `google-colab-cli 0.8.1` `session.py` 对齐：**`L4` 与 `TPU` 自动禁用高内存并回落为 `standard`**（`highMemAutoDisabled: true`）；**`V100` 显式拒绝**，绝不静默切换至高费率 `A100`。
     - 启动前展示费率上界、预计 CU 占用（**向上取整两位小数**，避免低费率 CPU 短时长被舍入误差误判超限）、回收余量、允许硬件范围，**绝不要求先写脚本**（`requiresScript: false`）。
     - **严格执行 R08 证据门禁**：调用 `ColabSupervisedVerifyService.assertEvidenceForExecution()`，拒绝仅靠手工布尔标志 `windowsExecutionVerified=true` 绕过独立释放验证证据。
     - **诚实禁用无人值守长任务**：因当前缺乏可靠的服务器端硬限时自动回收机制，返回 `serverSideHardTimeoutAvailable: false`、`unattendedLongTaskDisabled: true`，若请求 `allowUnattended: true` 直接拦截。
   - **受控开机与规格/费率/归属复核（`launchDailyRuntime`）**：
     - 开机前先查服务端 `sessions` 固化外部会话基线并记录 `usage` 读数。
     - 复用 R06 `SubmissionGuardLedger`（`acquireOrDeduplicateSubmissionInTx` + `recordPreSubmitCommitmentInTx`）在发起 `new` 前持久化幂等锁与 `outcome_unknown`/`active` 记录，确保相同请求不重复开机。
     - 仅执行真实 0.8.1 风格 `new -s <aihub-daily-*> ...` 一次；开机后核对服务端实际返回的 `endpoint`、硬件规格（`doesActualHardwareMatch`）、费率与归属。发现**硬件错配或费率超限立即安全自动停止仅本自建会话**（绝不碰外部实例，绝不执行 `stop --all`），并经 `sessions` 复查确认后标记 `failed_mismatch_stopped`（若未能确认释放则保持 `release_pending`）。
   - **超时、宿主退出、系统睡眠、断网与重开恢复（`reconcileDailyRuntimeOnRecovery`）**：
     - 支持 `timeout` / `host_exit` / `sleep_jump` / `disconnect` / `reopen` / `manual_reconcile` 场景：先查服务端 `sessions` 对账找回原自建实例，**全程零重复 `new`**。若睡眠跨越计划截止时间，自动标记 `due_for_release` 提醒立即回收核实。
   - **提前与到期释放及未确认告警（`requestEarlyOrDueRelease` / `tickScheduledReclaims`）**：
     - 手动提前释放必须显式传入 `acknowledgeUnsavedFiles: true`（否则返回 `requiresUnsavedAck: true` 与未保存文件丢失风险提醒，零 `stop` 调用）。
     - 停止仅针对已核实 `hub_owned` 且不在开机前基线内的自建会话；**必须向服务端 `sessions` 复查确认消失后才更新为 `released_verified`**。
     - 停止失败、超时或服务端仍可见该实例时持续保持 `release_pending`，经 `listReleasePendingAlertsForProject` 与 `ColabRuntimeLedger` 同步上浮到总览 P1 高优告警。
2. **共享类型、服务与双入口接线**
   - `src/shared/types.ts`：新增 `ColabMemoryTier`、`ColabDailyRuntimeStatus`、`ColabDailyRecoveryReason`、`ColabDailyHardwareOption`、`ColabDailyLaunchPrecheckView`、`ColabDailyRuntimeView`、`ColabDailyRuntimeSummary`、`ColabDailyRuntimeAction`、`ColabDailyRuntimeOperationResult` 及中文状态标签；扩展 `PlatformStatusSummary.colabDailyRuntime`。
   - `src/server/index.ts`：构造共享 `colabDailyRuntimeManager` 注入 `HubService`。
   - `src/server/snapshot.ts`：挂载 `colabDailyRuntime` 摘要、合并日常 `release_pending` 至 `colabReleasePendingAlerts`（自动触发总览 P1 告警）、新增双入口共享的 `HubService.handleColabDailyRuntime()`。
   - `src/server/mcp-server.ts`：注册仅限右栏的 `hub_app_colab_daily_runtime`（`visibility: ["app"]`）；在 `hub_status` 增量暴露 `colabDailyAction` / `colabDailyInput` 实现 Agent 与右栏共享同一 Hub 能力。
3. **日常右栏视图（新增 `src/panel/views/colab-daily-runtime.ts`）**
   - 挂载于 `src/panel/views/colab.ts`，同步更新 `src/panel/types.ts`、`src/panel/state.ts` 与 `src/panel/main.ts`。
   - **日常界面文案全部采用自然中文，不含字面量 `NOT_RUN` 工程标识**；支持硬件与内存联动（L4/TPU 自动禁用高内存选择）、用量依据卡片、无人值守禁用诚实说明、恢复对账按钮、提前释放未保存文件风险确认勾选、待确认释放持续告警与 375px 零横向溢出。

## 二、变更文件清单

- 新增：
  - `src/adapters/colab/daily-runtime.ts`
  - `src/panel/views/colab-daily-runtime.ts`
  - `tests/unit/r09-colab-daily-runtime.test.ts`
  - `tests/integration/r09-colab-daily-runtime-stdio.test.ts`
  - `tests/ui/r09-colab-daily-runtime-panel.test.ts`
  - `docs/tickets/R09-issue-57.md`
- 修改：
  - `src/shared/types.ts`
  - `src/adapters/colab/index.ts`
  - `src/server/index.ts`
  - `src/server/snapshot.ts`
  - `src/server/mcp-server.ts`
  - `src/panel/types.ts`
  - `src/panel/state.ts`
  - `src/panel/views/colab.ts`
  - `src/panel/main.ts`

## 三、分层验证证据

### (a) 离线 / 受控 / 隔离自动化验证（`PASS`）

| 套件 / 命令 | 结果 |
|---|---|
| `npm run typecheck` | `PASS`（0 错误） |
| `npm run build` | `PASS`（`panel.html` 923.4 KiB，`ai-hub-server.mjs` 5286.2 KiB，`dist/ai-hub-0.2.0.zip` sha256=`6e559b4c28694f55...`） |
| R09 新增测试（`r09-colab-daily-runtime.test.ts`、`r09-colab-daily-runtime-stdio.test.ts`、`r09-colab-daily-runtime-panel.test.ts`） | **7 / 7 PASS**（unit 5 + bundled stdio 1 + Playwright SEP-1865 UI 1；覆盖 L4/TPU 自动禁高内存、V100 拦截、免脚本预检、R08 布尔绕过拒绝、无人值守禁用、硬件错配/费率超限安全停机且保护外部实例、超时/宿主退出/睡眠/断网/重开对账零重发 `new`、提前释放未保存文件风险勾选、待确认释放上浮总览 P1、日常界面无字面量 `NOT_RUN` 及 375px 零横向溢出） |
| Colab 回归测试（`r08-*`、`v10-*`、`colab-short-job*`） | **26 / 26 PASS**（concurrency=2，零失败） |

注：首轮自测中发现并修复了两处实际问题：(1) `estimatedCuUpperBound` 原本使用四舍五入（`toFixed(2)`）导致 20 分钟 CPU（`0.0233 CU`）被舍为 `0.02` 后触发自身费率容忍门禁误报，已统一改为向上取整（`Math.ceil(... * 100) / 100`）；(2) UI 测试初版误用了全局项目 ID 字面量，已修正为共享常量 `GLOBAL_TOOLBOX_PROJECT_ID`。

### (b) 本地只读 / 严格包校验（`PASS`）

- `npm run validate:plugin`：`PASS`（plugin directory / plugin zip / package manifest SHA-256 均 `errors=0, warnings=0, notes=0`）。
- `detectSensitivePatterns` 扫描全部新增与修改文件（含本报告）：**`0` 命中**。

### (c) 真实在线执行 / 真实桌面 / 陌生用户（`NOT_RUN`）

- 真实云端 Colab CLI 0.8.1 日常开机、规格核对、提前/到期回收与 `sessions` 复查：**`NOT_RUN`**
- 真实 Windows 睡眠/断网/宿主重启后的云端对账恢复联调：**`NOT_RUN`**
- Antigravity 真实桌面端侧栏交互与 5 位陌生用户试用：**`NOT_RUN`**

## 四、给 R10（#58）与 R11（#59）的导出接口

- `ColabDailyRuntimeManager`（经 `src/adapters/colab/index.ts` 导出）：
  - `buildDailyLaunchPrecheck(input)`
  - `launchDailyRuntime(input)`
  - `reconcileDailyRuntimeOnRecovery(input)`
  - `requestEarlyOrDueRelease(input)`
  - `tickScheduledReclaims(projectId, callerRole?, legacyWindowsBooleanFlag?)`
  - `getSummary(projectId, options?)`
  - `listReleasePendingAlertsForProject(projectId)`
- 辅助函数与常量：`ensureColabDailyRuntimeSchema`、`resolveEffectiveMemoryTier`、`getDailyCuRateUpperBound`、`buildDailyColabNewArgs`、`buildDailyColabStopArgs`、`listDailyColabHardwareOptions`、`COLAB_DAILY_HARDWARE_CATALOG`、`UNATTENDED_DISABLED_REASON`、`UNSAVED_FILES_WARNING_TEXT`。
