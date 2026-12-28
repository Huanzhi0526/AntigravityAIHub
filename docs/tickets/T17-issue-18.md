# T17（GitHub Issue #18）验收与交付记录：验证预算内无需人工接手的三平台工作流

- **对应工单**：[Issue #18 — [T17] 验证预算内无需人工接手的三平台工作流](https://github.com/Huanzhi0526/AntigravityAIHub/issues/18)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)，用户故事 13–18、20–22、25–27、30、32–38）
- **实现分支**：`feat/issue-18-t17`（隔离 Git Worktree 本地分支，基于 17/18 全量主干创建，严禁 `git push`）
- **数据库与文档防冲突核实**：
  - 未修改 `src/storage/migrations.ts`（正式主 SQLite `schemaVersion` 严格保持为 `4`，零迁移号冲突）；三平台工作流上下文与最终交付清单沿用 `src/workflow/schema.ts` 的 `CREATE TABLE IF NOT EXISTS` 幂等自举表；
  - 未修改根目录 `HANDOFF.md`（留待主干合入时统一汇总），独立脱敏验收报告沉淀于本文档。
- **构建产物基线**：
  - 独立插件目录：`build/plugin/`（`bin/ai-hub-server.mjs` 2946.4 KiB、`bin/panel.html` 434.5 KiB，零外部 `node_modules`）
  - 确定性发行包：`dist/ai-hub-0.1.0.zip`（715.9 KiB，7 个白名单文件，确定性 `sha256=d61f67a9094894ecc6a3454370d1cbe4a982c353fcbfdcb62987532fb7b0eb28`）与 `dist/ai-hub-0.1.0.manifest.json`
- **绝对安全与诚实分级红线声明（Issue #18 AC3 & AC4）**：
  - 全程未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）；
  - **严禁且从未登录任何真实 Google / Colab / Flow / AI Studio 账号，从未连接真实在线 `aistudio.google.com`，从未调用本机真实 `colab.exe` 或 `gflow` 产生任何云端实例或生成扣费，从未外发任何本地素材或切换到开发者付费 API**；
  - **默认生产安全关闭**：默认打包服务中 `AI_HUB_TEST_LOOPBACK_PLAYGROUND_BRIDGE_URL` 未配置，`bridge` 严格为 `null`（`autoRunEnabled === false`、`capabilityLevel === "handoff_required"`、`liveOnlinePlaygroundVerified === false`）；仅限多进程离线集成测试使用的本地桥接硬锁定 `http://127.0.0.1:<port>` 且永久标为 `kind: "local_mock_chromium"` / `liveOnlineVerified: false`；
  - **绝不混淆模拟验证与真实在线终验**：本轮已 100% 跑通 **受控本地多进程零人工接手三平台闭环**（`127.0.0.1` 离线模拟 Playground DOM + 假 `gflow` CLI 子进程 + 假 `colab` CLI 子进程），但因当前尚未授予独立真实测试预算且未执行三平台真实在线最小闭环实测，**`realOnlineAutonomousVerified` 由硬代码门禁严格锁定为 `false`（`NOT_RUN`）**，交付清单、文字摘要与右侧栏界面均明确列出 4 项具体缺失条件，**绝不勾选“真实三平台自主执行通过”**！

---

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增第三方依赖）

本次未引入任何新增第三方 npm 运行或开发依赖，100% 复用项目已锁定依赖及 Node.js 24 原生内置模块（与根目录 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) 一致）：

| 组件 | 锁定版本 | SPDX 许可 | 在 T17 中的复用方式 |
|---|---:|---|---|
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | 持久化三平台工作流状态、跨阶段自动注入提示词、原子预算预留/单次结算与跨重启对账恢复（`schemaVersion` 保持 `4`） |
| Node.js `node:http` / `node:crypto` / `node:fs` | Node 24 内置 | MIT | `LoopbackHttpPlaygroundBridge` 严格锁定 `127.0.0.1` 本地测试通信；逐文件实时 SHA-256 核验与 `.part` 原子落盘 `delivery-manifest.json` |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 沿用 Agent 与右侧栏共享的公开任务接口（`hub_open`/`hub_status`/`hub_plan`/`hub_submit`/`hub_control`/`hub_jobs`/`hub_artifacts`/`hub_handoff`/`hub_diagnostics`）与同源中文文字摘要 |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 单文件右侧栏三页同源呈现双层自主裁决徽标、交付清单裁决区、降级管理版提示与四项真实自主硬门槛清单 |
| `playwright-core`（仅开发/测试依赖） | `1.66.1` | Apache-2.0 | 仅在自动化集成与 UI 测试中驱动本机无头 Chromium 访问 `127.0.0.1` 离线模拟 Playground DOM 与严格默认 CSP 面板，硬阻断所有非 `127.0.0.1` 网络请求，不随插件包分发 |

