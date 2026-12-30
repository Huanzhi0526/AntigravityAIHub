# R30 · Issue #78 验收报告：组件维护与回退

- 分支：`feat/r30-78`（基线 `fa71a53`，已合入 R07 #55、R13 #61、R20 #68）
- 关联规格：Issue #48（用户故事 3–6、56）
- 数据库迁移：**未修改 `src/storage/migrations.ts`**（模拟 0.3 迁移失败与回退验证复用 `runMigrations` 的 `extraMigrations` 参数，未提前升库版本号）

## 变更摘要

1. **新增统一三平台组件维护与回退安全守卫模块**（`src/lifecycle/component-maintenance.ts`）：
   - `buildUnifiedComponentInventory(...)`：真实汇聚 R07（`buildColabManagedInstallInventory` + `ColabManagedInstaller`）、R13（`FlowManagedSetupManager` + `FLOW_PINNED_RELEASE`）与 R20（`buildManagedUninstallSpec` + `buildAiStudioExtensionManifestSpec` + `AiStudioMemberConnector`），统一区分来源 `managed` / `user_installed` / `not_installed`、锁定版本 vs 当前检测版本、脱敏账号别名、隔离边界（`touchesMainConfig: false`、`preservesUserInstalls: true`、`preservesAuthHistory: true`、`preservesArtifacts: true`）以及 AI Studio 的 R04 阻塞状态。
   - `inspectResourceAndSettlementGuard(...)`：全量清点所有作用域项目下的 `remote_resource_ownership`（运行中 / `RELEASE_PENDING`）、`colab_owned_runtimes`、`job_runtimes`（使用真实列名 `session_name`）、未完成/待对账任务（`queued`/`running`/`paused`/`reconciling`/`waiting_handoff`）、未结算预留（`SUM(reserved_delta_minor) > 0`）与 AI Studio 待接手/未决许可，同时统计用户产物（`job_artifacts` + `diagnostics_preserved_artifacts`）与授权历史（`policy_change_history` + `authorization_grants`）。只要存在任何未核清项目即返回 `blocked: true` 与 `RESOURCE_OR_SETTLEMENT_IN_USE`。
   - `assertManagedSubdirContained(...)`：强制将受管组件清理限定于 `<dataDir>/managed-tools/<platform>` 严格子目录内，硬性拦截用户主配置目录（`~/.gemini/config`、`config.json`）、外部 CLI 目录、日常浏览器配置与用户工作区（返回 `PATH_FORBIDDEN`）。
   - `repairManagedComponent(...)`：非破坏性修复核查（Colab 刷新只读安装计划、Flow 执行只读 `inspect`、AI Studio 校验规格并在未放行时诚实返回 `R04_GATE_BLOCKED`，绝不回退回环测试桥或付费 API；全程 `executionUnlocked: false`）。
   - `recheckAfterAccountSwitch(...)`：换号后只读复查（Colab 保持只读、Flow 触发 R13 `account_switch_confirm_required` 强确认守卫、AI Studio 保持 R04 阻塞或隔离态切号暂停；旧授权不自动沿用，`executionUnlocked: false`）。
   - `removeManagedComponentOnly(...)`：三重硬门禁——① Agent 无权静默移除（必须 `callerRole === "panel"` 且 `userConfirmed === true`，否则返回 `CONFIRMATION_REQUIRED`）；② 活动资源/未结算任务存在时硬性禁止（`RESOURCE_OR_SETTLEMENT_IN_USE`，零文件删除）；③ 仅清理受管子目录内文件，100% 保留用户自装 CLI（`colab` / `gflow`）、日常 Chrome、授权历史、用户产物与待处理记录，零触碰主配置。
   - `exportSanitizedComponentDiagnostics(...)`：导出统一组件盘点与守卫摘要 JSON，并经 `detectSensitivePatterns` 强校验（**0 敏感命中**）。
