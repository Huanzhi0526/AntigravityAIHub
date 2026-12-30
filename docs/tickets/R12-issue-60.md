# R12（Issue #60）· 0.3 复用机器与长任务 · 验收报告

- **工单编号**：`#60` / `R12`（父规格 `#48`，用户故事 13、28、31、32）
- **分支 / 基线**：`feat/r12-60`（基于 `main`，包含 0.2.0 与 R09/R10/R11）
- **日期**：2026-12-30
- **状态**：离线 / 受控 / 隔离自动化验证、Playwright SEP-1865 UI 测试、bundled stdio MCP 集成测试、日常页洁净度回归与严格包校验全部 `PASS`；真实云端 Colab 0.8.1 复用长任务在线执行、真实主机睡眠/网络中断联调、Antigravity 真实桌面端侧栏交互与 5 位陌生用户试用保持 `NOT_RUN`。
- **架构与安全边界核验**：
  - `src/storage/migrations.ts` **零修改**（保持 `schemaVersion = 5`，使用幂等 `CREATE TABLE IF NOT EXISTS` 创建 `colab_reuse_handoffs_r12`、`colab_long_jobs_r12`、`colab_long_job_checkpoints_r12`、`colab_long_job_stage_runs_r12`）。
  - 未修改 `%USERPROFILE%\.gemini\config`、`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。
  - 未执行任何真实云端登录、文件上传、Colab 开机/停机、消费或 `git push`。
  - 硬安全不变量验证：`newRuntimeCalls === 0`（零 `colab new` / `--new`），`externalReleaseCalls === 0`（外部用户实例无论成功/失败/停止/中断一律保留），`duplicateStageExecutions === 0`（断线按原任务编号恢复时已完成阶段零重复执行）。

## 一、变更摘要

1. **选择性实例与内容移交及可靠监督长任务引擎（新增 `src/adapters/colab/reuse-long-job.ts`）**
   - 经 `src/adapters/colab/index.ts` 导出 `ColabReuseLongJobService`、`assertNoNewRuntimeCommandR12`、`computeReclaimWarningLevelR12`、`ensureColabReuseLongJobSchemaR12`、`strictSanitizeTextR12`。
   - **选择性移交核验（不扩权、零新建）**：
     - 显式指定单个 `runtimeId` / `sessionName` 与所选内容（`selectedPaths` / `selectedContentSummary`）。
     - 核对账号一致性（复用 `maskEmailToSafeAlias` 比对脱敏账号别名，不持久化原始邮箱；不一致返回 `ACCOUNT_MISMATCH`）。
     - 核对实例归属（交叉检查既有本地台账，防止外部实例冒标为 `hub_owned`）。
     - 核对健康可复用状态（拒绝 `released` / `destroyed` / `expired` / `reclaimed` / `unknown_zombie` 或服务端 `sessions` 不存在的实例）。
     - 严禁权限放大：外部实例拒绝 `release_after_run`；Agent 入口拒绝开启 `release_after_run`（返回 `PERMISSION_ESCALATION_DENIED`）。
   - **可靠监督与断点恢复**：
     - 持久化并实时计算心跳（`lastHeartbeatAt` / `heartbeatLeaseSeconds` / `heartbeatSequence` / `heartbeatStale`）、检查点（`checkpointId` / `artifactName` / `artifactSha256` / `sizeBytes` / 进度百分比）、已用与剩余时间（`elapsedSeconds` / `remainingSeconds`）与回收余量告警（`safe` / `caution` / `critical` / `expired`）。
     - 按原 `jobId` 与原 `runtimeId` 断点恢复（`resume`），通过 `colab_long_job_stage_runs_r12` 幂等跳过已完成阶段（`duplicateStageExecutions === 0`）。
   - **5 类核心异常与边界处置**：
     - 主机睡眠唤醒（`sleep`）：检测心跳跳变后进入 `suspended_sleep`，核验原实例存活状态；存活可断点续跑，失活则如实标为 `runtime_lost`（绝不静默重开新机）。
     - 宿主重启/面板重开（`restart`）：重开同一 SQLite 文件后完整保留移交授权、长任务状态、心跳、检查点与待处理去向。
     - 权限撤销（`revocation`）：撤销移交授权后立即拦截后续阶段与自动释放（`paused_revoked` / `PERMISSION_REVOKED`），保留已落盘检查点。
     - 无检查点中断（`no_checkpoint`）：诚实标明 `no_checkpoint_recoverable_only_from_start` 并返回 `NO_CHECKPOINT_CONFIRM_REQUIRED`，未经明确确认禁止伪造断点续跑。
     - 外部实例与 `RELEASE_PENDING` 处置（`external_runtime`）：外部用户自建实例全路径一律 `kept_for_user` 且明确告知用户（`externalReleaseCalls === 0`）；`hub_owned` 实例仅在明确授权 `release_after_run` 时执行 `stop -s <session>` 并经 `sessions` 复查，未确认时上浮 `release_pending` 至 `colabReleasePendingAlerts`，支持 `verify_release` 复查清警。
2. **共享类型、服务与双入口 MCP 接线**
   - `src/shared/types.ts`：新增 R12 枚举、错误码、视图与操作结果类型，扩展 `PlatformStatusSummary.colabLongJobR12`。
   - `src/server/snapshot.ts`：构造共享 `colabReuseLongJobService`，在 global toolbox 与 workspace 分支均挂载 `colabLongJobR12` 与合并 `release_pending` 告警至 `colabReleasePendingAlerts`，新增 `handleColabLongJobR12()`。
   - `src/server/mcp-server.ts`：在文件末尾 `return server;` 之前，共享同一严格 Zod schema 注册 `hub_app_colab_long_r12`（panel）与 `hub_colab_long_r12`（agent/model+app），无重复工具名。
3. **右栏面板视图（新增 `src/panel/views/colab-reuse-long-job.ts`）**
   - 挂载到 `src/panel/views/colab.ts`，并在 `src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts` 绑定表单与按钮动作。
   - 日常可见文案与 HTML 属性均为自然中文，**零字面量 `NOT_RUN`**（结构化 JSON 回执保留 `liveVerificationStatus: "NOT_RUN"`），适配 375px 窄栏零横向溢出。

## 二、变更文件清单

- 新增：
  - `src/adapters/colab/reuse-long-job.ts`
  - `src/panel/views/colab-reuse-long-job.ts`
  - `tests/unit/r12-colab-reuse-long-job.test.ts`
  - `tests/integration/r12-colab-reuse-long-job-stdio.test.ts`
  - `tests/ui/r12-colab-reuse-long-job-panel.test.ts`
  - `docs/tickets/R12-issue-60.md`
- 修改：
  - `src/shared/types.ts`
  - `src/adapters/colab/index.ts`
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
| `npm run build` | `PASS`（`panel.html` 1038.7 KiB，`ai-hub-server.mjs` 6085.6 KiB，`dist/ai-hub-0.2.0.zip` sha256=`ada694714185df68...`） |
| `tests/unit/r12-colab-reuse-long-job.test.ts` | **5 / 5 PASS**（覆盖 `schemaVersion = 5` 与 `new` 拦截、选择性移交账号/状态/不扩权校验、心跳/检查点/剩余时间/回收余量、断线按原编号零重复恢复、睡眠唤醒存活与失活、重启持久化、权限撤销、无检查点诚实确认、外部实例保留与 `RELEASE_PENDING` 复查清警） |
| `tests/integration/r12-colab-reuse-long-job-stdio.test.ts` | **1 / 1 PASS**（bundled `ai-hub-server.mjs` stdio MCP 验证 `hub_app_colab_long_r12` 与 `hub_colab_long_r12` 共享同一状态、Agent 越权被拦、断线续跑零重复阶段、外部实例零 `stop` 与零 `new`） |
| `tests/ui/r12-colab-reuse-long-job-panel.test.ts` | **1 / 1 PASS**（Playwright SEP-1865 无头浏览器 375px 窄栏验证移交、启动长任务、推进阶段、心跳/检查点/回收余量/外部保留提示、零横向溢出、日常页零字面量 `NOT_RUN`） |
| `tests/unit/v25-upgrade-rollback-settings.test.ts` | **3 / 3 PASS**（全部日常视图洁净度与升级回滚回归通过） |

### (b) 本地只读 / 严格包校验（`PASS`）

- `npm run validate:plugin`：`PASS`（plugin directory / plugin zip / package manifest SHA-256 均 `errors=0, warnings=0, notes=0`）。
- `detectSensitivePatterns` 扫描全部 R12 新增源码、测试与本报告：**`0` 命中**。

### (c) 真实在线执行 / 真实桌面 / 陌生用户（`NOT_RUN`）

- 真实云端 Colab 0.8.1 复用既有实例执行长任务与断点恢复：**`NOT_RUN`**
- 真实 Windows 睡眠/唤醒与网络抖动在线恢复核验：**`NOT_RUN`**
- Antigravity 真实桌面端侧栏交互与 5 位陌生用户试用：**`NOT_RUN`**
