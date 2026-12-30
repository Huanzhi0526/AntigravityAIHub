# R01（Issue #49）· 0.3 按用途判断下一步 · 验收报告

- **工单**：#49 `[R01] 0.3 · 按用途判断下一步`（父规格：#48，故事 1–3、7–12、18）
- **分支 / 基线**：`feat/r01-49`（基于 `703f4d1`，包含 0.2.0 实现 `48f7cb2`）
- **日期**：2026-12-30
- **安全与权限边界**：未修改 `%USERPROFILE%\.gemini\config`、主插件目录或 `config.json`；未执行真实登录、上传、开机、生成或消费；未执行 `git push`。

## 一、实现摘要

1. **统一五态就绪分类与唯一有效下一步路由**（[`src/capabilities/next-step-router.ts`](../../src/capabilities/next-step-router.ts)）
   - 定义五态：`not_installed`（未装）、`login_required`（需登录）、`readonly_only`（只读）、`ready`（可执行）、`blocked`（明确受阻）。
   - 为三平台全部 18 项主能力（Colab 4 / Flow 5 / AI Studio 9）输出同源 `readinessState`、`readinessLabel` 与唯一有效的 `primaryNextStep`（`install_and_connect` / `login` / `verify_first_launch` / `recheck` / `repair` / `run_direct` / `open_tool` / `blocked_explain`），全部 `inPlaceSupported: true`。
   - 严格区分同名模型渠道（`Nano Banana`、`Veo` 在 Flow 与 AI Studio 独立分列，绝不自动切换或跨渠道补扣）。
   - 清理全部指向诊断页/设置页找解法的死胡同文案（含 `hasDiagnosticsRedirectCopy` 校验）。
2. **向后兼容的类型与目录接入**
   - [`src/shared/types.ts`](../../src/shared/types.ts)：在 `CapabilityEntryView` 增加可选字段 `readinessState`、`readinessLabel`、`primaryNextStep`；在 `CapabilityCatalogSummary` 增加 `byReadiness`；在 `CapabilitySearchFilter` 增加 `readinessState`；在 `GlobalDraftSummary` 与 `AiStudioDraftSummary` 增加可选 `accountAlias`。
   - [`src/capabilities/catalog.ts`](../../src/capabilities/catalog.ts)、[`src/capabilities/search.ts`](../../src/capabilities/search.ts)、[`src/capabilities/index.ts`](../../src/capabilities/index.ts)：接入五态路由器并保留 0.2 全部已有字段语义。
3. **草稿持久化与换号严格隔离（不改动 `src/storage/migrations.ts`）**
   - [`src/storage/database.ts`](../../src/storage/database.ts)：对 `global_drafts` 执行幂等 `account_alias` 列引导；按账号隔离保存、列表、找回、修改与关闭。
   - [`src/adapters/aistudio/store.ts`](../../src/adapters/aistudio/store.ts) 与 [`src/adapters/aistudio/index.ts`](../../src/adapters/aistudio/index.ts)：对 `aistudio_drafts` 执行幂等 `account_alias` 列引导并严格按账号过滤。
   - 默认全局保存、单次复制产物、按任务关联工作区三者相互独立，互不更改默认归属。
4. **双入口同源输出与 MCP Schema 扩展**
   - [`src/server/snapshot.ts`](../../src/server/snapshot.ts)：`hub_open` 与 `hub_status` 在 JSON 快照与纯文本摘要中输出完全一致的五态统计与每项唯一下一步；草稿操作透传 `accountAlias`。
   - [`src/server/mcp-server.ts`](../../src/server/mcp-server.ts)：为 `HUB_OPEN_INPUT_SCHEMA`、`HUB_STATUS_INPUT_SCHEMA`、`HUB_APP_GLOBAL_DRAFT_INPUT_SCHEMA` 增加可选 `accountAlias`。
5. **右栏面板原地引导、零虚假发送按钮、零诊断页跳板**
   - [`src/panel/views/overview.ts`](../../src/panel/views/overview.ts)：三平台摘要卡片与全局按用途搜索结果直接展示五态徽章与唯一有效下一步按钮。
   - [`src/panel/views/flow.ts`](../../src/panel/views/flow.ts)：未装/未登录/断开时隐藏虚假的 `btn-flow-image-generate` / `btn-flow-video-generate` 发送按钮，原地提供 `安装并连接 Flow` / `登录账号` / `修复连接` 与 `重新检查`。
   - [`src/panel/views/colab.ts`](../../src/panel/views/colab.ts)：未装时原地提示安装并连接；只读时隐藏虚假的 `btn-colab-launch-runtime` 启动按钮，原地提供 `首次受监督开停验证`。
   - [`src/panel/views/aistudio.ts`](../../src/panel/views/aistudio.ts)：无生产桥（含仅有 `local_mock_chromium` 离线测试桥）时隐藏虚假的 `aistudio-chat-send-btn` 发送按钮，原地展示 `明确受阻` 与阻塞原因；目录卡片同步展示五态标签；移除跳诊断页按钮。
   - [`src/panel/main.ts`](../../src/panel/main.ts)、[`src/panel/types.ts`](../../src/panel/types.ts)、[`src/panel/state.ts`](../../src/panel/state.ts)：`open-capability` 不再跳转诊断/设置页；新增 `r01-in-place-next-step` 与 `r01-dismiss-notice` 原地说明处理，切页保留草稿输入。

