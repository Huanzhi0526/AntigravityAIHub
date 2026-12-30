# R06（Issue #54）· 0.3 失联与防重复提交 · 验收报告

- **工单**：#54 `[R06] 0.3 · 失联与防重复提交`（父规格：#48，用户故事 12、18–20）
- **分支 / 基线**：`feat/r06-54`（基于 `main`，包含 0.2.0 实现、R01 #49 及 R05 #53）
- **日期**：2026-12-30
- **安全与权限边界**：未修改 `%USERPROFILE%\.gemini\config`、主插件目录或 `config.json`；未执行真实登录、上传、开机、生成或消费；未执行 `git push`。未修改 `src/storage/migrations.ts`。

## 一、实现摘要

1. **新增提交前持久化固化与防重门禁模块**（[`src/worker/submission-guard.ts`](../../src/worker/submission-guard.ts)）
   - 使用幂等建表 `ensureSubmissionGuardSchema` 创建 `submission_lifecycle_records` 与 `submission_idempotency_locks` 两张表（零修改 `src/storage/migrations.ts`）。
   - **六态生命周期固化（`SubmissionGuardLedger`）**：在发起任何外部提交前持久化固化 `jobId`、`stepId`、`attemptId`、`requestKey`、`submissionPhase`（`unsubmitted` / `outcome_unknown` / `accepted` / `saved` / `pending_settlement`）、`resourceState`（`none` / `active` / `release_pending` / `released_verified`）、`remoteRef`、`cancelDoesNotImplyRefund`（恒为 `true`）、`fetchOnlyZeroRegeneration`（恒为 `true`）、`evidenceSummary` 与 `updatedAt`。
   - **原子并发防重（`acquireOrDeduplicateSubmission` / `acquireOrDeduplicateSubmissionInTx`）**：在 SQLite `BEGIN IMMEDIATE` 事务内对 `(projectId, requestKey)` 执行幂等锁定；同载荷并发双击或 Agent 重发返回 `{ deduplicated: true, existingJobId }`（零重复执行、零双扣预算或授权），异载荷复用同键硬抛 `IDEMPOTENCY_CONFLICT`。
   - **严格未提交重试门禁（`assertEligibleForUnsubmittedRetry`）**：仅当最新生命周期明确证实为 `unsubmitted` 且资源状态非 `active` / `release_pending` 且最近尝试非 `submitted` / `unknown` / `running` / `submitting` 时返回 `{ eligible: true }`；对其余所有状态（`outcome_unknown`、`accepted`、`saved`、`pending_settlement` 及活跃/待释放资源）硬性抛出 `HUB_ERROR_CODES.SUBMISSION_UNKNOWN` 并要求先核对原记录。
   - **总览高优风险提醒（`buildOverviewPriorityAlerts`）**：按严格优先级输出（1）未释放资源（`active` / `release_pending`）、（2）待核对/可能已消费请求（`outcome_unknown` / `pending_settlement` / `reconciling`）、（3）等待本人处理项（`waiting_handoff` / 待确认策略提案 / `pending_confirmation` 授权接续申请）；恒定携带 `cancelDoesNotImplyRefund: true`、`fetchOnlyZeroRegeneration: true` 与统一不变量说明。
2. **Worker、对账与双入口同源接线**
   - [`src/shared/types.ts`](../../src/shared/types.ts)：新增 `SubmissionPhase`、`SubmissionResourceState`、`SUBMISSION_PHASE_LABELS`、`SUBMISSION_RESOURCE_STATE_LABELS`、`SubmissionLifecycleRecordView`、`OverviewPriorityAlertCategory`、`OverviewPriorityAlertItem`、`OverviewPriorityAlertsView`；向后兼容扩展 `JobStepView`、`JobDetailView` 与 `HubSnapshot`。
   - [`src/worker/index.ts`](../../src/worker/index.ts)：导出 `./submission-guard.js`。
   - [`src/worker/engine.ts`](../../src/worker/engine.ts)：`submitPlan` 事务内调用 `acquireOrDeduplicateSubmissionInTx` 与 `recordPreSubmitCommitmentInTx`；在常规派发循环与 `executeStepAttemptForRecovery` 的进入提交窗、`onSubmitted`、`RELEASE_PENDING`、`succeeded`、`failed_before_submit`、`unknown_submission` 分支同步流转生命周期；`loadJobDetail` 两条返回路径均通过 `enrichJobDetailWithSubmissionGuard` 统一回填六态字段与不变量，且按首步初始值聚合任务级状态（全步完成时准确为 `saved`）。
   - [`src/worker/reconcile.ts`](../../src/worker/reconcile.ts)：`handleRetryUnsubmittedAction` 在保留已完成步骤 `POLICY_CONFLICT` 语义后硬调用 `assertEligibleForUnsubmittedRetry`；`reconcileSingleJob` 四态结果与 `handleRedownloadArtifactAction` 同步更新生命周期记录（补下载通过且零重生成后转为 `saved`）。
   - [`src/worker/control.ts`](../../src/worker/control.ts)：在计划停机、取消未确认与手动提前停机时同步更新 `resourceState`（`released_verified` / `release_pending`）与 `cancelDoesNotImplyRefund` 证据说明。
   - [`src/server/snapshot.ts`](../../src/server/snapshot.ts)：在 `HubSnapshot` 挂载 `overviewPriorityAlerts`，并在 `formatSnapshotAsText`、`formatControlResultAsText`、`formatJobsResultAsText` 同源输出风险提醒、生命周期与「取消不代表退款；取回已有文件绝不重新生成」边界说明。