### 1.2 核心模块变更清单

- **硬件级诚实双层终验裁决引擎（`src/workflow/autonomy-verdict.ts`，新建）**：
  - 定义并实现 `AutonomyVerificationVerdict` 与 `evaluateAutonomyVerificationVerdict` / `buildHubLevelAutonomyVerdict` / `detectLocalMockOrFakeCliSignals`：
    1. **执行层级判定（`integrationLevel`）**：仅当三平台步骤在单次提交后全部以 `executionOrigin === "automated"`（`manualHandoffStepCount === 0`）无逐步审批完成、4 图互异门禁通过、全部自建算力经后端 `sessions` 证实释放且 `paidApiFallbacks === 0` 时，才标为 `"zero_handoff_autonomous_three_platform"`（`controlledAutomatedSuitePassed: true`）；任一步触发人工网页接手（`manualHandoffStepCount > 0` 或 `fallback_handoff`）即自动显式降级为 `"handoff_assisted_three_platform"`（`downgradedToManagementEdition: true`），管理版全功能正常可用且 `paidApiFallbacks === 0`。
    2. **不可伪造的真实在线自主硬门禁（`realOnlineAutonomousVerified`）**：必须同时核实 ① 独立用户授权的非示例真实测试预算（`independent_test_budget`）、② 真实在线 `https://aistudio.google.com` 最小闭环（`aistudio_real_online_loop`，硬拒 `127.0.0.1`/`local_mock_chromium`/`test_double`）、③ 真实在线 `gflow-cli` 最小闭环（`flow_real_online_loop`，硬拒假 CLI 脚本）、④ 真实在线 Colab 云端算力创建与释放最小闭环（`colab_real_online_loop`，硬拒假 CLI）。任何在模拟环境企图勾选或篡改落盘 JSON 宣称真实自主通过的行为均被硬拦截（`realOnlineAutonomousVerified = false`、`forgedRealClaimRejected = true`），并完整输出 `realAutonomyBlockers`。
- **受控 `127.0.0.1` 本地多进程测试桥接（`src/adapters/aistudio/loopback-http-bridge.ts`，新建）**：
  - `assertStrictLoopbackBridgeUrl` 硬锁定仅允许 `http://127.0.0.1:<port>/...`（拒绝 `https:`、外部域名、`localhost`、`0.0.0.0`、LAN IP 与带凭据 URL）；
  - `createLoopbackPlaygroundBridgeFromEnv` 在生产默认环境（未设测试环境变量）恒返回 `null`，保持 `autoRunEnabled = false` 与 `handoff_required`；
  - `LoopbackHttpPlaygroundBridge` 永久锁定 `kind = "local_mock_chromium"` 与 `liveOnlineVerified = false`，在触发 `/submit` 点击前先执行 `onBeforeClickSubmit()` 落盘原子提交锁与预发送对账记录，并在重启对账阶段只读调用 `/lookup` 回读原结果（零二次点击）。
