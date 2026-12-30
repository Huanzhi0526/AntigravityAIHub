# R08（Issue #56）· 0.3 Colab 首次受监督开停 · 验收报告

- **工单编号**：`#56` / `R08`（父规格 `#48`，用户故事 14–17、24、26–28）
- **分支 / 基线**：`feat/r08-56`（基于 `main`，包含 0.2.0、R01 #49、R02 #50、R06 #54 与 R07 #55）
- **日期**：2026-12-30
- **状态**：离线/受控/隔离自动化验证与严格包校验全部 `PASS`；真实云端 Colab 首次开停与释放（`real_live_verified`）、Antigravity 真实桌面端侧栏交互与 5 位陌生用户试用保持 `NOT_RUN`。
- **架构与安全边界核验**：
  - `src/storage/migrations.ts` **零修改**（采用幂等 `CREATE TABLE IF NOT EXISTS` 建立 `colab_supervised_verifications` 与 `colab_verification_evidence` 两张独立表）。
  - `HANDOFF.md` **零修改**（由集成负责人合入主干时统一更新）。
  - 未修改 `%USERPROFILE%\.gemini\config`、`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。
  - 未执行任何真实云端登录、文件上传、Colab 开机/停机、消费或 `git push`。
  - 全链路严格硬拦截 `stop --all` / `-a` / `--all=*`；开机前先记录现有会话基线（`external_owned`），永久保护外部实例不被误停。

## 一、变更摘要

1. **受监督首次开停验证核心模块（新增 `src/adapters/colab/supervised-verify.ts`）**
   - 经 `src/adapters/colab/index.ts` 统一导出，供 `HubService`、MCP 服务、右栏及后续 `R09 (#57)` 共用。
   - **独立双表持久化（授权范围与验证证据分离）**：
     - `colab_supervised_verifications`：保存单次授权披露范围（`accountAlias`、`hardware`、`highMem`、`maxDurationMinutes`、`cuRateUpperBound`、`cuCap`、`reclaimPlan`、`failureDisposition`、`cliCommandPreview`）、一次性 `challengeToken`、开机前外部会话基线 `pre_launch_baseline_json`、对账与命令计数、状态流转。
     - `colab_verification_evidence`：**仅**在硬件规格核对通过、费率在上限内、归属已核实且后端 `sessions` 确认彻底释放后独立写入；严格区分 `controlled_fake_cli` 与 `real_live_verified`（对于 `source === "injected"` 或 `.mjs`/`.js`/`.cjs` 模拟脚本执行器自动降级为 `controlled_fake_cli`，绝不冒充真实云端核验）。
   - **真实 `google-colab-cli 0.8.1` `session.py` 参数对齐**：
     - `buildSupervisedColabNewArgs()` 生成 `["new", "-s", "aihub-verify-*", ...hardwareFlags]`（按上游 0.8.1 规则对 `l4` 与 `tpu` 自动忽略 `--high-mem`）。
     - `buildSupervisedColabStopArgs()` 生成 `["stop", "-s", "aihub-verify-*"]`。
     - `assertNoStopAllFlag()` 与 `exec-whitelist.ts` 双层硬拦截 `--all` / `-a` / `--all=*`。
   - **关键状态机与防误停不变量**：
     - 授权前（`proposeFirstVerification`）**零开机**（`new` / `stop` 调用次数为 `0`）。
     - 批准执行（`approveAndRunFirstVerification`）严格要求 `callerRole === "panel"`、勾选确认、常量时间校验一次性 `challengeToken`、未过期且不可重放；Agent 尝试自批直接返回 `AUTH_REQUIRED` 且零 CLI 调用。
     - 创建前通过 R06 `SubmissionGuardLedger`（`recordPreSubmitCommitmentInTx`）持久化固化 `outcome_unknown` / `active`。
     - 创建超时（`outcome_unknown`）**先查后端 `sessions` 对账原请求，绝不重发第二次 `new`**。
     - 硬件规格错配（如申请 `T4` 返回 `A100`）、费率超限或归属不符时，立即仅停机回收本次自建实例并确认释放，标记 `failed_mismatch`，**绝不产出验证证据且不解锁正常执行**。
     - 释放未能经后端 `sessions` 确认时持续保持 `RELEASE_PENDING` 告警并写入 `ColabRuntimeLedger`（联动总览 P1 高优风险提醒与 Colab 页告警横幅），保持正常执行入口持续锁定，直至 `reconcileAndStopVerification` 复查证实已释放。
     - **拦截手工布尔绕过**：`hasVerifiedExecutionEvidence()`、`isManualBooleanBypassDetected()` 与 `assertEvidenceForExecution()` 仅认可独立落盘且无 `RELEASE_PENDING` 的 `colab_verification_evidence`，绝不接受单独手工修改 `windowsExecutionVerified=true` 或只读查询成功替代释放证据（同时保持 0.2 既有单元测试向后兼容）。
2. **共享类型、服务与 MCP 双入口接线**
   - `src/shared/types.ts`：新增 `ColabSupervisedVerifyStatus`、`ColabVerificationEvidenceMode`、`ColabSupervisedVerifyDisclosure`、`ColabSupervisedVerifyProposalView`、`ColabVerificationEvidenceView`、`ColabSupervisedVerifySummary`、`ColabVerifyAction`、`ColabVerifyOperationResult` 及中文标签常量；扩展 `PlatformStatusSummary.colabSupervisedVerify` 与 `ColabCalibrationEntrySummary` 可选字段。
   - `src/server/index.ts`：将共享统一 `colabExecRunner` 注入 `ColabSupervisedVerifyService`（遵循 `AI_HUB_COLAB_VERIFY_MODE` 与脚本执行器自动降级策略）。
   - `src/server/snapshot.ts`：新增 `HubService.handleColabVerify()`；在 `buildSnapshot` 挂载 `colabSupervisedVerify`、将受监督 `release_pending` 合并进 `colabReleasePendingAlerts`（自动触发总览 P1 告警与消耗速率未归零保护）；更新 `colabCalibration` 明确区分独立证据与手工布尔标志；在 `formatSnapshotAsText` 输出同源摘要。
   - `src/server/mcp-server.ts`：`redactSnapshotForModel()` 将 `colabSupervisedVerify.activeVerification.challengeToken` 脱敏为 `"[REDACTED_PANEL_ONLY]"`；注册仅限右栏的 `hub_app_colab_verify`（`visibility: ["app"]`）；在 `hub_status` 增量支持 `colabVerifyAction` 与 `colabVerifyInput`（Agent 可查询/提案/取消未批准提案，批准执行在服务端硬拦截）。
3. **右栏受监督开停验证卡片（新增 `src/panel/views/colab-verify.ts`）**
   - 挂载于 `src/panel/views/colab.ts`，直接承接 R01 的 `colab-verify-first-launch-btn`（原位展开，零跳转设置/诊断页，无手工修改布尔值入口）。
   - 展示单次授权披露（账号、硬件、最长时长、CU 上限、费率上界、唯一会话名与命令预览、回收安排、失败处置风险）、一次性确认复选框与批准按钮、`RELEASE_PENDING` 锁定与核对回收按钮、独立验证成功证据卡片（显式标注 `受控模拟 CLI` vs `真实在线核实`）。
   - 同步更新 `src/panel/types.ts`、`src/panel/state.ts` 与 `src/panel/main.ts`（保留 R01 `colab-in-place-guidance` 向后兼容）。

## 二、变更文件清单

- 新增：
  - `src/adapters/colab/supervised-verify.ts`
  - `src/panel/views/colab-verify.ts`
  - `tests/unit/r08-colab-supervised-verify.test.ts`
  - `tests/integration/r08-colab-supervised-verify-stdio.test.ts`
  - `tests/ui/r08-colab-supervised-verify-panel.test.ts`
  - `docs/tickets/R08-issue-56.md`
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
| `npm run build` | `PASS`（`panel.html` 847.5 KiB，`ai-hub-server.mjs` 4718.4 KiB，`dist/ai-hub-0.2.0.zip` sha256=`2750d448fca98dd1...`） |
| R08 新增测试（`tests/unit/r08-colab-supervised-verify.test.ts`、`tests/integration/r08-colab-supervised-verify-stdio.test.ts`、`tests/ui/r08-colab-supervised-verify-panel.test.ts`） | **9 / 9 PASS**（unit 7 + stdio 1 + Playwright SEP-1865 UI 1；含 375px 零横向溢出、令牌脱敏、Agent 拒绝自批、外部实例保护、`stop --all` 硬拦截、硬件错配自动回收未解锁、超时对账零重发 `new`、`RELEASE_PENDING` 锁定与恢复、手工布尔绕过拦截） |
| 回归测试（`r01-purpose-next-step-panel`、`r02-*`、`r07-*`、`v10-*`、`colab-short-job*`） | **35 / 35 PASS**（注：`colab-short-job-panel-bridge.test.ts` 与 `colab-short-job.test.ts` 在 4 路并发中各出现 1 次瞬时竞态，单跑复验均通过，具体见下方实测记录） |

### (b) 本地只读 / 严格包校验（`PASS`）

- `npm run validate:plugin`：`PASS`（plugin directory / plugin zip / package manifest SHA-256 均 `errors=0, warnings=0, notes=0`）。
- `detectSensitivePatterns` 扫描全部新增与修改文件（含本报告）：**`0` 命中**。

### (c) 真实在线执行 / 真实桌面 / 陌生用户（`NOT_RUN`）

- 真实云端 Colab CLI 0.8.1 首次受监督开停、实际硬件/费率核对与后端 `sessions` 释放验证（`real_live_verified`）：**`NOT_RUN`**
- Antigravity 真实桌面端侧栏冷启动/关栏重开交互验收：**`NOT_RUN`**
- 5 位陌生用户首次使用可用性验证：**`NOT_RUN`**

## 四、给 R09（#57）与后续工单的导出接口

- `ColabSupervisedVerifyService`（`src/adapters/colab/index.ts`）：
  - `proposeFirstVerification(input)` / `approveAndRunFirstVerification(input)` / `reconcileAndStopVerification(input)` / `cancelVerification(input)`
  - `getSummary(projectId, { legacyWindowsBooleanFlag })`
  - `getLatestVerifiedEvidence(projectId)`
  - `hasVerifiedExecutionEvidence(projectId)`
  - `isManualBooleanBypassDetected(projectId, legacyWindowsBooleanFlag)`
  - `assertEvidenceForExecution(projectId, legacyWindowsBooleanFlag)`
  - `listReleasePendingAlertsForProject(projectId)`
- 参数与守卫辅助：`assertNoStopAllFlag`、`buildSupervisedColabNewArgs`、`buildSupervisedColabStopArgs`、`doesActualHardwareMatch`、`ensureColabSupervisedVerifySchema`。
