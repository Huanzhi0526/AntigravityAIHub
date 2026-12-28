# T14（GitHub Issue #15）验收与交付记录：在可核实的 Playground 会话中自动运行分析

- **对应工单**：[Issue #15 — [T14] 在可核实的 Playground 会话中自动运行分析](https://github.com/Huanzhi0526/AntigravityAIHub/issues/15)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)，用户故事 13、18、28–31、36–38）
- **实现分支**：`feat/issue-15-t14`（隔离工作树内本地分支，严禁 `git push`）
- **并行防冲突核实**：未修改 `src/storage/migrations.ts`（`schemaVersion` 严格保持为 `4`，零 `version: 5` 迁移冲突），未修改根目录 `HANDOFF.md`；一次性步骤许可与审计轨迹表在 `src/adapters/aistudio/store.ts` 内通过 `CREATE TABLE IF NOT EXISTS aistudio_step_permits` / `aistudio_step_permit_events` 幂等自举。
- **构建产物基线**：`build/plugin/`（`panel.html` 396.9 KiB、`ai-hub-server.mjs` 2422.5 KiB，零外部 `node_modules`）与 `dist/ai-hub-0.1.0.zip`（596.0 KiB，7 个白名单文件）。
- **安全与诚实分级红线声明**：
  - 全程在隔离临时目录构建与测试，未修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）。
  - 严禁且未连接或登录任何真实 `aistudio.google.com` Google 账号，未外发任何本地素材，未调用任何 Gemini 开发者付费 API（真实外发上传 = `0`、真实在线提交 = `0`、开发者付费 API 回退 = `0`）。
  - **默认安全关闭**：在默认打包服务中未接入经核实的真实在线宿主浏览器桥接（`bridge = null`），AI Studio 能力级别诚实保持 **`handoff_required`（需网页接手）**，且 `liveOnlinePlaygroundVerified` 恒为 `false`，所有自动分析步骤在默认状态下均以 `0` 提交次数无损回落至 T13 人工网页接手；绝不以人工导入或本地离线模拟页面冒充真实在线 Playground 实测。

---

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增运行依赖）

本次未引入任何新增第三方 npm 运行或开发依赖，完全复用已锁定依赖与 Node.js 24 内置能力（许可清单与根目录 `THIRD_PARTY_NOTICES.md` 一致）：

| 组件 | 版本 | 许可 | 在 T14 中的复用方式 |
|---|---:|---|---|
| Node.js `node:sqlite`（`DatabaseSync`） | Node 24 内置 | MIT | 在独立库 `aistudio-state.sqlite` 内幂等自举 `aistudio_step_permits` 与 `aistudio_step_permit_events`，通过 `BEGIN IMMEDIATE` 原子 CAS 实现单次消费提交锁、双阶段复查落库与自动回读单次 `local_counter` 累加 |
| Node.js `node:crypto` / `node:fs` | Node 24 内置 | MIT | 生成高熵一次性 `permitNonce` 与 `antiDuplicateLockKey`、计算账号别名指纹与逐文件实时 SHA-256（防 TOCTOU 篡改）、复用 T08 `materializeArtifactAtomically`（`.part` + 长度/SHA-256 + `renameSync`）原子落盘分析产物 |
| `@modelcontextprotocol/server` | `2.6.0` | Apache-2.0 | 扩展 Agent 与右侧栏共享的公开工具 `hub_handoff`（`visibility: ["model", "app"]`）支持一次性许可全生命周期协议与同源中文摘要 |
| `@modelcontextprotocol/ext-apps` | `2.2.0` | MIT | 单文件右侧栏展示能力等级、一次性许可状态、降级转人工原因、失联防重交强警告以及 `自动网页分析` vs `人工网页接手导入` 来源徽章 |
| `zod` | `4.6.7` | MIT | 严格 `.strict()` 白名单入参校验，覆盖 T14 新增 `hub_handoff` 协议动作与 `executionChannel: "playground_auto"` |
| `playwright-core`（仅开发/测试依赖） | `1.66.1` | Apache-2.0 | 仅在自动化集成/UI 测试中驱动本机无头 Chrome/Edge 操作纯本地 `127.0.0.1` 离线模拟 Playground HTML 页面与严格 CSP 面板，绝不随插件包分发，且硬锁定 loopback 禁止外连真实网页 |

### 1.2 核心模块变更清单

- **`src/adapters/aistudio/step-permit.ts`（新建）**：
  - 实现绑定四要素的一次性步骤许可签发（`issueOneTimeStepPermit`）：① 期望账号别名与 SHA-256 指纹、② 目标模型 ID、③ 已核准本地附件清单（`pathFingerprint` + 逐文件 SHA-256 与集合摘要，SQLite 不存明文个人本机路径）、④ 单步单次配额与高熵 `permitNonce`。
  - 实现上传前（`pre_upload`）与提交前（`pre_submit`）双阶段强制复查门禁（`verifyStepPermitGate`）：逐项核查许可完整性/未过期/单次配额、自动能力开关与防重复提交锁、最新策略授权版本与绑定账号、实时网页观测（**必须精确为 `free_tier_verified`**，`paid_key_detected` 与 `billing_unknown` 一律拦截；拦截账号切换、登录/人机验证挑战、页面 DOM 改版/非普通 Playground 模式、提交前模型漂移）、附件实时 TOCTOU SHA-256 与白名单、以及本机按模型每日/单任务次数上限。任一失败即原子作废许可为 `fallback_handoff`（提交次数 `0`、付费 API 回退 `0`）。
- **`src/adapters/aistudio/auto-playground-driver.ts`（新建）**：
  - 定义可插拔宿主浏览器执行器协议 `PlaygroundAutomationBridge` 与驱动 `AiStudioAutoPlaygroundDriver`（实现 `StepExecutionDriver`，挂入 `CompositeStepDriver` 的 `drivers.aistudio`）。
  - 在真正点击提交前通过 `onBeforeClickSubmit` 回调原子锁定 `submitting`（消费单次配额）并同步持久化 `reconcile_attempt_records`；点击提交前任何异常均返回 `outcome: "fallback_to_handoff"` 无损转为 T13 `waiting_handoff`；点击提交后断线/超时/回读校验失败均转入 `reconciling`（`SUBMISSION_UNKNOWN` / `HANDOFF_VALIDATION_FAILED`）严禁退回 `waiting_handoff` 盲目重交；回读通过 T13 同源 `validateAndSanitizeImportedAnalysis` 四重校验与纯数据防注入后，单次累加 `local_counter`、记录精确完成时间及 `executionOrigin: "automated"` + `verificationSource: "playground_auto_verified"`（对账找回记 `"playground_auto_reconciled"`）；实现只读 `lookupRemoteAttempt` 供重启对账找回原结果（零二次提交）。
- **`src/adapters/aistudio/store.ts`、`handoff-step-driver.ts` & `index.ts`**：
  - 幂等自举 `aistudio_step_permits` 与 `aistudio_step_permit_events`；保护活跃/对账中许可绑定的草稿不被历史清理误删；升级 `enrichJobDetailWithHandoffs` 与 `enrichArtifactsWithHandoffs` 在步骤、尝试、产物与历史中清晰区分 `自动网页分析（automated / playground_auto_verified | playground_auto_reconciled）` 与 `人工网页接手导入（manual_handoff）`；在 `AiStudioAdapter` 暴露诚实 `automationCapability`（默认安全关闭，`capabilityLevel` 保持 `handoff_required`，`liveOnlinePlaygroundVerified: false`）。
- **`src/shared/errors.ts`、`src/shared/types.ts`、`src/policy/types.ts`、`src/policy/engine.ts`**：
  - 新增错误码 `PERMIT_INVALID`、`AUTO_RUN_UNAVAILABLE`；扩展 `AiStudioStepPermitView`、`AiStudioAutomationCapabilitySummary`、`AiStudioVerificationSource`、`BudgetLedgerBasis`（`playground_auto_local_counter`）及 `PlanStepInput.executionChannel`（`"playground_auto"`）。
- **`src/worker/types.ts`、`composite-driver.ts`、`control.ts`、`reconcile.ts` & `engine.ts`**：
  - `CompositeStepDriver` 支持 `aistudio` 自动驱动与重启对账路由；`WorkerEngine` 支持 `fallback_to_handoff` 原地保留预留无损转 T13 `waiting_handoff`、自动回读单次结算与下游推进，以及 6 个公开协议方法（`issueAiStudioAutoPermit`、`verifyAiStudioAutoPermitGate`、`markAiStudioAutoPermitSubmitting`、`reportAiStudioAutoDisconnect`、`completeAiStudioAutoReadback`、`listAiStudioAutoPermits`）。
- **`src/server/index.ts`、`snapshot.ts`、`mcp-server.ts` & `plugin/skills/ai-hub/SKILL.md`**：
  - 服务端默认挂入 `AiStudioAutoPlaygroundDriver({ bridge: null })`（默认安全关闭）；扩展 `hub_handoff` 公开工具支持 7 个 T14 一次性许可协议动作（`issue_step_permit`、`verify_permit_gate`、`mark_permit_submitting`、`report_auto_disconnect`、`complete_auto_readback`、`reconcile_auto_result`、`list_permits`）与同源中文文字摘要。
- **`src/panel/state.ts` & `src/panel/styles.css`**：
  - 升级 AI Studio 卡片与「任务」页：展示诚实能力等级（`需网页接手` vs `已核实普通会话可自动分析`、`真实在线：未实测`）、一次性步骤许可状态列表、自动降级转人工横幅、已提交失联待对账防重交强警告、以及清晰区分的 `自动网页分析` + `Playground 自动回读校验` vs `人工网页接手导入` 徽章；保持 `320px`/`375px`/`860px` 零水平溢出与纯键盘导航。
- **新增测试文件**：
  - `tests/unit/aistudio-auto-playground.test.ts`
  - `tests/integration/aistudio-auto-playground-browser.test.ts`
  - `tests/ui/aistudio-auto-panel-bridge.test.ts`

---

## 2. 完整复现命令

```powershell
# 1. TypeScript 严格类型检查
npm run typecheck

# 2. 构建独立插件目录（build/plugin/）与版本压缩包（dist/ai-hub-0.1.0.zip）
npm run build

# 3. 本机 agy 严格校验（目录与 ZIP 均须 0 error、0 warning）
npm run validate:plugin

# 4. 运行全量自动化测试（原有 105 项 + 新增 7 项 = 112 项全部通过，0 失败，0 跳过）
npm test
```

---

## 3. 逐条 Acceptance Criteria 分级验收证据（严格区分三类证据）

### 3.1 本机只读 / 严格校验实测（PASS）

| 校验目标 | 执行命令 | 实测结果 |
|---|---|---|
| TypeScript 严格类型检查 | `npm run typecheck` | **PASS**：退出码 `0`（0 错误） |
| 独立插件目录严格校验 | `agy plugin validate build/plugin --strict --json` | **PASS**：退出码 `0`，`errors=0, warnings=0, notes=0`，`mcpServers=1, skills=1` |
| 版本化插件包严格校验 | `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` | **PASS**：退出码 `0`，`errors=0, warnings=0, notes=0`，7 个白名单文件零敏感泄露 |
| 脱敏与防冲突静态核验 | Git 变更核查 + 敏感模式扫描 | **PASS**：未修改 `src/storage/migrations.ts`（`schemaVersion === 4`）与根目录 `HANDOFF.md`；增量源码、测试、诊断输出与文档零个人路径、邮箱、Cookie、密钥、Token、`permitNonce` 或真实余额泄露 |

### 3.2 ① 协议与状态机模拟 / 故障注入测试（PASS）

- **测试定位**：`tests/unit/aistudio-auto-playground.test.ts`（3/3 通过）+ `tests/ui/aistudio-auto-panel-bridge.test.ts`（1/1 通过，严格默认 CSP 下的真实打包服务端与单文件右侧栏交互）。
- **逐条 AC 覆盖断言**：
  - **AC1（四要素绑定 + 双阶段复查 + 本地限额）**：验证默认无桥接时 `capabilityLevel === "handoff_required"`、`autoRunEnabled === false`、`liveOnlinePlaygroundVerified === false`；验证一次性许可严格绑定账号别名指纹、目标模型、本地附件 SHA-256 集合与单次配额；验证 `pre_upload` 通过后文件被篡改在 `pre_submit` 阶段精准捕获 TOCTOU SHA-256 变更并中止（`submitClickCount === 0`）；验证 `pre_submit` 模型漂移拦截；验证本机按模型今日 `local_counter` 达到上限时阻止自动提交；验证 `exportDiagnostics` 零敏感泄露且不含 `permitNonce`。
  - **AC2（五类风险逐一注入 + 无损降级转人工并完成工作流）**：逐一注入 ① 账号切换（`ACCOUNT_MISMATCH`）、②a 付费 API Key（`BILLING_RISK_BLOCKED`）与 ②b 计费未知（`COST_UNKNOWN`）、③a 登录挑战/过期（`AUTH_REQUIRED`）与 ③b 人机验证弹窗（`VERIFICATION_REQUIRED`）、④ 页面 DOM 改版/误入 API Key 页（`PAGE_STRUCTURE_CHANGED`）、⑤a 防重复锁不可用与 ⑤b 自动能力默认关闭（`AUTO_RUN_UNAVAILABLE`）共 8 个子场景；全部验证 `submitClickCount === 0`、`paidApiFallbacks === 0`、一次性许可作废为 `fallback_handoff`、无损降级至 `waiting_handoff` 保留本地草稿/附件清单/纯净入口且下游保持 `queued`，并验证随后通过 T13 `importAiStudioHandoffResult` 人工导入顺利推进下游完成同一工作流。
  - **AC3（正常回读校验 + 不合格阻断 + 提交后失联重启对账）**：验证正常自动回读经同源四重校验剥离夹带的越权/提权注入字段（`policyVersion` 零变更），原子落盘真实磁盘 JSON、单次结算、递增 `local_counter`、记录 `executionOrigin: "automated"` + `verificationSource: "playground_auto_verified"` + 精确 `completedAt` 并自动推进下游 Flow 步骤；验证残缺/仅 2 条构图回读阻断下游（Flow 执行数 = `0`）并转 `reconciling`（`HANDOFF_VALIDATION_FAILED`），核清后推进；验证点击提交后断线精确转入 `reconciling`（`SUBMISSION_UNKNOWN`）、拒绝盲目 `retry_unsubmitted`，完整关闭重建 SQLite 与 `AiStudioStore` 后通过 `reconcileOnStartup` 只读找回原页面结果（`submitClickCount` 保持 `1`，零重交！）、单次结算、标为 `playground_auto_reconciled` 并幂等保护重复对账。
  - **右侧栏 UI 与无障碍验证**：在严格默认 CSP `default-src 'none'` 下验证 AI Studio 卡片展示 `需网页接手`、`真实在线：未实测`、一次性许可列表、自动降级转人工原因、提交失联防重交强警告；任务页同屏区分 `自动网页分析` + `Playground 自动回读校验` vs `人工网页接手导入` 徽章；验证纯键盘 `ArrowRight` 切页与 `320px`/`375px`/`860px` 全标签页零水平溢出、零控制台/页面报错。

### 3.3 ② 本机无头 Chromium 离线模拟 Playground DOM 填表、拦截与自动回读测试（PASS）

- **测试定位**：`tests/integration/aistudio-auto-playground-browser.test.ts`（3/3 通过，驱动本机真实无头 Chromium 连接纯本地 `127.0.0.1` 模拟 Playground HTML 页面，硬阻断一切非 loopback 域名，**零外网访问**）。
- **核心实测证据**：
  - **Browser E2E 1（真实 DOM 全自动填表 + 真实附件上传 + 自动回读 + 推进下游）**：真实 Chromium 执行 `selectOption("#model-select")`、`fill("#prompt-input")`、`setInputFiles("#attachment-input", [refPng])` 挂载真实磁盘素材文件、双阶段读取真实 DOM 节点验证账号/非付费徽标/控件完整性、点击 `#run-btn`（本地模拟服务端确认 `submitClickCount === 1` 与真实上传文件名）、从 `#output-json` 自动回读含提示词注入的 JSON、四重校验剥离注入且 `policyVersion` 零变更、原子落盘产物并自动推进下游 Flow 步骤。
  - **Browser E2E 2（真实 DOM 动态风控拦截 + 零误提交降级）**：在真实 Chromium 填完提示词后、点击 `#run-btn` 前动态把页面 `#billing-badge` 突变为 `Paid API Key · Billing Enabled`，验证 `pre_submit` 复查拦截（`submitClickCount === 0`）、无损降级 `waiting_handoff` 并用 T13 人工导入完成工作流；同页继续实测动态切换账号文本、弹出 `#login-modal` 登录遮罩、移除 `#model-select` DOM 控件三种真实 DOM 变异，全部验证 `submitClickCount === 0` 与对应拦截码降级。
  - **Browser E2E 3（独立打包服务端 `ai-hub-server.mjs` stdio MCP + 真实 Chromium + 真实子进程重启对账）**：先核实默认打包服务诚实返回 `autoRunEnabled: false`、`liveOnlinePlaygroundVerified: false`，`auto_or_handoff` 步骤默认安全回落 `waiting_handoff`（`submitClickCount === 0`）；随后通过公开 `hub_handoff` 一次性许可协议驱动 Chromium 完成双阶段 DOM 复查、防重锁验证（重放 `mark_permit_submitting` 被硬拦截）、点击 Run 后报告失联并彻底关闭重启独立 MCP Server 子进程（同一 `--data-dir`）；重启后确认任务保持 `reconciling`（不退回 `waiting_handoff`、不重交），再由 Chromium 只读回读原 `#output-json`（`submitClickCount` 严格维持 `1`）调用 `reconcile_auto_result` 单次结算、自动推进下游，且重复调用严格幂等。

### 3.4 ③ 真实在线 `aistudio.google.com` 与 Antigravity 桌面主环境实测（`NOT_RUN`）

| 实测项 | 当前状态 | 诚实说明与前置条件 |
|---|---|---|
| 真实已登录 `aistudio.google.com` 在线普通 Playground 宿主浏览器自动填表、上传、提交与回读 | **`NOT_RUN`** | 严禁自行登录个人 Google 账号、外发本地素材或触发真实平台消耗；须用户在明确授权在线账号与独立测试预算后，在真实宿主浏览器完成 DOM 选择器核验与小额闭环实测。**未核实前该在线自动能力默认保持安全关闭并自动回落至 T13 人工交接**，绝不以离线模拟或人工导入冒充在线验收。 |
| 真实 Antigravity 桌面 App 主环境安装与 `aux_pane` 右侧栏人工点击交互 | **`NOT_RUN`** | 严守未经单独授权不修改用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 与 `config.json`）红线，留待独立桌面验收阶段（#19）在隔离或用户授权环境中执行。 |

---

## 4. 未决风险与后续衔接

1. **真实在线 `aistudio.google.com` DOM 适配与在线验证（`NOT_RUN`）**：当前已完成 Hub 服务端一次性步骤许可协议、双阶段强制门禁、可插拔 `PlaygroundAutomationBridge` 及本机无头 Chromium 离线模拟 DOM 全链路实测；接入真实在线 `aistudio.google.com` 宿主浏览器时，若 Google 网页 DOM 或计费标识文本变动，Fail-Closed 双阶段门禁会自动识别为 `PAGE_STRUCTURE_CHANGED` 或 `COST_UNKNOWN` 并在提交前安全降级为 T13 人工网页接手（提交 0 次、付费 API 回退 0 次）。
2. **与 Wave 5 跨平台串联（#16 / #18）及发布收口（#19）的衔接**：本票已完整沉淀自动网页分析（`automated` / `playground_auto_verified`）与人工接手（`manual_handoff`）的清晰来源标记、原子防重提交锁与失联对账机制，后续跨平台工作流可直接复用同一套公开 `hub_handoff` / `hub_submit` / `hub_control` 契约，并按平台实际核实级别诚实呈现能力状态。