## 二、变更文件清单

- 新增：`src/capabilities/next-step-router.ts`、`tests/unit/r01-purpose-next-step.test.ts`、`tests/integration/r01-purpose-next-step-stdio.test.ts`、`tests/ui/r01-purpose-next-step-panel.test.ts`、`docs/tickets/R01-issue-49.md`
- 修改：`src/shared/types.ts`、`src/capabilities/catalog.ts`、`src/capabilities/search.ts`、`src/capabilities/index.ts`、`src/storage/database.ts`、`src/adapters/aistudio/store.ts`、`src/adapters/aistudio/index.ts`、`src/server/snapshot.ts`、`src/server/mcp-server.ts`、`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts`、`src/panel/views/overview.ts`、`src/panel/views/flow.ts`、`src/panel/views/colab.ts`、`src/panel/views/aistudio.ts`、`tests/ui/v04-capability-search-panel.test.ts`（同步 0.3 R01 新契约：未装 Flow 原地 `安装并连接 Flow`，不跳诊断页）

## 三、分层验证证据

### (a) 离线 / 受控 / 隔离自动化验证（PASS）

| 层级 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | PASS（0 错误） |
| 打包构建 | `npm run build` | PASS（`panel.html` 771.9 KiB，`ai-hub-server.mjs` 4193.2 KiB，zip 7 files） |
| R01 单元测试 | `node --import tsx --test tests/unit/r01-purpose-next-step.test.ts` | PASS（5/5） |
| R01 Stdio 集成测试 | `node --import tsx --test tests/integration/r01-purpose-next-step-stdio.test.ts` | PASS（1/1） |
| R01 Playwright UI 测试 | `node --import tsx --test tests/ui/r01-purpose-next-step-panel.test.ts` | PASS（1/1） |
| 相关回归（V01/V03/V04/V05/V18） | unit + stdio + Playwright UI 全套（含更新后的 V04 UI） | PASS（33/33） |

> 去重合计自动化测试：**40/40 通过**（0 失败，0 跳过）：R01 新增 7/7（unit 5 + stdio 1 + UI 1）+ V01/V03/V04/V05/V18 回归 33/33（其中 V04 UI 在同步 0.3 新契约后重跑 PASS 1/1）。

### (b) 本地只读 / 严格包校验（PASS）

- `npm run validate:plugin`：
  - `[validate] PASS (plugin directory): errors=0, warnings=0, notes=0`
  - `[validate] PASS (plugin zip): errors=0, warnings=0, notes=0`
  - `[validate] PASS (package manifest SHA-256): files=7`
- `detectSensitivePatterns` 对所有新增/修改源码、测试与本报告扫描：见提交前校验记录（0 命中）。

### (c) 真实在线 / 真实桌面 / 陌生用户 / 主观体验（`NOT_RUN`）

- Antigravity 真实桌面侧栏冷启动、重复唤起、切号、明暗/缩放：`NOT_RUN`
- 真实 Flow CLI 安装、登录、报价与生成：`NOT_RUN`
- 真实 Colab VM 开停、执行与文件往返：`NOT_RUN`
- 真实 AI Studio 会员网页生产桥接与计费核验：`NOT_RUN`
- 5 位陌生用户首次使用可用性验证与主观试听：`NOT_RUN`

## 四、给后续工单的接口说明（R05 / R07 / R13 / R20）

- **统一五态契约**：后续准备/安装/登录/核验工单（R07 Colab、R13 Flow、R20 AI Studio）只需在平台摘要 `PlatformStatusSummary` 与 `AiStudioOverviewDetail` 中如实上报 `dependency.installed`、`connectionStatus`、`freshness`、`guardState`、`colabWindowsExecutionVerified` 与 `automationCapability.liveOnlinePlaygroundVerified` / `bridgeKind`，即可自动驱动 `classifyCapabilityReadiness` 更新两入口五态与唯一下一步。
- **草稿账号隔离**：所有新增的草稿或任务恢复入口应继续传递 `accountAlias`（使用 `normalizeDraftAccountAlias` 语义），不要绕过 `global_drafts.account_alias` / `aistudio_drafts.account_alias`。
- **无诊断页跳板约束**：后续 UI（含 R20 总览/任务编排）可复用 `hasDiagnosticsRedirectCopy` 作为回归自检断言。
