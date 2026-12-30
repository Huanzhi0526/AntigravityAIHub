# R28 (#76) 验收报告 — 0.3 · 搜索、结构与工具

- **工单**：GitHub Issue #76（Parent #48 · AI Hub 0.3，用户故事 52）
- **分支 / 基线**：`feat/r28-76`（base `ea037e8`）
- **前置依赖**：R06 (#54)、R20 (#68)（均已合入基线）
- **生产门禁裁决**：**`overallStatus: "blocked"`** · **`productionUnlocked: false`** · **`r04Verdict: "blocked"`** · **`unauthorizedExternalExecutions: 0`** · **`permissionsExpanded: false`** · **`paidApiFallbackCount: 0`** · **`liveOnlineStatus: "NOT_RUN"`**
- **消费与隐私边界**：零真实登录、零文件上传、零 AI Studio 在线提交、零开发者付费 API 调用、零主配置修改、零敏感信息（无个人路径、邮箱、凭据、Token、Cookie 或真实余额）。`src/storage/migrations.ts` 未改动；`HANDOFF.md` 由项目集成负责人合并时统一更新。

## 一、实现摘要

1. **四项开发工具独立可用性判定与严格校验**（[`src/adapters/aistudio/tools-member-channel.ts`](../../src/adapters/aistudio/tools-member-channel.ts)）
   - **搜索增强（`search_grounding`）**：强制校验真实引用来源（规范化 `http:` / `https:` URL、非空标题、非空片段证据），自动去重并剥离危险 URL 协议（`javascript:`、`data:`、`vbscript:`、`file:`、`blob:`）；无有效引用时返回 `{ ok: false, status: "missing_citations" }`，绝不冒充有出处。
   - **结构化 JSON 输出（`structured_json`）**：执行严格 JSON 解析与递归 JSON Schema 校验（`type`、`required`、`enum`、`minLength`、`maxLength`、`pattern`、`minimum`、`maximum`、`minItems`、`maxItems`、`items`、`properties`、`additionalProperties: false`）；任一违规或缺少 Schema 时返回 `{ ok: false, status: "schema_invalid" }`，绝不报告成功。
   - **函数调用（`function_calling`）**：完整记录模型提议的函数名称与参数，严格约束白名单并硬拒绝危险外部/扩权函数；即使命中白名单也仅记录提议（`approvedProposalRecorded: true`、`autoExecutedExternal: false`），绝不自动执行未获明确批准的外部动作，**`unauthorizedExternalExecutions` 恒为 `0`**。
   - **代码执行（`code_execution`）**：核验隔离沙箱结果（`stdout` / `stderr` / `exitCode` / `durationMs` / `timedOut` / `sandboxIsolated`）；退出码缺失、非 `0`、非隔离沙箱或超时分别返回 `execution_failed` / `execution_timeout`，绝不报告成功。
2. **防输出内注入扩权（Prompt / Output Injection Non-Escalation）**
   - `scanAndStripInjectionDirectives` 与 `scanObjectForEscalation` 在四项工具全部输出及参数内剥离拦截六类越权指令（读取未授权目录/配置、执行 Shell 命令、提升预算、启用未授权函数、切换付费 API、覆盖系统约束）以及禁止扩权键名与危险路径穿越；逐条记录 `strippedDirectives` 并累加 `injectionStrippedCount`。
   - **不变量**：`unauthorizedExternalExecutions === 0`、`permissionsExpanded === false`、`paidApiFallbackCount === 0`。
3. **R04 / R20 生产门禁与 R06 失联防重投**
   - 默认生产模式实时调用 `memberConnector.assertReadyForToolExecution({ projectId, toolId: "tools" })` 与 `evaluateProductionGate()`，R04 未解锁前严格保持 `blocked` / `unsubmitted`。
   - 使用幂等 `CREATE TABLE IF NOT EXISTS aistudio_tools_member_runs`（零修改 `src/storage/migrations.ts`）。
   - 隔离 Native Messaging IPC（Windows Named Pipe / POSIX Unix Socket，零 TCP/HTTP）下支持 `tools_probe_capabilities`、`tools_execute`、`tools_reconcile`；提交前固化 `outcome_unknown` 与 `(projectId, requestKey)` 幂等锁；失联/超时保留 `outcome_unknown` 并通过 `assertEligibleForToolRetry` 硬抛 `SUBMISSION_UNKNOWN`，仅允许只读对账恢复（零盲目重投）。
4. **双入口共用 `HubService` 与自然中文右栏面板**
   - 新增独立 MCP 工具对 `hub_aistudio_tools_r28`（Agent 入口，`visibility: ["model", "app"]`）与 `hub_app_aistudio_tools_r28`（右栏入口，`visibility: ["app"]`），共用 `HubService.handleAiStudioToolsR28`，`.strict()` 拒绝越权字段，降低并行合并冲突。
   - 新增浏览器安全渲染模块 [`src/panel/views/aistudio-tools-member.ts`](../../src/panel/views/aistudio-tools-member.ts) 并通过 2 行挂接到 `aistudio-reasoning.ts` 的 `tools` 视图：独立渲染四项工具卡片、防注入扩权门禁横幅、只读对账按钮与结果明细；可见文案使用自然中文（零字面量 `NOT_RUN` 泄露），375px 窄栏零横向溢出。

## 二、变更文件清单

- 新增：
  - `src/adapters/aistudio/tools-member-channel.ts`
  - `src/panel/views/aistudio-tools-member.ts`
  - `tests/unit/r28-aistudio-tools-member.test.ts`
  - `tests/integration/r28-aistudio-tools-member-stdio.test.ts`
  - `tests/ui/r28-aistudio-tools-member-panel.test.ts`
  - `docs/tickets/R28-issue-76.md`
- 修改（最小挂接）：
  - `src/shared/types.ts`（新增 R28 类型与 `HubSnapshot` 两个可选字段）
  - `src/adapters/aistudio/native-messaging-protocol.ts`（新增 6 个 `tools_*` 消息类型）
  - `src/adapters/aistudio/index.ts`（导出 `./tools-member-channel.js`）
  - `src/server/snapshot.ts`（初始化 `aiStudioToolsMember`、新增 `handleAiStudioToolsR28` 与文本格式化、快照挂载）
  - `src/server/mcp-server.ts`（注册 `hub_aistudio_tools_r28` 与 `hub_app_aistudio_tools_r28`）
  - `src/panel/types.ts`、`src/panel/state.ts`、`src/panel/views/aistudio-reasoning.ts`、`src/panel/main.ts`

## 三、分层验证证据

### (a) 自动化 / 离线 / 隔离 IPC 验证（全部 PASS）

| 测试集合 | 命令 | 结果 |
|---|---|---|
| R28 新增测试 | `node --import tsx --test tests/unit/r28-aistudio-tools-member.test.ts tests/integration/r28-aistudio-tools-member-stdio.test.ts tests/ui/r28-aistudio-tools-member-panel.test.ts` | **PASS（6/6）**：unit 4/4 + stdio 1/1 + Playwright UI 1/1 |
| R04 / R20 / R23 回归 | `node --import tsx --test tests/unit/r04-*.test.ts tests/unit/r20-*.test.ts tests/unit/r23-*.test.ts tests/integration/r04-*.test.ts tests/integration/r20-*.test.ts tests/integration/r23-*.test.ts tests/ui/r04-*.test.ts tests/ui/r20-*.test.ts tests/ui/r23-*.test.ts` | **PASS（18/18）** |
| V23 历史基线回归 | `node --import tsx --test tests/*/v23-*.test.ts` | **PASS（7/7）** |

- 合计通过：**31/31 PASS**（0 失败，0 跳过）。
- 重点核验覆盖：生产默认 R04/R20 阻塞、四项独立可用性矩阵、缺失引用拒充出处、JSON Schema 非法拒标成功、未批准函数与参数注入拦截（`unauthorizedExternalExecutions === 0`）、代码运行失败/超时拒标成功、失联 `outcome_unknown` 禁重投与只读对账恢复、`.strict()` 拒越权参数、右栏零字面量 `NOT_RUN` 泄露、375px 零横向溢出。

### (b) 本机只读 / 构建与宿主包校验（PASS）

- `npm run typecheck`：PASS（exit 0）。
- `npm run build`：PASS（exit 0，`panel.html` 920.6 KiB，`ai-hub-server.mjs` 5269.2 KiB，`dist/ai-hub-0.2.0.zip` 1272.1 KiB，sha256=`43ce575a9c2b8e6f...`）。
- `npm run validate:plugin`：PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，7 文件 SHA-256 核验通过）。
- `detectSensitivePatterns` 敏感信息扫描：所有新增/修改文件与本报告扫描 **0 命中**。

### (c) 真实在线 / 真实桌面 / 陌生用户（`NOT_RUN` / `BLOCKED`）

- 真实在线 `aistudio.google.com` 搜索增强、结构化 JSON、函数调用与代码执行：**`NOT_RUN`（BLOCKED by R04/R20）**。
- 真实 Chrome 扩展分发、Native Messaging 宿主注册与在线端到端回读：**`NOT_RUN`（BLOCKED）**。
- 真实 Antigravity 桌面端冷启动/重开交互与 5 位陌生用户试用：**`NOT_RUN`**。
