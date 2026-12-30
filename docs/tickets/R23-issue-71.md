# R23 (#71) 验收报告 — 0.3 · 推理与专用决策

- **工单**：GitHub Issue #71（Parent #48 · AI Hub 0.3，关联用户故事 47）
- **分支 / 基线**：`feat/r23-71`（base `8549b85`）
- **前置依赖**：R04 (#52)、R06 (#54)、R20 (#68)（均已合入基线）
- **消费与隐私边界**：零真实登录、零文件上传、零 AI Studio 在线提交、零开发者付费 API 调用、零主配置修改、零敏感信息（无个人路径、邮箱、凭据、Token、Cookie 或真实余额）。`src/storage/migrations.ts` 未改动；`HANDOFF.md` 由项目集成负责人合并时统一更新。

## 核心实现与安全边界

1. **多方案推理比较与专用决策模型受管通道（[`src/adapters/aistudio/reasoning-member-channel.ts`](../../src/adapters/aistudio/reasoning-member-channel.ts)）**
   - 幂等创建 `aistudio_reasoning_member_runs` 与 `aistudio_reasoning_handoffs` 表（不修改 `src/storage/migrations.ts`）。
   - **生产门禁（R04/R20 Fail-Closed）**：默认生产环境下通过 `memberConnector.assertReadyForToolExecution` 强制拦截（`productionUnlocked: false`），绝不在线提交、绝不回退回环测试桥或开发者付费 API。
   - **独立核实专用决策模型资格（`verifyDedicatedDecisionModelEligibility`）**：
     - 显式探测目标专用决策模型（如 `gemini-decision`）的可用性、账号权限与非付费计费状态；
     - 缺失（`missing` → `DECISION_MODEL_UNAVAILABLE`）、无权访问（`access_denied` → `DECISION_MODEL_ACCESS_DENIED`）、需付费项目或开发者 API（`paid_required` / `developer_api_required` → `DECISION_MODEL_PAID_REQUIRED`）时一律明确标为 `blocked`；
     - 硬性拒绝用普通 Gemini 对话模型（`gemini-2.5-pro` / `gemini-2.5-flash` 等）冒充或替代专用决策模型（`DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED`）。
   - **多方案对比与模型回读强校验（`runMemberReasoningComparison`）**：
     - 支持 `standard_reasoning`（普通多方案推理比较）与 `dedicated_decision`（专用决策模型评分，仅在资格核实通过且非付费时执行）；
     - 完整记录输入候选方案（`options`）、评分标准/权重（`criteria`）、实际调用模型名（`actualModelId`）、加权总分/排名与可复核的判断依据（`criterionScores` + `rationale`）；
     - 回传结果强制核对 `actualModelId === requestedModelId`；不匹配时丢弃评分并硬阻断（普通对话模型冒充专用决策模型返回 `DEDICATED_DECISION_MODEL_SUBSTITUTION_BLOCKED`，其余返回 `MODEL_READBACK_MISMATCH`）。
   - **失联防重与只读对账（R06 原则）**：
     - 跨本机 IPC 提交前先持久化固化 `submissionPhase: "outcome_unknown"`；
     - 通信失联或超时保持 `outcome_unknown`，同 `requestKey` 再次调用直接去重返回原记录并提示对账，绝不盲目重投；
     - `reconcileRun` 通过 `reasoning_reconcile` 做只读核对，取回已完成结果后仍执行 `actualModelId` 与评分结构校验，零重投。
   - **本地成果保存与选择性交接**：
     - 仅允许 `status === "succeeded"` 且 `actualModelId === requestedModelId` 的结果保存为本地 JSON 成果（原子写入 + SHA-256 校验）；
     - `createHandoff` 支持选择性字段交接结构化结果给 Agent，恒定携带 `grantsNewSpendAuth: false`、`paidApiFallbackCount: 0`、`fallbackToOrdinaryChatUsed: false`。
2. **双入口同源接线（`HubService` / MCP stdio / 右栏面板）**
   - `src/adapters/aistudio/native-messaging-protocol.ts`：增量支持 `reasoning_probe_model`、`reasoning_execute`、`reasoning_reconcile` 及其 `*_result` 消息类型，保持 1 MiB 帧上限与越权字段拦截不变。
   - `src/shared/types.ts`、`src/adapters/aistudio/index.ts`、`src/server/snapshot.ts`、`src/server/mcp-server.ts`：在 `hub_handoff`（Agent）与 `hub_app_aistudio_reasoning`（右栏面板）共享同一 `HubService.aiStudioReasoningMember` 实例，严格 `.strict()` 注册 6 个动作：`reasoning_decision_eligibility`、`reasoning_compare_member`、`reasoning_member_reconcile`、`reasoning_member_save_artifact`、`reasoning_member_handoff`、`reasoning_member_list_runs`。
3. **日常右栏面板更新（[`src/panel/views/aistudio-reasoning.ts`](../../src/panel/views/aistudio-reasoning.ts)）**
   - 展示多套候选方案输入、评分标准/权重、专用决策模型资格/受阻横幅（明确警示“严禁用普通 Gemini 对话模型冒充或模拟专用决策模型的评分”）、实际调用模型名归因、逐项评分与判断依据、失联只读对账、保存本地成果与选择性交接给 Agent 按钮；
   - 日常可见文案使用自然中文（如“待人工核验”），**零字面量 `NOT_RUN` 泄漏**（结构化 JSON 字段与本验收报告中严格记录 `NOT_RUN`）；375px 窄栏自适应换行零横向溢出。

## 改动文件清单

- 新增：`src/adapters/aistudio/reasoning-member-channel.ts`
- 新增：`tests/unit/r23-aistudio-reasoning-decision.test.ts`
- 新增：`tests/integration/r23-aistudio-reasoning-decision-stdio.test.ts`
- 新增：`tests/ui/r23-aistudio-reasoning-decision-panel.test.ts`
- 新增：`docs/tickets/R23-issue-71.md`
- 修改：`src/adapters/aistudio/native-messaging-protocol.ts`
- 修改：`src/adapters/aistudio/index.ts`
- 修改：`src/shared/types.ts`
- 修改：`src/server/snapshot.ts`
- 修改：`src/server/mcp-server.ts`
- 修改：`src/panel/types.ts`
- 修改：`src/panel/state.ts`
- 修改：`src/panel/main.ts`
- 修改：`src/panel/views/aistudio-reasoning.ts`

## 分层验证证据

### (a) 自动化 / 离线受控 / 隔离 IPC 验证（全部 PASS）

| 套件 | 结果 |
|---|---|
| `tests/unit/r23-aistudio-reasoning-decision.test.ts` | **4/4 PASS**（生产 R04/R20 默认阻塞与禁替代；隔离 Named Pipe IPC 普通多方案推理比较 + SHA-256 成果 + 选择性交接 `grantsNewSpendAuth=false`；专用决策模型可用/缺失/无权/付费受阻 + 普通模型冒充与 `actualModelId` 不一致拦截；R06 `outcome_unknown` 防重投 + 只读对账恢复） |
| `tests/integration/r23-aistudio-reasoning-decision-stdio.test.ts` | **1/1 PASS**（真实独立打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP：生产阻塞、禁普通对话冒充、多方案比较受阻、记录列表与 `.strict()` 越权字段拒绝） |
| `tests/ui/r23-aistudio-reasoning-decision-panel.test.ts` | **1/1 PASS**（Playwright 无头 Chromium SEP-1865 隔离桥接 iframe：候选方案、专用决策受阻横幅、严禁冒充警示、自然中文“待人工核验”且零字面量 `NOT_RUN`、375px 视口零横向溢出） |
| 回归：`v23-*`、`r04-*`、`r20-*`（9 个套件） | **19/19 PASS**（含 unit、stdio MCP 与 Playwright UI 全部通过） |

> 合计：**25/25 PASS**（0 fail，0 skipped）。

### (b) 本机只读 / 构建与宿主包校验（PASS）

- `npm run typecheck`：PASS（exit 0，0 错误）。
- `npm run build`：PASS（exit 0，`build/plugin/panel.html` 852.6 KiB，`build/plugin/bin/ai-hub-server.mjs` 4744.1 KiB，`dist/ai-hub-0.2.0.zip` 1157.4 KiB）。
- `npm run validate:plugin`：PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，7 文件清单 SHA-256 核验通过，`zipSha256=682e609189394b50...`）。
- `detectSensitivePatterns` 对所有新增与修改文件扫描：**0 hits**。

### (c) 真实在线 / 真实桌面 / 陌生用户（`NOT_RUN` / `BLOCKED`）

- 真实在线 `aistudio.google.com` 会员会话推理与多方案比较：**`NOT_RUN`（BLOCKED by R04/R20）**。
- 真实账号下 `gemini-decision` 专用决策模型在线可用性与计费核验：**`NOT_RUN`（BLOCKED by R04/R20）**。
- 真实 Antigravity 桌面端冷启动/重开交互与 5 位陌生用户试用：**`NOT_RUN`**。
