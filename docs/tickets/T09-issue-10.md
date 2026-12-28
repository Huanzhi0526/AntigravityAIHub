# T09（GitHub Issue #10）验收与交付记录：运行一次 Colab 短任务并核验释放

- **对应工单**：[Issue #10 — [T09] 运行一次 Colab 短任务并核验释放](https://github.com/Huanzhi0526/AntigravityAIHub/issues/10)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)）
- **实现分支**：`feat/issue-10-t09`（基于 Wave 3 全量主干创建的隔离工作树本地分支，未执行 `git push`）
- **多平台并行防冲突约定核实**：
  - 全程未修改 `src/storage/migrations.ts`（`schemaVersion` 保持为 `4`）；Colab 自建运行时绑定表 `colab_owned_runtimes` 与 6 阶段执行轨迹表 `colab_short_job_phases` 由 `src/adapters/colab/runtime-ledger.ts` 中的 `CREATE TABLE IF NOT EXISTS` 幂等自举；
  - 通过 `src/worker/composite-driver.ts`（`CompositeStepDriver`）按 `platform === "colab"` 可组合路由接入 `WorkerEngine`，其余平台无缝回退既有 `SimulatedStepDriver`；
  - 未修改根目录 `HANDOFF.md`，本独立验收文档沉淀于 `docs/tickets/T09-issue-10.md`。
- **安全与零真实消耗声明（红线核验）**：
  - 全程在隔离临时目录完成构建、校验与自动化测试，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）；
  - **严禁且从未调用用户本机真实 `colab.exe` 执行 `new`、`run`、`upload`、`exec`、`stop` 等任何云端算力创建或修改命令**；所有子进程交互、超时查重、落盘补下载、异常回收、跨重启 `RELEASE_PENDING` 持久化与无头 Chromium 面板测试均通过隔离本地假 CLI 可执行脚本（`tests/fixtures/fake-colab-cli.mjs`）驱动完成，真实 Google Colab 算力消耗为 `0 CU`；
  - 使用单独批准最小预算的真实 Google Colab 云端短任务实测严格诚实标注为 **`NOT_RUN`**（详见第 3 节与第 4 节授权实测操作规程）。

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增 npm 依赖）

本次任务未引入任何新增第三方 npm 运行或开发依赖，全部复用锁定版本与 Node.js 24 原生能力（与根目录 `THIRD_PARTY_NOTICES.md` 一致）：

| 组件 | 版本 | 许可 | 在 T09 中的复用方式 |
|---|---:|---|---|
| Node.js `node:child_process` | Node 24 内置 | MIT | `ProcessColabExecRunner` 以 `shell: false` 启动隔离受控子进程，结合 `AbortSignal` 与超时 Windows 进程树清理（`taskkill /T /F`）防止僵死子进程 |
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | `ColabRuntimeLedger` 幂等自举 `colab_owned_runtimes` 与 `colab_short_job_phases`，在创建实例前先落库绑定 Hub 自建唯一标识，并向 `ColabReadOnlyAdapter` 注入 `KnownOwnedRuntimeLookup` |
| Node.js `node:crypto` / `node:fs` / `node:path` | Node 24 内置 | MIT | 执行前实时校验脚本模板 SHA-256、`realpath` 授权素材防越界防敏感文件校验、以及 `.part` 临时文件 + 长度/SHA-256 核验 + 原子改名落盘 |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 扩展 `hub_policy` / `hub_plan` / `hub_submit` / `hub_control` / `hub_jobs` / `hub_status` 公开接口与同源中文摘要输出 |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 右侧栏展示 Colab 短任务 6 阶段进展、预留/结算 CU、自建运行时标识、后端释放证据与 `RELEASE_PENDING` 高优告警，并通过 `app.openLink` 提供直达 Colab 官方管理页入口 |
| `zod` | `4.6.7` | MIT | 严格 `.strict()` 校验新增的 `allowedHardware`、`windowsExecutionVerified`、`minReclaimMarginMinutes`、`executionChannel`、`reclaimMarginMinutes`、`scriptTimeoutMinutes` 等入参 |
| 官方 `google-colab-cli`（协议参考） | `0.8.x` | Apache-2.0 | 遵循 `new -s <name> [--gpu <T4|L4|A100> | --tpu <v5e-1|v6e-1>]`、`upload`、`exec -s -f`、`download`、`stop -s`、`sessions`、`usage`、`whoami` 命令规范；明确规避裸 `--gpu` 隐式回退至 A100 的高费率陷阱 |

### 1.2 核心模块变更清单

- **Colab 受控执行与账本子系统（`src/adapters/colab/`）**：
  - `src/adapters/colab/exec-whitelist.ts`（新增）：Fail-Closed 五步受控命令白名单（`assertControlledColabExecArgs`），强制所有 `new` / `upload` / `exec` / `download` / `stop` 仅作用于严格校验的 Hub 自建命名会话（`^aihub-[a-z0-9][a-z0-9-]{2,47}$`），严格映射受支持硬件参数（`cpu` / `t4` / `l4` / `a100` / `tpu`）并拒绝 `unknown`/`v100` 防止隐式回退 A100，校验 `/content/...` 远端安全路径，彻底封禁 `login`、`logout`、`run`、`ssh`、`repl`、`auth`、`drivemount`、`rm` 及任何非 Hub 会话操作。
  - `src/adapters/colab/exec-runner.ts`（新增）：`ProcessColabExecRunner`（`shell: false`、支持 `AbortSignal` 与超时进程树回收、支持隔离测试用 Node 脚本路径以安全运行本地假 CLI 子进程）。
  - `src/adapters/colab/runtime-ledger.ts`（新增）：`ColabRuntimeLedger`，通过 `CREATE TABLE IF NOT EXISTS` 幂等自举 `colab_owned_runtimes` 与 `colab_short_job_phases`；提供发送前自建运行时预登记、远端端点绑定、6 阶段状态轨迹写入、`exec_count` 单调计数、后端释放确认证据持久化、`listReleasePendingForProject`、`getLatestForProject`，并实现 `asOwnedRuntimeLookup()` 注入 `ColabReadOnlyAdapter` 使只读卡片自动识别自建实例为 `hub_owned`。
  - `src/adapters/colab/short-job-driver.ts`（新增）：`ColabShortJobDriver`（实现 `StepExecutionDriver`）：
    1. **严格准入与 Windows 门禁**：逐项核验 Windows 执行核验标志（`windowsExecutionVerified`，未核验默认拦截 `READ_ONLY_BLOCKED` 保留只读）、允许硬件白名单、保守费率上界（CU/h）、最长占用时长与充足回收余量（含启动/下载/停机余量）、`realpath` 授权素材路径与敏感文件阻断、已核准脚本模板实时 SHA-256、`colab whoami` 脱敏账号一致性（`isColabAccountAliasConsistent` + `derivePolicyBindableAccountAlias`）及 `colab usage` 余额基线；
    2. **自建标识绑定与创建超时先查重**：`new` 发送前先落库 `aihub-...` 唯一会话标识；若 `new` 超时/失联，必须先查 `sessions` 核实是否已在后端创建——若已存在则直接绑定复用，绝不重复创建第二个计费实例；若确认未建则零扣费安全拦截；
    3. **上传、运行、取回与零重跑补下载**：通过 `AIHUB_OUTPUT_JSON` 或预期远端路径取回输出，采用 `.part` + 长度与 SHA-256 核验 + 原子改名落盘，保留本地受控暂存副本；下载瞬时失败或本地落盘损坏时，仅通过下载重试或 `downloadRemoteArtifact`（`redownload_artifact`）补取原输出，**绝不重新执行 `exec`（脚本执行次数恒为 `1`）**；
    4. **单飞强制回收、后端确认与无关实例零触碰**：正常完成、脚本报错失败、运行超时、用户/Agent 中途取消（`cancel_job` / `early_stop_runtime`）四条路径全部通过单飞 `releaseOwnedRuntimeAndVerify` 仅对本任务 `hub_owned` 会话执行 `stop -s <hub-session>`，并再次执行 `sessions` 证实该自建实例已从后端活动列表消失，同时留存释放时间戳、剩余无关会话数与运行前后 CU 快照摘要；若 `stop` 失败或 `sessions` 仍显示存活/查询出错，**严禁标为已完成或将消耗速率伪装归零**，持久化为 `RELEASE_PENDING` 并给出官方管理页（`https://colab.research.google.com/`）与人工核验步骤；
    5. **跨重启对账恢复**：实现 `lookupRemoteAttempt` 在重启或手动 `reconcile` 时优先查后端 `sessions` 核实停机，确认消失后方可将任务转入完成并解除 `RELEASE_PENDING` 告警。
  - `src/adapters/colab/types.ts` / `src/adapters/colab/index.ts`：补充 `signal?: AbortSignal` 与新模块导出。
- **策略层与预算预检（`src/policy/`）**：
  - `src/policy/types.ts`、`src/policy/budget-math.ts`、`src/policy/engine.ts`：新增 `ColabPolicyConfig.allowedHardware`、`windowsExecutionVerified`（`false -> true` 严格归类为 `widening` 须本人在右侧栏确认，`true -> false` 为 `tightening` 可立即收紧）及 `minReclaimMarginMinutes`（默认 `2` 分钟）；在 `previewPlan` 中落地 Windows 未核验阻断（`READ_ONLY_BLOCKED`）、硬件白名单拦截（`AUTH_REQUIRED`）与回收余量不足拦截（`BUDGET_BLOCKED`）。
- **可组合驱动路由、执行引擎与对账协调（`src/worker/`）**：
  - `src/worker/composite-driver.ts`（新增）：`CompositeStepDriver` 按平台与路由条件分发，并维护按 `attemptId`/`runtimeId` 粘性路由，保证取消、提前停机、对账与补下载始终命中对应执行驱动；
  - `src/worker/engine.ts`、`src/worker/types.ts`、`src/worker/index.ts`：支持动态判定步骤 `executionMode`、汇总 `externalRealCallsDelta`、在 `succeeded` / `failed_after_submit` / `unknown_submission` 全路径落实 `RELEASE_PENDING` 守卫（绝不伪装已完成，保留待释放告警与已取回产物）、派发前二次原子校验硬件白名单与回收余量，并在 `loadJobDetail` 注入 `colabShortJob` 6 阶段进展与释放证据；
  - `src/worker/reconcile.ts`：修复跨进程重启后 `reconcileOnStartup` / `reconcile` 在自建实例仍存活时严格保留 `HUB_ERROR_CODES.RELEASE_PENDING`（不被降级为 `SUBMISSION_UNKNOWN`），并在后端 `sessions` 证实释放后同步关闭 `job_runtimes` 的 `release_pending` 状态。
- **共享协议、MCP Server 与右侧栏升级（`src/shared/`、`src/server/`、`src/panel/`、`plugin/`）**：
  - `src/shared/types.ts`：新增 `ColabShortJobPhaseName`（`prepare`/`provision`/`upload`/`exec`/`download`/`release_verify`）、`ColabReleaseEvidenceView`、`ColabShortJobStepSummary`、`ColabCalibrationEntrySummary`、`ColabReleasePendingAlertView`；
  - `src/server/index.ts`、`src/server/mcp-server.ts`、`src/server/snapshot.ts`：接入 `ColabRuntimeLedger`、`ColabShortJobDriver`、`CompositeStepDriver` 与隔离 CLI 环境变量；在 `HubSnapshot` Colab 卡片注入 `colabCalibration`（未核验时保持 `readonly` 并展示受监督最小校准入口）、`colabReleasePendingAlerts`（存在待释放告警时强制降级 `degraded` 并禁止将 `burn_rate` 伪装为 `0.00 CU/h`）与 `colabRecentShortJob`；同步脱敏文字输出；
  - `src/panel/state.ts`、`src/panel/main.ts`、`src/panel/styles.css`：总览页顶部高优 `RELEASE_PENDING` 横幅、Colab 卡片校准入口/紧凑短任务卡片/待释放告警与官方管理页跳转按钮、任务页 6 阶段时间线芯片（准备/创建/上传/运行/取回/回收核验）与预留/结算 CU/自建标识/释放证据展示、预算页允许硬件与 Windows 核验配置项；保持 `320px`/`375px`/`860px` 零水平溢出与全键盘可操作；
  - `plugin/skills/ai-hub/SKILL.md`：补充 Colab 受控短任务执行与停机核验红线说明。
- **自动化测试与隔离假 CLI 夹具（`tests/`）**：
  - `tests/fixtures/fake-colab-cli.mjs`（新增）：完全隔离的本地可控假 `colab` CLI 可执行脚本（由临时 JSON 状态文件驱动，零外网、零真实账号/云端交互）；
  - `tests/unit/colab-short-job.test.ts`（新增，8 项单测，覆盖命令白名单、AC1 全门禁、AC2 五步闭环/超时查重/补下载零重跑、AC3–AC4 失败/超时/中途取消/`early_stop_runtime`/无关实例保护/`RELEASE_PENDING` 告警与核清）；
  - `tests/integration/colab-short-job-stdio.test.ts`（新增，3 项独立打包服务端 stdio MCP 集成测试，含真子进程 `fake-colab-cli.mjs` 交互、磁盘输出 SHA-256 核验、超时查重与补下载零重跑、异常/取消强制回收，以及**真实关闭并冷重启 MCP Server 进程后 `RELEASE_PENDING` 持久化与核清验证**）；
  - `tests/ui/colab-short-job-panel-bridge.test.ts`（新增，真实本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试，覆盖未核验只读校准入口、6 阶段进展与释放证据、`RELEASE_PENDING` 高优告警与官方管理页 `openLink` 键盘触发、任务页键盘触发 `reconcile` 核清，以及 `320px`/`375px`/`860px` 全三页零水平溢出）。

## 2. 完整复现命令

```powershell
# 1. 静态类型检查
npm run typecheck

# 2. 构建插件目录（build/plugin/）与发行压缩包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 宿主严格校验（对 build/plugin 与 dist/ai-hub-0.1.0.zip 执行 agy plugin validate --strict --json）
npm run validate:plugin

# 4. 全量自动化测试（86/86 通过，37 套件，0 失败，0 跳过；含 74 项既有测试 + 12 项 T09 新增测试）
npm test
```

## 3. 逐条 Acceptance Criteria 验收证据（严格分级）

| Issue #10 验收条目 | 证据分级 | 具体验证证据 |
|---|---|---|
| AC1：执行前检查账号一致、授权素材路径、已核准脚本与版本、允许硬件、费率上界、最长时长和回收余量；Windows 执行能力未验证前保持只读或受监督最小校准入口 | **模拟/自动化测试验证（PASS）** | `tests/unit/colab-short-job.test.ts`（AC1 套件）、`tests/integration/colab-short-job-stdio.test.ts`（Test 1）与 `tests/ui/colab-short-job-panel-bridge.test.ts`：验证默认 `windowsExecutionVerified=false` 时 Colab 保持 `readonly`、卡片与总览展示受监督最小校准指引与步骤、`hub_plan` 与驱动层均以 `READ_ONLY_BLOCKED` 拦截且 `new` 调用数为 `0`；逐项验证账号不一致（`ACCOUNT_MISMATCH`）、授权目录外素材与穿越路径（`PATH_FORBIDDEN`）、脚本模板内容篡改（`SCRIPT_CHANGED`）、未授权硬件如 `a100` 及非法/隐式回退硬件 `v100`/`unknown`（`AUTH_REQUIRED` / `INVALID_INPUT`）、缺省费率上界或时长（`COST_UNKNOWN`）、回收余量不足（`BUDGET_BLOCKED`）均在创建实例前精准拦截（`new === 0`）。 |
| AC2：为本任务绑定 Hub 自建运行时唯一标识；创建超时先查 `sessions` 防重开；短脚本输出可读且摘要正确；下载失败只补下载原结果，不重跑脚本 | **模拟/自动化测试验证（PASS）** | `tests/unit/colab-short-job.test.ts`（AC2 两项用例）与 `tests/integration/colab-short-job-stdio.test.ts`（Test 1 & Test 2）：验证 `new` 发送前已将 `aihub-...` 写入 `colab_owned_runtimes`，且 `ColabReadOnlyAdapter` 自动将该实例识别为 `hub_owned`；验证正常 5 步闭环（`new → upload → exec → download → stop → sessions`）将短脚本 JSON 输出通过 `.part` + 长度/SHA-256 校验 + 原子改名落盘至工作区输出目录，文件可读且真实磁盘 SHA-256 与 `artifact.sha256` 完全一致；验证 `newTimeoutAfterCreate` 时先查 `sessions` 命中并直接复用原实例（`new` 调用严格 `1` 次，绝不重开第二台）；验证 `newTimeoutWithoutCreate` 查 `sessions` 确认未建机后零扣费干净拦截；验证 `downloadFailFirstN` 下载重试与本地 `disk_full` 后调用 `hub_control(redownload_artifact)` 均只补取原输出，`exec` 执行次数严格为 `1`（`regenerateCount === 0`）。 |
| AC3：正常完成、脚本报错失败、中途取消、超时四条路径均触发 `stop` 并再次查询后端 `sessions` 证实释放且留存证据；同时存在无关实例时仅释放自建实例（无关实例零触碰） | **模拟/自动化测试验证（PASS）** | `tests/unit/colab-short-job.test.ts`（AC3 & AC4 套件）与 `tests/integration/colab-short-job-stdio.test.ts`（Test 1 & Test 2）：在假后端预置 2 个无关活动会话（`external_owned` 与无本地记录的 `ownership_unknown`），覆盖 **正常完成**、**脚本非零退出失败**、**执行超时**、**运行中 `cancel_job`** 与 **`early_stop_runtime`（须二次确认未保存数据丢失风险）** 五条路径，全部触发对本任务 `hub_owned` 会话的 `stop -s <aihub-...>` 与随后 `sessions` 后端确认，留存 `verified: true`、释放时间戳、无关实例保留计数 `2` 及运行前后 CU 快照摘要；全程 2 个无关会话完整保留且 `unrelatedSessionsStopped === 0`；主动尝试对无关实例调用 `early_stop_runtime` 及在白名单层面传入非 `aihub-` 会话均被硬性拒绝。 |
| AC4：若 `stop` 失败或后端 `sessions` 仍显示存活/无法核实，绝不标为完成或消耗速率归零，持续发出 `RELEASE_PENDING` 告警并给出官方管理页与手动核验步骤；右侧栏清晰展示每步进展、预留/结算 CU 与释放证据 | **模拟/自动化测试验证（PASS）** | `tests/unit/colab-short-job.test.ts`、`tests/integration/colab-short-job-stdio.test.ts`（Test 3 真实杀进程重启恢复）与 `tests/ui/colab-short-job-panel-bridge.test.ts`（真实无头 Chromium SEP-1865 桥接）：验证 `stopFailExitCode=1` 与 `stopLeavesRuntimeAlive=true` 时任务处于 `reconciling` + `blockedCode === "RELEASE_PENDING"`（绝不标为 `completed`），即便假 `usage` 瞬时回报 `0.00/hr` 也不伪装速率归零（显示 `待释放核实` 且卡片置 `degraded`），**跨真实 MCP Server 进程冷重启后告警与 `RELEASE_PENDING` 依然完整保留**；待假后端释放并调用 `reconcile` 后方清除告警且 `exec` 次数保持 `1`。右侧栏经无头 Chromium 实测展示 6 阶段芯片（准备/创建/上传/运行/取回/回收核验）、预留与结算 CU、自建标识、释放证据、`RELEASE_PENDING` 顶部横幅与卡片告警、直达 `https://colab.research.google.com/` 的 `openLink` 键盘操作、键盘触发 `reconcile`，且 `320px`/`375px`/`860px` 全三页零水平溢出、零控制台/页面/CSP 报错。 |
| AC5：完整构建、宿主严格校验、全量测试通过、脱敏无泄露，并提交区分模拟/实测/未验证项的可复现验收记录 | **本机只读/严格校验实测（PASS）** + **待授权实测（NOT_RUN）** | **本机只读/严格校验实测（PASS）**：`npm run typecheck` 退出码 `0`；`npm run build` 生成独立插件目录与 `dist/ai-hub-0.1.0.zip`（481.3 KiB，7 文件）；`agy plugin validate build/plugin --strict --json` 与 `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` 均返回 `errors=0, warnings=0, notes=0`；全量 `npm test` **86/86 通过（37 套件，0 失败，0 跳过）**；全仓增量源码、测试、文档与打包产物脱敏扫描零命中；`src/storage/migrations.ts`（`schemaVersion=4`）与根目录 `HANDOFF.md` 零改动。<br>**待授权实测（NOT_RUN）**：使用单独批准最小测试预算在真实 Google Colab 云端执行一次最小 CPU/T4 短任务并对照官方网页核验释放与账单（须用户单独批准最小 CU 测试预算并完成 Windows 执行渠道核验签字，详见第 4 节操作规程）；真实 Antigravity 桌面主环境安装后的 `aux_pane` 人工交互验收同样标记为 `NOT_RUN`。 |

## 4. 真实最小任务对照实测操作规程（当前状态：`NOT_RUN`，待单独授权）

> **重要声明**：在获得用户**明确的最小 CU 测试预算授权**与**Windows 执行放行确认**前，严禁执行本节任何步骤。

未来获得单独授权后，请严格按以下受监督最小规程开展实测并留存脱敏记录：

1. **隔离数据目录与账号只读核对**：
   - 使用独立临时 `--data-dir` 启动已校验的插件/服务端（绝不触碰日常主配置）；
   - 运行 `hub_open` 与 `hub_status(refresh=true)`，核对本机 `colab whoami` 脱敏标签（`#xxxx`）、当前 `colab usage` 余额与既有活动会话清单（记录基线会话数量与名称，确认不会受影响）。
2. **仅配置最小测试预算与单脚本白名单**：
   - 在隔离测试工作区准备最小只读探测脚本（例如仅打印 Python 版本并写出 `< 512 B` JSON 结果至 `/content/aihub_result.json` + `AIHUB_OUTPUT_JSON:...` 标记，耗时 `< 10 s`）；
   - 通过 `hub_policy(action="propose")` 绑定 `Colab测试主号 #<xxxx>`、允许硬件仅选 `["cpu"]`（或明确批准的最小 `["t4"]`）、单任务预算上限设为用户批准的最小 CU 值、单次最长时长 `6` 分钟且 `minReclaimMarginMinutes: 2`、启用 `windowsExecutionVerified: true`，由本人在右侧栏确认。
3. **零消费预检与受监督单次短任务**：
   - 调用 `hub_plan` 核对预留 CU 上界、脚本 SHA-256 与硬件映射无误（确认零云端调用）；
   - 调用 `hub_submit` 执行单次短任务，核查返回结果中的 6 阶段状态、输出文件磁盘 SHA-256、`releaseEvidence.verified === true` 及既有无关会话零变化。
4. **官网独立复核释放与消耗**：
   - 打开 `https://colab.research.google.com/` → 「管理会话（Manage sessions）」核实 `aihub-...` 会话已彻底消失；
   - 比对任务前后的 `colab usage` 与官网计算单元余额，将脱敏后的耗时、实耗 CU 差值与释放时间戳补录至后续实测记录。

## 5. 未决风险与说明

1. **真实 Google Colab 云端短任务实测（`NOT_RUN`）**：当前所有 CLI 子进程参数构造、输出解析、超时查重、落盘补下载、异常/取消停机及 `RELEASE_PENDING` 持久化均由隔离 `fake-colab-cli.mjs` 子进程全链路实测；真实 `google-colab-cli` 在 Windows 原生控制台下的 OAuth 令牌刷新、远端上传/下载大文件吞吐以及官方输出文本细微版本差异仍需在用户单独批准最小预算后按第 4 节规程完成一次最小校准实测。
2. **真实 Antigravity 桌面宿主 `aux_pane` 人工验收（`NOT_RUN`）**：本轮已通过真实本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接完成端到端交互、键盘无障碍与 `320px`/`375px`/`860px` 零水平溢出验证；真实桌面 App 宿主内的侧栏加载与外部浏览器跳转仍待主干合入后在隔离测试环境人工抽检。
3. **多平台并行合入提示**：`CompositeStepDriver` 已预留 `drivers: Partial<Record<PlatformId, StepExecutionDriver>>` 与 `shouldRoute` 扩展点，并行波次的 Flow（#12）与 AI Studio（#14）执行驱动合入 `main` 时仅需向 `CompositeStepDriver` 注册对应平台驱动，无需改动 Colab 执行逻辑或数据库迁移号。
