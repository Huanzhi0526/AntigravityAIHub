# V18 (#38) · 核实 AI Studio 会话与计费，支持网页接手

- **工单**：[Issue #38](https://github.com/Huanzhi0526/AntigravityAIHub/issues/38)（承接规格 `#20` / V04 `#24` / V06 `#26`）
- **分支 / 工作树**：`feat/v02-38`（`.worktrees/issue-38`）
- **基线**：`main` (`c620106`)
- **数据库约束**：零修改 `src/storage/migrations.ts`；仅在 `aistudio-state.sqlite` 内部幂等增加 `aistudio_drafts.tool_id` 列

## 变更摘要

1. **四态页面与计费核验（Fail-Closed）**
   - `src/shared/types.ts`、`src/adapters/aistudio/sanitizer.ts`、`src/adapters/aistudio/risk-evaluator.ts`、`src/adapters/aistudio/index.ts`：
     - 向后兼容扩展 `AiStudioPageMode`，新增 `"specialized_tool"`（覆盖 `generate-speech`、`generate-image`、`lyria`、`generate-video`、`audio` 等专用工具路由）。
     - 对专用工具页 URL 执行净化，剥离查询参数、锚点与内嵌凭据，仅保留官方 `https://aistudio.google.com/<tool>` 基础路径。
     - 新增显式四态核验分类 `AiStudioSurfaceVerificationState`：`playground_free_verified` / `specialized_tool_verified` / `paid_risk_blocked` / `billing_or_identity_unknown`。
     - 严格 Fail-Closed：付费 API Key、关联结算项目、API Key 页、登录/验证码挑战、账号切换/不一致、计费未知及专用工具页均阻止自动提交（`canProceedToWebSubmit = false`、`paidApiFallbackCount === 0`），保留本地草稿与附件清单并无损路由至人工网页接手。
2. **用途绑定草稿、四层结果导入校验与提交后失联优先对账**
   - `src/adapters/aistudio/store.ts`：`aistudio_drafts` 幂等增加 `tool_id` 列，支持按用途（`chat`、`image`、`reasoning`、`speech`、`audio`、`music`、`video`、`tools`、`experiments`）保存与跨重启找回草稿；新增 `recoverSubmittingPermitsToReconciling()` 并在持久化重启启动时自动调用，将任何停留在 `submitting` 的许可强制转入 `reconciling`（`SUBMISSION_UNKNOWN`），严禁盲目重交或回退付费 API。
   - `src/adapters/aistudio/result-importer.ts`、`src/adapters/aistudio/handoff-step-driver.ts`：强化 `FORBIDDEN_PRIVILEGE_KEYS`（新增 `grant`/`grants`/`scope`/`scopes`/`permission`/`permissions`/`role`/`roles`/`trustworkspace`/`sharedwithagent`）；幂等重复导入时仍校验内嵌归属字段（防止跨任务粘贴），合法重复导入严格保持 `idempotent: true` / `downstreamTriggered: false` / 计数不重复累加；错误不推进下游，来源如实标注 `manual_handoff` 与 `automated`。
3. **原生 AI Studio 侧栏会话/计费核验条与内联接手导入**
   - `src/panel/views/aistudio.ts`、`src/panel/main.ts`、`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/styles.css`：
     - 保留 V04 实时能力目录与搜索，新增紧凑四态核验条（`data-testid="aistudio-surface-status"`，同时保留 `data-testid="aistudio-billing-badge"` 向后兼容），展示核验态、原计费标签、目标账号及 `付费 API 回退：0`。
     - 每个用途工具详情页支持用途绑定草稿保存/重开（严格沙盒 `type="button"`）、复制提示词、本地附件预检输入与清单展示、净化入口跳转及内联校验导入（错误高亮 `field-invalid` / `aria-invalid="true"` 且保留用户输入）。
4. **服务端协议对齐**
   - `src/server/snapshot.ts`、`src/server/mcp-server.ts`：扩展 `AISTUDIO_PAGE_MODE_ENUM` 支持 `"specialized_tool"`，`HUB_APP_AISTUDIO_DRAFT_INPUT_SCHEMA` 支持可选 `toolId`，`sync_observation` 摘要同步输出四态核验标签与净化入口。

## 验收证据分类

### (a) 自动化 / 模拟 / 受控验证（PASS）

- `npm run typecheck`：退出码 0
- `npm run build`：退出码 0（`build/plugin/panel.html` 493.6 KiB、`dist/ai-hub-0.1.0.zip` 789.8 KiB）
- 新增测试：
  - `tests/unit/v18-aistudio-session-handoff.test.ts`（4 用例：四态核验与 Fail-Closed、用途草稿持久化与敏感/穿越附件拦截、四层导入防注入/幂等/导入后归属复核、重启时 `submitting -> reconciling` 强制优先对账）
  - `tests/integration/v18-aistudio-handoff-stdio.test.ts`（打包服务端 stdio MCP 全链路：四态观测同步、URL 净化、用途草稿重启恢复、坏 JSON 拦截、注入字段剥离且 `policyVersion` 不变、单次下游接续与幂等重复导入）
  - `tests/ui/v18-aistudio-handoff-panel.test.ts`（本机无头 Chrome/Edge + SEP-1865 桥接：四态核验条、用途页 `type="button"` 保存草稿与附件清单、内联导入错误高亮且保留输入、合法导入清空待接手、375/860px 零横向溢出）
- 回归测试（全部通过）：
  - `tests/unit/aistudio-risk-and-drafts.test.ts`
  - `tests/unit/aistudio-handoff-workflow.test.ts`
  - `tests/unit/aistudio-auto-playground.test.ts`
  - `tests/integration/aistudio-handoff-mcp.test.ts`
  - `tests/ui/aistudio-panel.test.ts`
  - `tests/ui/aistudio-handoff-panel-bridge.test.ts`
  - `tests/ui/v04-capability-search-panel.test.ts`
- **精确计数**：`11 suites / 23 tests / 23 pass / 0 fail / 0 skipped`（总耗时 12.5s）

### (b) 本机只读 / 严格校验（PASS）

- `npm run validate:plugin`：`errors=0, warnings=0, notes=0`（目录、ZIP 及 7 文件 SHA-256 清单全部通过）
- 未改动 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`

### (c) 待授权桌面真机 / 外部平台实测（`NOT_RUN`）

- Antigravity 桌面端真实右侧栏冷启动、重复打开、重开及真机多尺寸/缩放交互验收：`NOT_RUN`
- 5 位未参与开发用户试用：`NOT_RUN`
- 真实在线 `aistudio.google.com` 普通 Playground / 专用工具页（`generate-speech`、`generate-image`、`lyria`）账号身份、计费标识、网页接手与结果回读实测：`NOT_RUN`
- 任何真实在线消费或开发者付费 API 调用：`NOT_RUN`（本票不授予真实消费权限，`paidApiFallbackCount === 0`）
