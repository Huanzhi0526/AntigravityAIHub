# V06（#26）统一两端预算、零消费预估和本人授权 — 验收报告

- **关联工单**：[#26 [V06] 统一两端预算、零消费预估和本人授权](https://github.com/Huanzhi0526/AntigravityAIHub/issues/26)（父规格 [#20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)）
- **分支 / 基线**：`feat/v02-26`（基于 `main` / `214c799`）
- **数据库迁移**：**零变更**（保持 SQLite Schema **v5**，未修改 `src/storage/migrations.ts`）

## 1. 实现摘要

1. **统一全局账号 + 只收紧工作区/单任务预算引擎**（`src/shared/types.ts`、`src/policy/budget-math.ts`、`src/policy/engine.ts`）
   - 全局工具箱（`GLOBAL_TOOLBOX_PROJECT_ID = proj_000000000000`）可直接配置账号与分平台预算上限，无需创建 Hub 项目。
   - `handlePolicy`、`previewPlan`、`submitJob` 在未显式传入 `projectId` 且会话无绑定项目时默认归入全局工具箱。
   - 修复工作区项目设置 `taskLimit` / `projectLimit` 时误清空全局工具箱共享 `account_cycle_budgets.limit_minor`（如 AI Studio 按模型周期上限）的边界问题；工作区和单任务上限只能进一步收紧。
   - 新增 `BudgetBottleneckSource`（`account_cycle` | `workspace_project` | `single_task` | `safety_margin` | `platform_verified` | `unconfigured`）及中文标签 `effectiveBottleneckLabel`，准确识别安全余量吞噬与未设上限场景。
   - 新增 `shortfallHintDisplay`（如 `还差 3 积分`）与 `shortfallSuggestions`（`减少用量` / `调整上限`）；`PendingPolicyProposalView` 补充 `scopeLabel`、`cycleKey`、`cycleType` 与 `inFlightReservedSummary`（在途待结算摘要）。
   - 跨日未决预留（`cycle_key !== currentCycleKey && reserved_minor > 0`）继续结转扣减可用额度，并在 `PolicyUnitBudgetView` 与 `previewPlan` 中显式标记 `crossDayUnsettledReservedMinor` 与重核提醒。
2. **双端并发原子竞态、漂移保护与单次手动授权边界**（`src/worker/types.ts`、`src/worker/engine.ts`、`src/server/snapshot.ts`、`src/server/mcp-server.ts`）
   - `plan_input_json` 记录预检时 `_previewAccountAlias`；预检与提交之间发生账号切换时在阶段 1 直接阻断并返回 `ACCOUNT_MISMATCH`（保留既有 T06 任务中切换账号返回 `AUTH_REQUIRED` 的回归契约）。
   - 跨日未决预留不足时 `BUDGET_BLOCKED` 信息附带跨日未决金额提示；涨价、策略版本漂移、重复 `requestKey` 幂等重放均按规则严格拦截或复用。
   - 新增面板专用工具 `hub_app_submit_manual`（`visibility: ["app"]`，硬编码 `trustedCallerRole = "panel"`）；公开 `hub_submit` 保持 `.strict()` 并硬编码 `trustedCallerRole = "agent"`，双重阻断 Agent 自授 `manualSingleRun: true`（`CONFIRMATION_REQUIRED`）。
   - 经可信面板发起的 `manualSingleRun: true` 仅在已配置预算上限内放行单次未对 Agent 授权的平台/动作执行，**不修改 `project_policies`、不递增 `policyVersion`、不放宽后续 Agent 权限**（状态持久化于 `jobs.simulation_options_json._manualSingleRun`，无 Schema 升级）。
3. **侧栏预算区零消费预估与缺口操作**（`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/views/settings.ts`、`src/panel/main.ts`）
   - 严格限定修改 `src/panel/views/settings.ts` 中的**预算区块**（`renderUnitBudgetRow`、`renderPolicyForm`、`renderPlanCard`、`renderBudgetSection` 及新增 `renderQuickPreviewForm`），未改动诊断、维护、项目区块。
   - 全局工具箱模式下无需关联项目即可点击「调整上限」或「零消费预估」（直接调用真实 `hub_plan`，上传 0 / 预留 0 / 提交 0）。
   - 分平台预算行清晰展示 `可用 / 已用 / 待结算 / 安全余量 / 限制来源` 与跨日未决提示；提案卡片展示 `范围 / 周期 / 在途待结算摘要` 与完整差异；计划卡片展示 `缺口：还差 X 单位` 及可点击的「减少用量」/「调整上限」快捷引导。

## 2. 验收证据分层

### (a) 自动化 / 模拟 / 受控验证（PASS）

| 套件 | 命令 | 结果 |
|---|---|---|
| V06 单元测试 | `node --import tsx --test tests/unit/v06-unified-budget-auth.test.ts` | PASS（3/3） |
| T05 预算与授权回归 | `node --import tsx --test tests/unit/policy-and-budget.test.ts` | PASS（4/4） |
| T06 Worker 原子预算回归 | `node --import tsx --test tests/unit/worker-budget-execution.test.ts` | PASS（4/4） |
| V06 双进程 stdio 集成测试 | `node --import tsx --test tests/integration/v06-unified-budget-stdio.test.ts` | PASS（1/1） |
| T05 stdio 集成回归 | `node --import tsx --test tests/integration/policy-and-plan-stdio.test.ts` | PASS（1/1） |
| V06 无头 Chromium SEP-1865 UI 测试 | `node --import tsx --test tests/ui/v06-unified-budget-panel.test.ts` | PASS（1/1） |
| T05 UI 桥接回归 | `node --import tsx --test tests/ui/policy-panel-bridge.test.ts` | PASS（1/1） |

合计：**15 / 15 通过，0 失败，0 跳过**（覆盖：全局预算免建项目、未设预算零消费预估、工作区仅收紧且不清空全局 AI Studio 周期上限、`account_cycle`/`workspace_project`/`single_task`/`safety_margin`/`unconfigured` 限制来源、`还差 3 积分`/`还差 4 积分` 缺口与建议、双端同库及跨两个独立 Node stdio 进程争用最后 2 积分严格 1 成 1 拦、重复 `requestKey` 幂等、跨日未决结转与提醒、涨价/换号 `ACCOUNT_MISMATCH`/版本漂移拦截、模型侧 `challengeToken` 脱敏、提案范围/周期/在途预留差异、立即收紧/撤销保留在途记录、`manualSingleRun` 单次边界不扩大 Agent 权限、320/375/860px 零横向溢出及零控制台/页面报错）。

### (b) 本机只读 / 严格校验（PASS）

- `npm run typecheck`：PASS（exit 0）
- `npm run build`：PASS（exit 0，`build/plugin/`、`dist/ai-hub-0.1.0.zip`、`dist/ai-hub-0.1.0.manifest.json`）
- `npm run validate:plugin`：PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，SHA-256 清单匹配）

### (c) 桌面真机交互 / 5 用户试用 / 真实云端在线消费（`NOT_RUN`）

- Antigravity 真实桌面窗口重新安装后的端到端侧栏交互验收：`NOT_RUN`
- 5 位陌生用户可用性试用：`NOT_RUN`
- 真实外部三平台（Google Colab / Flow / AI Studio）登录、上传与在线扣费消费实测：`NOT_RUN`（本票不授予任何真实消费权限）

## 3. 脱敏与边界确认

- 所有源码、测试与文档均仅使用隔离临时目录、脱敏别名与受控模拟桩；零个人路径、凭据、真实余额或主配置目录变更。
- 仅在独立工作树分支 `feat/v02-26` 提交，未推送、未合入 `main`。