- **零人工接手三平台自动贯通加固（`src/workflow/{plan-detector,pipeline,delivery-manifest,index}.ts`、`src/adapters/aistudio/auto-playground-driver.ts`、`src/adapters/flow/image-driver.ts`、`src/worker/{types,engine,reconcile}.ts`、`src/server/{index,snapshot}.ts`）**：
  - `AiStudioAutoPlaygroundDriver` 在正常自动回读与冷重启对账找回时均返回 `validatedAnalysisResult`；
  - `WorkerEngine` 新增 `propagateAiStudioAutoAnalysisIfApplicable`，在 `runJobLoop`、`executeSinglePreparedStep` 及 `reconcile.ts`（`lookupRes.state === "found_succeeded"`）三条路径自动将 4 条 `variations` 与 `basePrompt` 写入下游 Flow 第 1..4 步的 `step_spec_json`，并在循环每步派发前实时重读 SQLite 最新 `step_spec_json`，实现单次 `hub_submit` 零人工干预无缝贯通全三平台；
  - 在 `fallback_to_handoff` 路径自动记录 `markWorkflowDowngradedToManagementInTx`；
  - `FlowImageStepDriver.quoteStep` 补齐 Flow 会话账号不一致检测（`ACCOUNT_MISMATCH`），与 AI Studio / Colab 共同构成三平台全链路账号切换拦截；
  - `delivery-manifest.ts` 兼容 Colab 短/长任务释放证据，生成带 `autonomyVerdict` 的脱敏原子交付清单 `AIHub/outputs/<jobId>/delivery-manifest.json`。
- **右侧栏与能力矩阵升级（`src/shared/types.ts`、`src/lifecycle/{capabilities,uninstall-guard}.ts`、`src/panel/{state.ts,styles.css}`、`plugin/skills/ai-hub/SKILL.md`）**：
  - 「总览」页新增 `overview-autonomy-status-card` 自主状态与诚实双层核验徽标；
  - 「任务」页进度条准确区分自动分析 vs 人工导入，展示降级管理版提示，交付清单卡片展示 `delivery-autonomy-verdict` 双层裁决与 4 项真实缺失条件；
  - 「预算」页能力矩阵新增 `budget-real-autonomy-verdict` 真实在线三平台自主四项硬门槛清单（全部清晰显示 `[未勾选 / NOT_RUN]`）。
- **新增自动化测试（3 套共 9 项测试）**：
  - `tests/unit/workflow-zero-handoff-autonomy.test.ts`（4 项单测）
  - `tests/integration/workflow-zero-handoff-e2e-stdio.test.ts`（4 项多进程独立打包服务端 + 真实无头 Chromium + 假 `gflow` CLI + 假 `colab` CLI 端到端集成测试）
  - `tests/ui/workflow-zero-handoff-panel-bridge.test.ts`（1 项真实无头 Chromium + 严格默认 CSP + SEP-1865 桥接 UI 测试）

---

## 2. 完整复现命令

```powershell
# 1. TypeScript 静态类型检查
npm run typecheck

# 2. 连续两次确定性构建（验证 dist/ai-hub-0.1.0.zip 字节级 SHA-256 一致）
npm run build

# 3. 宿主严格校验（对 build/plugin 与 dist/ai-hub-0.1.0.zip 执行 agy plugin validate --strict --json）
npm run validate:plugin

# 4. 生命周期包完整性与脱敏核验
node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip

# 5. 全量自动化测试（既有 149 项 + T17 新增 9 项 = 158 项全部通过，0 失败，0 跳过）
npm test
```

---

## 3. 逐条 Acceptance Criteria 分级验收证据（严格区分三类证据）

### 3.1 本机只读 / 严格校验实测（PASS）

| 校验项 | 执行命令 / 检查方法 | 实测结果 |
|---|---|---|
| TypeScript 编译检查 | `npm run typecheck` | **PASS**：退出码 `0`（0 错误） |
| 确定性重复打包 | 连续两次 `npm run build` 比对 SHA-256 | **PASS**：两次产出的 `dist/ai-hub-0.1.0.zip`（715.9 KiB，7 个白名单文件）SHA-256 完全一致（`d61f67a9094894ecc6a3454370d1cbe4a982c353fcbfdcb62987532fb7b0eb28`） |
| 独立插件目录严格校验 | `agy plugin validate build/plugin --strict --json` | **PASS**：退出码 `0`，`errors=0, warnings=0, notes=0` |
| 版本化压缩包严格校验 | `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` | **PASS**：退出码 `0`，`errors=0, warnings=0, notes=0` |
| 生命周期包完整性与脱敏校验 | `node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip` | **PASS**：`valid: true`、`fileCount: 7`、`sensitiveHits: 0`、`errors: []` |
| 并行防冲突与全仓脱敏扫描 | 核验 `src/storage/migrations.ts`（`schemaVersion === 4`）与静态敏感扫描 | **PASS**：`migrations.ts` 与根目录 `HANDOFF.md` 零改动；全仓源码、测试、打包产物与本文档脱敏扫描命中数 `0` |

