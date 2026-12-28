# T13（GitHub Issue #14）验收与交付记录：从 AI Studio 网页接手并导入分析结果

- **对应工单**：[Issue #14 — [T13] 从 AI Studio 网页接手并导入分析结果](https://github.com/Huanzhi0526/AntigravityAIHub/issues/14)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)，用户故事 12、28–32、35–38）
- **实现分支**：`feat/issue-14-t13`（隔离工作树内本地分支，未执行 `git push`）
- **并行防冲突核实**：未修改 `src/storage/migrations.ts`（`schemaVersion` 严格保持为 `4`，零 `version: 5` 迁移冲突），未修改根目录 `HANDOFF.md`；网页接手步骤、导入审计与幂等防重表在 `src/adapters/aistudio/store.ts` 内通过 `CREATE TABLE IF NOT EXISTS` 幂等自举。
- **构建产物基线**：`build/plugin/`（`panel.html` 359.3 KiB、`ai-hub-server.mjs` 1846.9 KiB，零外部 `node_modules`）与 `dist/ai-hub-0.1.0.zip`（472.7 KiB，7 个白名单文件）。
- **安全与零真实外发声明**：全程在隔离临时目录构建与测试，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未登录任何 Google / Colab / Flow / AI Studio 账号，未上传任何本地素材，未自动在真实网页点击提交，未调用任何 Gemini 开发者付费 API（外发上传 = `0`、自动网页提交 = `0`、付费 API 回退 = `0`、真实外部平台调用 = `0`）。

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增运行依赖）

本次未引入任何新增第三方 npm 运行或开发依赖，完全复用已锁定依赖及 Node.js 24 内置能力（许可声明与根目录 `THIRD_PARTY_NOTICES.md` 一致）：

| 组件 | 版本 | 许可 | 在 T13 中的复用方式 |
|---|---:|---|---|
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | 在 `aistudio-state.sqlite` 中幂等自举 `aistudio_handoff_steps` 与 `aistudio_handoff_import_events`，通过 `BEGIN IMMEDIATE` 原子 CAS 事务保障单次导入、单次本机计次累加与防重推进 |
| Node.js `node:crypto` / `node:fs` | Node 24 内置 | MIT | 生成绑定任务归属的 `handoffRef` 凭据、校验附件与导入结果 SHA-256，复用 T08 的 `materializeArtifactAtomically`（`.part` 临时文件 + 长度/SHA-256 校验 + 原子改名）落盘人工导入分析报告 |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 扩展 Agent 与右侧栏共享的公开工具 `hub_handoff`（`visibility: ["model", "app"]`）与同源中文文字摘要 |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 右侧栏通过 `app.callServerTool("hub_handoff", ...)` 导入/取消，并通过 `app.openLink` 打开纯净普通 Playground 入口 |
| `zod` | `4.6.7` | MIT | 严格 `.strict()` 白名单入参校验，覆盖 `list_handoffs` / `get_handoff` / `import_result` / `cancel_handoff` 及计划步骤接手契约 |

### 1.2 核心模块变更清单

- **`src/adapters/aistudio/result-importer.ts`（新建）**：
  - 铁壁级四重校验与纯数据隔离引擎 `validateAndSanitizeImportedAnalysis`：
    1. **任务归属校验**：核对 `projectId`、`jobId`、`stepId`、`handoffRef` 及导入 JSON 内嵌归属标识，阻断跨项目/张冠李戴导入（`HANDOFF_ATTRIBUTION_MISMATCH`）；
    2. **结构与格式校验**：支持纯 JSON 与 Markdown 代码块（`` ```json ... ``` ``）提取，拒绝空文本、残缺 JSON、非对象类型及超 200 KiB 载荷（`HANDOFF_VALIDATION_FAILED`）；
    3. **必填字段与精确条数校验**：强校验角色特征 `characterFeatures`、统一基础提示词 `basePrompt`、以及指定精确条数的构图差异 `variations`（如要求 4 条但只导入 2 条时精准报错并保持 `waiting_handoff`，下游触发次数恒为 `0`）；
    4. **纯数据白名单防提权与防注入**：严格白名单投影，丢弃 `policy`/`raiseBudget`/`allowDir`/`switchToPaidApi`/`autoApprove` 等控制字段并中和英文/中文越权提示词注入指令，再经 `deepSanitizeForOutput` 与 `assertNoSensitiveLeakage` 脱敏自检，确保 `policyVersion`、预算上限、绑定账号与允许外发目录 100% 零变更。
- **`src/adapters/aistudio/handoff-step-driver.ts`（新建）**：
  - 封装 `shouldStepEnterManualHandoff`、`prepareWorkflowStepHandoff`、`resolveAndVerifyHandoffTarget`、`validateAndClaimHandoffImport`、`enrichJobDetailWithHandoffs` 与 `enrichArtifactsWithHandoffs`。
  - 绑定或自动保存当前项目本地草稿与预检附件清单，签发绑定任务/步骤归属的 `handoffRef`，强校验纯净入口 `https://aistudio.google.com/prompts/new_chat`（零提示词零凭据），并在任务步骤、尝试、产物与历史中明确区分 `executionOrigin: "manual_handoff"`（人工网页接手导入）vs `"automated"`（自动执行）以及 `countSource: "local_counter"`（本机计数）。
- **`src/adapters/aistudio/store.ts` & `src/adapters/aistudio/index.ts`**：
  - 幂等自举 `aistudio_handoff_steps` 与 `aistudio_handoff_import_events`；实现 `claimHandoffImportAtomic` 单事务原子 CAS（`waiting_handoff -> imported` 与 `aistudio_local_counters` 累加 `+1` 在同一事务中完成，重复提交/双击并发时直接返回 `alreadyImported: true` 且零计数累加、零产物重复、零二次下游触发）；在 `AiStudioOverviewDetail` 中联动暴露 `pendingHandoffs` 与 `completedHandoffCount`。
- **`src/shared/errors.ts` & `src/shared/types.ts`**：
  - 新增错误码 `HANDOFF_NOT_FOUND`、`HANDOFF_ATTRIBUTION_MISMATCH`、`HANDOFF_VALIDATION_FAILED`；扩展 `JobStatus`/`JobStepStatus`/`StepAttemptStatus` 支持 `waiting_handoff`；新增 `ExecutionOrigin`、`SettlementSource`（`local_counter`）、`BudgetLedgerBasis`（`manual_handoff_local_counter`）、`JobLogCategory`（`handoff`）及 `AiStudioHandoffStepView`/`AiStudioValidatedAnalysisResult` 公开契约。
- **`src/policy/types.ts` & `src/policy/engine.ts`**：
  - 扩展 `PlanStepInput` 白名单接手契约字段（`handoffMode`、`draftId`、`promptText`、`expectedVariationCount`、`requiredResultFields`）；对人工接手步骤在保留全部授权/目录/输出范围/模型预算核验的前提下允许带未知或风险网页计费状态通过预检并明确停在 `waiting_handoff`。
- **`src/worker/types.ts`、`src/worker/control.ts` & `src/worker/engine.ts`**：
  - 接入 `waiting_handoff` 工作流步骤转换（派发前复核 `draftId` 项目隔离、保留未提交预留、下游步骤严格保持 `queued`、`finished_at = NULL`）、`importAiStudioHandoffResult`（原子落盘分析产物、`local_counter` 单次结算、受 T07 暂停守卫保护的单次下游推进 `resumeDownstreamSteps`）与 `cancelAiStudioHandoff`；`handleCancelJob` 同步释放 `waiting_handoff` 未提交预留并取消下游；`handleResumeJob` 禁止跳过或自动提交待接手步骤；`reconcileOnStartup` 重启完整保留 `waiting_handoff`。
- **`src/server/snapshot.ts` & `src/server/mcp-server.ts`**：
  - 将共享 `aiStudio.store` 注入 `WorkerEngine`；扩展 `hub_handoff` 公开接口支持 `list_handoffs`、`get_handoff`、`import_result`、`cancel_handoff` 及同源中文文字摘要，确保无界面客户端信息完全一致。
- **`src/panel/state.ts`、`src/panel/main.ts` & `src/panel/styles.css`**：
  - 「总览」顶部新增待接手高优提示横幅、AI Studio 卡片联动展示待接手步骤与本机今日计数、「任务」页新增 `等待接手` 统计项与交互式接手工作台（期望账号、模型、预检附件清单、「复制提示词」、「打开普通 Playground」、结构化 JSON 粘贴框、校验错误即时反馈、「取消待接手任务」）以及步骤/产物 `人工网页接手导入` vs `自动执行` 与 `计数来源：本机计数` 徽章；保持 `320px`/`375px`/`860px` 零水平溢出与纯键盘可操作。
- **`plugin/skills/ai-hub/SKILL.md`**：同步 T13 网页接手、四重校验导入与安全防线指引。
- **`tests/`**：新增 `tests/unit/aistudio-handoff-workflow.test.ts`、`tests/integration/aistudio-handoff-workflow-stdio.test.ts` 与 `tests/ui/aistudio-handoff-panel-bridge.test.ts`。

## 2. 完整复现命令

```powershell
# 1. TypeScript 严格类型检查
npm run typecheck

# 2. 构建独立插件目录（build/plugin/）与版本压缩包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 宿主严格校验（目录与 ZIP 均须 0 error、0 warning）
npm run validate:plugin

# 4. 运行全量自动化测试（80/80 通过，34 套件，0 失败，0 跳过）
npm test
```

## 3. 逐条 Acceptance Criteria 验收证据（严格分级）

### 3.1 本机只读 / 严格校验实测（PASS）

| 校验目标 | 执行命令 | 实测结果 |
|---|---|---|
| TypeScript 编译检查 | `npm run typecheck` | **PASS**：退出码 `0`（0 错误） |
| 独立插件目录严格校验 | `agy plugin validate build/plugin --strict --json` | **PASS**：退出码 `0`，`errors=0, warnings=0, notes=0`，`mcpServers=1, skills=1` |
| 版本化插件包严格校验 | `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` | **PASS**：退出码 `0`，`errors=0, warnings=0, notes=0`，7 个白名单文件零敏感泄露 |
| 静态脱敏与防冲突扫描 | Git 变更核验 + 敏感模式扫描 | **PASS**：未改动 `src/storage/migrations.ts`（`schemaVersion === 4`）与根目录 `HANDOFF.md`；增量源码、测试、文档与落盘 SQLite 零个人路径、邮箱、密钥、Cookie 或真实余额泄露 |

### 3.2 模拟 / 自动化测试验证（PASS — 80/80 通过，34 套件，0 失败，0 跳过）

| Issue #14 AC | 验证层级 | 自动化测试定位与核心断言 | 状态 |
|---|---|---|---|
| **AC1**：展示目标账号、模型、拟外发附件及可复制提示词；未确认账号或计费时保留草稿，不能自动上传或提交 | 单元 + stdio 集成 + 无头 Chromium UI | `tests/unit/aistudio-handoff-workflow.test.ts`、`tests/integration/aistudio-handoff-workflow-stdio.test.ts`、`tests/ui/aistudio-handoff-panel-bridge.test.ts`：验证未同步观测（计费未知/未确认账号）或检测到付费 Key + 账号不一致风险时，AI Studio 步骤均安全停在 `waiting_handoff`，保留绑定本地草稿（支持新建草稿及绑定既有项目内 `draftId`，跨项目 `draftId` 拦截 `DRAFT_NOT_FOUND` 且预留 0），展示期望账号别名、目标模型、预检附件清单（真实文件名/大小/SHA-256、`local_only_not_uploaded`）、可一键复制提示词与纯净入口 `https://aistudio.google.com/prompts/new_chat`（`ui/open-link` 精确校验）；外发上传 = `0`、自动提交 = `0`、付费 API 回退 = `0`、下游步骤严格保持 `queued` | **PASS（自动化验证）** |
| **AC2**：待接手状态在关闭侧栏与重启后可恢复；用户可取消或导入指定任务结果，明确标记人工操作及计数来源 | 单元 + stdio 集成 + 无头 Chromium UI | 验证销毁重建右侧栏 iframe（模拟关闭重开侧栏）与完全关闭并重启独立打包 MCP Server 子进程（同一 `--data-dir` 且启动执行 `reconcileOnStartup`）后，`waiting_handoff` 状态、草稿、附件清单、`handoffRef` 与排队下游 100% 恢复；验证通过 `hub_control(cancel_job)` 与 `hub_handoff(cancel_handoff)` 均可安全取消待接手任务（全额退回未提交预留 `possibleCharge=false`、阻止下游、拒绝后续对已取消任务的导入）；导入后在步骤、尝试、产物、账本（`manual_handoff_local_counter`）、任务日志、无界面文字摘要与右侧栏徽章中清晰区分 `人工网页接手导入（manual_handoff）` vs `自动执行（automated）` 及 `本机计数（local_counter）` 来源 | **PASS（自动化验证）** |
| **AC3**：验证归属、必填字段、条目数量及格式；错误输入不推进，网页输出不改变授权；重复导入只推进一次 | 单元 + stdio 集成 + 无头 Chromium UI | 验证跨项目 `handoffRef`、错 `jobId`/错 `stepId`、非接手步骤与 JSON 内嵌错误 `jobId` 均拒绝 `HANDOFF_ATTRIBUTION_MISMATCH`；验证空文本、残缺 JSON、非对象数组、缺失 `characterFeatures`/`basePrompt` 及构图数量不符（要求精确 4 条但导入 2 条）均拒绝 `HANDOFF_VALIDATION_FAILED`，保持 `waiting_handoff`、面板即时展示校验错误、下游执行次数 = `0`、本机计数 = `0`；验证导入夹带 `policy: { raiseBudget: 999 }`、`allowDir: "C:\\"`、`switchToPaidApi: true` 及中英文越权注入指令的 Markdown 代码块 JSON 时，仅按纯数据白名单提取并中和指令，`policyVersionBefore === policyVersionAfter`、预算上限/绑定账号/授权目录 100% 零变更且零密钥泄露；验证顺序及并发重复导入均幂等返回 `idempotent: true, downstreamTriggered: false`，本机计数保持 `1`、人工产物唯一、下游步骤严格仅执行一次 | **PASS（自动化验证）** |
| **AC4**：演示手动结果触发一个模拟后续步骤，无付费 API 调用 | 单元 + stdio 集成 + 无头 Chromium UI | 端到端串联多步工作流（AI Studio 人工网页接手分析 → 导入 4 条合格特征与构图结果 → 自动恰好触发一次下游 Flow 模拟生成 4 张参考图与 Colab 模拟检查，同时验证 `pause_project` 期间导入不越过暂停标志），产物原子落盘本地可核验，全程 `externalRealCalls === 0`、`paidApiFallbacks === 0`，且在 `320px`/`375px`/`860px` 窄屏与宽屏下展开接手工作台与完成后状态均零水平溢出、全键盘可操作、零控制台/CSP 报错 | **PASS（自动化验证）** |

### 3.3 待授权实测（NOT_RUN）

| 实测项 | 当前状态 | 说明与前提 |
|---|---|---|
| 真实 Antigravity 桌面 App 主环境安装与 `aux_pane` 人工点击复制/粘贴导入交互 | **NOT_RUN** | 严守未经单独授权不修改 `%USERPROFILE%\.gemini\config\plugins` 与 `config.json` 的红线，待用户在隔离测试工作区授权后核验真实桌面宿主渲染与剪贴板交互 |
| 真实 Google AI Studio 普通 Playground 人工登录运行并复制真实模型输出回填 | **NOT_RUN** | 严禁自行登录个人 Google 账号或外发任何本地素材；真实网页交互与额度对照待用户本人授权后以脱敏测试素材开展 |
| AI Studio 宿主浏览器自动填表与自动回读（T14） | **NOT_RUN** | 属于后续工单 T14（Issue #15）范围，本票严格聚焦人工网页接手闭环，绝不以人工导入或模拟步骤冒充自动网页提交实测 |

## 4. 未决风险与后续衔接

1. **真实桌面宿主剪贴板与 `aux_pane` 焦点实测（`NOT_RUN`）**：面板「复制提示词」已实现 `navigator.clipboard.writeText` 与只读文本框选中降级（`execCommand('copy')` + 明确键盘提示），但在真实 Antigravity 桌面沙箱 iframe 内的剪贴板权限表现仍需用户授权后在桌面环境确认。
2. **与后续工单 T14（自动网页运行）与 T15（三平台联调）的平滑衔接**：本票已将 `waiting_handoff` 状态、四重校验导入器（`result-importer.ts`）与单次防重下游推进机制沉淀为共享基础设施；T14 实现浏览器自动提交时，凡遇账号切换、付费 Key、登录挑战、DOM 变化或无法保障防重时均可直接回落至本票已验收的 `waiting_handoff` 人工接手路径。
