# R05（Issue #53）· 0.3 预算与授权接续 · 验收报告

- **工单**：#53 `[R05] 0.3 · 预算与授权接续`（父规格：#48，用户故事 9–17）
- **分支 / 基线**：`feat/r05-53`（基于 `main`，包含 0.2.0 实现及 R01 #49）
- **日期**：2026-12-30
- **安全与权限边界**：未修改 `%USERPROFILE%\.gemini\config`、主插件目录或 `config.json`；未执行真实登录、上传、开机、生成或消费；未执行 `git push`。未修改 `src/storage/migrations.ts`。

## 一、实现摘要

1. **新增独立授权接续与仅预估锁定模块**（[`src/policy/grant-continuation.ts`](../../src/policy/grant-continuation.ts)）
   - 使用幂等建表 `ensureAuthorizationGrantsSchema` 创建 `authorization_grants`、`authorization_grant_consumptions`、`plan_execution_gates` 三张表（零修改 `migrations.ts`）。
   - **仅预估任务锁定（`quoteOnly` / `awaitingSetup`）**：`markPlanQuoteOnly`、`isQuoteOnlyPlan`、`markPlanSetupCompleted`、`assertNotQuoteOnlyExecutionInTx`。完成安装/连接准备时仅清除 `awaiting_setup` 并记录 `setup_completed_at`，**保留 `quote_only = 1`**，`autoSubmitted` 恒为 `false`；尝试直接提交会触发 `CONFIRMATION_REQUIRED`（`QUOTE_ONLY_PLAN_LOCKED`），零任务创建、零预留。
   - **一次性授权（`once`）与持续/多次授权（`standing`）**：严格绑定 `accountAlias`、`workspaceFingerprint`、`platform`、`allowedActions`、`allowedChannels`、`allowedFileHashes/Labels`、`expiresAt`、`maxUses`、`maxDurationMinutes`、`maxSingleCostMinor`、`maxCumulativeCostMinor`、`costUnitKey` 与可选 `quotedBaselineMinor`、`boundPlanId`。
   - **原子并发扣用与唯一确认边界**：`confirmGrant` 仅允许 `trustedCallerRole === "panel"` 且校验 `challengeToken`（`timingSafeEqual`）；`consumeGrantInTx` 在 SQLite `BEGIN IMMEDIATE` 事务内执行幂等防重与条件更新，右栏手动 + Agent 并发争抢最后 1 次或最后 1 单位额度时至多放行 1 个。
   - **强制提交前重查与付费渠道禁止**：拦截 `ACCOUNT_MISMATCH`、`WORKSPACE_MISMATCH`、`GRANT_EXPIRED`、`GRANT_EXHAUSTED`、`GRANT_REVOKED`、`QUOTE_INCREASED`、`CHANNEL_CHANGED`、`FILE_SCOPE_VIOLATION`、`PAID_CHANNEL_FORBIDDEN`、`GRANT_NOT_ACTIVE`、`GRANT_NOT_FOUND`、`QUOTE_ONLY_PLAN_LOCKED`、`GRANT_ACTION_DENIED`。
   - **交接不扩权核验**：`verifyHandoffNonEscalation` 断言 `grantsNewSpendAuth = 0`，拒绝任何伪造扩权字段。
   - **脱敏保护**：文件路径以 SHA-256 指纹存储并仅展示安全文件名；账号别名经 `sanitizeAccountAlias` 脱敏；模型侧返回经 `redactGrantForModel` / `redactGrantSummaryForModel` 清空 `challengeToken`。
2. **共享类型、策略引擎、Worker 与 MCP 双入口接线**
   - [`src/shared/types.ts`](../../src/shared/types.ts)：新增 `GrantMode`、`GrantStatus`、`GrantBlockReasonCode`、`AuthorizationGrantView`、`AuthorizationGrantSummary`；向后兼容扩展 `PlanPreviewResult`（`quoteOnly` / `awaitingSetup` / `setupCompletedAt` / `workspaceFingerprint`）与 `PolicyOverviewSummary`（`grantSummary`）。
   - [`src/policy/types.ts`](../../src/policy/types.ts)、[`src/policy/index.ts`](../../src/policy/index.ts)、[`src/policy/engine.ts`](../../src/policy/engine.ts)：`previewPlan` 持久化仅预估锁定；`buildPolicyOverview` 附带 `grantSummary`；`listRecentPlans` 回填锁定与准备完成状态；策略撤销时同步调用 `revokeAllProjectGrants`；将 `engine.ts` 内遗留「设置 → 预算」引导文案改为当前任务面板原地确认说明。
   - [`src/worker/types.ts`](../../src/worker/types.ts)、[`src/worker/engine.ts`](../../src/worker/engine.ts)：`submitPlan` 在 Phase 1 `BEGIN IMMEDIATE` 事务内强制校验 `assertNotQuoteOnlyExecutionInTx`，并按授权的精确 `costUnitKey`（如 `flow_credits`、`cu`、`model:default`）匹配单位成本后调用 `consumeGrantInTx`。
   - [`src/server/snapshot.ts`](../../src/server/snapshot.ts)：透传 `quoteOnly` / `awaitingSetup` / `workspaceFingerprint` 与 `grantId`；暴露 `getGrantManager`、`proposeGrant`、`confirmGrant`、`revokeGrant`、`completePlanSetup`。
   - [`src/server/mcp-server.ts`](../../src/server/mcp-server.ts)：`hub_plan` 支持可选 `quoteOnly` / `awaitingSetup` / `workspaceFingerprint`；`hub_submit` 支持可选 `grantId`；`hub_policy` 支持 `list_grants` / `propose_grant` / `revoke_grant`（模型侧严格清空 `challengeToken`）；`hub_app_confirm_policy`（`visibility: ["app"]`）支持本人确认/拒绝 `grantId`。