### 3.2 模拟 / 自动化测试验证（PASS — 全量 158/158 通过，68 套件，0 失败，0 跳过，133.4s）

| Issue #18 AC | 证据分级 | 自动化测试定位与核心断言 |
|---|---|---|
| **AC1**：已授权且各能力通过检查时，可自动完成分析、生成、试跑、结果归档和资源释放，无逐步审批。产物与分项扣用可追溯 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/workflow-zero-handoff-autonomy.test.ts`（AC1）+ `tests/integration/workflow-zero-handoff-e2e-stdio.test.ts`（AC1+AC4）：<br>1. 单次 `hub_plan` 零消费预检 → 单次 `hub_submit` 全程零人工接手、零逐步审批，串联真实无头 Chromium（`127.0.0.1` 离线模拟 Playground DOM）+ 假 `gflow` CLI 子进程 + 假 `colab` CLI 子进程；<br>2. 全部 6 步均 `executionOrigin === "automated"`、`manualHandoffStepCount === 0`；AI Studio 夹带提权 JSON 被四重校验剥离（`policyVersion` 零变化），4 条 `variations` 自动注入 Flow 第 1..4 步（假 `gflow` trace 逐条核实 `--prompt` 与 Hub `--max-credits`）；<br>3. 4 张互异有效 PNG 通过二进制解码/尺寸/去重门禁后开启 Colab（`new === 1`），上传 4 张 PNG + `analysis-auto-result.json` + `workflow-dataset-manifest.json`，试跑并核实后端 `sessions` 释放（2 个无关实例完好保留）；<br>4. 磁盘逐项打开全部产物（含 `delivery-manifest.json`）字节 SHA-256 精确匹配，三平台分真实单位（AI Studio 按模型次数 `local_counter`、Flow 积分池 + 4 张图片次数、Colab CU 与时长）预留与单次结算 100% 可追溯。 |
| **AC2**：注入账号切换、超预算、回执丢失及宿主重启，验证暂停、原任务恢复与无重复开机或生成 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/workflow-zero-handoff-autonomy.test.ts`（AC2）+ `tests/integration/workflow-zero-handoff-e2e-stdio.test.ts`（AC2 三重冷重启 + AC2 extra）：<br>1. **账号切换**：AI Studio 提交前换号零提交降级 `waiting_handoff`（`ACCOUNT_MISMATCH`）；AI Studio 完成后 Flow 换号与 Colab `whoami` 换号均精准拦截（`ACCOUNT_MISMATCH`），保留已完成产物且 `colabNewCount === 0`；<br>2. **超预算**：第 3 张图报价涨至超预算立即拦截（`BUDGET_BLOCKED`），保留前 2 张图与分析结果，`colabNewCount === 0`；<br>3. **回执丢失 + 三重真实进程冷重启**：在单次三平台任务中连续注入 AI Studio 点击后失联（杀进程重启 #1）→ Flow 第 3 张生图失联（杀进程重启 #2）→ Colab `RELEASE_PENDING`（杀进程重启 #3），4 个独立 OS 服务端进程依次由 `reconcileOnStartup` 先查远端再恢复，全程统计严格满足 **`aiStudioSubmitClicks === 1`、`flowGenerateCount === 4`、`colabNewCount === 1`、`colabExecCount === 1`**，零重复开机、零重复生图、零双倍扣费；<br>4. **宿主退出**：单元 `handleHostExiting` 与独立打包服务端真实 stdio EOF 关闭均立即停派剩余步骤并安全回收，重启恢复后零重复执行。 |
| **AC3**：若任一步需人工接手则明确降级，管理版仍可使用。禁止自动换付费渠道或把模拟结果标成实测 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/workflow-zero-handoff-autonomy.test.ts`（AC3）+ `tests/integration/workflow-zero-handoff-e2e-stdio.test.ts`（AC3）：<br>1. 生产默认启动（不传测试 loopback 环境变量）严格保持 `bridge = null`、`autoRunEnabled === false`、`capabilityLevel === "handoff_required"`、`liveOnlinePlaygroundVerified === false`；<br>2. 无论是默认无桥接、还是真实 Chromium 提交前 `#billing-badge` 突变为 Paid API Key（`BILLING_RISK_BLOCKED`）或切换账号（`ACCOUNT_MISMATCH`），均以 `submitClickCount === 0`、`paidApiFallbacks === 0` 无损降级至 `waiting_handoff`，并明确标注 `downgradedToManagementEdition === true`；<br>3. 经由管理版 `hub_handoff(import_result)` 导入分析结果后顺利跑完 Flow × 4 与 Colab 试跑，最终清单诚实标为 `integrationLevel: "handoff_assisted_three_platform"`、`manualStepsCount === 1`、`controlledAutomatedSuitePassed === false`、`realOnlineAutonomousVerified === false`、`paidApiFallbacks === 0`。 |
| **AC4**：真实自主验收必须有独立测试预算和三平台最小闭环证据。缺少条件时报告具体阻塞，不勾选真实自主通过 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/workflow-zero-handoff-autonomy.test.ts`（AC4）+ `tests/integration/workflow-zero-handoff-e2e-stdio.test.ts`（AC1+AC4）+ `tests/ui/workflow-zero-handoff-panel-bridge.test.ts`：<br>1. 验证 `assertStrictLoopbackBridgeUrl` 硬拒任何非 `http://127.0.0.1:<port>` 地址（含 `https://aistudio.google.com`、`localhost`、`0.0.0.0`、LAN IP）；<br>2. 验证 `AutonomyVerificationVerdict` 硬代码门禁：在无独立真实测试预算与假 CLI / `127.0.0.1` 离线 DOM 环境下（以及主动注入伪造标记或篡改落盘 JSON `realOnlineAutonomousVerified: true` 时），`realOnlineAutonomousVerified` 恒为 `false`、`forgedRealClaimRejected === true` 并完整列出全部 4 项具体缺失条件（`independent_test_budget`、`aistudio_real_online_loop`、`flow_real_online_loop`、`colab_real_online_loop`）；<br>3. 无头 Chromium + 严格默认 CSP + SEP-1865 桥接实测右侧栏「总览」自主徽标、「任务」交付清单裁决区与降级提示、「预算」四项硬门槛清单均醒目显示 **`未通过 / NOT_RUN`** 且绝不勾选真实自主通过；纯键盘切页与 `320px`/`375px`/`860px` 全三页零水平溢出、零控制台/CSP 报错。 |
| **AC5**：提交可复现的验收记录，区分模拟、实测和未验证项。公开证据须脱敏，真实消耗须有另行设定的测试预算 | **本机只读/严格校验实测（PASS）** + **自动化测试验证（PASS）** + **待授权实测（`NOT_RUN`）** | `npm run typecheck`、`npm run build`（确定性 SHA-256）、`npm run validate:plugin`、`node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip`、`npm test` 全部 0 error / 0 warning / 0 skip；脱敏扫描 0 命中；真实在线三平台自主终验与真实桌面主环境安装严格标为 **`NOT_RUN`**。 |

