# R13 · Issue #61 验收报告：Flow 按需安装与登录

- 分支：`feat/r13-61`（基线 `0ff6ab5`，已包含 R01 #49 与 R03 #51）
- 关联规格：Issue #48（用户故事 2–6、33）
- 数据库迁移：未修改 `src/storage/migrations.ts`（使用幂等 `CREATE TABLE IF NOT EXISTS flow_managed_setup`）

## 变更摘要

1. **新增 Flow 受管隔离准备与登录核心模块**（`src/adapters/flow/managed-setup.ts`）：
   - 固化 `FLOW_PINNED_RELEASE`：`gflow-cli==0.124.0`、Python `3.13`、`uv==0.14.0`、`MIT`、`isUnofficialThirdParty: true`，并完整披露非官方第三方来源与账号风险（引用 `docs/GOOGLE_FLOW_API.md`、`docs/ACCOUNT_SAFETY.md`）、预估下载体积、受管隔离目录（`插件隔离数据目录/managed-tools/flow/`）、专用浏览器配置目录（`browser-profile/`）、兼容环境不覆盖策略与安全移除方式。
   - 导出 `FLOW_LOGIN_COMMAND_ARGV`（`["auth", "login", "--browser", "chrome"]`），**严格独立于只读白名单 `ALLOWED_FLOW_READONLY_ARGV`**；`auth status` 遵循 R03 核实结论（不含 `--json` 参数），`credits user --json` 遵循诚实余额规则。
   - 实现 `buildIsolatedFlowEnv(...)`：设置隔离 `GFLOW_CLI_HOME`、`GFLOW_CLI_BROWSER_PROFILE_DIR`、`PLAYWRIGHT_BROWSERS_PATH`、`GFLOW_CLI_UPDATE_CHECK=0`、`GFLOW_CLI_DISABLE_DOTENV=1`、`PYTHONNOUSERSITE=1` 与独立空工作目录 `workdir`；自动剥离 `GEMINI_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`DOTENV_CONFIG_PATH`、`CHROME_USER_DATA_DIR` 等敏感/厂商环境变量，绝不读取项目 `.env` 或用户日常 Chrome 配置。
   - 实现 `parseHonestFlowBalance(...)`：仅展示上游 JSON 实际返回的字段；当 `gflow credits user --json` 仅返回总积分（如 `{"credits": 450}`）时，明确标注 `poolBreakdownStatus: "unknown_unreturned"`（未知分池余额），绝不猜测或虚构每日/月度/额外购买积分拆分。
   - 实现 `FlowManagedSetupManager` 状态机（`idle` → `disclosed` → `installing` → `installed_unauthenticated` → `login_in_progress` → `rechecking` → `connected_verified` | `account_switch_confirm_required` | `network_retryable` | `cancelled` | `contract_drifted`）：
     - 全流程持久化并恢复用户原编辑草稿（提示词、模式、模型、画幅与脱敏参考素材名）；
     - 支持网络中断重试、取消与恢复；
     - 检测到兼容本机环境时绝不覆盖原有安装且账号配置强制隔离；
     - 登录后自动复查 `gflow --help --json` 契约、`auth status`、`credits user --json` 与账号身份，核实后自动回到原编辑草稿；
     - 切换账号时冻结旧会话与旧授权，强制进入 `account_switch_confirm_required` 等待本人确认（硬性禁止 Agent 自动确认）；
     - `remove` 仅清理受管隔离目录 `managed-tools/flow/`，绝不触碰用户原有 `gflow` 或日常浏览器配置；
     - 默认提供 `DefaultOfflineSafeFlowSetupTransport`（离线安全模式下不执行真实联网下载或真实浏览器登录，如实报告 `NOT_RUN` 边界）。
2. **增强真实 `auth status` 纯文本解析**（`src/adapters/flow/parser.ts`）：
   - 适配 `gflow-cli 0.124.0` 无 `--json` 的纯文本 `auth status` 输出，优先按 `Account`/`Email` 脱敏生成账号别名（如 `Flow 账号（bob*** · 已脱敏）`），同时保持既有 JSON 测试样例 100% 兼容。
3. **双端共享契约与 MCP 工具挂载**：
   - `src/shared/types.ts`：新增 `FlowManagedSetupPhase`、`FlowManagedSetupAction`、`FlowPinnedReleaseDisclosure`、`FlowHonestBalanceSummary`、`FlowManagedDraftRef`、`FlowManagedSetupSummary`、`FlowManagedSetupActionRequest`、`FlowManagedSetupActionResult` 并挂载 `PlatformStatusSummary.flowManagedSetup`。
   - `src/server/snapshot.ts`：挂载 `HubService.flowManagedSetup`、`handleFlowSetup(...)` 与 `formatFlowSetupAsText(...)`，并在 `hub_status` 快照及文本摘要中完整暴露 `flowManagedSetup`。
   - `src/server/mcp-server.ts`：新增面板工具 `hub_app_flow_setup`（`visibility: ["app"]`）与受控 Agent 工具 `hub_flow_setup`（硬性拦截 Agent 跳过披露、代登录、代确认账号切换与代移除受管组件）。
4. **右栏原地准备与登录界面**（`src/panel/views/flow-setup.ts` + `src/panel/views/flow.ts` + `src/panel/main.ts` + `src/panel/state.ts` + `src/panel/types.ts`）：
   - 保留 R01/V04 既有的 `flow-setup-notice`、`flow-install-connect-btn` 与 `flow-in-place-guidance` 选择器；
   - 点击「安装并连接 Flow」后原地展开风险披露、隔离策略、网络重试/取消恢复、专用窗口登录、自动复查、切换账号二次确认、诚实余额展示与回到原编辑草稿卡片；
   - 为各条件插槽添加稳定 `data-patch-key`，修复 `dom-patch.ts` 局部更新时 `<div class="action-row">` 重复渲染问题，并保证 375px 零横向溢出。

## 分层验收证据

### (a) 离线 / 受控 / 隔离自动化验证

- 新增 R13 单元测试：`node --import tsx --test tests/unit/r13-flow-managed-setup.test.ts` → **7/7 PASS**
- 新增 R13 MCP stdio 集成测试：`node --import tsx --test tests/integration/r13-flow-managed-setup-stdio.test.ts` → **2/2 PASS**（含真实打包产物 `build/plugin/bin/ai-hub-server.mjs` stdio 核验与 Agent 越权拦截）
- 新增 R13 无头 Chrome SEP-1865 面板测试：`node --import tsx --test tests/ui/r13-flow-managed-setup-panel.test.ts` → **1/1 PASS**（验证披露、草稿保留、网络中断重试、取消恢复、专用登录自动复查、未知分池诚实余额、账号切换二次确认与 375px 零横向溢出）
- Flow / R01 / R03 回归测试：
  - `tests/unit/flow-adapter.test.ts`、`r03-flow-command-contract.test.ts`、`v13-flow-image-workflow.test.ts`、`v14-flow-image-edit.test.ts`、`v15-flow-video-spec-pricing.test.ts`、`v16-flow-video-scenes.test.ts`、`v17-flow-reconcile-recovery.test.ts` → **39/39 PASS**
  - `tests/integration/r03-flow-command-contract-stdio.test.ts`、`flow-mcp-stdio.test.ts`、`flow-image-stdio.test.ts`、`flow-video-stdio.test.ts` → **6/6 PASS**
  - `tests/ui/flow-panel-bridge.test.ts`、`r01-purpose-next-step-panel.test.ts`、`r03-flow-command-contract-panel.test.ts`、`v13-flow-image-panel.test.ts`、`v14-flow-image-edit-panel.test.ts`、`v16-flow-video-scenes-panel.test.ts`、`v17-flow-reconcile-panel.test.ts` → **7/7 PASS**
- 既有无关基线差异记录（未在 R13 范围内修改）：
  - `tests/ui/v04-capability-search-panel.test.ts`：AI Studio 目录 Escape 返回后滚动条断言失败（`Expected scroll ~180, got 1932`）；与 Flow R13 改动无关。
  - `tests/ui/v15-flow-video-panel.test.ts`：等待 `btn-flow-video-generate` 超时（基线 `0ff6ab5` 合入 R01 门禁后未同步调整该测试的未连接态预期）；与 R13 改动无关。

### (b) 本地只读 / 类型 / 严格打包校验（PASS）

- `npm run typecheck` → exit 0
- `npm run build` → exit 0（`panel.html` 796.7 KiB，`ai-hub-server.mjs` 4380.1 KiB，`dist/ai-hub-0.2.0.zip` sha256 `c09c4ebd8dd32273...`）
- `npm run validate:plugin` → PASS（目录、ZIP 与 SHA-256 清单均 `errors=0, warnings=0, notes=0`）

### (c) 真实线上 / 桌面 / 陌生用户验证（`NOT_RUN`）

- 真实联网下载安装 `gflow-cli==0.124.0` + Python 3.13 + Playwright 浏览器组件：`NOT_RUN`
- 真实专用浏览器窗口 Google Flow 登录、在线 `auth status` 与真实账号余额查询（本票不授权登录、上传、消费）：`NOT_RUN`
- 真实 Antigravity 桌面宿主加载与交互（未触碰 `%USERPROFILE%\.gemini\config\plugins` 与 `config.json`）：`NOT_RUN`
- 5 位陌生用户首次使用体验验收：`NOT_RUN`

## 供后续工单复用的导出接口（R14 / R16 / R30）

- `FLOW_PINNED_RELEASE`、`FLOW_LOGIN_COMMAND_ARGV`、`FLOW_AUTH_STATUS_REAL_ARGV`、`FLOW_CREDITS_USER_REAL_ARGV`、`FLOW_STRIPPED_VENDOR_ENV_KEYS`
- `buildIsolatedFlowEnv(...)`、`parseHonestFlowBalance(...)`、`sanitizeAccountAlias(...)`、`computeAccountFingerprint(...)`
- `FlowManagedSetupManager`、`DefaultOfflineSafeFlowSetupTransport`、`type FlowSetupTransport`
- `HubService.flowManagedSetup`、`HubService.handleFlowSetup(...)`、`formatFlowSetupAsText(...)`
- MCP 工具：`hub_app_flow_setup`（面板专用）与 `hub_flow_setup`（Agent 受控入口）

## 变更文件清单

- `src/adapters/flow/managed-setup.ts`（新增）
- `src/adapters/flow/parser.ts`
- `src/adapters/flow/index.ts`
- `src/adapters/index.ts`
- `src/shared/types.ts`
- `src/server/snapshot.ts`
- `src/server/mcp-server.ts`
- `src/panel/views/flow-setup.ts`（新增）
- `src/panel/views/flow.ts`
- `src/panel/types.ts`
- `src/panel/state.ts`
- `src/panel/main.ts`
- `tests/unit/r13-flow-managed-setup.test.ts`（新增）
- `tests/integration/r13-flow-managed-setup-stdio.test.ts`（新增）
- `tests/ui/r13-flow-managed-setup-panel.test.ts`（新增）
- `docs/tickets/R13-issue-61.md`（新增）

## 安全与隐私核验

- 已对全部新增与修改文件执行 `detectSensitivePatterns` 扫描（结果：**0 命中**）。
- 未触碰 `%USERPROFILE%\.gemini\config`、`config.json` 或主仓库目录；未执行 `git push` 或任何真实云端登录/上传/生成/消费。