2. **共享错误码、类型与模块导出**：
   - `src/shared/errors.ts`：新增 `RESOURCE_OR_SETTLEMENT_IN_USE`。
   - `src/shared/types.ts`：扩展 `HubDiagnosticsAction`（新增 `component_inventory` / `repair_component` / `account_switch_recheck` / `remove_managed_component`），新增 `ComponentSourceKind`、`ComponentIsolationBoundary`、`ManagedComponentInventoryItem`、`ResourceSettlementGuardItem`、`ResourceSettlementGuardReport`、`UnifiedComponentInventorySummary`、`ComponentMaintenanceResult`，并在 `LifecycleSnapshotSummary` 上新增可选字段 `componentInventory?`。
   - `src/lifecycle/index.ts` 与 `src/diagnostics/index.ts`：导出 R30 维护与脱敏导出接口。
3. **双入口 MCP 与服务层挂载**：
   - `src/server/snapshot.ts`：在 `HubService.handleDiagnostics` 接入 4 个新动作，并在 `lifecycle_preflight` 与 `buildSnapshot` 的 `lifecycle.componentInventory` 中挂载统一组件盘点；扩展 `formatDiagnosticsResultAsText` 文本输出。
   - `src/server/mcp-server.ts`：扩展共享工具 `hub_diagnostics`（`visibility: ["model", "app"]`，硬性传递 `callerRole: "agent"` 禁止 Agent 静默删除受管组件）；新增面板专用工具 `hub_app_component_maintenance`（`visibility: ["app"]`，传递 `callerRole: "panel"`）。
4. **设置 → 维护 右栏 UI 组件**：
   - 新增 `src/panel/views/settings-components.ts` 并最小化挂载到 `src/panel/views/settings.ts`（日常四个主标签页保持干净无工程墙），支持展示三平台受管/自装来源、锁定与当前版本、AI Studio R04 阻塞提示、活动资源硬拦截横幅、修复核查/换号复查/二次确认移除受管组件，以及 375px 零横向溢出。
   - 最小化更新 `src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts`。

## 分层验收证据

### (a) 离线 / 受控 / 隔离自动化验证

- 新增 R30 单元测试：`npx tsx --test tests/unit/r30-component-maintenance-rollback.test.ts` → **5/5 PASS**
  - 统一盘点三平台受管/自装组件、锁定版本、AI Studio R04 阻塞与脱敏诊断零泄露
  - 非破坏性修复核查与换号复查（Flow 触发 `account_switch_confirm_required`、Colab 只读、AI Studio R04 阻塞）
  - 活动资源/`RELEASE_PENDING`/未结算预留/待对账任务硬拦截 `RESOURCE_OR_SETTLEMENT_IN_USE` + Agent 禁静默删除 `CONFIRMATION_REQUIRED`
  - 仅移除受管目录：100% 保留用户自装 CLI、日常 Chrome、授权历史、用户产物与主配置路径拦截 `PATH_FORBIDDEN`
  - 升级模拟迁移失败（schema v6 SQL 异常）触发 `MIGRATION_LOCKDOWN` 拦截 `WorkerEngine.submitPlan()` + 硬拒旧备份盲覆盖 + 安全回退保留未决尝试与远端引用 + 重开 `reconcileOnStartup()` 自动对账并维持派发暂停
