# R07（Issue #55）验收报告：Colab 新机安装

- **工单编号**：`#55` / `R07`（父规格 `#48`，用户故事 2–6、22、23）
- **分支 / 基线**：`feat/r07-55`（基线 `0ff6ab5`，前置 R01 `#49` 与 R02 `#50` 已合入）
- **状态**：离线/受控自动化测试（单元、打包 MCP stdio 集成、Playwright SEP-1865 无头右栏 UI）、构建与严格插件包校验全部 `PASS`；真实干净无 CLI 新机在线安装、真实 Colab 开停/执行/传输（R08）、Antigravity 真实桌面端交互与 5 人试用保持 `NOT_RUN`。
- **架构与安全边界核验**：
  - `src/storage/migrations.ts` **零修改**（采用模块内幂等 `CREATE TABLE IF NOT EXISTS colab_managed_installs / colab_managed_install_state` + 隔离目录 `receipt.json`）。
  - `HANDOFF.md` **零修改**（由集成负责人合入主干时统一更新）。
  - 未修改 `%USERPROFILE%\.gemini\config`、`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。
  - 未执行任何真实云端登录、文件上传、PyPI 在线静默下载、Colab 开停/消费或 `git push`。
  - **绝不在打开插件时静默下载**；真实确认安装（`confirm_install`）与移除受管安装（`remove_managed`）均强制要求右侧栏本人操作（`callerRole === "panel"` + 一次性 `confirmationToken` + `userConfirmed === true`），并对 Agent 快照脱敏屏蔽 `confirmationToken`（`[REDACTED_PANEL_ONLY]`）。
  - 安装、回滚、跳过复用与登录后自动复查均**绝不自动解锁执行或开机**（`executionUnlocked: false`）。

## 变更摘要

1. **受管安装核心模块（新增）**
   - `src/adapters/colab/managed-installer.ts`（经 `src/adapters/colab/index.ts` 导出）：
     - `COLAB_PINNED_RELEASE`：锁定官方基线 `google-colab-cli==0.8.1`，官方 wheel SHA-256 `ea7cb8a6a2ec33ac02394dc7be8acd11ca1f31444e1fa529813e8298a1d0b29e`，目标平台 `win32-x64`，Python ≥ `3.12`，`dryRunResolvedPackageCount: 68`，`cleanMachineInstallEvidence: "NOT_RUN"`。
     - `COLAB_PINNED_LOCK_REQUIREMENTS`、`buildColabUvDryRunArgs()`、`buildColabUvStageInstallArgs()`、`buildColabStagingCommandsPreview()`：固定参数数组与 `--only-binary :all: --require-hashes`，**零任意 shell 拼接**。
     - `buildColabInstallDisclosure()`：完整安装前披露（官方 PyPI 来源、SHA-256、预期下载量/68 个包干跑解析证据、隔离受管目录且不要求预装 Python 或手改 PATH、权限范围、卸载方式、上游仅列 Linux/macOS 风险与干净新机 `NOT_RUN` 边界）。
     - `selectColabInstallStrategy()`：
       - `skip_reuse_compatible`：检测到兼容且健康（或仅待登录）的本机 `0.8.1` 时自动跳过安装，绝不重装或替换登录；
       - `install_managed_parallel_keep_user`：检测到不兼容版本时并行准备受管版本，绝不覆盖用户原有 CLI；
       - `install_managed_fresh`：未检测到 CLI 时在受管隔离目录全新准备。
     - `ColabManagedInstaller`：
       - 支持注入 `ColabInstallerTransport` 供离线/受控测试，默认 `UnconfiguredColabInstallerTransport` 诚实拒绝未批准的在线静默下载；
       - 在 `dataDir/managed-tools/colab/staging/<installId>/` 完成准备、主包 SHA-256 严格校验、依赖锁定校验与只读自检后执行原子切换（含旧 `current/` 备份回滚）；
       - 遇 `cancelled` / `network_error` / `hash_mismatch` / `post_check_failed` 自动回滚清理暂存目录，**完整保留原有 CLI、旧受管版本与原任务输入草稿**；
       - `recheckAfterLogin()` 触发统一 `recognizeLocalColabCli` 复查账号与只读状态，自动回到原草稿位置且保持 `executionUnlocked: false`；
       - `removeManagedColabInstall()` 仅删除 `dataDir/managed-tools/colab/` 内受管产物，绝不卸载或改动用户原有 CLI 与主配置。
     - `buildColabManagedInstallInventory()` / `installer.getInventory()`：面向 **R30（#78）** 的脱敏受管安装盘点接口。
2. **共享类型、服务与 MCP 接线**
   - `src/shared/types.ts`：新增浏览器安全类型 `ColabInstallStrategy`、`ColabInstallFailureKind`、`ColabManagedInstallStatus`、`ColabPinnedReleaseManifest`、`ColabInstallDisclosure`、`ColabPreservedTaskDraft`、`ColabManagedInstallPlan`、`ColabManagedInstallReceipt`、`ColabManagedInstallSummary`、`ColabSetupAction`、`ColabSetupOperationResult` 及标签常量，并在 `PlatformStatusSummary` 增量添加可选 `colabManagedInstall`。
   - `src/server/snapshot.ts`：`HubService` 挂载 `colabManagedInstaller`，新增统一入口 `handleColabSetup(input, host, callerRole)`，在 `buildSnapshot`（含全局工具箱场景）透出 `colabManagedInstall`，在 `formatSnapshotAsText()` 同步输出状态、基线 `0.8.1`、dry-run 包数 `68` 与干净新机 `NOT_RUN`。
   - `src/server/mcp-server.ts`：
     - 注册仅限面板调用的 `hub_app_colab_setup`（`visibility: ["app"]`）；
     - 扩展 `hub_status` 支持可选 `colabSetupAction`（仅限 `status` / `plan_install` / `recheck_after_login`）与 `colabDraft`，并在 `redactSnapshotForModel()` 中将 `pendingPlan.confirmationToken` 脱敏为 `[REDACTED_PANEL_ONLY]`。
   - `src/server/index.ts`：启动时注入共享 `ColabManagedInstaller`（绑定 `config.dataDir` 与统一 `sharedColabLocateOptions`，**启动时不自动下载**）。
3. **右栏面板界面**
   - `src/panel/views/colab-setup.ts`（新增）：独立披露卡片，展示来源、SHA-256（支持 375px 自动换行）、68 个包预演证据 vs 干净新机 `NOT_RUN`、权限/卸载/风险折叠详情、本人勾选确认框、取消并保留草稿、回滚重试、登录后复查与仅移除受管安装确认。
   - `src/panel/views/colab.ts`、`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts`：最小化挂载 `renderColabSetupSection` 与 `colab-setup-*` 动作路由，并在取消/回滚/登录后复查时自动恢复原草稿参数。
4. **测试套件（新增）**
   - `tests/unit/r07-colab-managed-installer.test.ts`
   - `tests/integration/r07-colab-managed-installer-stdio.test.ts`
   - `tests/ui/r07-colab-managed-installer-panel.test.ts`

## 面向 R30（#78）的受管安装盘点接口

- `buildColabManagedInstallInventory({ db?, dataDir? })`（`src/adapters/colab/managed-installer.ts`）
- `ColabManagedInstaller.getInventory()`（`src/adapters/colab/managed-installer.ts`）
- `ColabManagedInstallInventory` / `ColabManagedInstallReceipt`（`src/adapters/colab/managed-installer.ts`、`src/shared/types.ts`）
- 字段均不含个人绝对路径，明确标注 `managedOnly: true`、`touchesMainConfig: false`、`preservesUserCli: true` 与 `cleanMachineInstallEvidence: "NOT_RUN"`。

## 验收分层结果

### (a) 离线 / 受控自动化验证（`PASS`）

- 类型检查与构建：
  - `npm run typecheck`：退出码 `0`。
  - `npm run build`：退出码 `0`（`panel.html` 796.8 KiB，`ai-hub-server.mjs` 4394.0 KiB，`dist/ai-hub-0.2.0.zip` sha256=`5b6759eec03b35c4...`）。
- R07 与 Colab 回归测试批次（`--test-concurrency=4`）：
  - 首次全批次：**39 / 40 PASS**（唯一失败为 `tests/ui/r07-colab-managed-installer-panel.test.ts` 结尾 `finally` 临时 SQLite WAL 目录 Windows `EPERM` 清理异常，所有断言均已通过）；修复 `finally` 先关闭 `service.aiStudio.store` 并容忍 Windows 临时 WAL 重试清理后单独复跑：
  - `tests/ui/r07-colab-managed-installer-panel.test.ts`：**1 / 1 PASS**（fail `0`）。
  - 合计覆盖 **40 / 40 PASS**（不含重复计次）：
    - `tests/unit/r07-colab-managed-installer.test.ts`：5 / 5 PASS（官方 `0.8.1` SHA-256 与 68 包预演元数据；兼容 `0.8.1` 自动跳过且不调用下载器；Agent 越权确认/移除拦截 + 官方哈希不匹配回滚；不兼容版本并行安装保留原 CLI + 登录后复查恢复草稿 + 仅移除受管安装；`network_error` / `post_check_failed` / `cancel` 回滚清理暂存并保留草稿）。
    - `tests/integration/r07-colab-managed-installer-stdio.test.ts`：1 / 1 PASS（打包产物 `build/plugin/bin/ai-hub-server.mjs` 注册 `hub_app_colab_setup` 为 `visibility: ["app"]`，经 `hub_status` 输出完整披露与 `NOT_RUN`，对模型脱敏屏蔽 `confirmationToken`，并保持 `executionUnlocked: false` 与草稿保留）。
    - `tests/ui/r07-colab-managed-installer-panel.test.ts`：1 / 1 PASS（无头 Chromium SEP-1865 桥接验证披露卡片、勾选确认前按钮禁用、SHA-256 失败回滚保留草稿、重试提交、登录后自动复查恢复草稿且不解锁启动按钮、375px 宽度零水平溢出、零敏感泄漏）。
    - 既有回归测试（`r02-*`、`r01-purpose-next-step-panel`、`colab-adapter`、`v09-*`、`v10-*`、`colab-card-ui`）：33 / 33 PASS。

### (b) 依赖解析预演与严格插件包校验（`PASS` / 引用既有基线）

- 严格包校验 `npm run validate:plugin`：退出码 `0`（插件目录、ZIP、manifest SHA-256 均 `errors=0, warnings=0, notes=0`）。
- 依赖解析预演（dry-run）证据（来自 `AI-Hub-0.3-首次使用与连接方案.md` 第 3 节既有核对基线，本票未执行在线安装）：
  - `uv pip install --dry-run`（Windows x64、CPython 3.14.8、PyPI、仅二进制包）解析出含主包 `google-colab-cli==0.8.1` 在内 **68 个包**，无实际安装。

### (c) 真实干净新机安装 / 真实在线执行 / 桌面与 5 人试用（`NOT_RUN`）

- 真实干净无 CLI Windows x64 新机受管安装验收：**`NOT_RUN`**（已在 `COLAB_PINNED_RELEASE`、`ColabManagedInstallSummary`、MCP 文本摘要与右栏界面中明确标注 `NOT_RUN`，绝不以 dry-run 冒充实测）。
- 全量 68 个传递依赖 SHA-256 锁文件审计与在线下载启用：**`NOT_RUN`**（默认 `UnconfiguredColabInstallerTransport` 安全关闭）。
- Colab 真实开停、脚本执行、小文件往返与受监督释放（R08）：**`NOT_RUN`**
- Antigravity 真实桌面端侧栏冷启动/重开交互验收：**`NOT_RUN`**
- 5 位陌生用户可用性试用：**`NOT_RUN`**

## 脱敏说明

本报告、新增/修改源代码、测试与构建产物均不包含个人用户名、本机绝对路径、邮箱、OAuth 令牌、Cookie 或真实余额；已对所有变更文件运行 `detectSensitivePatterns` 扫描，命中数为 `0`。
