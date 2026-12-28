# T15（GitHub Issue #16）验收与交付记录：串联分析、四张参考图和 Colab 试跑

- **对应工单**：[Issue #16 — [T15] 串联分析、四张参考图和 Colab 试跑](https://github.com/Huanzhi0526/AntigravityAIHub/issues/16)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)，用户故事 13、20、25、28、31–38）
- **实现分支**：`feat/issue-16-t15`（隔离工作树内本地分支，未执行 `git push`）
- **多分支并行防冲突约定核实**：
  - 未修改 `src/storage/migrations.ts`（SQLite `schemaVersion` 严格保持为 `4`，零 `version: 5` 迁移号冲突）；
  - 三平台跨阶段上下文、4 图齐备无重复硬门禁与结构化交付清单独立封装于 `src/workflow/`，持久化表 `workflow_stage_contexts` 与 `workflow_deliveries` 通过 `CREATE TABLE IF NOT EXISTS` 幂等自举；
  - 未修改根目录 `HANDOFF.md`，本独立验收文档沉淀于 `docs/tickets/T15-issue-16.md`。
- **构建产物基线**：`build/plugin/`（`panel.html` 397.6 KiB、`ai-hub-server.mjs` 2343.0 KiB，零外部 `node_modules`）与 `dist/ai-hub-0.1.0.zip`（588.1 KiB，7 个白名单文件）。
- **安全与零真实消耗声明（红线核验）**：
  - 全程在隔离临时目录完成构建、严格校验与自动化测试，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）；
  - **严禁且从未登录真实 Google / Colab / Flow / AI Studio 账号，从未调用本机真实 `colab.exe` 或 `gflow` 产生任何云端算力实例或生成扣费，从未外发任何本地素材或切换到开发者付费 API**；
  - 多进程三平台串联集成与 UI 测试全部由**隔离本地假 `gflow` CLI 子进程 + 隔离本地假 `colab` CLI 子进程 + 真实 `AiStudioStore` 人工接手导入**驱动完成；使用单独设定最小预算的**真实账号三平台串联实测**严格诚实标注为 **`NOT_RUN`**。

---

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增 npm 依赖）

本次未引入任何新增第三方 npm 运行或开发依赖，完全复用已锁定依赖及 Node.js 24 原生内置能力（许可证与根目录 `THIRD_PARTY_NOTICES.md` 一致）：

| 组件 | 版本 | SPDX 许可 | 在 T15 中的复用方式 |
|---|---:|---|---|
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | 在 `src/workflow/schema.ts` 幂等自举 `workflow_stage_contexts` 与 `workflow_deliveries`，跨进程重启持久化三平台阶段上下文与最终交付清单 |
| Node.js `node:crypto` / `node:fs` / `node:path` | Node 24 内置 | MIT | 实时校验磁盘 PNG/JPEG/WebP 字节、去重 SHA-256、`realpath` 边界防越界、通过 `.part` + 长度/SHA-256 校验 + 原子改名落盘 `workflow-dataset-manifest.json` 与 `delivery-manifest.json` |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 沿用 Agent 与右侧栏共享的 `hub_plan`、`hub_submit`、`hub_handoff`、`hub_control`、`hub_jobs`、`hub_artifacts`、`hub_status` 公开工具契约与同源中文文字摘要 |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 右侧栏同源展示三平台串联进度条、4 图门禁状态、人工接手导入工作台、键盘触发对账与结构化交付清单摘要卡片 |
| `zod` | `4.6.7` | MIT | 严格 `.strict()` 校验向后兼容扩展的 `hub_handoff.dispatchMode`（`sync` / `async`）白名单入参 |

### 1.2 核心模块变更清单

- **独立工作流编排与交付清单模块（`src/workflow/`，全部新增）**：
  - `src/workflow/plan-detector.ts`：零循环依赖的三平台工作流识别器（`detectThreePlatformPlanPreview`）与专属停止条件生成器（`buildThreePlatformStopConditions`），在 `hub_plan` 零消费预检阶段显式输出跨平台三阶段链路、独立单位预算上界、4 图齐备硬门禁停止条件以及 `"允许人工接手的三平台集成验收"`（`handoff_assisted_three_platform`）层级声明。
  - `src/workflow/schema.ts`：通过 `CREATE TABLE IF NOT EXISTS` 幂等自举 `workflow_stage_contexts` 与 `workflow_deliveries`（`schemaVersion` 严格保持 `4`）。
  - `src/workflow/pipeline.ts`：
    1. **阶段 1 → 阶段 2 真实跨阶段提示词注入（`propagateAiStudioAnalysisToFlowStepsInTx`）**：AI Studio 人工导入通过四重校验的结构化结果（`characterFeatures`、`basePrompt` 与精确 `4` 条 `variations`）后，自动合成经白名单清洗的分张提示词并持久化写入下游 Flow 第 1–4 步的 `job_steps.step_spec_json`（即使第 3 张断线后冷重启进程，续跑第 4 张仍精准携带第 4 条构图差异提示词）；
    2. **阶段 2 → 阶段 3 硬性「4 张合格且不重复参考图未齐时 Colab 开机恒为 0」门禁（`evaluateAndPrepareColabUpstreamGate`）**：在预留 Colab 预算与调用 `colab new` 之前，强制校验上游全部 Flow 图片步骤均为 `completed`、磁盘真实存在且非软链接、实时通过 `inspectFlowImageBytes` 二进制可解码性与像素尺寸复核、**实时 SHA-256 严格互异（`uniqueVerifiedImages === 4`）**，以及训练检查脚本实时 SHA-256 与授权输出目录校验；任何条件不满足即硬性拦截且 **`colabNewCount === 0`**；全部通过后原子落盘脱敏 `workflow-dataset-manifest.json` 并将分析 JSON + 4 张互异参考图 + 数据集清单作为受控 `workflowStageUploads` 注入 Colab 试跑；
    3. **实时三平台上下文视图（`loadWorkflowStageContextView`）**：汇总阶段导入状态、当前互异有效图数、门禁状态与真实 Colab 实例创建次数。
  - `src/workflow/delivery-manifest.ts`：工作流到达终态（`completed` / `blocked` / `failed` / `cancelled`）或 `RELEASE_PENDING` 检查点时，自动生成、经 `detectSensitivePatterns` 零泄露核验、原子落盘 `AIHub/outputs/<jobId>/delivery-manifest.json`、登记 `job_artifacts`（`kind: "manifest"`）并持久化到 `workflow_deliveries`：
    - 逐项可打开校验的脱敏输入与磁盘产物清单（含 `diskReadable` 实时校验、像素宽高与 SHA-256）；
    - 按平台与真实单位独立追溯的预估 vs 结算 vs 估算误差（`estimationDelta`）与待核对项；
    - 明确区分人工网页接手导入步骤（`manual_handoff` + `local_counter`）与自动执行步骤（`automated`）；
    - 诚实试跑结论：仅在 Colab 成功且后端释放核实 `verified === true` 且无未决项时标为 **`"训练试跑通过"`（`smoke_trial_passed`）**，并附“不推断完整训练收敛或成品质量”边界声明；若存在 `RELEASE_PENDING` 则强制标为 `release_pending_unverified` 绝不记为成功；
    - 后端资源释放证据（自建会话、`stop` 与 `sessions` 核实释放时间戳与无关实例保留数，未开机时明确记为 `0` 次）；
    - 显式验收层级标注 **`integrationLevel: "handoff_assisted_three_platform"`（`"允许人工接手的三平台集成验收"`）**。
  - `src/workflow/index.ts`：统一导出。
- **核心引擎与适配器协同接线**：
  - `src/shared/types.ts`、`src/worker/types.ts`：向后兼容扩展 `ThreePlatformWorkflowPreviewSummary`、`WorkflowStageContextView`、`WorkflowDeliveryManifest` 与 `WorkflowStageUploadItem`。
  - `src/policy/engine.ts`：在 `previewPlan` 中附加 `workflowSummary` 并合并三平台专属停止条件。
  - `src/adapters/colab/short-job-driver.ts`：支持受控跨阶段产物 `ctx.workflowStageUploads`（经 `realpath` 严格限定在当前项目本任务安全输出目录 `<workspace>/<outputDir>/<jobId>/` 内、拒绝软链接与敏感路径并实时复核 SHA-256 后通过 `colab upload` 上传至自建会话）。
  - `src/worker/control.ts`、`src/worker/reconcile.ts`、`src/worker/engine.ts`：
    - 统一接入三平台上下文初始化、AI Studio 导入后下游 Flow 提示词注入、`runJobLoop` / `executeSinglePreparedStep` 双路径 Colab 4 图硬门禁、以及 `executeSinglePreparedStep` 的完整 `AbortController`/`activeStepHandles` 挂接与 `RELEASE_PENDING` 守卫（确保经由人工导入或对账续跑进入 Colab 运行中途取消时，同样强制执行 `stop` + 后端 `sessions` 释放核验）；
    - 终态及取消、对账收敛后自动刷新并落盘 `delivery-manifest.json`。
  - `src/server/mcp-server.ts`、`src/server/snapshot.ts`：`hub_handoff` 支持可选 `dispatchMode: "sync" | "async"`；在 `formatPlanPreviewAsText`、`formatSubmitResultAsText`、`formatJobsResultAsText`、`formatControlResultAsText`、`formatAiStudioHandoffAsText` 同源输出三平台进展、4 图门禁与最终交付清单摘要。
  - `src/panel/state.ts`、`src/panel/styles.css`、`plugin/skills/ai-hub/SKILL.md`：右侧栏「预算」页展示三平台预检摘要，「任务」页新增三平台串联进度条与最终交付清单摘要卡片（窄屏 `320px`/`375px`/`860px` 零水平溢出、全键盘可操作）。
- **自动化测试（`tests/`，新增 3 套共 9 项高覆盖率测试）**：
  - `tests/unit/workflow-three-platform.test.ts`（4 项单测）
  - `tests/integration/workflow-three-platform-stdio.test.ts`（4 项独立打包服务端 stdio 多进程 E2E 测试，驱动本地隔离假 `gflow` CLI + 假 `colab` CLI + 真实 `AiStudioStore`）
  - `tests/ui/workflow-three-platform-panel-bridge.test.ts`（本机无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 全程追踪与交付卡片测试）

---

## 2. 完整复现命令

```powershell
# 1. TypeScript 静态类型检查
npm run typecheck

# 2. 构建独立插件目录（build/plugin/）与发行压缩包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 宿主严格校验（对 build/plugin 与 dist/ai-hub-0.1.0.zip 执行 agy plugin validate --strict --json）
npm run validate:plugin

# 4. 全量自动化测试（114/114 通过，50 套件，0 失败，0 跳过；含 105 项既有测试 + 9 项 T15 新增测试）
npm test
```

---

## 3. 逐条 Acceptance Criteria 验收证据（严格分级）

### 3.1 本机只读 / 严格校验实测（PASS）

| 校验项 | 执行命令 / 检查方法 | 实测结果 |
|---|---|---|
| TypeScript 编译检查 | `npm run typecheck` | **PASS**：退出码 `0`（0 错误） |
| 独立插件目录严格校验 | `agy plugin validate build/plugin --strict --json` | **PASS**：退出码 `0`，`errors=0, warnings=0, notes=0` |
| 版本化压缩包严格校验 | `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` | **PASS**：退出码 `0`，`errors=0, warnings=0, notes=0`（7 个白名单文件） |
| 并行防冲突与脱敏扫描 | SQLite `schemaVersion` 核验 + 增量源码/测试/产物/文档脱敏扫描 | **PASS**：`src/storage/migrations.ts`（`schemaVersion === 4`）与根目录 `HANDOFF.md` 零改动；全仓增量与落盘清单敏感模式命中数 `0` |

### 3.2 模拟 / 自动化测试验证（PASS — 114/114 通过，50 套件，0 失败，0 跳过）

| Issue #16 AC | 证据分级 | 自动化测试定位与核心断言 |
|---|---|---|
| **AC1**：预览步骤依赖、分项预算与停止条件，用户可从对话或右侧栏追踪同一工作流 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/workflow-three-platform.test.ts`、`tests/integration/workflow-three-platform-stdio.test.ts`（用例 1）、`tests/ui/workflow-three-platform-panel-bridge.test.ts`：验证单次 `hub_plan` 零消费预检输出完整三平台 DAG 拓扑（`analyze_char -> gen_refs -> colab_trial`）、按平台与真实单位独立分项预算上界（AI Studio `model:gemini-2.5-pro` 次 / Flow `flow_credits` 积分 + `image_count` 4 张 / Colab `cu` + `duration_minutes`）、4 图硬门禁与验收层级停止条件（`zeroSpendAudit` 全为 `0`）；验证 `hub_submit` 创建工作流后，对话（`hub_jobs`）与右侧栏（`hub_app_poll` + 无头 Chromium iframe）实时同源追踪同一 `jobId` 及三平台阶段进展条。 |
| **AC2**：四张合格且不重复的参考图未齐时，Colab 实例创建数为零。第三张断线后不重投，核清后从缺失项恢复 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/workflow-three-platform.test.ts`（用例 1 & 2）、`tests/integration/workflow-three-platform-stdio.test.ts`（用例 1 & 2）、`tests/ui/workflow-three-platform-panel-bridge.test.ts`：在多进程独立打包服务端 + 隔离假 `gflow` CLI + 隔离假 `colab` CLI 环境中实测：① 等待 AI Studio 人工网页接手期间 **`colabNewCount === 0`**；② 导入 4 条构图差异后自动注入下游 Flow 第 1–4 步分张提示词（假 `gflow` trace 逐条核实 `--prompt` 含 4 条对应差异）；③ Flow 第 1、2 张成功、第 3 张提交后断线失联 → 前 2 张完好保留，第 3 张 `reconciling`（重投次数 = `0`），第 4 张暂停派发，此时 **`colabNewCount === 0`**；④ **真实关闭并冷重启 MCP Server 子进程**（以及右侧栏键盘触发「核对原任务」），自动通过 `media status` + `media download` 找回第 3 张原图（重投 = `0`、重生成 = `0`），仅从缺失的第 4 张续跑完成 → 4 张互异 PNG 齐备通过门禁后自动开启 Colab（`new === 1`）上传全部 4 张 PNG + `analysis-handoff-result.json` + `workflow-dataset-manifest.json` 执行试跑并核实释放；⑤ 注入与第 1 张完全相同 SHA-256 的第 4 张图（以及磁盘层面替换重复图/截断损坏图）时，门禁均硬性拦截且 **`colabNewCount === 0`**。 |
| **AC3**：预算不足或取消时只停止受影响的后续操作，保留已完成成果及回收职责 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/workflow-three-platform.test.ts`（用例 3）、`tests/integration/workflow-three-platform-stdio.test.ts`（用例 3 & 4）：① **中途预算不足止损**：第 4 张图实时报价涨至超预算（`2 -> 6`），精准拦截 `gen_refs#4`（`BUDGET_BLOCKED`），**`colabNewCount === 0`**，磁盘完好保留 AI Studio 分析 JSON 与前 3 张可解码 PNG，交付清单诚实标为 `not_started_gated`；② **Colab 运行中途取消**：AI Studio 导入 + 4 张互异 PNG 完成后进入假 Colab 延时执行，中途调用 `hub_control(cancel_job)` → 100% 保留前序分析 JSON 与全部 4 张可读 PNG，同时强制执行对自建会话的 `stop -s <aihub-...>` 与后端 `sessions` 释放核验（2 个无关实例完好保留，`unrelatedSessionsStopped === 0`），交付清单准确记录 `cancelled` 与 `allOwnedRuntimesReleasedVerified === true`。 |
| **AC4**：交付可打开的产物、按平台的用量、人工步骤、试跑状态与释放证据。明确这是允许人工接手的集成验收 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/workflow-three-platform.test.ts`（用例 1 & 4）、`tests/integration/workflow-three-platform-stdio.test.ts`（用例 1）、`tests/ui/workflow-three-platform-panel-bridge.test.ts`：逐项打开磁盘上真实落盘的 `AIHub/outputs/<jobId>/delivery-manifest.json`（文件字节 SHA-256 与 `job_artifacts.sha256`、`manifest.manifestSha256` 一致）、`analysis-handoff-result.json`（确认 `manual_handoff` 与 4 条 `variations`）、4 张真实 PNG（`inspectFlowImageBytes` 逐张验证 `96×128` 与 4 个互异 SHA-256）、`colab-short-job-result.json`（核实 `uploadedInputs` 含 4 张 PNG 与分析 JSON）；核对分平台真实单位用量与估算误差、人工 1 步 vs 自动 5 步、`"训练试跑通过"` 结论与诚实边界声明、后端释放核验证据、`RELEASE_PENDING` 场景绝不标为 `"训练试跑通过"`、明确标注 **`"允许人工接手的三平台集成验收"`（`handoff_assisted_three_platform`）**，且清单、工具摘要与日志敏感模式扫描均为 `0` 命中；无头 Chromium 实测右侧栏完整渲染交付清单卡片且 `320px`/`375px`/`860px` 全三页零水平溢出、零控制台/CSP 报错。 |
| **AC5**：提交可复现的验收记录，区分模拟、实测和未验证项。公开证据须脱敏，真实消耗须有另行设定的测试预算 | **本机只读/严格校验实测（PASS）** + **待授权实测（`NOT_RUN`）** | 全量 `npm run typecheck`、`npm run build`、`npm run validate:plugin` 与 `npm test`（**114/114 通过，50 套件，0 失败，0 跳过**）全部 PASS；脱敏静态扫描零命中；真实账号最小预算三平台串联实测与真实桌面主环境安装人工交互验收均如实标记为 **`NOT_RUN`**（见第 4 节）。 |

---

## 4. 待授权实测清单（`NOT_RUN`）与真实最小预算串联规程

| 待实测项 | 当前状态 | 说明与阻塞原因 |
|---|---|---|
| **真实账号最小预算三平台串联实测**（真实 Google AI Studio 网页人工分析导入 → 真实隔离 `gflow-cli==0.124.0` 生成 4 张低额参考图 → 真实 Windows Google Colab CLI 受监督最小短脚本试跑与官网释放对照） | **`NOT_RUN`** | 严守“严禁自行登录真实账号、严禁外发本地素材、严禁触发云端开机或生成扣费”红线；需用户单独授予独立最小测试预算（AI Studio 1 次 + Flow 4 张低额/0 积分图 + Colab CPU 极短脚本最小 CU 上限）并先完成三平台各自单平台实测基线后再执行。 |
| **真实 Antigravity 桌面 App 主环境安装与 `aux_pane` 人工交互验收** | **`NOT_RUN`** | 严守未经单独授权不修改用户日常插件配置目录（`%USERPROFILE%\.gemini\config\plugins` 与 `config.json`）红线；待在隔离测试环境获授权安装验证。 |
| **全程零人工接手的三平台自主执行验收（Issue #18 / T17）** | **`NOT_RUN`** | 属于独立后续工单 #18（T17）范围，本票严格界定为 **「允许人工接手的三平台集成验收（`handoff_assisted_three_platform`）」**，不混淆两者层级。 |

---

## 5. 未决风险与说明

1. **离线假 CLI 验证边界**：本轮端到端集成测试虽然已通过真实打包服务端进程（`ai-hub-server.mjs`）、真实多子进程 stdio/CLI 协议、真实冷重启对账与本机无头 Chromium 验证了完整状态机、4 图硬门禁、跨阶段上下文注入与原子交付清单，但外部平台采用隔离本地假 `gflow` / 假 `colab` 子进程；真实上游 `gflow-cli v0.124.0` 与 Windows `google-colab-cli` 在真实网络波动与账号风控下的表现仍待授权实测补足。
2. **主观美学与完整训练质量边界**：4 图硬门禁核验的是客观二进制可解码性、像素尺寸、文件完整性与完全去重；交付清单中的 `"训练试跑通过"` 仅证明训练集检查与试跑脚本在最小受控配置下运行通过且结果可读，不推断完整训练收敛或成品创作质量。
