# T10（GitHub Issue #11）验收与交付记录：监管 Colab 长任务并保存检查点

- **对应工单**：[Issue #11 — [T10] 监管 Colab 长任务并保存检查点](https://github.com/Huanzhi0526/AntigravityAIHub/issues/11)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)）
- **实现分支**：`feat/issue-11-t10`（基于 Wave 4 全量主干 `f302508` 创建的隔离工作树本地分支，未执行 `git push`）
- **多平台并行防冲突约定核实**：
  - 全程未修改 `src/storage/migrations.ts`（`schemaVersion` 保持为 `4`）；长任务监管状态表 `colab_long_job_monitors` 与检查点归档台账表 `colab_checkpoints` 均由 `src/adapters/colab/runtime-ledger.ts` 中的 `CREATE TABLE IF NOT EXISTS` 幂等自举，并已同步纳入 `src/diagnostics/schema.ts` 未释放资源清理保护；
  - 通过 `ColabCombinedStepDriver` 挂入现有 `CompositeStepDriver`，按 `isColabLongJobStep(step)` 与持久化 `colab_long_job_monitors` 记录区分 T09 短任务与 T10 长任务（保持原有 T09 短任务全部 12 项测试 100% 通过）；
  - 未修改根目录 `HANDOFF.md`，本独立验收文档沉淀于 `docs/tickets/T10-issue-11.md`。
- **安全与零真实消耗声明（红线核验）**：
  - 全程在隔离临时目录完成构建、严格校验与自动化测试，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）；
  - **严禁且从未调用用户本机真实 `colab.exe` 执行 `new`、`run`、`upload`、`exec`、`stop` 等任何云端算力创建或修改命令**；所有长任务流式日志、检查点保存与取回、时限/CU 阈值主动收敛、四类故障注入（断网、休眠时钟跳变、`ENOSPC` 磁盘不足/持续下载失败、MCP Server 进程冷重启）及无头 Chromium 面板测试均通过扩展后的隔离本地假 CLI 脚本（`tests/fixtures/fake-colab-cli.mjs`）驱动完成，真实 Google Colab 算力消耗恒为 `0 CU`；
  - 真实 Google Colab GPU 长任务、真实 Windows 系统休眠恢复及真实 Antigravity 桌面端 `aux_pane` 手工验收均严格诚实标注为 **`NOT_RUN`**（详见第 3 节与第 4 节授权实测规程）。

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增 npm 依赖）

本次任务未引入任何新增第三方 npm 运行或开发依赖，全部复用现有锁定依赖与 Node.js 24 原生模块（与根目录 `THIRD_PARTY_NOTICES.md` 一致）：

| 组件 | 版本 | 许可 | 在 T10 中的复用方式 |
|---|---:|---|---|
| Node.js `node:child_process` | Node 24 内置 | MIT | 扩展 `ProcessColabExecRunner` 支持逐行流式回调（`onStdoutLine` / `onStderrLine`），在维持 `shell: false`、Fail-Closed 命令白名单及超时进程树回收的前提下实时消费长任务进度、增量日志与检查点标记 |
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | 在 `ColabRuntimeLedger` 幂等自举 `colab_long_job_monitors` 与 `colab_checkpoints`，持久化长任务实时进度、增量日志尾、硬停止时限、主动收敛线、检查点远端/本地 SHA-256 比对结果、交付报告三态分类及重启恢复状态 |
| Node.js `node:crypto` / `node:fs` / `node:path` | Node 24 内置 | MIT | 实现 `.py` 与 `.ipynb`（`nbformat >= 4` + 代码单元结构）实时 SHA-256 模板门禁、`realpath` 授权数据集齐全核验、以及 `.part` 临时文件 + 长度/JSON/SHA-256 核验 + 原子改名检查点归档 |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 扩展 `hub_plan` / `hub_submit` / `hub_control` / `hub_jobs` / `hub_status` 的长任务字段与同源中文摘要输出，不弱化现有 `.strict()` 参数校验 |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 右侧栏 Colab 卡片与「任务」页实时呈现长任务进度条/阶段、最新增量日志、最近检查点（文件名/轮次/步数/大小/短 SHA-256/摘要核对/保存时间）、已用时间、硬停止时限、暂停继续监管提示、手动提前结束风险确认及交付报告三态分类 |
| `zod` | `4.6.7` | MIT | 扩展 `PLAN_STEP_INPUT_SCHEMA` 严格校验 `colabJobMode`、`templateKind`、`expectedTotalEpochs`、`checkpointIntervalSeconds`、`heartbeatIntervalMs`、`minRemainingCuThreshold`、`provisionMarginMinutes`、`downloadMarginMinutes`、`requiredInputsCount`、`allowOptionalDriveArchive` |
| 官方 `google-colab-cli`（协议参考） | `0.8.x` | Apache-2.0 | 优雅保存检查点指令继续复用严格白名单内的 `upload -s <aihub-...> <flag> /content/aihub/.../aihub_save_checkpoint.flag`，零新增弱化命令，并严格沿用 `stop -s <aihub-...>` + `sessions` 后端确认闭环 |

### 1.2 核心模块变更清单

- **Colab 长任务监管、检查点检验与账本扩展（`src/adapters/colab/`）**：
  - `src/adapters/colab/checkpoint-inspector.ts`（新增）：
    - `validateColabTemplateFile`：支持 Python 脚本（`.py`）与 Jupyter Notebook（`.ipynb`，核验合法 JSON、`nbformat >= 4`、非空 `cells`、至少含 1 个代码单元），并与已核准 `approvedScript.sha256` 实时比对防篡改；
    - `inspectAndCommitDownloadedCheckpoint`：以 `.part` 临时文件校验非空、长度、JSON 完整性与远端/本地 SHA-256 一致性后原子改名落盘；捕获 `ENOSPC` / 磁盘不足或摘要失配时保留先前有效检查点；
    - `buildColabLongJobDeliveryReport` 与 `getTrainingReportDisclaimer`：生成三态明确区分的结构化交付报告 `colab-long-job-report.json`（`smoke_trial_passed` 明确写「**训练试跑通过**」并附反过度推断声明、`full_training_completed`「完整训练完成」、`interrupted_checkpoint_recovered`「中断检查点恢复」），汇总全部检查点摘要核对结果与后端 `sessions` 释放证据。
  - `src/adapters/colab/long-job-driver.ts`（新增）：
    - `ColabLongJobDriver`：
      1. **严苛准入与全周期预算门禁**：开机前强制校验 `reliableSupervisionAvailable === true`、`windowsExecutionVerified === true`、受支持且已核准硬件白名单、上游/数据集素材 `requiredInputsCount` 100% 齐全可读（未齐绝不开机，`new === 0`）、已核准 `.py`/`.ipynb` 模板实时 SHA-256（含 `exec` 前 TOCTOU 二次核验），以及全周期预算余量（`启动 provision + 运行 run + 检查点下载 download + 回收余量 reclaim` 向上取整）；
      2. **实时监管循环与阈值前主动收敛**：流式消费 `AIHUB_PROGRESS_JSON`、`AIHUB_LOG:`、`AIHUB_CHECKPOINT_JSON`，周期性核查 `sessions` 与 `usage`，实时同步 `job_runtimes.unsaved_files_json`/`checkpoint_note`；当逼近 `proactiveStopAt`（`stopDeadline - download - reclaim`）或剩余可用 CU 逼近安全回收阈值时，**不等硬超时强杀**，主动上传 `aihub_save_checkpoint.flag` 触发优雅落盘、拉取验证最后可用检查点，随即单飞 `stop -s <aihub-...>` 并查询后端 `sessions` 确认释放；
      3. **暂停不中断已有监管与手动提前结束**：在 `pause_project`/`pause_job` 期间仅阻止后续未派发步骤，在途 Colab 长任务持续保持心跳监控、检查点取回与按时释放并记录审计提示；收到 `early_stop_runtime` 后，经目标自建实例标识与自上次检查点以来未保存进度风险确认，优先抓取最新检查点并仅释放 Hub 自建实例（无关实例零触碰）；
      4. **四类故障恢复与「绝不因下载失败无限占用算力」铁律**：
         - 断网瞬断：有限重连核实原自建实例（不重开第二台）；连续失联超阈值或逼近停止线时主动停机，无法确认后端释放时持续保持 `RELEASE_PENDING` 告警；
         - 系统休眠/时钟跳变（`tickDeltaMs >= sleepJumpThresholdMs`）：唤醒第一步先查后端 `sessions` 核实原实例状态，若仍存活且逼近/越过停止线立即抢救检查点并强制 `stop` + 核验释放；
         - 本地 `disk_full`（`ENOSPC`）/ 持续下载失败 / 可选 Drive 外部归档失败：在受限下载窗口与有限重试内立即中止下载重试，保留先前已落盘有效检查点与失败诊断，**无条件按时执行 `stop` 释放实例并核验 `sessions`**；
         - MCP Server 进程崩溃冷重启（`lookupRemoteAttempt`）：重启恢复第一步先查后端 `sessions` 原 `aihub-...` 实例（绝不重开新实例、绝不重跑 `exec`），已到期或待释放的立即执行停机核验（未证实则持续保留 `RELEASE_PENDING` 告警），未到期的接管剩余时限看门狗监管。
    - `ColabCombinedStepDriver`：按步骤类型与持久化 `colab_long_job_monitors` 记录在 T09 `ColabShortJobDriver` 与 T10 `ColabLongJobDriver` 之间精准路由（含冷重启后的取消、停机、对账与补下载路由）。
  - `src/adapters/colab/runtime-ledger.ts`（扩展）：幂等自举 `colab_long_job_monitors` 与 `colab_checkpoints` 两张表，提供增删查改与视图映射（`toLongJobMonitorView`、`getLatestLongJobForProject` 等）。
  - `src/adapters/colab/exec-runner.ts` / `types.ts` / `index.ts`（扩展）：新增行缓冲流式输出回调与新模块导出。
- **策略层、监管守卫、执行引擎与诊断保护（`src/policy/`、`src/worker/`、`src/diagnostics/`）**：
  - `src/policy/types.ts` & `src/policy/engine.ts`：新增 `isColabLongJobStep(step)` 与长任务配置项；在 `previewPlan` 中校验 `requiredInputsCount`、`windowsExecutionVerified`、允许硬件白名单及 `provision + run + download + reclaim` 全周期时长与 CU 上界核算；
  - `src/worker/control.ts`：`SupervisionGuard.isUnattendedLongTask` 纳入所有 `isColabLongJobStep(s)`，未具备可靠监管能力一律拒绝开机；
  - `src/worker/engine.ts`、`src/worker/composite-driver.ts`、`src/worker/types.ts`：支持 `cancelled` / `failed_after_submit` 保留已抢救检查点与交付报告产物、在 `loadJobDetail` 注入 `step.colabLongJob`、透传 `driver.close()` 清理重启看门狗定时器；
  - `src/diagnostics/schema.ts`：将 `colab_long_job_monitors` 中 `preparing`/`running`/`saving_checkpoint`/`stopping`/`release_pending` 记录纳入 `listRemoteResourceOwnership`，确保历史清理绝不误删未释放长任务。
- **共享协议、MCP Server 与右侧栏升级（`src/shared/`、`src/server/`、`src/panel/`、`plugin/`）**：
  - `src/shared/types.ts`：新增 `ColabJobMode`、`ColabTemplateKind`、`ColabTrainingReportKind`、`COLAB_TRAINING_REPORT_KIND_LABELS`、`ColabLongJobSupervisionState`、`ColabLongJobStopReason`、`ColabCheckpointView`、`ColabLongJobMonitorView`；
  - `src/server/index.ts`、`src/server/mcp-server.ts`、`src/server/snapshot.ts`：接入 `ColabLongJobDriver` + `ColabCombinedStepDriver`、严格扩展 `PLAN_STEP_INPUT_SCHEMA`、支持 `AI_HUB_TEST_CLOCK_OFFSET_FILE` 与长任务隔离测试超时参数，在 `HubSnapshot` 与纯文本输出中同步长任务监管状态、最新日志、最近检查点、停止时限与三态报告摘要；
  - `src/panel/state.ts`、`src/panel/styles.css`、`plugin/skills/ai-hub/SKILL.md`：在总览 Colab 卡片与「任务」页新增 `renderColabLongJobMonitorBox`（进度条、阶段/轮次/步数、已用时间、硬停止时限、剩余/预留 CU、全周期余量、增量日志摘要与日志尾、最近检查点 SHA-256 摘要卡片、暂停/休眠/受限回收提醒、交付报告三态分类及反过度推断声明、后端释放证据），同步更新技能说明。
- **隔离假 CLI 夹具与自动化测试（`tests/`）**：
  - `tests/fixtures/fake-colab-cli.mjs`（扩展）：增加跨进程 OS 级原子锁文件与远端文件 sidecar 防并发覆盖，新增严格可选的 `behaviors.longJob` 多轮次流式执行、优雅保存检查点标记检测、按轮扣用/余额骤降、休眠时钟跳变、`sessions` 瞬断/持久失败、`ENOSPC` 磁盘不足、持续下载失败与损坏检查点注入（向后 100% 兼容 T09）；
  - `tests/unit/colab-long-job.test.ts`（新增，9 项单测，全面覆盖 AC1–AC4 与清理保护）；
  - `tests/integration/colab-long-job-stdio.test.ts`（新增，3 项独立打包服务端 stdio MCP 集成测试，真子进程驱动 `build/plugin/bin/ai-hub-server.mjs` + `fake-colab-cli.mjs`，覆盖 `.ipynb` 篡改拦截与试跑交付报告、`pause_project` 持续监管、`AI_HUB_TEST_CLOCK_OFFSET_FILE` 休眠跳变恢复、`ENOSPC` 磁盘不足受限回收与**真实 MCP Server 进程冷重启对账**）；
  - `tests/ui/colab-long-job-panel-bridge.test.ts`（新增，真实本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试，全键盘驱动验证实时监管视图、暂停不中断、提前停止风险二次确认、Notebook 试跑报告与 `320px`/`375px`/`860px` 全三页零水平溢出）。

## 2. 完整复现命令

```powershell
# 1. 静态类型检查
npm run typecheck

# 2. 构建插件目录（build/plugin/）与发行压缩包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 宿主严格校验（对 build/plugin 与 dist/ai-hub-0.1.0.zip 执行 agy plugin validate --strict --json）
npm run validate:plugin

# 4. 全量自动化测试（118/118 通过，53 套件，0 失败，0 跳过；含 105 项既有测试 + 13 项 T10 新增测试）
npm test
```

## 3. 逐条 Acceptance Criteria 验收证据（严格分级）

| Issue #11 验收条目 | 证据分级 | 具体验证证据 |
|---|---|---|
| AC1：仅放行可可靠监管的硬件与已批准 `.py`/`.ipynb` 模板，素材未齐或预算不足（含启动+运行+检查点下载+回收余量）拒绝开机；接近时限或剩余 CU 阈值时主动保存并取回最后可用检查点并释放 | **模拟/自动化测试验证（PASS）** | `tests/unit/colab-long-job.test.ts`（AC1 套件 2 项）与 `tests/integration/colab-long-job-stdio.test.ts`（Test 1）：验证不可靠监管（`reliableSupervisionAvailable=false`）、上游素材数不足（`requiredInputsCount`）或缺失、`.ipynb` 篡改（`SCRIPT_CHANGED`）与非法 JSON 结构（`INVALID_INPUT`）、未核准硬件（`a100`）、以及全周期时长/CU 余量不足（含启动+运行+下载+回收余量）均在开机前拦截且 `colab new` 调用次数严格为 `0`；验证逼近 `proactiveStopAt`（`stopDeadline - download - reclaim`）与剩余可用 CU 触及 `minRemainingCuThreshold` 两条路径均主动上传 `aihub_save_checkpoint.flag`、下载并核验 `ckpt_graceful_*` 最终检查点 SHA-256，并在硬停止时限前执行 `stop` + 后端 `sessions` 释放确认（无关实例保留 `2` 个且 `unrelatedSessionsStopped === 0`）。 |
| AC2：面板与任务查询实时展示进度、日志、最近检查点（文件名/轮次/大小/短 SHA-256/时间）与停止时限；暂停不中断已有长任务监管并按时释放；手动提前结束明确提示目标自建实例与未保存结果风险 | **模拟/自动化测试验证（PASS）** | `tests/unit/colab-long-job.test.ts`（AC2 套件 2 项）、`tests/integration/colab-long-job-stdio.test.ts`（Test 2）与 `tests/ui/colab-long-job-panel-bridge.test.ts`：验证总览 Colab 卡片、任务页步骤详情及同源中文文本输出实时展示进度条/百分比、阶段/轮次/步数、增量日志摘要、最近已保存检查点（文件名、轮次/步数、字节大小、短 SHA-256、摘要一致与保存时间）、已用时间与硬停止时限（`stopDeadline`）；验证运行中触发 `pause_project` 后，后续步骤保持 `paused`（`attemptCount === 0`），而在途 Colab 长任务继续保持心跳监管、展示「继续保持心跳监控」提醒并按时完成释放；验证无头 Chromium 全键盘操作 `btn-early-stop-*` 弹出内联风险确认框，明确展示目标自建 `sessionName`/`runtimeId` 与自上次已归档检查点以来的未保存进度风险，未勾选确认前禁止提交，确认后优先抢救检查点并仅释放 Hub 自建实例（无关实例零触碰）。 |
| AC3：逐项注入断网、休眠时钟跳变、磁盘不足/下载持续失败、进程重启四类故障；验证恢复先核实原实例、无法确认释放时持续 `RELEASE_PENDING` 告警，且下载失败/磁盘不足时绝不无限占用算力 | **模拟/自动化测试验证（PASS）** | `tests/unit/colab-long-job.test.ts`（AC3 套件 4 项）与 `tests/integration/colab-long-job-stdio.test.ts`（Test 2 & Test 3）：<br>1）**断网/心跳失联**：瞬断后有限重连在后端 `sessions` 核实原自建实例继续监管（`new === 1`）；持续失联触发主动停机，若后端无法确认释放则保持 `reconciling` + `RELEASE_PENDING` 持续高优告警，且 `preview_cleanup` 严格保护该未释放长任务不被清理；<br>2）**休眠/时钟跳变**：通过可控时钟与 `AI_HUB_TEST_CLOCK_OFFSET_FILE` 注入时钟大幅跳变，唤醒第一步立即查后端 `sessions` 核实原实例，抢救最后检查点并强制 `stop` 确认释放（`new === 1`，绝不重开）；<br>3）**磁盘不足（`ENOSPC`）/持续下载失败（铁律）**：注入第 2 个检查点 `ENOSPC` 与持续下载失败，验证第 1 个已落盘有效检查点完整保留、失败状态如实记录为 `disk_full`/`download_failed`，且在受限回收窗口内中止下载重试并**无条件按时执行 `stop` 与 `sessions` 释放核验**（绝不因下载或可选外部归档失败滞留云端算力）；<br>4）**MCP Server 进程冷重启**：真实关闭并重连打包服务端 `ai-hub-server.mjs`，验证 `reconcileOnStartup` 第一步先查后端 `sessions`（`new` 与 `exec` 增量均为 `0`），后端仍存活时持续保留 `RELEASE_PENDING` 告警且不伪装速率归零，待后端确认消失后调用 `reconcile` 干净核清。 |
| AC4：交付报告明确区分「训练试跑通过」、「完整训练完成」与「中断检查点恢复」，核对检查点远端/本地 SHA-256 摘要并保留后端释放证据 | **模拟/自动化测试验证（PASS）** | `tests/unit/colab-long-job.test.ts`（AC4 套件）、`tests/integration/colab-long-job-stdio.test.ts`（Test 1）与 `tests/ui/colab-long-job-panel-bridge.test.ts`：验证 `.ipynb` 试跑产出的 `colab-long-job-report.json` 与面板明确标注 `smoke_trial_passed`（「**训练试跑通过**」）并携带「绝不据此推断完整训练收敛效果或最终成品质量」反过度推断声明；验证计划完整训练标注 `full_training_completed`（「完整训练完成」）；验证阈值/提前停止/故障收敛标注 `interrupted_checkpoint_recovered`（「中断检查点恢复」）；验证所有归档检查点在磁盘上真实 SHA-256 与远端 SHA-256 完全一致，注入损坏检查点（`downloadCorruptAlways`）被 `corrupted` 拒收且仍按时释放实例；交付报告内完整留存 `checkpointDigestSummary` 与后端 `sessions` 释放证据。 |
| AC5：完整构建、宿主严格校验、全量测试通过、脱敏无泄露，提交三级分级验收文档并保持并行防冲突边界 | **本机只读/严格校验实测（PASS）** + **待授权实测（NOT_RUN）** | **本机只读/严格校验实测（PASS）**：`npm run typecheck` 退出码 `0`；`npm run build` 生成 `build/plugin/`（`panel.html` 395.7 KiB、`ai-hub-server.mjs` 2425.0 KiB）与 `dist/ai-hub-0.1.0.zip`（604.0 KiB，7 文件）；`agy plugin validate build/plugin --strict --json` 与 `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` 均返回 `errors=0, warnings=0, notes=0`；全量 `npm test` **118/118 通过（53 套件，0 失败，0 跳过）**；无头 Chromium 实测 `320px`/`375px`/`860px` 全三页零水平溢出、零控制台/页面/CSP 报错；增量源码、测试、文档与构建产物脱敏扫描零命中；`src/storage/migrations.ts`（`schemaVersion=4`）与根目录 `HANDOFF.md` 零改动。<br>**待授权实测（NOT_RUN）**：使用单独设定测试预算在真实 Google Colab GPU 实例执行受控长任务试跑与检查点回收、真实 Windows 系统休眠/唤醒恢复实测、以及真实 Antigravity 桌面宿主 `aux_pane` 人工交互复核均严格标注为 **`NOT_RUN`**（详见第 4 节操作规程）。 |

## 4. 真实 Google Colab 长任务与系统休眠对照实测规程（当前状态：`NOT_RUN`，待单独授权）

> **重要声明**：在获得用户**明确的最小长任务 CU 测试预算授权**与**Windows 执行核验放行**前，严禁执行本节任何步骤。

未来获得单独授权后，请按以下受监督最小规程开展实测并留存脱敏记录：

1. **隔离数据目录与基线核对**：使用独立临时 `--data-dir` 启动已校验服务端，运行 `hub_open` 与 `hub_status(refresh=true)` 核对本机脱敏账号标签（`#xxxx`）、`colab usage` 余额与基线活动会话清单。
2. **最小测试预算与单试跑模板白名单**：在隔离工作区准备最小 2 轮 `.py` 或 `.ipynb` 训练试跑模板（每轮输出 `AIHUB_PROGRESS_JSON`、`AIHUB_CHECKPOINT_JSON` 并检测 `/content/aihub/.../aihub_save_checkpoint.flag`），单任务设最小批准 CU 上限、硬件仅放行 `["cpu"]` 或明确批准的 `["t4"]`、最长时长 `10` 分钟（含启动 `1m` + 下载 `1m` + 回收 `2m`），启用 `windowsExecutionVerified: true` 并由本人在右侧栏确认。
3. **验证阈值前主动收敛与检查点核验**：通过 `hub_plan` 核对全周期预留（零消费），执行 `hub_submit` 后在右侧栏观察进度/增量日志/最近检查点与硬停止时限；复核磁盘落盘检查点与 `colab-long-job-report.json` 的 SHA-256 及「训练试跑通过」分类，随后在 `https://colab.research.google.com/` 独立核实 `aihub-...` 已彻底消失、无关实例未受影响且 CU 变动与预期一致。
4. **受控休眠恢复演练（可选，须单独批准）**：在极小测试预算下触发一次短时系统休眠并唤醒，核查日志中唤醒第一步 `sessions` 查询记录与按时回收释放证据。

## 5. 未决风险与说明

1. **真实 Google Colab GPU 长任务与真实 Windows 休眠恢复（`NOT_RUN`）**：当前所有 CLI 子进程流式解析、优雅保存检查点标记上传、阈值收敛、四类故障恢复与 `RELEASE_PENDING` 持久化均已通过隔离 `fake-colab-cli.mjs` 子进程全链路实测；真实 `google-colab-cli` 在 Windows 控制台下的长连接标准输出缓冲行为、大体积检查点下载速率及真实系统挂起后的网络恢复延迟，仍待用户在 Wave 5 收口（#19）阶段按第 4 节规程以最小预算实测校准。
2. **真实 Antigravity 桌面宿主 `aux_pane` 人工验收（`NOT_RUN`）**：本轮已通过本机真实无头 Chromium + 严格默认 CSP + SEP-1865 桥接完成端到端全键盘交互与 `320px`/`375px`/`860px` 零水平溢出验证；真实桌面 App 宿主内的渲染与交互待 Wave 5 收口（#19）统一人工复核。
3. **与并行 Wave 5 分支（#13 / #15）的零冲突边界**：本分支严格保持 `src/storage/migrations.ts` 为 `schemaVersion = 4` 且未修改根目录 `HANDOFF.md`，所有长任务表与清理保护均以幂等 `CREATE TABLE IF NOT EXISTS` 与 `sqlite_master` 动态表检查方式挂载，合入 `main` 时与并行分支零迁移号冲突。
