# V23（Issue #43）验收报告：按模型使用推理、评分与开发工具

- **工单编号**：`#43` / `V23`
- **分支 / 基线**：`feat/v02-43`（基线 `6fe2121`）
- **状态**：本地自动化/受控验证与严格包校验全部 `PASS`；桌面真实交互、5 人试用与真实在线 AI Studio 消费实测保持 `NOT_RUN`。
- **架构约束核验**：
  - `src/storage/migrations.ts` **零修改**（保持 schema v5）。
  - `HANDOFF.md` **零修改**（由集成负责人合入主干时统一更新）。
  - `aistudio_reasoning_runs` 表通过模块内 `ensureAiStudioReasoningSchema(db)` 幂等建表。
  - 所有变更严格局限于新增模块及带 `// V23 (#43)` 标记的增量接线。
  - 本票未修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`，未触发任何真实云端登录、付费 API 调用或真实消费。

## 变更摘要

1. **错误码与共享浏览器安全类型**
   - `src/shared/errors.ts`：新增 `UNAUTHORIZED_TOOL_CALL`、`STRUCTURED_OUTPUT_INVALID`。
   - `src/shared/types.ts`：新增 `AiStudioReasoning*` 类型与标签常量；在 `HubSnapshot` 增量暴露精简 `aistudioReasoningRuns`。
2. **新增核心引擎模块**
   - `src/adapters/aistudio/reasoning-tools.ts`（经 `src/adapters/aistudio/index.ts` 导出）：
     - **模型能力矩阵与类别分离**：明确区分 `general_reasoning`（`gemini-2.5-pro`、`gemini-2.5-flash`）与 `dedicated_decision`（`gemini-decision`，显式标记 `isOptionalExample: true, isReleaseGate: false`，注明 `"Gemini Decision 仅作专门决策模型示例，不单独设为发布门槛"`）。
     - **动态参数与工具裁剪（`reconcileModelToolConfig`）**：切换模型时自动剔除不兼容参数（`thinkingBudget`、`temperature`、`decisionMatrixMode`）与工具（`google_search`、`function_calling`、`code_execution`），并返回带原因的 `strippedParams` 与 `strippedTools`。
     - **结构化输出校验与原子导出**：内置零依赖严格 JSON Schema 校验器（类型、必填项、枚举、范围、数组元素与 `additionalProperties: false`）；保留可追踪 `citations[]`；导出时先写临时文件再原子重命名并计算校验 SHA-256。
     - **硬性安全边界**：
       - 工具调用提案永不扩权（`grantsNewSpendAuth: false`）；未授权外部操作（`shell_exec`、`external_http_post`、`write_outside_workspace` 等）硬拒绝为 `UNAUTHORIZED_TOOL_CALL`，扩权/付费操作（`paid_api_call`、`budget_override` 等）硬拒绝为 `POLICY_CONFLICT`，且阻断下游。
       - 格式错误或未通过 Schema 校验的结构化输出硬阻断下游（`downstreamBlocked: true`、`errorCode: "STRUCTURED_OUTPUT_INVALID"`）并拒绝导出。
       - 计费/身份未知（`billing_unknown` / `billing_or_identity_unknown`）重定向至 `web_handoff`（`paidApiFallbackCount: 0`）；检测到付费风险（`paid_key_detected` / `paid_risk_blocked`）重定向至 `local_draft`（`BILLING_RISK_BLOCKED`，`paidApiFallbackCount: 0`）。
3. **MCP 服务与面板 UI**
   - `src/server/snapshot.ts`、`src/server/mcp-server.ts`：在 `hub_handoff`（保持 `.strict()` 与向后兼容）增量接入 `reasoning_models`、`reasoning_reconcile_config`、`reasoning_run`、`reasoning_export`、`reasoning_list_runs`，并注册仅面板可见的 `hub_app_aistudio_reasoning` 工具（`visibility: ["app"]`）。
   - `src/panel/views/aistudio-reasoning.ts`：新增独立浏览器安全渲染器，使用 `type="button"` + `data-action="..."` 与稳定 `data-patch-key` 槽位，适配 `375px` 窄侧栏零横向溢出。
   - `src/panel/views/aistudio.ts`：仅新增 `if (toolId === "reasoning" || toolId === "tools")` 最小分派分支。
   - `src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts`：增量添加推理视图状态、切换项目隔离与事件处理。

## 验收分层结果

### (a) 自动化 / 模拟 / 受控验证（`PASS`）

- 单元测试 `tests/unit/v23-aistudio-reasoning-tools.test.ts`：**PASS**
  - 覆盖普通推理与专门决策模型分离（`gemini-decision` 可选示例且非发布门槛）、模型切换裁剪不兼容参数与工具、严格 JSON Schema 校验、未授权外部操作与扩权请求硬拒绝、计费未知转网页接手与付费风险留存本地草稿、格式错误阻断下游、幂等建表与原子 SHA-256 导出。
- 集成测试 `tests/integration/v23-aistudio-reasoning-flow.test.ts`（打包产物 stdio MCP）：**PASS**
  - 覆盖 `reasoning_models`、`reasoning_reconcile_config`、`reasoning_run`、`reasoning_export`、`reasoning_list_runs`、`HubSnapshot.aistudioReasoningRuns` 与 `.strict()` 拒绝未知字段。
- UI 测试 `tests/ui/v23-aistudio-reasoning-panel.test.ts`（无头 Chromium SEP-1865 桥接）：**PASS**
  - 覆盖 `reasoning` 与 `tools` 双视图渲染、普通推理与专门决策标签区分、切换模型自动移除不兼容参数/工具并显示提示、未授权工具提案拒绝（`UNAUTHORIZED_TOOL_CALL`）、格式错误阻断下游且禁用导出按钮、计费未知转网页接手（`付费 API 回退：0`）与 `375px` 窄侧栏零横向溢出。
- 回归测试：`v04`、`v18` 单元 / 集成 / UI 回归集合全部通过：
  - `tests/unit/v04-capability-search.test.ts` + `tests/integration/v04-capability-search-stdio.test.ts` + `tests/ui/v04-capability-search-panel.test.ts`：7 / 7 PASS
  - `tests/unit/v18-aistudio-session-handoff.test.ts` + `tests/integration/v18-aistudio-handoff-stdio.test.ts` + `tests/ui/v18-aistudio-handoff-panel.test.ts`：6 / 6 PASS
  - V23 新测试集合（unit 5 + integration 1 + ui 1）：7 / 7 PASS
  - 最终复验批次（`v23` unit/integration/ui + `v04` ui + `v18` ui）：9 / 9 PASS（`0` failures）

### (b) 本机只读 / 严格包校验（`PASS`）

- `npm run typecheck`：退出码 `0`。
- `npm run build`：退出码 `0`（生成 `build/plugin/`、`dist/ai-hub-0.1.0.zip` 与 `dist/ai-hub-0.1.0.manifest.json`）。
- `npm run validate:plugin`：退出码 `0`（插件目录与 ZIP 均 `errors=0, warnings=0, notes=0`）。

### (c) 桌面真实交互 / 5 人试用 / 真实在线平台（`NOT_RUN`）

- Antigravity 桌面端冷启动/重开真实右侧栏交互验收：**`NOT_RUN`**
- 5 名真实用户试用评估：**`NOT_RUN`**
- 真实在线 `aistudio.google.com`（含 Gemini Decision 与各类推理/开发工具）在线账号核验与消费实测：**`NOT_RUN`**（本票不授予任何真实消费权限）

## 脱敏说明

本文档、源代码、测试与构建产物均未包含任何个人用户名、本机真实路径、邮箱、凭据、Cookie 或真实账户余额；所有测试均在临时隔离目录与受控离线环境中执行。
