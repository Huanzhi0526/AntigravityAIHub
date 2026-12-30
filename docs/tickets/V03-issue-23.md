# V03（GitHub Issue #23）验收与交付记录：原生四页侧栏与稳定的宿主交互

- **对应工单**：[Issue #23 — [V03] 实现原生四页侧栏与稳定的宿主交互](https://github.com/Huanzhi0526/AntigravityAIHub/issues/23)（隶属总规格 [Issue #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)）
- **实现分支**：`feat/v02-23`（独立 Git Worktree 分支，基于 `main` / `438eb58`，未执行 `git push` 或合并）
- **防冲突与数据库兼容性声明**：
  - 未修改 `src/storage/migrations.ts`（预留给 Wave 1 并行工单 `#21`），零新增 SQL 迁移；
  - 实时面板连接态（`panelConnections`）由 `HubService` 内存维护，`targetJobId` / `targetToolId` 通过既有 `hub_meta` 键值表（`session_target:${sessionId}`）持久化；
  - 全部既有 MCP 工具名与返回结构保持向后兼容，`hub_open` 与 `hub_app_set_tab` 继续接受历史 `"budget"` 参数并无损归一化为 `"settings"`；
  - 全程未触碰用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`），未触发任何真实云端登录、上传、付费 API 调用或资源消耗。

---

## 1. 变更摘要

### 1.1 共享契约与服务端桥接（`src/shared/`、`src/storage/`、`src/server/`）

- **`src/shared/types.ts`**：
  - 扩展 `HubTabId` 为 `"overview" | "colab" | "flow" | "aistudio" | "tasks" | "settings"`，新增 `HUB_MAIN_TAB_IDS`、`HubMainTabId`、`PanelBridgeMode` 与 `PanelBridgeStatus`（`handshakeUiCapable`、`handshakeAuxPaneCapable`、`liveConnected`、`lastAppToolCallAt`、`effectiveMode`）；
  - `HubSessionSummary` 增补可选 `targetJobId` / `targetToolId`；`HubSnapshot` 增补可选 `panelBridge`。
- **`src/storage/database.ts`**：
  - 导出 `normalizeHubTab()`，将历史 `"budget"` 归一化为 `"settings"`；更新 `VALID_TABS` 与 `touchSessionOpen()`。
- **`src/server/snapshot.ts` & `src/server/mcp-server.ts`**：
  - 新增 `markPanelConnected()` 与 `getPanelBridgeStatus()`，在 `hub_app_poll`、`selectProject`、`setActiveTab`、`confirmPolicyProposal` 及 `hub_app_aistudio_draft` 调用时标记会话面板为在线交互态（`liveConnected: true`，`effectiveMode: "interactive_panel"`）；
  - 当 `panelBridge.liveConnected === true` 时，抑制 `snapshot.warnings` 中的误报 `text_only` 警告；无界面纯文本客户端仍从 `formatSnapshotAsText()` 获得完整中文摘要与宿主能力说明（含 `panelBridge` 诊断行）；
  - `hub_open` 支持可选 `targetJobId` / `targetToolId` 自动推断或直达目标页签，重复调用复用同一会话，重开从持久化状态恢复页签与目标视图。

### 1.2 原生风格四页侧栏前端模块化（`src/panel/`）

遵循 [0.2 迭代方案](https://github.com/Huanzhi0526/AntigravityAIHub/blob/438eb5812cacee01dd0df7372a284f70eb071506/AI-Hub-0.2-迭代方案.md) 第 3 节与[离线体验稿](https://github.com/Huanzhi0526/AntigravityAIHub/blob/438eb5812cacee01dd0df7372a284f70eb071506/方案附件/AI-Hub-0.2-原生风格体验稿.html)，将原 `src/panel/state.ts`（4756 行单体文件）拆分为模块化结构：

- `src/panel/index.html`、`src/panel/styles.css`：适配 `viewport-fit=cover`、宿主样式变量（`applyHostStyleVariables` / `applyDocumentTheme`）、`safeAreaInsets` 安全区变量（`--safe-top`/`--safe-right`/`--safe-bottom`/`--safe-left`）、浅/深双主题高对比度、系统字体、`tabular-nums`、1px 细线与触控高度（主按钮 >= 40px，常规交互 >= 36px）。
- `src/panel/icons.ts`、`src/panel/types.ts`、`src/panel/utils.ts`：单色线性 SVG 图标、视图状态与 AI Studio 9 类工具目录、页签归一化、安全渲染错误边界（`safeRenderPlatformSection`）与总览最高优先级告警选择（`selectTopPriorityItem`）。
- `src/panel/views/{overview,colab,flow,aistudio,tasks,settings}.ts`：
  - 主页签（`role="tablist"`）：**总览** / **Colab** / **Flow** / **AI Studio**；顶栏右侧图标按钮：**任务中心**、**设置**、**刷新状态**；
  - 日常视图移除 `NOT_RUN` 工程测试矩阵、协议调试字符串与空审计墙；授权预算、诊断导出、安全清理与生命周期预检统一收纳至「设置」子分区；
  - 总览仅置顶最高优先级事项（`RELEASE_PENDING` > `SUBMISSION_UNKNOWN` > `waiting_handoff` > 运行中 > 近期交付），其余收敛为「还有 N 项待处理」；
  - 三平台各自渲染于独立故障隔离边界，单平台异常/离线不阻塞其余平台操作。
- `src/panel/dom-patch.ts`：键值化增量 DOM 补丁（`data-patch-key`），后台轮询时保护正在编辑的 `<input>`/`<textarea>`/`<select>`、中文 IME 组合态、焦点、选区、`<details open>` 展开态与 `.view` 滚动位置（`scrollTop`）。
- `src/panel/state.ts`、`src/panel/main.ts`：
  - 保留原有公共导出兼容；首次连接若 `!panelBridge?.liveConnected` 立即发起 `hub_app_poll({ refresh: true })` 刷新桥接诊断；
  - 引入单调递增请求序号（`pollRequestSeq`）与 `stateVersion` 守卫，丢弃乱序/陈旧响应；
  - `compositionstart`/`compositionend` 期间暂缓后台刷新补丁，避免中断中文输入法；
  - 完整键盘导航：主页签 `ArrowLeft`/`ArrowRight`/`Home`/`End`、`Enter`/`Space` 激活、次级视图（任务中心/设置）按 `Escape` 返回上一个主页签、可见 `:focus-visible` 焦点环与低噪声 `#live-region`（`aria-live="polite"`）。

### 1.3 顺带修复的前端交互缺陷

- `src/panel/views/tasks.ts`：早期停机确认按钮（`confirm-early-stop`）的 `data-control-version` 修正为使用运行时 `rt.controlVersion`，避免 `pause_project` 后停机触发 `STALE_COMMAND`。
- `src/panel/dom-patch.ts`：将焦点子树保护限定在后台轮询（`protectFocusedSubtree === true`）且聚焦于可编辑表单控件时，修复点击按钮触发视图切换被拦截的问题。
- `src/panel/views/aistudio.ts`：未连接/需重新登录态改为内联提示，不再隐藏计费徽章、风险拦截与本地草稿。
- `src/panel/views/colab.ts`：补齐长任务卡片 `data-testid="colab-card-long-job-report-kind"` 及 `data-report-kind` / 免责声明渲染。
- `src/panel/main.ts`：`ontoolresult` 仅在首个快照时同步服务端页签，后续后台推送不强行切走用户当前浏览的页签。

---

## 2. 测试覆盖与验证分层

### 2.1 (a) 自动化 / 模拟 / 受控验证（`PASS`）

所有自动化测试均在隔离临时目录与受控模拟/fake CLI 环境中运行，零外部云端调用、零消费：

- **新增单元测试**：`tests/unit/v03-native-sidebar-shell.test.ts`（6 项）
  - 覆盖 6 个 `HubTabId` 与 `"budget" -> "settings"` 归一化、4 主页签键盘循环、握手能力与实时在线状态分离及消除 `text_only` 误报、`targetJobId`/`targetToolId` 路由与重开恢复、日常视图无 `NOT_RUN`/协议调试文本与单平台故障隔离、总览优先级排序。
- **新增集成测试**：`tests/integration/v03-host-bridge-stdio.test.ts`（1 项）
  - 通过打包后的 stdio MCP 服务端验证：纯文本客户端返回 `text_only` 与完整中文摘要；`hub_app_poll` 后升级为 `interactive_panel`；`"budget"` 归一化为 `"settings"`；重启进程后仍恢复持久化页签与目标视图。
- **新增无头 Chromium UI 测试**：`tests/ui/v03-native-four-tab-panel.test.ts`（1 项）
  - 验证已连接侧栏不显示 `text_only` 误报（即便握手未带 UI 扩展）；
  - `375 × 760` 默认字号下导航栏底边 `<= 125px` 且三平台入口均在首屏可见；
  - `320 / 375 / 420 / 860 / 1000 px` 宽度、浅/深双主题、`125% / 150%` 缩放下零水平溢出、零控制台/页面/CSP 错误；
  - 宿主安全区变量应用、全键盘导航与 `Escape` 返回、iframe 关闭重开恢复页签、后台轮询期间中文 IME 组合/选区/焦点/`scrollTop` 稳定性、乱序旧 `stateVersion` 响应丢弃及单平台故障隔离。
- **既有 UI 回归测试同步迁移**：全部 18 份历史 `tests/ui/*.test.ts` 已适配 0.2 四页导航与「设置」子分区布局（含补齐 `colab-short-job-panel-bridge.test.ts` 步骤明细展开与 `colab-long-job-panel-bridge.test.ts` Colab 页签切换及多宽度溢出检查）。
- **全量命令与结果**：
  - `npm test`（含 `typecheck` + `build` + `node --import tsx --test --test-concurrency=4 tests/unit/*.test.ts tests/integration/*.test.ts tests/ui/*.test.ts tests/plugin/*.test.ts`）：**exit 0**
  - 测试文件统计：`unit=20`、`integration=18`、`ui=19`、`plugin=1`（共 58 个测试文件）
  - 用例结果：**`suites 71` / `tests 166` / `pass 166` / `fail 0` / `cancelled 0` / `skipped 0`**（耗时 `126007.7 ms`）

### 2.2 (b) 本机只读 / 严格校验实测（`PASS`）

- `npm run typecheck`（`tsc --noEmit`）：**exit 0**（0 错误）
- `npm run build`（`node scripts/build.mjs`）：**exit 0**
  - `build/plugin/panel.html`：`379.3 KiB`
  - `build/plugin/ai-hub-server.mjs`：`2951.7 KiB`
  - `dist/ai-hub-0.1.0.zip`：`710.6 KiB`（7 files，`sha256=215a2f50cc175c36...`）
- `npm run validate:plugin`（`agy plugin validate --strict --json` + manifest SHA-256 核对）：**exit 0**
  - 插件目录：`errors=0, warnings=0, notes=0`
  - 插件 ZIP：`errors=0, warnings=0, notes=0`
  - 清单核对：`files=7`，SHA-256 一致
- 敏感信息与残留调试日志扫描（`git grep` 检查 `src/`、`tests/`）：**无真实账号凭据、个人路径或临时调试日志**。

### 2.3 (c) 真实桌面交互 / 多用户试用 / 在线云端消费（`NOT_RUN`）

- 真实 Antigravity 桌面宿主中重新安装并冷启动、重复打开、重开及项目绑定后的完整四页侧栏视觉/交互验收：**`NOT_RUN`**（待集成与用户授权安装后验证）。
- 真实宿主浅/深主题切换、DPI 缩放、真实输入法（Windows 微软拼音/搜狗等）与宿主侧栏实际安全区内边距实测：**`NOT_RUN`**。
- 5 名用户试用验证：**`NOT_RUN`**。
- 三平台（Colab / Flow / AI Studio）真实在线账号登录、额度核实与独立小额预算消费实测：**`NOT_RUN`**。

---

## 3. 集成与合并说明

- 本分支未修改 `src/storage/migrations.ts`，可与并行修改数据库迁移的 `#21` 无冲突衔接；
- 与其他改动 `src/server/snapshot.ts`、`src/server/mcp-server.ts` 或 `src/panel/` 的分支合并时，请保留 `normalizeHubTab()`（`"budget" -> "settings"`）、`HubSnapshot.panelBridge` 以及 `src/panel/dom-patch.ts` 的增量补丁入口；
- 新增视图建议遵循 `src/panel/views/*.ts` 模块结构并附带 `data-patch-key`，避免回退为单体 `state.ts` 全量 `innerHTML` 覆盖。
