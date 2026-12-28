# T18（GitHub Issue #19）验收与交付记录：验证本地安装、升级、回退和卸载

- **对应工单**：[Issue #19 — [T18] 验证本地安装、升级、回退和卸载](https://github.com/Huanzhi0526/AntigravityAIHub/issues/19)（隶属总规格 [Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)）
- **实现分支**：`feat/issue-19-t18`（隔离 Git Worktree 本地分支，基于 Wave 4 主干创建，未执行 `git push`）
- **分支防冲突约定核实**：
  - 安装、升级前准备与备份、迁移失败封锁、防重安全回退、卸载前守卫及能力矩阵全部独立封装于 `src/lifecycle/`（`types.ts`、`isolation-guard.ts`、`capabilities.ts`、`lockdown.ts`、`backup.ts`、`uninstall-guard.ts`、`manager.ts`、`index.ts`）与 `scripts/lifecycle-cli.mjs`；
  - 正式生产数据库 `src/storage/migrations.ts` 保持 **`schemaVersion === 4`** 不变，仅在 `runMigrations(db, options?)` 与 `HubDatabase(dataDir, options?)` 扩展可选 `extraMigrations` 参数以支持真实注入 v5 失败迁移与事务回滚演练；
  - 未修改根目录 `HANDOFF.md`，完整中文运维与安装回退手册写入 [`docs/INSTALL_UPGRADE_ROLLBACK.md`](../INSTALL_UPGRADE_ROLLBACK.md)，独立验收记录写入本文档。
- **绝对安全与零消费声明**：
  - 全程未触碰、未写入用户日常主配置目录（`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）；所有安装、升级、迁移失败、回退与卸载演练均在显式隔离临时目录中完成，并在 `src/lifecycle/isolation-guard.ts` 建立硬拒绝守卫；
  - 未登录任何 Google / Colab / Flow / AI Studio 账号，未外发任何本地素材，未触发任何真实生成、扣费、创建云端实例或切换到开发者付费 API；
  - 真实 Antigravity 桌面 App 主环境加载与三平台真实消耗均诚实标记为 `NOT_RUN`。

---

## 1. 架构设计与开源复用说明

### 1.1 开源与内置模块复用（零新增第三方依赖）

本次未引入任何新增第三方 npm 运行或开发依赖，全部复用项目既有锁定版本及 Node.js 24 原生能力（已同步核对并更新 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) 与 `package-lock.json` 完全一致）：

| 组件 | 锁定版本 | SPDX 许可 | 在 T18 中的复用方式 |
|---|---:|---|---|
| Node.js `node:sqlite`（`DatabaseSync`、`backup`） | Node 24 内置 | MIT | 升级前通过 `PRAGMA wal_checkpoint(TRUNCATE)` + 原生 `backup()` 在线一致性备份 `ai-hub.sqlite` 与 `aistudio-state.sqlite`，备份后只读运行 `PRAGMA integrity_check` 验证 `"ok"`；通过 `extraMigrations` 事务实测 v5 迁移失败自动 `ROLLBACK` |
| Node.js `node:crypto` / `node:fs` / `node:path` | Node 24 内置 | MIT | 逐文件与整包 SHA-256 校验、确定性打包校验清单、备份清单完整性校验、`.part` + 原子重命名落盘与安全路径隔离校验 |
| `fflate` | `0.8.4` | MIT | `scripts/build.mjs` 以固定 `mtime` 生成字节级确定可复现的 `dist/ai-hub-0.1.0.zip`；`src/lifecycle/manager.ts` 在隔离安装与安全回退中校验与解压 `.zip`（通过子路径隔离，**不打包进服务端 `ai-hub-server.mjs`**） |
| `@modelcontextprotocol/server` & `@modelcontextprotocol/ext-apps` | `2.6.0` / `2.2.0` | Apache-2.0 / MIT | 复用 `hub_diagnostics` 共享公开接口扩展 `action: "lifecycle_preflight"`，并在单文件右侧栏「预算」页渲染版本、能力矩阵与升级/卸载前检查卡片 |
| `tsx` | `4.23.16` | MIT | 在 `scripts/lifecycle-cli.mjs` 通过 `tsx/esm/api` 的 `register()` 直接调用 `src/lifecycle/index.ts` 单一事实源，零重复逻辑 |

### 1.2 核心模块变更清单

- **打包与校验加固（`scripts/build.mjs`、`scripts/validate-plugin.mjs`、`THIRD_PARTY_NOTICES.md`、`package.json`）**：
  - `scripts/build.mjs`：固定 ZIP 确定性时间戳（`2026-01-01T00:00:00.000Z`），连续重复构建产出的 `dist/ai-hub-0.1.0.zip` 字节级 SHA-256 完全一致；同目录生成严格脱敏的 `dist/ai-hub-0.1.0.manifest.json`（含整包与 7 个白名单文件的字节数与 SHA-256，不污染 `build/plugin/` 白名单目录）。
  - `scripts/validate-plugin.mjs`：在 `agy plugin validate build/plugin --strict --json` 与 `agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` 基础上，新增 `dist/ai-hub-0.1.0.manifest.json` 全量 SHA-256 核对。
  - `scripts/lifecycle-cli.mjs`：提供可复现命令行演练入口（`verify-package`、`install`、`prepare-upgrade`、`rollback`、`preflight-uninstall`、`uninstall`），强制拒绝任何指向用户主配置目录的路径。
- **存储层迁移测试扩展（`src/storage/migrations.ts`、`src/storage/database.ts`）**：
  - 正式生产 `HUB_MIGRATIONS` 保持 v1–v4（`schemaVersion === 4`）不变；新增 `MigrationFailedError` 与可选 `extraMigrations`，事务失败自动回滚；`HubDatabase` 增补 `getMetaValue`/`setMetaValue`/`getDataDir`。
- **核心生命周期引擎（`src/lifecycle/`）**：
  - `isolation-guard.ts`：硬拒 `%USERPROFILE%\.gemini\config`、`config.json`、Zip Slip 穿越、项目工作区产物目录与外部工具凭据目录（`.config/colab`、`gflow-cli`、浏览器 User Data 等）。
  - `capabilities.ts`：定义本包（`v0.1.0`）能力验证矩阵单一事实源，诚实区分已验证能力与尚未启用/`NOT_RUN` 边界。
  - `lockdown.ts`：持久化 `MIGRATION_LOCKDOWN` 迁移失败保护态与 `postRollbackReconcile` 回退待对账状态；在 `WorkerEngine.submitPlan` 入口硬拦截全部新提交（`MIGRATION_LOCKDOWN`），在 `reconcileOnStartup` 完成后自动标清回退对账态并保持派发暂停。
  - `backup.ts`：基于 Node 24 原生 `node:sqlite` `backup()` + `wal_checkpoint(TRUNCATE)` + `PRAGMA integrity_check` + SHA-256 生成脱敏 `backup-manifest.json` 与兼容 `.zip` 归档，并提供 `verifyBackupIntegrity`。
  - `uninstall-guard.ts`：跨表扫描活动/待对账/待接手/未结算预留任务、聚合未释放自建远端实例（`remote_resource_ownership` + `colab_owned_runtimes` + `job_runtimes`），提供严格项目隔离的 `buildLifecycleSnapshotSummary` 与全库 `preflightUninstall`；对存在未释放实例默认返回 `RELEASE_PENDING` 阻塞静默卸载，并校验完整的 `handbackConfirmation`。
  - `manager.ts`：实现 `verifyPluginPackageZip`、`installPluginIsolated`、`prepareUpgrade`、`runUpgrade`、`rollbackAfterFailedUpgrade`（显式硬拒 `blindOverwritePendingTasks: true`，支持直接保留事务回滚后的 live 账本及极端情况下基于旧备份无损合并保留全部未决尝试与远端引用，兼容不可变账本触发器 `INSERT OR IGNORE`）、`executeIsolatedUninstall`。
- **共享接口与右侧栏视图（`src/shared/`、`src/worker/engine.ts`、`src/server/`、`src/panel/`）**：
  - `src/shared/errors.ts` 新增 `MIGRATION_LOCKDOWN`；`hub_diagnostics` 新增 `action: "lifecycle_preflight"`，并在 `HubSnapshot.lifecycle` 暴露同源摘要；
  - 右侧栏「预算」页新增 `lifecycle-preflight-card`（展示包版本、迁移封锁告警、`RELEASE_PENDING` 卸载阻塞提示、四项能力验证矩阵与全键盘可操作的「刷新升级/卸载预检」按钮），保持 `320px`/`375px`/`860px` 零水平溢出。
- **文档与测试**：
  - 新增 [`docs/INSTALL_UPGRADE_ROLLBACK.md`](../INSTALL_UPGRADE_ROLLBACK.md)、本文档 `docs/tickets/T18-issue-19.md`；
  - 扩展 `tests/plugin/validate-package.test.ts`，新增 `tests/unit/lifecycle-manager.test.ts`、`tests/integration/lifecycle-e2e-stdio.test.ts`、`tests/ui/lifecycle-panel-bridge.test.ts`。

---

## 2. 完整复现命令

```powershell
# 1. 静态类型检查
npm run typecheck

# 2. 确定性构建插件目录（build/plugin/）、版本包（dist/ai-hub-0.1.0.zip）与校验清单（dist/ai-hub-0.1.0.manifest.json）
npm run build

# 3. 宿主严格校验（目录与 .zip 均要求 0 error / 0 warning）并核对 manifest SHA-256
npm run validate:plugin

# 4. 验证生命周期 CLI 包完整性检查（零敏感命中）
node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip

# 5. 全量自动化测试（既有 105 项 + 新增 6 项 = 111/111 通过，50 套件，0 失败，0 跳过）
npm test
```

---

## 3. 逐条 Acceptance Criteria 验收证据（严格分级）

| Issue #19 验收条目 | 证据分级 | 具体验证证据 |
|---|---|---|
| **AC1**：交付可复现构建的版本化安装包、依赖与许可清单、安装和回退说明。目录及包均通过严格校验，桌面加载另行验证 | **本机只读 / 严格校验实测（PASS）** + **自动化测试验证（PASS）** + **待授权实测（NOT_RUN）** | **本机只读 / 严格校验实测**：连续两次 `npm run build` 产出的 `dist/ai-hub-0.1.0.zip`（575.7 KiB，7 个白名单文件）SHA-256 完全一致（`ae31864e0632b917c9847dfcecb08ee06ec5a3cda8f29b23ecc8c919c6d5e1d8`），并与 `dist/ai-hub-0.1.0.manifest.json` 逐文件精确匹配；`agy plugin validate build/plugin --strict --json`、`agy plugin validate dist/ai-hub-0.1.0.zip --strict --json` 以及隔离解压安装后的 `<isolated>/ai-hub` 目录均返回 `errors=0, warnings=0, notes=0`；已核对 `THIRD_PARTY_NOTICES.md` 与 `package-lock.json` 全部直接及传递依赖一致；已交付完整中文指南 `docs/INSTALL_UPGRADE_ROLLBACK.md`。<br>**待授权实测（`NOT_RUN`）**：真实 Antigravity 桌面 App 主环境加载与人工点击交互保持 `NOT_RUN`（严守不修改用户主配置目录红线）。 |
| **AC2**：升级前暂停新派发并备份必要记录。模拟迁移失败，回退后先查原任务再恢复，不重复执行 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/lifecycle-manager.test.ts` 与 `tests/integration/lifecycle-e2e-stdio.test.ts`：<br>1. `prepareUpgrade` 自动暂停全部已登记项目的新派发，使用 Node 24 `node:sqlite` `backup()` + WAL TRUNCATE + `PRAGMA integrity_check` + SHA-256 备份 `ai-hub.sqlite` 与关联状态并归档兼容 `.zip`；<br>2. `runUpgrade` 真实注入失败的 v5 迁移 SQL，SQLite 事务回滚使库停留在 `schemaVersion === 4`（无脏表残留），立即激活 `MIGRATION_LOCKDOWN` 拒绝一切新 `hub_submit`（独立 MCP 子进程实测返回 `MIGRATION_LOCKDOWN`），同时只读查询与 `hub_diagnostics(lifecycle_preflight)` 仍可用；<br>3. 硬拒 `blindOverwritePendingTasks: true`（`POLICY_CONFLICT`）；分别验证常规保留 live 账本回退与极端场景下“备份后窗口新增未决尝试 + 旧备份基础库无损合并保留未决尝试与远端引用”双路径；回退至兼容 v0.1.0 后重启服务端，第一步先执行 `reconcileOnStartup` 找回原远端任务并完成单次结算，**`resubmitCount === 0`、`attemptCount === 1`、预算零双扣**。 |
| **AC3**：卸载前列出未决任务和运行资源并核实已释放或明确交还用户。保留用户产物，不误删其他工具授权 | **模拟 / 自动化测试验证（PASS）** | `tests/unit/lifecycle-manager.test.ts` 与 `tests/integration/lifecycle-e2e-stdio.test.ts`：<br>1. `preflightUninstall` 与 `scripts/lifecycle-cli.mjs preflight-uninstall` 完整列出未决任务、未结算预留、待接手步骤及未释放自建 Colab 实例（附官方核查链接 `https://colab.research.google.com/`）；<br>2. 存在 `release_pending` 实例时，无确认或漏签任一资源 ID 均被 `RELEASE_PENDING` 阻止静默卸载且保留隔离插件目录；<br>3. 显式签署完整 `handbackConfirmation`（覆盖全部未释放资源 ID 与官方管理页责任确认）后在账本写入 `handed_back_to_user` 审计回执并仅移除隔离插件目录；验证项目工作区 `AIHub/outputs/...` 产物文件 100% 完好且 SHA-256 逐字节一致，隔离模拟的外部工具凭据（伪 `colab`/`gflow`/浏览器 Cookie）100% 零触碰且 SHA-256 一致；同时验证硬拒 `%USERPROFILE%\.gemini\config\plugins`、`config.json` 与工作区/外部凭据目录误删（`PATH_FORBIDDEN`）。 |
| **AC4**：在隔离测试项目演示安装、升级失败、回退及卸载，明确本包已验证的能力与未启用的平台 | **模拟 / 自动化测试验证（PASS）** | `tests/integration/lifecycle-e2e-stdio.test.ts` 从真实 `dist/ai-hub-0.1.0.zip` 解压至隔离目录并贯通安装 → 产出产物与失联任务 → 升级备份 → v5 迁移失败封锁 → 防重安全回退与启动对账恢复 → 拦截与交还卸载全流程；`tests/ui/lifecycle-panel-bridge.test.ts` 通过本机无头 Chrome + 严格默认 CSP + SEP-1865 桥接实测右侧栏「预算」页展示版本（`v0.1.0 · DB v4`）、四项能力验证矩阵（已验证 vs 未启用/`NOT_RUN`）、`RELEASE_PENDING` 卸载阻塞提示、全键盘触发 `hub_diagnostics(lifecycle_preflight)` 刷新以及 `320px`/`375px`/`860px` 全三页零水平溢出与零控制台/CSP 报错。 |
| **AC5**：提交可复现的验收记录，区分模拟、实测和未验证项。公开证据须脱敏，真实消耗须有另行设定的测试预算 | **本机只读 / 严格校验实测（PASS）** + **模拟 / 自动化测试验证（PASS）** + **待授权实测（NOT_RUN）** | **本机只读 / 严格校验实测**：`npm run typecheck`（0 错误）、`npm run build`（确定性 SHA-256 可复现）、`npm run validate:plugin`（目录 + ZIP 零错误零警告 + manifest SHA-256 匹配）、全仓增量文件与打包内容脱敏静态扫描 `SENSITIVE_HITS=0`、`db.schemaVersion === 4`。<br>**模拟 / 自动化测试验证**：`npm test` **111 / 111 通过（50 套件，0 失败，0 跳过）**。<br>**待授权实测（`NOT_RUN`）**：真实 Antigravity 桌面主环境安装与 `aux_pane` 人工交互、以及三平台真实账号/真实扣费端到端实测均明确标记 `NOT_RUN`。 |

---

## 4. 未决风险与后续说明

1. **真实 Antigravity 桌面主环境安装与 `aux_pane` 加载（`NOT_RUN`）**：本票已严格验证插件包、`agy plugin validate --strict --json`、隔离目录安装与无头浏览器 SEP-1865 桥接，但真实桌面 App 进程内的插件发现、侧栏「＋」入口、`aux_pane` 渲染与多轮会话体验仍需用户授权后在独立测试工作区人工确认。
2. **Wave 5 其他未开放能力（#11 / #13 / #15 / #16 / #18）**：在对应工单合入主干并完成实测前，能力验证矩阵与手册均诚实标注为“尚未启用 / `NOT_RUN`”，避免误导使用者。
3. **本机 `agy plugin install` 参数形态注意**：经本机 `agy 1.5.30` 实测，`agy plugin install <target>` 接受解压后的插件**目录**而非 `.zip` 文件本身，已在 `docs/INSTALL_UPGRADE_ROLLBACK.md` 中明确标注解压目录安装步骤。
