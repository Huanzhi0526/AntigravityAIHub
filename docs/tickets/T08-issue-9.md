# T08（GitHub Issue #9）验收与交付记录：提交失联后找回原任务并核对用量

- **对应工单**：[Issue #9 — [T08] 提交失联后找回原任务并核对用量](https://github.com/Huanzhi0526/AntigravityAIHub/issues/9)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)）
- **实现分支**：`feat/issue-9-t08`（隔离工作树内本地分支，未执行 `git push`）
- **分支防冲突约定核实**：全程未修改 `src/storage/migrations.ts`（`schemaVersion` 保持为 `3`，将 `version: 4` 留给并行 T07 / Issue #8）；对账扩展表通过 `src/worker/reconcile.ts` 中的幂等 `ensureReconcileSchema(db)`（`CREATE TABLE IF NOT EXISTS`）自举初始化；公开工具 `hub_control` 动作路由采用可扩展枚举，与 #8 的暂停/恢复/取消动作零冲突。
- **安全与零消费声明**：全程在隔离临时目录构建与测试，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未登录任何 Google / Colab / Flow / AI Studio 账号，未外发任何本地素材，未触发任何真实外部生成、扣费、开机、自动充值或开发者付费 API 切换。所有任务执行、远端查询与产物补取均由受控模拟驱动完成，真实外部调用次数恒为 `0`。

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增运行依赖）

本次未引入任何新增第三方 npm 运行或开发依赖，完全复用既定锁定版本及 Node.js 24 原生能力（与根目录 `THIRD_PARTY_NOTICES.md` 一致）：

| 组件 | 版本 | 许可 | 在 T08 中的复用方式 |
|---|---:|---|---|
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | 通过 `ensureReconcileSchema(db)` 幂等自举 `reconcile_attempt_records`、`reconcile_remote_artifacts`、`reconcile_audit_log` 三张扩展表，并在 WAL + `BEGIN IMMEDIATE` 事务中持久化发送前尝试记录、单次结算与审计日志 |
| Node.js `node:fs` / `node:path` | Node 24 内置 | MIT | 实现严格工作区安全边界校验及 `.part` 临时文件写入 → 长度与 SHA-256 校验 → `fs.renameSync` 原子改名落盘与异常临时文件清理 |
| Node.js `node:crypto` | Node 24 内置 | MIT | 发送前请求指纹（`requestFingerprint`）与原子落盘产物 SHA-256 完整性校验 |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 注册 Agent 与右侧栏共享的公开工具 `hub_control`（`visibility: ["model", "app"]`），扩展 `hub_jobs` / `hub_artifacts` 返回结构与同源中文摘要 |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 在单文件右侧栏内通过 `app.callServerTool` 调用公开工具 `hub_control` 触发对账、安全重试与原产物补下载，并通过 `app.openLink` 打开平台官方核对入口 |
| `zod` | `4.6.7` | MIT | 严格 `.strict()` 白名单入参校验，阻断未知字段与任意路径/URL 注入 |

### 1.2 核心模块变更清单

- **`src/shared/types.ts`**：
  - 新增 `SettlementSource`（`platform_verified` / `estimated` / `not_settled` / `unknown` 及中文标签 `SETTLEMENT_SOURCE_LABELS`）、`ReconcileOutcome`、`ArtifactDownloadStatus`、`HubControlAction`、`ReconcileAuditLogView` 与 `JobReconcileSummary`。
  - 向后兼容扩展 `BudgetLedgerBasis`（新增 `estimated_conservative_settle`）以及 `StepAttemptView`、`JobStepView`、`JobArtifactView`、`JobDetailView` 的对账、结算来源、安全重试守卫、官方核对 URL 与原产物引用字段。
- **`src/worker/reconcile.ts`（新增核心模块）**：
  - `ensureReconcileSchema(db)`：幂等自举 `reconcile_attempt_records`、`reconcile_remote_artifacts`、`reconcile_audit_log`，不改动 `src/storage/migrations.ts`。
  - 发送前尝试记录持久化（`recordPreSendAttemptInTx`、`computeAttemptRequestFingerprint`、`deriveExpectedRemoteRef`）与平台官方核对入口常量（`PLATFORM_OFFICIAL_VERIFY_URLS`）。
  - 原子产物落盘与完整性核验（`resolveArtifactTargetPath`、`materializeArtifactAtomically`、`verifyLocalArtifactIntegrity`）：严格校验防路径穿越与符号链接逃逸，写入 `.part` 临时文件 → 校验字节长度与 SHA-256 哈希 → `fs.renameSync` 原子落盘，失败立即清理 `.part` 且绝不留损坏目标文件。
  - `ReconcileCoordinator`：
    - `reconcileOnStartup`：服务端重启调度前先全量扫描在途/失联/待补取任务，逐项先查远端完成核对后再决定推进下游；
    - `handleControl`：可扩展路由实现 `reconcile`、`retry_unsubmitted`（硬性拒绝 `unknown_submission` / `reconciling` 项以防双倍扣费，仅放行远端证实未受理项）及 `redownload_artifact`（按保留的 `remoteArtifactRef` 原子补取原产物，重新生成次数恒为 `0`），同时校验跨项目隔离与可选 `expectedStateVersion` 乐观版本防过期指令；
    - `enrichJobDetailView` / `enrichArtifactViews`：统一为对话与右侧栏注入对账摘要、结算来源区分、外部设备消费隔离说明与官方核对入口。
- **`src/worker/types.ts` / `src/worker/simulated-driver.ts` / `src/worker/engine.ts` / `src/worker/index.ts`**：
  - 扩展 `StepExecutionDriver` 可选接口 `lookupRemoteAttempt` 与 `downloadRemoteArtifact`；
  - 升级 `SimulatedStepDriver`：支持可选脱敏本地模拟远端台账（`remoteStorePath`，供真实杀进程与重启测试跨进程核查原远端记录，外部网络调用恒为 `0`）、真实确定性产物字节生成、模拟 `running_then_succeeded` / `succeeded_verified` / `succeeded_estimated` / `not_submitted` / `unknown` 远端状态、模拟 `disk_full` / `corrupt_hash` / `corrupt_length` 落盘故障及模拟外部设备余额变化；
  - 改造 `WorkerEngine`：调用 `executeStep` 前事务持久化发送前尝试记录并置 `submitting` + `submission_state = 'unknown'`；`reconciling` 时保持下游步骤 `queued` 并禁止派发；强化 `settleAttemptOnce` 支持跨周期单次结算与 `platform_verified` / `estimated` 来源标注；暴露 `reconcileOnStartup()` 与 `controlJob()`。
- **`src/server/index.ts` / `src/server/mcp-server.ts` / `src/server/snapshot.ts`**：
  - `src/server/index.ts` 接入 `SimulatedStepDriver({ remoteStorePath })`、受控测试时钟（可选 `AI_HUB_TEST_CLOCK_ISO`）并在 `serveStdio` 启动前执行 **`await service.reconcileOnStartup()`（startup reconciliation before scheduling）**；
  - 注册 Agent 与右侧栏共享的公开工具 `hub_control`（`visibility: ["model", "app"]`）与同源中文摘要 `formatControlResultAsText`，同步扩充 `hub_jobs` / `hub_artifacts` 文字输出。
- **`src/panel/state.ts` / `src/panel/main.ts` / `src/panel/styles.css`**：
  - 右侧栏「总览」与「任务」页清晰展示待对账原因、在途扣费风险、官方核对入口（支持 `openLink` 按钮与脱敏 URL）、`平台实测凭证` vs `保守估计（无精确账单）` 徽章区分、外部设备消费隔离说明、原产物引用与落盘校验状态；
  - 新增全键盘可操作的「核对原任务」「重试已证实未提交项」「补下载原产物（不重新生成）」按钮，均调用公开工具 `hub_control`，保持 `320px` / `375px` / `860px` 零水平溢出。
- **`plugin/skills/ai-hub/SKILL.md`**：同步 `hub_control`（`reconcile`、`retry_unsubmitted`、`redownload_artifact`）协作规范与安全红线。
- **`tests/`**：新增 `tests/unit/worker-reconcile.test.ts`（5 项单测）、`tests/integration/reconcile-recovery-stdio.test.ts`（2 项独立打包服务端 stdio 集成测试，含真实 `SIGKILL` 杀进程 + 跨自然日重启自动对账）与 `tests/ui/reconcile-panel-bridge.test.ts`（真实无头 Chromium SEP-1865 桥接 UI 测试）。

## 2. 完整复现命令

```powershell
# 1. 静态类型检查
npm run typecheck

# 2. 构建独立插件目录（build/plugin/）与版本压缩包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 宿主严格校验（对 build/plugin 与 dist/ai-hub-0.1.0.zip 执行 --strict --json）
npm run validate:plugin

# 4. 全量自动化测试（66/66 通过，28 套件，0 失败，0 跳过）
npm test
```

## 3. 逐条 Acceptance Criteria 验收证据（严格分级）

| Issue #9 验收条目 | 证据分级 | 具体验证证据 |
|---|---|---|
| AC1：模拟发送成功但回执丢失、重启及重复恢复。先查询原远端任务，不会再次提交或重复扣用 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-reconcile.test.ts`（AC1 用例）与 `tests/integration/reconcile-recovery-stdio.test.ts`（真实 `SIGKILL` 强杀正在运行中的打包 MCP Server 子进程并重启恢复用例）：验证调用 `executeStep` 前已持久化 `reconcile_attempt_records`（项目/账号/步骤/`idempotencyToken`/`requestFingerprint`/`expectedRemoteRef`/`submittedAt`）；模拟第 3 张图提交失联与真实杀进程重启后，启动自动对账钩子先调用 `lookupRemoteAttempt` 找回原 `remoteTaskId`（含 `found_running` → `found_succeeded` 过渡），重投提交次数恒为 `0`（`s_img3` 的 `attemptCount === 1`、`submitCount === 1`），预算不重复扣用，随后按原授权与最新预算安全推进第 4 张图与 Colab 完成；重复调用 `reconcileOnStartup` 与 `hub_control(reconcile)` 完全幂等（账本条数、已用额度、产物数量均零重复变化）。 |
| AC2：无法确认时保持待对账和预留，阻止依赖步骤，显示官方核对入口。仅证实未提交的项可以安全重试 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-reconcile.test.ts`（AC2 用例）、`tests/integration/reconcile-recovery-stdio.test.ts` 与 `tests/ui/reconcile-panel-bridge.test.ts`：验证远端返回 `unknown` 时任务与步骤保持 `reconciling`、在途预留冻结（不释放）、下游 Flow 与 Colab 步骤派发次数恒为 `0`、对话与面板均展示待对账原因、在途扣费风险与官方核对入口（`https://labs.google/fx/tools/flow`）；对仍处 `unknown_submission` 的步骤调用 `hub_control(retry_unsubmitted)` 被硬性拒绝并抛出 `SUBMISSION_UNKNOWN`（`possibleCharge: true`），面板亦不渲染重试按钮；仅在远端证实未受理（`not_submitted`）并通过对账安全退回旧预留后，`canSafeRetry` 变为 `true`，`retry_unsubmitted` 方才安全重试并完成后续步骤。 |
| AC3：未决预留跨周期保留，核清后结算一次。其他设备消费不会直接记入本任务，估计与实测可区分 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-reconcile.test.ts`（AC3 用例）与 `tests/integration/reconcile-recovery-stdio.test.ts`（`AI_HUB_TEST_CLOCK_ISO` 跨越用户时区自然日 `2026-12-28 23:55 +08:00` → `2026-12-29 00:10 +08:00`）：验证跨日后核清前未决预留 `2` 积分持续占用新周期有效可用量（`allocatable = 6` 而非 `8`）；次日对账核清后消除在途预留并严格只结算一次（`settle` 条目唯一且带跨周期核清注记，重复对账不双算）；注入外部设备消耗 `3` 积分仅展示隔离提示而不计入本任务消耗与账本；清晰区分 `settlementSource: "platform_verified"`（`actual_verified` /「平台实测凭证」）与 `settlementSource: "estimated"`（`estimated_conservative_settle` /「保守估计（无精确账单）」）。 |
| AC4：从对话和面板均可查询恢复结果和原产物引用。模拟文件落盘失败时只补取原结果 | **模拟/自动化测试验证（PASS）** | `tests/unit/worker-reconcile.test.ts`（AC4 用例）、`tests/integration/reconcile-recovery-stdio.test.ts` 与 `tests/ui/reconcile-panel-bridge.test.ts`：模拟本地落盘 `disk_full`、`corrupt_hash` 及直接磁盘篡改截断，验证失败时不留损坏文件或 `.part` 临时文件、保留 `remoteArtifactRef`、阻止下游派发；触发 `hub_control(redownload_artifact)` 后通过 `.part` 临时文件 → 字节长度/SHA-256 校验 → `fs.renameSync` 原子改名落盘并核实磁盘真实文件长度与 SHA-256 完全匹配，重新生成次数恒为 `0` 且零重复扣费；从 `hub_jobs`、`hub_artifacts`、`hub_control` 与右侧栏面板均可查询恢复结果、结算来源与原产物引用，面板键盘操作全流程通过且在 `320px`/`375px`/`860px` 全三页零水平溢出。 |
| AC5：提交可复现的验收记录，区分模拟、实测和未验证项。公开证据须脱敏，真实消耗须有另行设定的测试预算 | **本机只读/严格校验实测（PASS）** + **待授权实测（NOT_RUN）** | **本机只读/严格校验实测（PASS）**：`npm run typecheck` 退出码 `0`；`agy plugin validate build/plugin --strict --json` 与 `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` 均返回 `errors=0, warnings=0, notes=0`；全量自动化测试 **66/66 通过（28 套件，0 失败，0 跳过）**；全仓增量源码、测试、文档与打包产物脱敏扫描零命中；`db.schemaVersion === 3`（零迁移号冲突）。<br>**待授权实测（NOT_RUN）**：真实 Antigravity 桌面 App 主环境安装后的 `aux_pane` 人工交互验收、以及三平台真实账号/真实断线与真实扣费对账均保持 `NOT_RUN`（需用户另行授权与独立测试预算，真实平台执行适配器按规划在 T09–T14 接入）。 |

## 4. 未决风险与后续演进

1. **真实 Antigravity 桌面主环境 `aux_pane` 人工验收（`NOT_RUN`）**：本轮已通过本机无头 Chrome + 严格默认 CSP + SEP-1865 `postMessage` 桥接实测真实打包的 `panel.html` 与 `ai-hub-server.mjs`，但真实桌面宿主内的 `aux_pane` 渲染、`openLink` 外部跳转与跨重启交互仍待用户在隔离测试工作区授权后人工确认。
2. **三平台真实远端查询与产物补下载适配留待 T09–T14**：当前远端失联找回与原产物补取由受控 `SimulatedStepDriver` 通过本地模拟台账验证协议与账本不变量（`externalRealCalls === 0`）；后续接入真实 Colab / Flow / AI Studio 执行驱动时，只需实现 `StepExecutionDriver.lookupRemoteAttempt` 与 `downloadRemoteArtifact` 即可直接复用本票的发送前持久化、跨日单次结算、安全重试守卫与原子落盘校验引擎。
3. **与并行 T07（Issue #8）主干合入**：本分支未占用 `migrations.ts` v4 且将 `hub_control` 设为可扩展动作路由，主干合入时只需将 #8 的 `pause` / `resume` / `cancel` / `stop_runtime` 动作并入 `hub_control` 路由并联动“暂停标志阻断下游自动推进”检查即可无缝收敛。
