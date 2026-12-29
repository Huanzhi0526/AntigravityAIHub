# V25 · Issue #45 — 集中设置与维护并验证旧版升级回退

- **对应工单**：GitHub Issue #45（父规格 #20 · 用户故事 6、15、50、54）
- **分支 / 基线**：`feat/v02-45`（基于 `main` / `214c799`）
- **本票边界**：未修改 `src/storage/migrations.ts`（保持 schema v5）；在 `src/panel/views/settings.ts` 仅改动 `renderDiagnosticsSection` 与 `renderMaintenanceSection`（未改动 `renderBudgetSection`）；未触碰 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`；未触发任何真实云端登录、上传或付费调用。

---

## 1. 交付摘要

1. **集中设置诊断与维护（`src/panel/views/settings.ts`）**
   - **设置 → 诊断**：完整展示宿主与桥接状态、Colab/Flow（含 `toolName`、`detectedVersion`/`expectedVersion`、`versionStatus`）与 AI Studio 桥接状态；支持在**全局工具箱**与旧项目两种模式下导出脱敏诊断，明确保证 `0 凭据 / 0 提示词原文 / 0 跨项目 · 0 敏感路径`，并兼容未落盘内存摘要展示。
   - **设置 → 维护**：两步式安全清理（`preview_cleanup` → `execute_cleanup`）清晰列出可清理数量（任务/事件/已关闭草稿/已完结提案）与受保护数量（活动/待接手任务、待对账/未结算预留、未释放实例、磁盘用户素材零删除）；升级与卸载预检卡片明确区分**打包与隔离验证（已验证）**与**真实桌面主环境安装 / 真实平台在线消费（`NOT_RUN`）**，并在激活时展示 `MIGRATION_LOCKDOWN`、回退后待对账及 `RELEASE_PENDING` 阻塞告警与产物/凭据保护承诺。
   - **日常视图审计**：确认 `overview` / `colab` / `flow` / `aistudio` 4 个日常页均不含工程验收矩阵、`NOT_RUN` 墙、`MIGRATION_LOCKDOWN` 或升级/卸载清单。
2. **脱敏导出加固（`src/diagnostics/exporter.ts`）**
   - 将 `global_drafts.prompt_text` 与 `global_drafts.title` 纳入 `FORBIDDEN_COLUMNS_EXCLUDED` 与零泄露扫描黑名单，确保全局草稿原文绝不泄露到全局工具箱或旧项目的诊断导出中。
3. **0.1.0（schema v4）→ 0.2（schema v5 全局工具箱）升级、回退与卸载守卫（`src/lifecycle/`）**
   - `uninstall-guard.ts`：新增 `listAllScopeProjects(db)`，确保 `buildLifecycleSnapshotSummary` 与 `preflightUninstall` 同时覆盖全局工具箱（`proj_000000000000`）与全部旧项目，杜绝遗漏全局归属的 `RELEASE_PENDING` 实例；空库预检返回 schema `0`。
   - `manager.ts`：
     - `prepareUpgrade()` 在检测到磁盘为旧版 schema（如 0.1.0 `v4`）时，**先于迁移**通过原始 SQLite 连接暂停全部旧项目新派发、盘点未决任务与未释放资源并完成 `PRAGMA integrity_check === 'ok'` 与 SHA-256 验证的 `v4` 备份（保持原库仍为 `v4` 直至 `runUpgrade` 执行）；在已为 `v5` 库上覆盖全局工具箱与全部旧项目。
     - `runUpgrade()` 失败回滚事务并进入 `MIGRATION_LOCKDOWN` 时向全部范围写入审计事件。
     - `mergePendingLedgerRecordsIntoBackupBase()` 纳入 `global_drafts`，确保极端回退合并下全局草稿与未决尝试记录零丢失。
     - `rollbackAfterFailedUpgrade()` 保持全局工具箱与全部旧项目处于 `dispatch_paused = 1` 并记录审计。
   - `capabilities.ts` & `docs/INSTALL_UPGRADE_ROLLBACK.md`：更新 0.1（v4）→ 0.2（v5）归属不变量、备份先于迁移、防重回退及诚实 `NOT_RUN` 边界说明。

---

## 2. 验收证据分层

### (a) 自动化 / 模拟 / 受控隔离验证 — **PASS**

| 测试文件 | 覆盖内容 | 结果 |
|---|---|---|
| `tests/unit/v25-upgrade-rollback-settings.test.ts` | 真实隔离 0.1.0（v4）夹具（含同名 `"SharedDemo"` 工作区与别名项目、运行中与 `RELEASE_PENDING` 实例、未结算预留、磁盘产物、窄 Flow-only 策略）→ 迁移前 v4 备份校验 → v4→v5 升级（不合并重名、不扩权至全局工具箱、旧归属 intact）→ 注入 v6 迁移失败触发 `MIGRATION_LOCKDOWN` → 硬拒盲覆盖 → 最坏备份合并回退（保留未决尝试/远端引用/`global_drafts`、零重复尝试）→ 全局工具箱 `RELEASE_PENDING` 阻断卸载 → 释放后卸载保留用户产物与外部凭据；`global_drafts` 脱敏防泄露；4 个日常页无工程墙 | **3 / 3 PASS** |
| `tests/integration/v25-lifecycle-v4-to-v5-stdio.test.ts` | 真实隔离 v4→v5 升级后拉起打包版 `ai-hub-server.mjs`（stdio MCP）：空参 `hub_open` 进入全局工具箱（不合并重名、策略 v0 空权限）；全局工具箱草稿隐私 + 脱敏导出 + 清理预览 + `lifecycle_preflight` 检出旧项目 `RELEASE_PENDING` 且如实标记 `NOT_RUN`；显式切回旧项目验证策略/产物 intact 与跨模式脱敏 | **1 / 1 PASS** |
| `tests/ui/v25-settings-maintenance-panel.test.ts` | 无头 Chromium + 严格默认 CSP + SEP-1865 桥接（全局工具箱，375×760）：4 个日常页零 `NOT_RUN`/矩阵/维护清单；设置→诊断依赖行与脱敏导出；设置→维护清理预览（可清理 vs 受保护计数）与维护预检（隔离已验证 vs 桌面 `NOT_RUN` vs 消费 `NOT_RUN`、`RELEASE_PENDING` 告警、零横向溢出） | **1 / 1 PASS** |
| 回归：`lifecycle-manager`、`diagnostics-and-cleanup`、`lifecycle-e2e-stdio`、`diagnostics-cleanup-stdio`、`lifecycle-panel-bridge`、`diagnostics-panel-bridge` | 原有 T16 与 T18 全量单元/stdio/UI 回归 | **11 / 11 PASS** |

总计：**16 / 16 PASS，0 fail，0 skipped**。

### (b) 本机只读 / 严格校验 — **PASS**

- `npm run typecheck`：退出码 0（0 errors）
- `npm run build`：退出码 0（`build/plugin/`、`dist/ai-hub-0.1.0.zip`、`dist/ai-hub-0.1.0.manifest.json` 确定性构建完成，`zipSha256=f9aa62cd7a481453cb4c32f80242a037c8bc0dd14a0702a01e00316b3dccf1a9`）
- `npm run validate:plugin`：退出码 0（目录与 zip 均为 `errors=0, warnings=0, notes=0`；manifest SHA-256 校验通过）
- `node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip`：退出码 0（`valid: true`, `fileCount: 7`, `sensitiveHits: 0`, `errors: []`）

### (c) 真实桌面交互 / 5 人试用 / 真实在线云端消费 — **`NOT_RUN`**

- 真实 Antigravity 桌面主配置目录安装、`aux_pane` 实时渲染与人工点击交互：**`NOT_RUN`**
- 5 位陌生用户可用性试用：**`NOT_RUN`**
- 真实 Google Colab / Flow / AI Studio 在线登录、上传、扣费与释放闭环：**`NOT_RUN`**（本票不授予任何真实消费权限）