3. **右栏面板授权接续组件**
   - 新增 [`src/panel/views/budget-grants.ts`](../../src/panel/views/budget-grants.ts)：渲染仅预估锁定横幅、`once` / `standing` 授权列表、新建提案表单、本人确认/拒绝/立即撤销按钮及交接不扩权与禁付费 API 说明；提供总览摘要条 `renderOverviewGrantSummaryStrip`。
   - 接入 [`src/panel/views/settings.ts`](../../src/panel/views/settings.ts)、[`src/panel/views/overview.ts`](../../src/panel/views/overview.ts)、[`src/panel/main.ts`](../../src/panel/main.ts)、[`src/panel/types.ts`](../../src/panel/types.ts)、[`src/panel/state.ts`](../../src/panel/state.ts)，并在 `needsChallengeTokenHydration` 中支持待确认授权令牌补全。

## 二、变更文件清单

- 新增：
  - `src/policy/grant-continuation.ts`
  - `src/panel/views/budget-grants.ts`
  - `tests/unit/r05-budget-grant-continuation.test.ts`
  - `tests/integration/r05-budget-grant-continuation-stdio.test.ts`
  - `tests/ui/r05-budget-grant-continuation-panel.test.ts`
  - `docs/tickets/R05-issue-53.md`
- 修改：
  - `src/shared/types.ts`
  - `src/policy/types.ts`
  - `src/policy/index.ts`
  - `src/policy/engine.ts`
  - `src/worker/types.ts`
  - `src/worker/engine.ts`
  - `src/server/snapshot.ts`
  - `src/server/mcp-server.ts`
  - `src/panel/types.ts`
  - `src/panel/state.ts`
  - `src/panel/main.ts`
  - `src/panel/views/settings.ts`
  - `src/panel/views/overview.ts`

## 三、分层验证证据

### (a) 离线 / 受控 / 隔离自动化验证（PASS）

| 层级 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | PASS（0 错误） |
| 打包构建 | `npm run build` | PASS（`panel.html` 795.9 KiB，`ai-hub-server.mjs` 4389.2 KiB，zip 7 files，sha256=`da931055daecc4e6...`） |
| R05 新增测试 | `node --import tsx --test tests/unit/r05-budget-grant-continuation.test.ts tests/integration/r05-budget-grant-continuation-stdio.test.ts tests/ui/r05-budget-grant-continuation-panel.test.ts` | PASS（6/6：unit 4 + stdio 1 + Playwright UI 1） |
| 策略/预算/交接回归 | `policy-and-budget`、`worker-budget-execution`、`v06-*`、`v08-*`、`policy-and-plan-stdio`、`policy-panel-bridge`（含 unit + stdio + Chromium UI） | PASS（20/20，0 失败，0 跳过） |

> 合计自动化验证：**26/26 通过**（0 失败，0 跳过）。

### (b) 本地只读 / 严格包校验（PASS）

- `npm run validate:plugin`：
  - `[validate] PASS (plugin directory): errors=0, warnings=0, notes=0`
  - `[validate] PASS (plugin zip): errors=0, warnings=0, notes=0`
  - `[validate] PASS (package manifest SHA-256): files=7, zipSha256=da931055daecc4e6...`
- `detectSensitivePatterns` 对所有新增/修改源码、测试与本报告扫描：0 命中。

### (c) 真实在线 / 真实桌面 / 陌生用户（`NOT_RUN`）

- Antigravity 真实桌面侧栏冷启动、切号、关栏恢复与明暗/缩放：`NOT_RUN`
- 真实 Flow / Colab / AI Studio 在线账户报价上浮与真实扣费对账：`NOT_RUN`
- 真实平台登录、上传、开机、生成与资源释放：`NOT_RUN`
- 5 位陌生用户首次使用可用性验证：`NOT_RUN`

## 四、给后续工单的接口说明（R06 及以后）

- **仅预估锁定调用**：后续安装/连接/登录准备流程完成时，请调用 `hubService.completePlanSetup(projectId, planId)` 或 `markPlanSetupCompleted(db, projectId, planId)`，可自动保留 `quote_only = 1` 且绝不会自动提交。
- **授权接续调用**：通过 `hubService.getGrantManager()`（或 MCP `hub_policy` 的 `list_grants` / `propose_grant` / `revoke_grant` + 面板专用 `hub_app_confirm_policy` `grantId` 分支）管理 `once` / `standing` 授权；提交时传入 `grantId` 即可在 `BEGIN IMMEDIATE` 内按精确 `costUnitKey` 原子扣用。
- **交接不扩权校验**：跨平台或向 Agent 移交后可复用 `verifyHandoffNonEscalation(bundle)` 强制断言 `grantsNewSpendAuth = 0`。
- **规范 `costUnitKey`**：Colab 算力使用 `"cu"`、时长 `"duration_minutes"`；Flow 积分使用 `"flow_credits"`、图片 `"image_count"`、视频 `"video_count"`；AI Studio 使用 `"model:<modelId>"`（默认 `"model:default"`）。