---

## 4. 待授权实测清单（`NOT_RUN`）与真实在线三平台最小闭环终验检查表

> **硬性声明**：以下 5 项均处于 **`NOT_RUN`** 状态。在用户单独审批独立真实测试预算并完成以下三平台真实在线最小闭环之前，**严禁勾选「真实三平台自主执行通过」**。

| 待实测项 | 当前状态 | 具体阻塞原因 |
|---|---|---|
| **前置门槛 1：独立授权的真实测试预算记录（`independent_test_budget`）** | **`NOT_RUN`** | 严禁沿用方案或测试中的示例数字；须由用户本人在右侧栏「预算」页为独立测试项目单独设定小额真实预算并确认生效。 |
| **前置门槛 2：AI Studio 真实在线 `https://aistudio.google.com` 最小闭环（`aistudio_real_online_loop`）** | **`NOT_RUN`** | 严禁自行登录个人 Google 账号；需用户授权后在真实宿主浏览器核实普通非付费会话 DOM 控件、付费徽标识别、单次提交与自动回读（绝不以 `127.0.0.1` 模拟 DOM 或人工导入替代）。 |
| **前置门槛 3：Flow 真实在线 `gflow-cli v0.124.0` 最小闭环（`flow_real_online_loop`）** | **`NOT_RUN`** | 严禁自行登录与消费积分；需隔离安装真实 `gflow-cli==0.124.0`，完成真实按张核价生图、下载核验并与 Flow 官方活动页逐项核对扣用（绝不以假 CLI 替代）。 |
| **前置门槛 4：Colab 真实在线云端算力创建与释放最小闭环（`colab_real_online_loop`）** | **`NOT_RUN`** | 严禁在未获授权下创建云端实例；需在 Windows 上使用真实 `google-colab-cli` 完成最小 CPU 短脚本开机、上传、运行、取回、`stop` 与后端 `sessions` 释放核验，并核准 `windowsExecutionVerified`（绝不以假 CLI 替代）。 |
| **真实 Antigravity 桌面 App 主环境加载与单次无逐步审批真实串联实测** | **`NOT_RUN`** | 严守未经单独授权不修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json` 红线；需在上述四项单平台门槛全部通过后，在真实桌面 App 中运行一次无逐步审批的小额真实三平台工作流并留存脱敏交付清单。 |

### 获得独立真实测试预算后的三平台最小在线闭环终验检查表（操作规程）

- [ ] **Step 0 — 独立隔离测试项目与小额真实测试预算**：新建专用测试项目，由本人在右侧栏「预算」页核准独立最小测试预算（如 AI Studio `gemini-2.5-pro` 上限 `2` 次/日、Flow 允许每日 Flow 积分池最小小额上限与 `image_count=4`、Colab 仅允许 `cpu` 硬件最小 CU 上限与 `maxConcurrentRuntimes=1`），确认 `paidApiFallbackBlocked=true`、`unauthorizedAiCreditsBlocked=true`。
- [ ] **Step 1 — 单平台真实最小闭环基线**：
  - [ ] AI Studio：在真实已登录普通非付费 `https://aistudio.google.com/prompts/new_chat` 会话核实账号别名与非付费状态，完成 1 次受控小样本分析回读并验证付费 Key 风险阻断；
  - [ ] Flow：使用隔离 `gflow-cli==0.124.0` 先完成 1 张最小核价生图并对照 Flow 官方活动页核实积分来源与张数扣用；
  - [ ] Colab：在 Windows 上使用真实 `colab` CLI 完成 1 次最小 CPU 短脚本受监督校准，核对输出 SHA-256、`usage` 扣用与后端 `sessions` 彻底释放，随后由本人确认启用 `windowsExecutionVerified`。
