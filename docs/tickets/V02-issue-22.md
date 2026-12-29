# V02（Issue #22）验收报告：核实预估与实际执行渠道，避免模拟误提交

- **工单编号**：[Issue #22](https://github.com/Huanzhi0526/AntigravityAIHub/issues/22)（父规格：[#20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)）
- **分支 / 基线**：`feat/v02-22`（基于 `main` / `438eb58`）
- **数据库迁移变更**：无（严格遵守 Wave 1 边界，未修改 `src/storage/migrations.ts`；渠道元数据持久化在既有 `task_plans.plan_json`、`job_steps.step_spec_json` 及 `jobs.execution_mode` 文本列中）
- **真实消费授权声明**：本票未授予也不触发任何真实云端登录、上传或付费消费。

## 1. 变更摘要

1. **错误码与渠道真值类型模型**（`src/shared/errors.ts`、`src/shared/types.ts`、`src/worker/execution-channel.ts`）：
   - 新增错误码 `CHANNEL_CHANGED` 与 `CHANNEL_UNAVAILABLE`。
   - 定义 `ExecutionChannelKind`（`simulated` / `readonly` / `draft_only` / `web_handoff` / `real_exec`）、`StepExecutionChannelInfo`、`PlanExecutionTruthSummary` 与 `JobExecutionMode`（`simulated` / `real` / `mixed` / `handoff`）。
   - 新增 `summarizePlanExecutionTruth`、`deriveJobExecutionMode`、`comparePlannedAndLiveChannel`、`buildDefaultStepExecutionChannel`、`formatChannelTruthBadge`、`formatExecutionDriverLabel` 并通过 `src/worker/index.ts` 导出。
   - `PlanStepInput.executionChannel` 与 `hub_plan` Zod schema 向后兼容扩展支持 `readonly` / `draft_only` / `web_handoff`。
   - `ZeroSpendAudit` 向后兼容新增显式零消费字段：`uploads: 0`、`reservations: 0`、`realSubmissions: 0`、`jobsCreated: 0`、`externalCalls: 0`。
2. **预估 → 提交单一事实源与防静默降级**（`src/policy/engine.ts`、`src/worker/composite-driver.ts`、`src/worker/engine.ts`、`src/worker/types.ts`、`src/adapters/flow/video-driver.ts`、`src/server/index.ts`、`src/server/snapshot.ts`）：
   - `HubService` 自动将 `stepDriver` 的 `inspectStepChannel` 注入 `PolicyEngine` 与 `WorkerEngine`，保证 `hub_plan` 与 `hub_submit` 共用同一渠道检测逻辑。
   - **演示步骤严格隔离**：`CompositeStepDriver`（含 `pickDriver`、`resolveStepMode`、`lookupRemoteAttempt`、`downloadRemoteArtifact`）与 `src/server/index.ts` `shouldRoute` 对显式 `simulated` / `draft_only` / `readonly` 步骤强制仅路由到本地模拟驱动；即使已配置真实 `AI_HUB_COLAB_CLI_PATH`、`windowsExecutionVerified=true` 或回环桥接，也保持零真实调用。
   - **提交前实时渠道复核**：`WorkerEngine.submitPlan`（针对 `preview.canDispatch === true` 的计划）与 `recheckAndReserveStepAtomic`（TOCTOU 防护）会对比预估记录与当前实时渠道、账号身份和计费状态；出现渠道降级/变更（如 `real_exec` → `simulated` 或驱动被替换）、不可用（`CHANNEL_UNAVAILABLE`）、账号不符（`ACCOUNT_MISMATCH`）、付费风险（`BILLING_RISK_BLOCKED`）或计费未知（`COST_UNKNOWN`）时立即硬拦截，预留为 0、真实外部调用为 0、付费 API 回退为 0，绝不静默切换至模拟、其他平台或开发者付费 API。
   - 混合/真实/网页接手任务的 `execution_mode` 准确记录为 `mixed` / `real` / `handoff`，`external_real_calls` 自增时保留既有 `mixed` 分类不覆盖。
   - `FlowCombinedStepDriver` 补充 `resolveStepMode`，按图片/视频动作独立回报模式。
3. **诚实文本摘要与侧栏展示**（`src/server/snapshot.ts`、`src/panel/state.ts`、`src/panel/main.ts`）：
   - 更新 `formatPlanPreviewAsText`、`formatSubmitResultAsText`、`formatJobsResultAsText`、`formatSnapshotAsText`，逐步输出平台、动作、执行渠道与是否可能真实扣用。
   - 侧栏预检卡片（总览/任务/预算）与任务卡片展示逐步渠道徽章与任务模式徽章；提交按钮与确认文案改为完全由 `plan.executionTruth` 驱动，含真实或人工接手步骤时不再硬编码“模拟执行”或“已提交模拟任务”。

## 2. 分层验收证据

### (a) 自动化 / 模拟 / 受控验证（PASS）

- **新增 V02 单元测试**：`tests/unit/v02-execution-channel-truth.test.ts` — 5/5 PASS
  - 覆盖 5 类渠道与混合多步计划（`overallMode: "mixed"`、`mayIncurRealCharge: true`、零消费审计全 0）。
  - 覆盖已注册真实驱动时的演示步骤严格隔离（真实驱动调用 0）。
  - 覆盖预估到提交期间渠道降级为模拟、渠道不可用、驱动替换、平台变更、账号不符、付费风险、计费未知 5+ 场景硬拦截。
  - 覆盖 `formatPlanPreviewAsText` / `formatSubmitResultAsText` / `formatJobsResultAsText` / `formatSnapshotAsText` 诚实文案断言。
- **新增 V02 独立打包服务 stdio MCP 集成测试**：`tests/integration/v02-execution-channel-stdio.test.ts` — 2/2 PASS
  - 在配置隔离假 Colab CLI（`AI_HUB_COLAB_CLI_PATH`）及 `windowsExecutionVerified=true` 下确认：零消费 `hub_plan` 与显式 `simulated` 提交对假 Colab CLI 零变更调用；混合计划（`web_handoff` + `real_exec` + `simulated`）准确汇报；移除 `AI_HUB_COLAB_CLI_PATH` 重启后提交原混合计划被 `CHANNEL_UNAVAILABLE` 硬拦截（真实调用 0、付费回退 0）。
  - 确认 AI Studio 观测账号在预估后突变时，`hub_submit` 被 `ACCOUNT_MISMATCH` 硬拦截。
- **新增 V02 无头 Chromium SEP-1865 面板桥接测试**：`tests/ui/v02-execution-channel-panel.test.ts` — 1/1 PASS
  - 确认混合计划渲染逐步渠道徽章、按钮显示“提交混合渠道计划（含真实扣用步骤）”、无“模拟执行”误标；纯模拟计划仍正确显示“在预算内模拟执行”；任务卡片正确展示“混合渠道”模式与“真实执行 · 可能扣用”步骤徽章。
- **全量回归测试**：
  - `npm run test:unit`：108/108 PASS
  - `npm run test:ui`：19 项中 18 项并发首跑 PASS，`tests/ui/colab-short-job-panel-bridge.test.ts` 并发超时后单跑 1/1 PASS（最终 19/19 PASS）
  - `npm run test:integration`：36 项中 35 项首跑 PASS；唯一失败 `tests/integration/flow-video-stdio.test.ts:1014`（视频禁用错误码预期 `ADAPTER_UNAVAILABLE`）已通过仅在 `preview.canDispatch === true` 时覆盖渠道漂移码修复，复测 `flow-video-stdio.test.ts` 与 `v02-execution-channel-stdio.test.ts` 3/3 PASS，且复测受影响单元回归（`v02-execution-channel-truth`、`worker-budget-execution`、`flow-video-generation`）15/15 PASS
  - `npm run test:plugin`：3/3 PASS

### (b) 本机只读 / 严格校验（PASS）

- `npm run typecheck`：退出码 0（strict TS 零错误）
- `npm run build`：退出码 0（确定性生成 `build/plugin/`、`dist/ai-hub-0.1.0.zip`、`dist/ai-hub-0.1.0.manifest.json`）
- `npm run validate:plugin`：退出码 0（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，SHA-256 清单核验通过）

### (c) 真实桌面交互 / 5 位用户试用 / 真实云端消费实测（NOT_RUN）

- `NOT_RUN`：Antigravity 真实桌面窗口冷启动、重复打开与 320–1000 px 缩放交互抽验。
- `NOT_RUN`：5 位陌生用户辨识演示与真实扣用风险的可用性试用。
- `NOT_RUN`：Google Colab / Flow / AI Studio 真实线上账号小额预算消费与渠道切换实测（本票不授予消费权限）。

## 3. 兼容与集成说明

- **向后兼容**：保留既有 `ZeroSpendAudit` 字段及 `T12` Flow 视频禁用错误码（`ADAPTER_UNAVAILABLE`）、`T14` 自动桥接关闭时 `auto_or_handoff` 无损降级 `waiting_handoff` 行为。
- **Wave 1 合入提示**：本分支未修改 `src/storage/migrations.ts` 与 `src/shared/project.ts`，与 `#21` 零文件冲突；与 `#23` 合并时需重点核对 `src/panel/state.ts` 与 `src/panel/main.ts` 中预检计划卡片的 `executionTruth` 徽章与动态提交按钮文案。
