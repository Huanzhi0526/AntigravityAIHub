# R29 (#77) 验收报告 — 0.3 · Live、Build 与 Agents

- **工单**：GitHub Issue #77（Parent #48 · AI Hub 0.3）
- **分支 / 基线**：`feat/r29-77`（base `c4f70e3`）
- **前置依赖**：R06 (#54)、R20 (#68)（均已合入基线）
- **生产门禁裁决**：**`r04Verdict: "blocked"`** · **`r20State: "r04_blocked"`** · **`productionUnlocked: false`** · **`inferredFromChatForbidden: true`** · **`autoPublishBlocked: true`** · **`autoDeployBlocked: true`** · **`extraServiceProvisioned: false`** · **`liveOnlineStatus: "NOT_RUN"`**
- **消费与隐私边界**：零真实登录、零文件上传、零 AI Studio 在线提交、零设备自动采集、零默认发布/部署/扩权/额外服务开通、零开发者付费 API 回退、零回环测试桥降级、零主配置修改、零敏感信息（无个人路径、邮箱、凭据、Token、Cookie 或真实余额）。`src/storage/migrations.ts`、`src/adapters/aistudio/media-experiments.ts` 及 `aistudio-experiments.ts` 的 `music`/`video` 分支均未改动。

## 核心实现与安全不变量

1. **三项独立资格与防推断铁律（`src/adapters/aistudio/experiments-member-channel.ts`）**：
   - 使用幂等建表 `ensureAiStudioExperimentsR29Schema` 创建 `aistudio_r29_subitem_evidence`、`aistudio_r29_live_sessions`、`aistudio_r29_build_bundles` 与 `aistudio_r29_agent_runs`（零修改 `src/storage/migrations.ts`）。
   - `evaluateExperimentsSubitemsEligibility` 对 `live`、`build`、`agents` 三个子项分别独立调用 R20 `assertReadyForToolExecution({ projectId, toolId: "experiments" })` 并逐项检查各自 4 项独立证据（会员资格、权限状态、独立用量、真实回执）。
   - **生产默认严格受阻**：R04/R20 未放行时三项全部保持 `blocked`，且在生产模式拒绝写入或伪造解锁证据。
   - **禁止跨子项推断**：即使 `chatVerifiedReady: true`（普通 Gemini 对话已就绪），只要目标子项缺少任意 1 项自身必需证据，该子项仍严格保持 `blocked`，且 `inferredFromChatForbidden: true`、`chatReadyIgnored: true`。
2. **Live 实时交互会话（`LiveSessionController`）**：
   - 设备授权拒绝（`microphoneGranted=false && cameraGranted=false`）时强制返回 `consent_denied`，**`captureCalls === 0`、`captureStarted === false`、`captureActive === false`**。
   - 结束（`stopSession`）与断线（`handleDisconnect`）均立即触发停止采集回调并持久化 `captureActive: false`。
   - 断线恢复（`recoverAfterDisconnect`）仅执行只读状态确认，**绝不静默重启设备采集**。
3. **Build 可运行原型包（`BuildPrototypeController`）**：
   - 校验安全相对路径（拒绝绝对路径与目录穿越 `..`）、验证入口文件存在与静态安全规则（拒绝 `eval`、`new Function`、`child_process`、非加密 HTTP 脚本及云端部署/计费接口调用）及敏感信息检测（`detectSensitivePatterns`）。
   - 计算逐文件与确定性整体 `manifestSha256`，可输出本地可运行原型文件与 `prototype-manifest.json`。
   - 默认硬阻断 `publishRequested`、`deployRequested`、`provisionExtraServiceRequested`、`bindBillingProjectRequested`（`autoPublishBlocked: true`、`autoDeployBlocked: true`、`extraServiceProvisioned: false`、`autoPublishCalls: 0`、`autoDeployCalls: 0`）。
4. **Agents 任务执行与 R06 防重（`AgentsTaskController`）**：
   - 记录有序执行轨迹 `trace` 与终态回执 `finalReceipt`。
   - 默认硬阻断发布、部署、扩权与额外服务开通（`unauthorizedExternalActions: 0`）。
   - 接入 R06 `SubmissionGuardLedger`（幂等锁 + 提交前固化 + 生命周期流转）：同 `requestKey` 幂等防重，`outcome_unknown` 锁定 `canRetrySafely: false`、`duplicateResubmitBlocked: true`，调用 `assertRetryAllowed` 硬抛 `SUBMISSION_UNKNOWN`；仅 `agents_reconcile` 只读核对后按远端证据推进状态。
5. **双入口同源与日常中文面板**：
   - 在 `src/server/snapshot.ts` 新增 `HubService.handleAiStudioExperimentsR29` 并在 `HubSnapshot` 挂载 `aistudioExperimentsMember`。
   - 在 `src/server/mcp-server.ts` 注册 `.strict()` 双入口工具：`hub_app_aistudio_experiments_r29`（`visibility: ["app"]`）与 `hub_aistudio_experiments_r29`（`visibility: ["model", "app"]`）。
   - 新增 `src/panel/views/aistudio-experiments-member.ts` 并仅在 `src/panel/views/aistudio-experiments.ts` 的 `experiments` 分支挂接 2 行（保留 `music` 与 `video` 分支完全未动），在 `src/panel/main.ts` 接入 `aistudio-r29-refresh` 刷新动作；日常面板可见文本使用自然中文（**零字面量 `NOT_RUN`**），JSON 结构与本报告保留规范 `NOT_RUN`。

## 改动文件清单

- 新增：
  - `src/adapters/aistudio/experiments-member-channel.ts`
  - `src/panel/views/aistudio-experiments-member.ts`
  - `tests/unit/r29-aistudio-live-build-agents.test.ts`
  - `tests/integration/r29-aistudio-live-build-agents-stdio.test.ts`
  - `tests/ui/r29-aistudio-live-build-agents-panel.test.ts`
  - `docs/tickets/R29-issue-77.md`
- 修改（最小挂接，零冲突）：
  - `src/shared/types.ts`（新增 R29 类型及 `HubSnapshot.aistudioExperimentsMember`）
  - `src/adapters/aistudio/index.ts`（导出 `experiments-member-channel.js`）
  - `src/server/snapshot.ts`（初始化通道、挂载快照、新增共享处理器与文本格式化器）
  - `src/server/mcp-server.ts`（注册 `hub_app_aistudio_experiments_r29` 与 `hub_aistudio_experiments_r29`）
  - `src/panel/views/aistudio-experiments.ts`（仅 `experiments` 分支 2 行挂接）
  - `src/panel/main.ts`（新增 `aistudio-r29-refresh` 动作）

## 分层验证证据

### (a) 离线 / 受控 / 隔离自动化验证（PASS，25/25）

| 套件 | 结果 |
|---|---|
| `tests/unit/r29-aistudio-live-build-agents.test.ts` | **5/5 PASS**（R04/R20 生产阻断与防伪造证据、禁止由 chat 推断与缺任意 1 项证据即 blocked、Live 拒绝设备零采集与停/断线即停、Build SHA-256 本地原型包与硬阻断发布/部署/额外服务、Agents 轨迹回执/硬阻断与 R06 `outcome_unknown` 防重） |
| `tests/integration/r29-aistudio-live-build-agents-stdio.test.ts` | **1/1 PASS**（真实打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP：双入口工具同源、防 chat 推断、R04 生产门禁、Live 拒绝零采集、Build/Agents 默认硬阻断、`.strict()` 拒绝 `bypassR04Gate`、脱敏 0 命中） |
| `tests/ui/r29-aistudio-live-build-agents-panel.test.ts` | **1/1 PASS**（Playwright 无头 Chromium SEP-1865 隔离桥接 iframe：3 张独立子项卡片、缺失证据徽章、防推断与锁声明、刷新按钮端到端调用 `hub_app_aistudio_experiments_r29`、可见文本零字面量 `NOT_RUN`、375px 零横向溢出） |
| V24 回归（unit + stdio + UI） | **6/6 PASS**（unit 4 + stdio 1 + UI 1） |
| R04 回归（unit + stdio + UI） | **6/6 PASS**（unit 4 + stdio 1 + UI 1） |
| R20 回归（unit + stdio + UI） | **6/6 PASS**（unit 4 + stdio 1 + UI 1） |

### (b) 本机只读 / 构建与宿主包校验（PASS）

- `npm run typecheck`：PASS（0 错误）。
- `npm run build`：PASS（`panel.html` 917.4 KiB，`ai-hub-server.mjs` 5265.3 KiB，`dist/ai-hub-0.2.0.zip` 1270.5 KiB，7 files，sha256=`ade7f5cebb40e384...`）。
- `npm run validate:plugin`：
  - `[validate] PASS (plugin directory): errors=0, warnings=0, notes=0`
  - `[validate] PASS (plugin zip): errors=0, warnings=0, notes=0`
  - `[validate] PASS (package manifest SHA-256): files=7, zipSha256=ade7f5cebb40e384...`
- 敏感信息扫描（`detectSensitivePatterns`）：所有新增与修改文件扫描 **0 hits**。

### (c) 真实在线 / 真实桌面 / 陌生用户（`NOT_RUN` / `BLOCKED`）

- 真实在线 AI Studio Live（麦克风/摄像头真实授权、双向实时交互与断网实测）：**`NOT_RUN`（BLOCKED by R04）**。
- 真实在线 AI Studio Build 原型生成、独立授权发布/部署实测：**`NOT_RUN`（BLOCKED by R04）**。
- 真实在线 AI Studio Agents 任务提交、扣量与终态回执核验：**`NOT_RUN`（BLOCKED by R04）**。
- 真实 Antigravity 桌面侧栏冷启动/重开交互与 5 位陌生用户试用：**`NOT_RUN`**。

## 跨工单接口说明

- 合并兼容性：未修改 `src/storage/migrations.ts`、未修改 `src/adapters/aistudio/media-experiments.ts`，且 `src/panel/views/aistudio-experiments.ts` 仅在 `experiments` 分支新增 2 行，与 R26（Music）和 R27（Video）零代码冲突。
- 供上层汇总复用：`AiStudioExperimentsMemberChannel` 已由 `src/adapters/aistudio/index.ts` 统一导出，MCP 侧通过 `hub_app_aistudio_experiments_r29` / `hub_aistudio_experiments_r29` 与 `HubSnapshot.aistudioExperimentsMember` 暴露同源结构。