3. **右栏面板组件与向后兼容**
   - 新增 [`src/panel/views/overview-alerts.ts`](../../src/panel/views/overview-alerts.ts)：在总览顶部渲染高优风险横幅（资源 / 待核对 / 待本人计数、严格 P1→P2→P3 排序与不变量徽章），并保留 `overview-priority-reconciling`、`overview-priority-release-pending`、`overview-priority-handoff`、`overview-priority-policy` 向后兼容 `data-testid`。
   - 修改 [`src/panel/views/overview.ts`](../../src/panel/views/overview.ts) 与 [`src/panel/views/tasks.ts`](../../src/panel/views/tasks.ts)：总览顶部挂载风险横幅；任务步骤明细显示生命周期相位、资源状态、`取消不代表退款` 与 `仅补取不重生成` 徽章，且 375px 窄栏自动换行无横向溢出。

## 二、变更文件清单

- 新增：
  - `src/worker/submission-guard.ts`
  - `src/panel/views/overview-alerts.ts`
  - `tests/unit/r06-disconnect-dedup-recovery.test.ts`
  - `tests/integration/r06-disconnect-dedup-stdio.test.ts`
  - `tests/ui/r06-disconnect-dedup-panel.test.ts`
  - `docs/tickets/R06-issue-54.md`
- 修改：
  - `src/shared/types.ts`
  - `src/worker/index.ts`
  - `src/worker/engine.ts`
  - `src/worker/reconcile.ts`
  - `src/worker/control.ts`
  - `src/server/snapshot.ts`
  - `src/panel/views/overview.ts`
  - `src/panel/views/tasks.ts`

## 三、分层验证证据

### (a) 离线 / 受控 / 隔离自动化验证（PASS）

| 层级 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | PASS（0 错误） |
| 打包构建 | `npm run build` | PASS（`panel.html` 819.6 KiB，`ai-hub-server.mjs` 4570.6 KiB，zip 7 files，sha256=`5bae165ed1773a5d...`） |
| R06 新增测试 | `node --import tsx --test tests/unit/r06-disconnect-dedup-recovery.test.ts tests/integration/r06-disconnect-dedup-stdio.test.ts tests/ui/r06-disconnect-dedup-panel.test.ts` | PASS（6/6：unit 4 + stdio 1 + Playwright UI 1） |
| 回归测试批量 | `worker-*`、`reconcile-*`、`v07-*`、`r05-*`、`r06-*`（共 17 个文件、38 个用例；其中 36 个在批量并行中直过，2 个 UI 回归在补齐向后兼容 `data-testid` 后单跑复验通过） | PASS（38/38，0 失败，0 跳过） |
| 复验 UI 回归 | `node --import tsx --test tests/ui/worker-panel-bridge.test.ts tests/ui/v07-task-center-panel.test.ts tests/ui/r06-disconnect-dedup-panel.test.ts` | PASS（3/3：含 320px/375px/860px 零横向溢出） |

> 合计自动化验证：**38/38 通过**（0 失败，0 跳过）。

### (b) 本地只读 / 严格包校验（PASS）

- `npm run validate:plugin`：
  - `[validate] PASS (plugin directory): errors=0, warnings=0, notes=0`
  - `[validate] PASS (plugin zip): errors=0, warnings=0, notes=0`
  - `[validate] PASS (package manifest SHA-256): files=7, zipSha256=5bae165ed1773a5d...`
- `detectSensitivePatterns` 对所有新增/修改源码、测试与本报告扫描：0 命中。

### (c) 真实在线 / 真实桌面 / 陌生用户（`NOT_RUN`）

- Antigravity 真实桌面侧栏关栏重开、断网重连及主题/缩放：`NOT_RUN`
- 真实 Colab / Flow / AI Studio 在线失联对账、真实扣费核验与资源释放：`NOT_RUN`
- 真实平台登录、上传、开机、生成与消费：`NOT_RUN`
- 5 位陌生用户首次使用可用性验证：`NOT_RUN`

## 四、给 Wave 4 工单（R08、R14、R16、R21–R29）的接口说明

- **提交前固化与幂等锁**：通过 `workerEngine.submissionGuard`（`SubmissionGuardLedger`）或直接导入 `acquireOrDeduplicateSubmission` / `acquireOrDeduplicateSubmissionInTx`、`recordPreSubmitCommitmentInTx`、`transitionSubmissionLifecycleInTx`（位于 `src/worker/index.ts`）。
- **重试门禁**：所有恢复/重试入口必须调用 `assertEligibleForUnsubmittedRetry(db, jobId, stepId)`（或只读版 `checkUnsubmittedRetryEligibility`），仅在明确证实为 `unsubmitted` 且无 `active` / `release_pending` 资源时放行；其余情况统一抛出 `HUB_ERROR_CODES.SUBMISSION_UNKNOWN`。
- **总览风险提醒同源构建**：通过 `buildOverviewPriorityAlerts(db, projectId, options)` 获取按 P1→P2→P3 排序且含 `cancelDoesNotImplyRefund` / `fetchOnlyZeroRegeneration` 不变量的结构化视图，并直接复用 `renderOverviewPriorityAlerts`。
