# R04 (#52) 验收报告 — 0.3 · AI Studio 接入可行性

- **工单**：GitHub Issue #52（Parent #48 · AI Hub 0.3）
- **分支 / 基线**：`feat/r04-52`（base `0d87284`）
- **权威裁决**：**`overallVerdict: "blocked"`** · **`liveMemberExecutionUnlocked: false`** · **`r20ProductionGateStatus: "blocked"`**
- **消费与隐私边界**：零真实登录、零文件上传、零 AI Studio 在线提交、零开发者付费 API 调用、零主配置修改、零敏感信息（无个人路径、邮箱、凭据、Token、Cookie 或真实余额）。`src/storage/migrations.ts` 未改动；`HANDOFF.md` 由项目集成负责人合并时统一更新。

## 核心结论（一手官方来源核对）

1. **Google AI 方案与服务条款**：
   - [Google AI Plans](https://aistudio.google.com/docs/google-ai-plans) 将消费级 Google AI Pro/Ultra 日额度限定于官方 AI Studio 网页界面（Playground/Build），**不存在**面向一般第三方插件的消费级会员日额度通用 API。
   - [Google AI Studio Terms](https://aistudio.google.com/docs/terms) 与 [Google Developers Terms](https://developers.google.com/terms) 将程序化自动化访问引导至官方 Gemini API（独立 API 项目凭据与计费），未对消费级会员网页 DOM 自动化放行。
   - 官方开发者 API（Gemini API CLI / JS SDK）与会员网页计费严格隔离，月度 Cloud 赠金不保证零现金支出，**严禁**作为会员网页渠道的替代方案。
2. **五条候选路线评估结论**：
   - **路线 A（反重力内置浏览器）**：`rejected_extra_agent_cost_and_no_direct_api` — [MCP Apps](https://antigravity.google/docs/mcp-apps/) 右栏 `tools/call` 仅直达自身 MCP 服务，`ui/message` 会向对话线程投递提示词并额外消耗 Agent 额度；宿主未提供免额度直控[内置浏览器](https://antigravity.google/docs/browser/)并取得结构化 DOM 回读的公开 API。
   - **路线 B（限定域名 Chrome 扩展 + Native Messaging + 本机命名管道 IPC）**：`technically_designed_but_blocked_by_tos_distribution_and_live_verification` — 技术方案复用现有 Antigravity 拉起的 Hub MCP 进程，[Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) 按需启动（零用户部署 HTTP 服务器、零开放 TCP 端口），经按当前用户隔离的 Windows Named Pipe（`\\.\pipe\ai-hub-nm-<userHash>`）协调，不争用 MCP stdio；扩展权限严格限定 `https://aistudio.google.com/*`（[activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) 不足以支撑跨次自主运行）。但仍受**条款未放行**、[Chrome Web Store 分发与用户安装确认](https://developer.chrome.com/docs/extensions/how-to/distribute/install-extensions)未完成及 7 项在线实测未执行三重阻塞。
   - **路线 C（Playwright 持久化上下文）**：`offline_test_only_google_login_rejection_risk` — 仅限离线测试；Google 官方提示可能拒绝受自动化软件控制的浏览器登录。
   - **路线 D（开发者 API 替代）**：`explicitly_prohibited_as_substitute` — 严禁替代消费级会员网页日额度，也不计入会员接入验收。
   - **路线 E（127.0.0.1 回环测试桥）**：`isolated_test_only` — `liveOnlineVerified` 硬锁定 `false`，`auto-playground-driver.ts` 真实调用增量恒为 `0`，禁止作为生产方案或用户安装要求。
3. **7 项最小在线验证清单（全部如实标注 `NOT_RUN`）**：
   - `identity`（身份核验）、`billing_detection`（计费识别）、`submit`（受控提交）、`current_turn_readback`（获取本轮结果）、`stop`（停止与中断核对）、`reopen`（重开恢复）、`account_switch`（切号检测）。
   - **离线契约**：7/7 为 `offline_contract_verified`；**真实在线**：7/7 均为 `NOT_RUN`。
4. **R20 (#68) 生产门禁契约**：
   - `canUnlockR20ProductionGate(assessment)` 强制要求 `overallVerdict === "adoptable"`、`liveMemberExecutionUnlocked === true`、`qualifyingEvidenceSource === "live_member_session_verified"`、条款放行、商店分发/固定扩展 ID/用户显式安装确认全部完成，且 7 项在线检查全部为 `passed`；任一不满足即返回 `{ unlocked: false, blockingReasons }`。
   - 显式拒绝将 `loopback_test_bridge` / `local_mock_chromium` / `test_double`、`manual_web_handoff`、`developer_api` / API Key 作为解锁证据。

## 交付内容与改动文件

- `src/shared/types.ts`：新增 R04 可行性裁决与 7 项检查清单类型定义，在 `AiStudioOverviewDetail` 增加可选字段 `feasibility`。
- `src/adapters/aistudio/feasibility.ts`（新模块）：零 `node:*` 依赖的纯 TypeScript 裁决引擎 `evaluateAiStudioFeasibility`、严格门禁 `canUnlockR20ProductionGate` 及中文状态标签常量。
- `src/adapters/aistudio/index.ts`：导出 `feasibility.ts` 并在 `getOverviewDetail` 与 `exportDiagnostics` 中挂载权威 `feasibility` 快照。
- `src/server/snapshot.ts` 与 `src/server/mcp-server.ts`：
  - `hub_status` 在 `structuredContent.aistudio.feasibility` 及文本摘要中返回裁决结论、门禁状态与 7 项 `NOT_RUN` 状态。
  - `hub_handoff`（`.strict()` 兼容）新增 `action: "feasibility_status"` 查询入口与文本摘要输出。
- `src/panel/views/aistudio-feasibility.ts`（新模块）与 `src/panel/views/aistudio.ts`（3 行最小挂接）：在右栏 AI Studio 页展示受阻徽章、门禁状态、阻塞项、7 项 `NOT_RUN` 清单与 5 条路线对比折叠区；**零假会员执行按钮**。
- 测试文件：
  - `tests/unit/r04-aistudio-feasibility.test.ts`
  - `tests/integration/r04-aistudio-feasibility-stdio.test.ts`
  - `tests/ui/r04-aistudio-feasibility-panel.test.ts`

## 验证证据分层

### (a) 自动化 / 离线受控验证（PASS，注明 1 项既有日期滚动问题）
- `tests/unit/r04-aistudio-feasibility.test.ts`：**4/4 PASS**（默认 `blocked`、`liveMemberExecutionUnlocked=false`、5 路线与合规边界、拒绝回环测试桥/人工搬运/开发者 API 伪造解锁、缺任一项即保持阻塞、适配器与诊断输出脱敏 0 命中）。
- `tests/integration/r04-aistudio-feasibility-stdio.test.ts`：**1/1 PASS**（真实独立打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP：`hub_open`、`hub_status` 结构化与文本双输出、`hub_handoff({ platform: "aistudio", action: "feasibility_status" })`、`.strict()` 拒绝 `forceUnlockMemberExecution`、脱敏 0 命中）。
- `tests/ui/r04-aistudio-feasibility-panel.test.ts`：**1/1 PASS**（Playwright 无头 Chromium SEP-1865 隔离桥接 iframe：受阻徽章、`data-verdict="blocked"`、`data-unlocked="false"`、`data-r20-gate="blocked"`、7 项 `NOT_RUN`、5 条路线展开、零假执行按钮、375px 视口零横向溢出）。
- AI Studio 回归测试（全部通过项）：
  - `tests/unit/aistudio-risk-and-drafts.test.ts`：**6/6 PASS**
  - `tests/unit/aistudio-handoff-workflow.test.ts`：**4/4 PASS**
  - `tests/unit/v18-aistudio-session-handoff.test.ts`：**4/4 PASS**
  - `tests/integration/v18-aistudio-handoff-stdio.test.ts`：**1/1 PASS**
  - `tests/integration/aistudio-handoff-mcp.test.ts`：**1/1 PASS**
  - `tests/integration/aistudio-handoff-workflow-stdio.test.ts`：**1/1 PASS**
  - `tests/ui/aistudio-panel.test.ts`：**1/1 PASS**
  - `tests/ui/v18-aistudio-handoff-panel.test.ts`：**1/1 PASS**
- 既有基线问题记录（非本次 R04 修改导致）：`tests/unit/aistudio-auto-playground.test.ts` 3 项中 2 项通过，AC3 在第 828 行断言失败（`0 !== 1`）。原因是该既有测试硬编码 `fixedCompletedAt = "2026-12-29T09:15:30.000Z"` 后调用无日期参数的 `getLocalCounter`（按当前日期 `2026-12-30` 查询），未在本票越界修改。

### (b) 本机只读 / 宿主严格校验（PASS）
- `npm run typecheck`：PASS（exit 0）。
- `npm run build`：PASS（exit 0，`build/plugin/`、`dist/ai-hub-0.2.0.zip`、`dist/ai-hub-0.2.0.manifest.json`）。
- `npm run validate:plugin`：PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，7 文件清单 SHA-256 核验通过）。
- 敏感信息扫描（`detectSensitivePatterns`）：所有新增与修改文件扫描 **0 hits**。

### (c) 真实在线 / 真实桌面 / 5 用户试用（NOT_RUN / BLOCKED）
- 真实在线 `aistudio.google.com` 7 项最小验证（`identity`、`billing_detection`、`submit`、`current_turn_readback`、`stop`、`reopen`、`account_switch`）：**全部 `NOT_RUN`**（本票严禁登录、上传、提交或消费，且服务条款与扩展分发均未放行）。
- Chrome Web Store 审核上架、固定扩展 ID、Windows 安装确认实测：**`NOT_RUN`（BLOCKED）**。
- 真实 Antigravity 桌面端冷启动/重开交互与 5 用户试用：**`NOT_RUN`**。
- R20 (#68) 生产解锁与依赖它的 AI Studio 会员上线工作：**保持 `BLOCKED`**。
