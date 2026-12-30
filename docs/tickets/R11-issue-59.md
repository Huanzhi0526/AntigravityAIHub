# R11（Issue #59）· 0.3 运行脚本和 Notebook · 验收报告

- **工单编号**：`#59` / `R11`（父规格 `#48`，用户故事 30）
- **分支 / 基线**：`feat/r11-59`（基于 `main`，包含 0.2.0 与 R09 `#57`）
- **日期**：2026-12-30
- **状态**：离线 / 受控 / 隔离自动化验证、Playwright SEP-1865 UI 测试、bundled stdio MCP 集成测试、Colab 回归测试与严格包校验全部 `PASS`；真实云端 Colab 0.8.1 脚本/Notebook 在线执行与产物下载、Antigravity 真实桌面端侧栏交互与 5 位陌生用户试用保持 `NOT_RUN`。
- **架构与安全边界核验**：
  - `src/storage/migrations.ts` **零修改**（使用幂等 `CREATE TABLE IF NOT EXISTS colab_approved_scripts_r11` 与 `colab_script_notebook_runs_r11` 持久化批准记录与运行账本）。
  - `HANDOFF.md` **零修改**（由集成负责人合入主干时统一更新）。
  - 未修改 `%USERPROFILE%\.gemini\config`、`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。
  - 未执行任何真实云端登录、文件上传、Colab 开机/停机、消费或 `git push`。
  - **额外发现并修复主干阻塞缺陷**：主干 `924053a`（`merge(r19)`）在 `src/server/mcp-server.ts` 末尾重复注册了 `hub_app_set_tab`，导致任何 `createHubMcpServer()` 启动即抛错；本分支已移除重复的第二次注册，恢复全部 stdio 与 UI 集成测试正常运行。

## 一、变更摘要

1. **Colab 已批准脚本（`.py`）与 Notebook（`.ipynb`）执行器（新增 `src/adapters/colab/script-notebook-runner.ts`）**
   - 经 `src/adapters/colab/index.ts` 统一导出 `ColabScriptNotebookRunner` 及辅助校验函数，直接供后续 **R12（#60）** 与 **R31（#79 跨平台成片）** 复用。
   - **批准与执行前指纹强校验**：
     - 分别独立支持 `.py` 脚本与 `.ipynb` Notebook；对 `.ipynb` 严格校验 JSON 结构、`nbformat >= 4`、非空 `cells` 数组、合法单元格结构及至少一个可执行 `code` 单元格（失败返回 `INVALID_NOTEBOOK`）。
     - 批准时记录 SHA-256 指纹；执行前实时复核文件存在性、非符号链接、非敏感路径及 SHA-256 指纹。未批准或已撤销返回 `SCRIPT_NOT_APPROVED`，内容被篡改或缺失返回 `SCRIPT_HASH_MISMATCH`（0 上传、0 执行、0 停机）。
   - **授权输入清单与输出目录防越权**：
     - 仅允许上传显式选中且位于 `authorizedInputDirs` 真实路径（`realpathSync` + `isPathInsideRealDir`）内的普通非敏感文件；符号链接、上级穿越（`..`）与越权目录文件一律拦截并返回 `INPUT_PATH_FORBIDDEN`，保证 `0` 额外文件上传。
   - **目标自建实例核验**：
     - 校验目标实例必须存在、`ownership === "hub_owned"`（拒绝 `external_owned` 并保护不予触碰）、状态为 `active`、硬件符合预期（`RUNTIME_HARDWARE_MISMATCH`），且剩余时长满足「预估执行时长 + 回收余量」（`RUNTIME_DURATION_INSUFFICIENT`）。
   - **实时脱敏日志、错误定位与主动停止**：
     - 逐行调用 `strictSanitizeLogLineR11`（`stripAnsi` + `sanitizeDisplayText` + 多轮敏感特征复扫兜底），确保每行日志与持久记录 `detectSensitivePatterns = []`（0 命中）。
     - 解析 `AIHUB_STEP_JSON:` / `AIHUB_CELL_JSON:` 更新步骤进度与单元格进度；解析 `AIHUB_ERROR_JSON:` 或回退匹配 Python traceback / Notebook 单元格编号，精准输出 `failedCellIndex`、`failedStep` 与脱敏 `errorExcerpt`。
     - `stopExecution(projectId, runId)` 通过 `AbortController` 立即中止在途执行（或处置重启后挂起记录），状态转入 `cancelled` 并继续进入强制资源处置流程。
   - **结果取回与校验**：
     - 经 `AIHUB_OUTPUT_JSON:` 标记或 `expectedOutputs` 下载结果至临时 `.part` 文件，校验非空、格式（`.json` 可解析、`.png` 文件头、文本非空白）、预期字节数与 SHA-256 指纹，全部通过后原子重命名落盘；任何异常均删除 `.part` 并记为 `download_failed`。
   - **全路径资源去向强制执行**：
     - 覆盖全部 4 条退出路径：`succeeded` / `failed` / `cancelled` / `download_failed`。
     - `disposition === "release_after_run"`：仅对已核实且不在外部基线保护列表内的 `hub_owned` 会话执行 `stop -s <session>`（严禁 `stop --all`），随后必须查询服务端 `sessions` 确认消失才记为 `released_verified`；若停止失败、超时、查询失败或会话仍存在，则保持 `release_pending` 并同步写入 R09 日常表与 `ColabRuntimeLedger` 触发持续告警；支持 `verifyReleaseForRun` 复查清警。
     - `disposition === "keep_for_user"`：零 `stop` 调用，记录 `kept_for_user` 并保留指定自建实例。
2. **共享类型、服务与双入口 MCP 接线**
   - `src/shared/types.ts`：新增 R11 状态/处置/错误码枚举与视图类型，扩展 `PlatformStatusSummary.colabScriptR11`。
   - `src/server/index.ts`：构造共享 `colabScriptNotebookRunner` 并注入 `HubService`。
   - `src/server/snapshot.ts`：挂载 `colabScriptR11` 摘要、合并 R11 `release_pending` 告警至 `colabReleasePendingAlerts`、新增双入口共用的 `HubService.handleColabScriptR11()`。
   - `src/server/mcp-server.ts`：注册 `hub_app_colab_script_r11`（`visibility: ["app"]`）与 `hub_colab_script_r11`（Agent 与面板共用同一能力）；顺带清理主干 `924053a` 重复注册的第二处 `hub_app_set_tab`。
3. **日常右栏面板（新增 `src/panel/views/colab-script-notebook.ts`）**
   - 以极简 hook 挂载于 `src/panel/views/colab.ts`，同步更新 `src/panel/types.ts`、`src/panel/state.ts` 与 `src/panel/main.ts`。
   - 全部可见文案为自然中文，**不含字面量 `NOT_RUN`**；展示已批准文件指纹、资源去向选择、实时脱敏日志、错误单元格定位、停止执行按钮、待确认释放告警与复查按钮，适配 375px 宽度零横向溢出。

## 二、变更文件清单

- 新增：
  - `src/adapters/colab/script-notebook-runner.ts`
  - `src/panel/views/colab-script-notebook.ts`
  - `tests/unit/r11-colab-script-notebook.test.ts`
  - `tests/integration/r11-colab-script-notebook-stdio.test.ts`
  - `tests/ui/r11-colab-script-notebook-panel.test.ts`
  - `docs/tickets/R11-issue-59.md`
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
| `npm run build` | `PASS`（`panel.html` 970.1 KiB，`ai-hub-server.mjs` 5626.4 KiB，`dist/ai-hub-0.2.0.zip` sha256=`f16e80b77ae8b764...`） |
| `tests/unit/r11-colab-script-notebook.test.ts` | **4 / 4 PASS**（覆盖 `.py` 与 `.ipynb` 独立成功路径、实时脱敏日志零泄漏、未批准/SHA-256 篡改/非法 Notebook/越权目录/外部实例/硬件错配/时长不足全部拦截且 0 上传 0 执行 0 停机、Notebook `failedCellIndex` 错误定位、主动停止、下载失败与 `RELEASE_PENDING` 复查清警、`keep_for_user` 零停机保护外部会话） |
| `tests/integration/r11-colab-script-notebook-stdio.test.ts` | **1 / 1 PASS**（bundled `ai-hub-server.mjs` stdio MCP 验证 `hub_app_colab_script_r11` 与 `hub_colab_script_r11` 共享状态完成 `.py` 与 `.ipynb` 运行、校验落盘 SHA-256、脱敏日志与 `release_after_run`/`keep_for_user` 处置） |
| `tests/ui/r11-colab-script-notebook-panel.test.ts` + 全部 Colab 回归（`r09-*`、`v12-*`、`colab-short-job*`） | **27 / 27 PASS**（含 R11 Playwright SEP-1865 UI 1/1 验证单元格错误定位、无字面量 `NOT_RUN`、脱敏 0 命中与 375px 零横向溢出；`r09-*` 7/7；`v12-*` 7/7；`colab-short-job*` 12/12） |

### (b) 本地只读 / 严格包校验（`PASS`）

- `npm run validate:plugin`：`PASS`（plugin directory / plugin zip / package manifest SHA-256 均 `errors=0, warnings=0, notes=0`）。
- `detectSensitivePatterns` 扫描全部 R11 新增与修改文件（含本报告）：**`0` 命中**。

### (c) 真实在线执行 / 真实桌面 / 陌生用户（`NOT_RUN`）

- 真实云端 Colab CLI 0.8.1 `.py` 脚本与 `.ipynb` Notebook 在线执行、主动停止与产物下载核验：**`NOT_RUN`**
- 真实云端失败后 `stop` 与 `sessions` 释放复查及外部实例共存验证：**`NOT_RUN`**
- Antigravity 真实桌面端侧栏交互与 5 位陌生用户试用：**`NOT_RUN`**

## 四、给 R12（#60）与 R31（#79）的导出接口

经 `src/adapters/colab/index.ts` 导出：
- `ColabScriptNotebookRunner`：
  - `approveScript(input)` / `revokeScript(projectId, scriptId)` / `listApprovedScripts(projectId)`
  - `verifyApprovedScriptBeforeRun(projectId, scriptId)`
  - `runScriptOrNotebook(input)`（支持显式 `runtimeRef`、`authorizedInputDirs`、`inputPaths`、`outputDir`、`expectedOutputs`、`disposition` 与 `onLogLine` 实时脱敏回调）
  - `stopExecution(projectId, runId)`
  - `verifyReleaseForRun(projectId, runId)`
  - `getRun(projectId, runId)` / `listRuns(projectId, limit?)`
  - `listReleasePendingAlertsForProject(projectId)` / `getSummary(projectId)`
- 辅助函数与类型：`ensureColabScriptNotebookSchemaR11`、`inspectAndValidateScriptFileR11`、`strictSanitizeLogLineR11`、`TargetRuntimeDescriptorR11`、`ExpectedOutputSpecR11`、`ApproveColabScriptInputR11`、`RunColabScriptInputR11`。