- [ ] **Step 2 — 单次交代无逐步审批的真实三平台串联终验**：
  - [ ] 调用 `hub_plan` 核对三平台 DAG、分单位上界与停止条件（零消费）；
  - [ ] 单次调用 `hub_submit`，确认全程无逐步审批、无人工接手（`manualHandoffStepCount === 0`）、4 图未齐前 Colab 开机为 `0`、4 图齐备后 Colab 完成试跑并经后端 `sessions` 核实释放（无关实例完好）；
  - [ ] 核对磁盘 `AIHub/outputs/<jobId>/delivery-manifest.json` 逐项可打开产物、各平台官网活动页扣用一致、`paidApiFallbacks === 0`、零敏感信息泄露，并归档脱敏验收证据后方可更新真实在线自主状态。

---

## 5. 未决风险与说明

1. **真实外网平台波动与 DOM 漂移风险**：本票已完成协议级、多进程子进程级与本地 `127.0.0.1` 真实 Chromium DOM 级的全量闭环与故障注入验证，但真实在线 `aistudio.google.com` 页面改版、Google Flow 非官方 CLI 接口变更或 Windows `google-colab-cli` 云端网络波动仍需通过上述实测清单验证；若真实运行中任一步骤受阻，Fail-Closed 机制将自动零提交降级至管理版（`handoff_assisted_three_platform`，`paidApiFallbacks === 0`）保障可用性。
2. **主干合入与总交接同步**：本文档仅沉淀于 `docs/tickets/T17-issue-18.md`，根目录 `HANDOFF.md` 与 `AGENTS.md` 将在合入 `main` 分支执行全项目 18/18 总回归时统一更新。