- 新增 R30 MCP stdio 集成测试：`npx tsx --test tests/integration/r30-component-maintenance-stdio.test.ts` → **1/1 PASS**（真实打包产物 `build/plugin/bin/ai-hub-server.mjs`，核验 `hub_diagnostics` 与 `hub_app_component_maintenance` 权限分离、活动资源硬拦截、释放后仅移除受管目录并保留授权历史及 `lifecycle_preflight` 透出 `componentInventory`）
- 新增 R30 无头 Chrome SEP-1865 面板测试：`npx tsx --test tests/ui/r30-component-maintenance-panel.test.ts` → **1/1 PASS**（验证「设置 → 维护」渲染三平台条目、R04 阻塞提示、活动资源阻塞横幅禁用移除按钮、点击 AI Studio 修复核查诚实返回 R04 阻塞，以及 375px 零横向溢出）
- 回归测试批次（21 个测试文件，涵盖 `r30-*`、`lifecycle-*`、`diagnostics-*`、`v25-*`、`r07-*`、`r13-*`、`r20-*`）：**43/46 PASS**
  - 全部 R30（7/7）、R07、R13、R20、diagnostics 单元/集成/UI、lifecycle 单元/集成及 `v25` 升级回退单元/stdio 均 **PASS**。
  - **既有无关基线差异（未在本票修改）**：以下 3 项均因基线已存在的 `src/panel/views/aistudio-feasibility.ts` 与 `src/panel/views/aistudio-speech.ts` 日常视图包含字面量 `NOT_RUN` 导致断言失败，与 R30 改动无关：
    - `tests/ui/lifecycle-panel-bridge.test.ts`
    - `tests/ui/v25-settings-maintenance-panel.test.ts`
    - `tests/unit/v25-upgrade-rollback-settings.test.ts`

### (b) 本地只读 / 类型 / 严格打包校验（PASS）

- `npm run typecheck` → exit 0（0 error）
- `npm run build` → exit 0（`panel.html` 836.4 KiB，`ai-hub-server.mjs` 4629.2 KiB，`dist/ai-hub-0.2.0.zip` sha256 `fe22d3bb010f2cae...`）
- `npm run validate:plugin` → PASS（plugin directory、plugin zip 与 manifest SHA-256 均 `errors=0, warnings=0, notes=0`）

### (c) 真实线上 / 桌面 / 陌生用户验证（`NOT_RUN`）

- 真实联网下载、升级与卸载受管 `google-colab-cli` / `gflow-cli`：`NOT_RUN`
- 真实账号登录、切换、在线查询与消费：`NOT_RUN`（本票不授予登录、上传、开机、消费权限）
- 真实 Antigravity 桌面宿主加载与主环境升级/卸载（严禁触碰 `%USERPROFILE%\.gemini\config` 与 `config.json`）：`NOT_RUN`
- 真实 AI Studio Chrome Web Store 扩展与 HKCU 注册表写入/移除：`NOT_RUN`（R04 门禁保持阻塞）
- 5 位陌生用户可用性验收：`NOT_RUN`

## 供后续工单复用的导出接口（R32）

- `buildUnifiedComponentInventory(...)`
- `inspectResourceAndSettlementGuard(...)`
- `assertManagedSubdirContained(...)`
- `repairManagedComponent(...)`
- `recheckAfterAccountSwitch(...)`
- `removeManagedComponentOnly(...)`
- `exportSanitizedComponentDiagnostics(...)`
- `LifecycleSnapshotSummary.componentInventory`
- MCP 工具：`hub_diagnostics`（扩展 4 个维护动作）与 `hub_app_component_maintenance`（面板专用 `visibility: ["app"]`）

## 变更文件清单

- `src/shared/errors.ts`
- `src/shared/types.ts`
- `src/lifecycle/component-maintenance.ts`（新增）
- `src/lifecycle/index.ts`
- `src/diagnostics/index.ts`
- `src/server/snapshot.ts`
- `src/server/mcp-server.ts`
- `src/panel/views/settings-components.ts`（新增）
- `src/panel/views/settings.ts`
- `src/panel/types.ts`
- `src/panel/state.ts`
- `src/panel/main.ts`
- `tests/unit/r30-component-maintenance-rollback.test.ts`（新增）
- `tests/integration/r30-component-maintenance-stdio.test.ts`（新增）
- `tests/ui/r30-component-maintenance-panel.test.ts`（新增）
- `docs/tickets/R30-issue-78.md`（新增）

## 安全与隐私核验

- 已对全部新增与修改文件执行 `detectSensitivePatterns` 扫描：**0 命中**。
