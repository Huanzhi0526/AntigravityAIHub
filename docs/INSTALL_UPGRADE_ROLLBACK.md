# Antigravity AI Hub 安装、升级、安全回退与卸载手册（v0.1.0）

本手册面向 Windows 桌面版 Antigravity App（评估基线 `2.43.1` / `agy 1.5.30` / Node.js `v24+`），覆盖 **本地隔离演练安装、主环境受控安装指引、升级前暂停与备份、迁移失败封锁与防重安全回退、卸载前远端资源核查与交还**，并明确界定当前安装包（`ai-hub v0.1.0`）**已验证能力**与**尚未启用 / 待授权实测（`NOT_RUN`）边界**。

- 依赖与开源许可清单：[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)
- 项目唯一主方案：[反重力三平台插件制造方案.md](../反重力三平台插件制造方案.md)
- 工单独立验收报告：[T18-issue-19.md](./tickets/T18-issue-19.md)

---

## 1. 本包能力边界（已验证能力 vs 尚未启用 / 待授权实测）

安装前请务必核对当前版本包（`ai-hub-0.1.0.zip`，SQLite 主库 `schemaVersion = 5`，兼容 0.1.0 `schemaVersion = 4` 原地迁移至全局工具箱归属）的真实边界。**自动化与模拟验证绝不等同于真实桌面宿主或真实平台消费实测。**

| 模块 / 平台 | 当前状态 | 已通过自动化 / 只读 / 严格校验验证的能力 | 尚未启用或待授权实测（`NOT_RUN`） | 外部工具凭据与隔离边界 |
|---|---|---|---|---|
| **Antigravity 插件包与右侧栏** | 打包校验、无头桥接与本机授权 CLI 安装发现已验证；桌面 `aux_pane` 人工点击仍 `NOT_RUN` | 1. `build/plugin/` 与 `dist/ai-hub-0.1.0.zip` 均通过 `agy plugin validate --strict --json`（0 error / 0 warning）<br>2. 确定性可复现打包与 `dist/ai-hub-0.1.0.manifest.json` 逐文件 SHA-256 摘要<br>3. 无头 Chromium + 严格默认 CSP（`default-src 'none'`）+ SEP-1865 桥接验证三标签页、全键盘操作与 `320px`/`375px`/`860px` 零水平溢出<br>4. 隔离目录安装、升级前备份、迁移失败封锁、防重回退与卸载守卫自动化闭环<br>5. 经用户明确授权通过 `agy plugin install .\build\plugin` 安装至 `%USERPROFILE%\.gemini\config\plugins\ai-hub`，`agy plugin list` 与语言服务器 `GetAllPlugins` 均确认 `ai-hub 0.1.0` 为 `enabled`（`1 skill (ai-hub), 1 MCP server (ai-hub_hub)`） | 真实 Antigravity 桌面窗口内 `aux_pane` 右侧栏人工渲染与点击交互核验（**`NOT_RUN`**） | 自动化与演练脚本严禁触碰 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json` |
| **Google Colab** | 本机只读对照已验证；短/长任务监管与检查点仅隔离假 CLI 验证；真实云端 `NOT_RUN` | 1. **T02**：本机 `google-colab-cli 0.8.1` 只读查询对照一致，混合总 CU 显式标为“非纯赠额”、三态实例归属与陈旧降级<br>2. **T09**：隔离假 CLI 子进程验证受监督短任务五步闭环（`new → upload → exec → download → stop → sessions`）与 `RELEASE_PENDING` 告警<br>3. **T10**：隔离假 CLI 子进程验证 `.py`/`.ipynb` 模板门禁、阈值前主动保存检查点、暂停续监、四类故障受限回收与三态交付报告 | 真实 Windows 云端算力开机、短/长任务运行与 CU 扣费/释放实测：**`NOT_RUN`**（需本人确认 `windowsExecutionVerified` 与独立测试预算） | 沿用本机 `colab` CLI 独立授权；AI Hub 卸载绝不删除 OAuth 凭据，撤销登录由原工具完成 |
| **Google Flow** | 只读解析、按张生图与按报价生视频仅隔离假 CLI 验证；真实平台 `NOT_RUN` | 1. **T03**：隔离固定版 `gflow-cli v0.124.0` 只读解析每日/月度积分池、默认不补扣 AI credits、429 退避与风控停试<br>2. **T11**：隔离假 `gflow` 子进程验证按张独立核价、单次积分硬上限、四项二进制图像核验与单张补下载（禁止整批重跑）<br>3. **T12**：隔离假 `gflow` 子进程验证四维独立视频核价（禁复用图片报价）、防盲目退款取消、MP4/WebM 容器校验与 `AI_HUB_FLOW_VIDEO_DISABLED` 独立隔离 | 隔离安装真实 `gflow-cli v0.124.0`、官网余额对照与真实生图/生视频扣分实测：**`NOT_RUN`** | `gflow-cli` 不随插件分发；AI Hub 卸载绝不触碰 `gflow` 配置或浏览器登录态 |
| **Google AI Studio** | 计费核验、草稿、人工接手、离线模拟 DOM 许可与三平台串联（含受控零人工接手）已验证；真实在线自动提交安全关闭（`NOT_RUN`） | 1. **T04**：Fail-Closed 三态计费风险拦截、纯净普通 Playground URL 净化、项目内本地草稿与附件 SHA-256 预检（零上传零付费 API）<br>2. **T13**：`waiting_handoff` 人工网页接手、四重校验纯数据导入（防提权注入）与幂等单次下游推进<br>3. **T14**：默认 `bridge=null` 诚实保持 `handoff_required`；本地 `127.0.0.1` 离线无头 Chromium 模拟 DOM 验证一次性许可、双阶段复查、付费突变零提交无损降级与失联对账防重交<br>4. **T15（#16）**：多进程协议级自动化验证「AI Studio 分析 → Flow 4 张参考图 → Colab 4 图硬门禁试跑 → `delivery-manifest.json`」（标注为“允许人工接手的三平台集成验收”）<br>5. **T17（#18）**：多进程受控离线（`127.0.0.1` 模拟 Playground DOM + 假 `gflow` + 假 `colab`）零人工接手三平台自动贯通、换号/超预算/回执丢失/三重冷重启零重复恢复、无损降级管理版与不可伪造的双层终验裁决（`AutonomyVerificationVerdict`） | 1. 真实在线 `aistudio.google.com` 宿主浏览器自动提交与端到端人工跑通：**`NOT_RUN`**（默认自动提交安全关闭）<br>2. **T17（#18）真实在线三平台自主终验**：**`NOT_RUN`**（缺独立真实测试预算与三平台真实在线最小闭环实测，`realOnlineAutonomousVerified` 硬锁定为 `false`，严禁以离线模拟或假 CLI 冒充实测） | 登录完全在宿主/用户浏览器完成；账本不存 Cookie/Key，卸载绝不触碰浏览器资料 |
| **预算、调度、恢复与治理** | 自动化全闭环（受控模拟驱动） | **T05–T08 / T16**：四级分单位预算、本人可信确认、零消费 `hub_plan`、并发原子预留、暂停/恢复/取消、启动先对账、原产物补下载、脱敏诊断导出、两步式安全历史清理与防重 `requestKey` 墓碑 | 上述所有规则的真实三平台消费端到端验收：**`NOT_RUN`**（需用户单独授权并设定独立测试预算） | 账本存放于隔离/私有 `--data-dir`，项目仅保留 `AIHub/outputs/` 可交付产物 |

---

## 2. 构建与核验可复现安装包

运行前提：本机已安装 Node.js `v24.0.0+` 与 `agy` CLI。

```powershell
# 1. 静态类型检查
npm run typecheck

# 2. 确定性构建插件目录（build/plugin/）、版本压缩包（dist/ai-hub-0.1.0.zip）与校验清单（dist/ai-hub-0.1.0.manifest.json）
npm run build

# 3. 宿主严格校验（目录与 .zip 均要求 0 error / 0 warning）并核对 manifest SHA-256
npm run validate:plugin

# 4. 使用生命周期脚本核验压缩包白名单、脱敏扫描与逐文件 SHA-256
node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.1.0.zip
```

> 确定性说明：`scripts/build.mjs` 使用固定条目顺序与固定 ZIP 时间戳，在相同源码下多次运行 `npm run build` 产出的 `dist/ai-hub-0.1.0.zip` 字节级 SHA-256 完全一致，可直接与 `dist/ai-hub-0.1.0.manifest.json` 比对。

---

## 3. 安装方式

### 3.1 隔离测试环境安装（推荐先演练，零触碰主配置目录）

使用独立的临时目录存放插件与账本数据，**完全不触碰 `%USERPROFILE%\.gemini\config`**：

```powershell
$isolatedRoot = Join-Path $env:TEMP "ai-hub-isolated-demo"
$pluginsDir   = Join-Path $isolatedRoot "plugins"
$dataDir      = Join-Path $isolatedRoot "data"

# 1. 校验并解压安装至隔离插件目录
node scripts/lifecycle-cli.mjs install --zip dist/ai-hub-0.1.0.zip --plugins-dir $pluginsDir

# 2. 对安装后的隔离目录直接执行 agy 严格校验（要求 0 error / 0 warning）
agy plugin validate (Join-Path $pluginsDir "ai-hub") --strict --json

# 3. 仅验证独立服务端版本与启动帮助（不修改任何主配置）
node (Join-Path $pluginsDir "ai-hub\bin\ai-hub-server.mjs") --version
```

> 安全红线：`scripts/lifecycle-cli.mjs` 内置隔离路径硬守卫，如果 `--plugins-dir` 或 `--data-dir` 指向 `%USERPROFILE%\.gemini\config` 或 `config.json`，命令将直接拒绝并返回 `PATH_FORBIDDEN`。

### 3.2 Antigravity 桌面主环境受控安装指引（仅在用户明确授权后人工执行）

> **重要提醒**：
> 1. 严禁脚本或手工直接编辑 `%USERPROFILE%\.gemini\config\config.json`（该文件包含用户权限授权与系统设置，直接改写会破坏并发状态）。
> 2. 经本机核实，`agy 1.5.30` 的 `agy plugin install <target>` 接收的是**插件目录**（而非 `.zip` 文件本身）。
> 3. **先验证工作区隔离目录，再决定是否装入用户主插件目录。**

**选项 A：仅在单个独立测试工作区加载（推荐首次桌面真环境验收）**
1. 运行 `npm run build` 与 `npm run validate:plugin` 确认 `build/plugin/` 零错误零警告。
2. 将 `build/plugin/` 复制到独立测试工作区的 `.agents/plugins/ai-hub/` 目录。
3. 使用 Antigravity 桌面 App 打开该测试工作区，在 **Customizations / Plugins** 页面确认出现 **Antigravity AI Hub**，从侧栏「＋」打开 **AI Hub**（空参数启动），核验项目选择、右侧栏三页渲染与全键盘操作。

**选项 B：由用户本人安装至主环境**
1. 先将 `dist/ai-hub-0.1.0.zip` 解压到临时目录（例如 `.\build\plugin`），确保通过 `agy plugin validate .\build\plugin --strict --json`。
2. 由用户本人执行 `agy plugin install .\build\plugin`（或在 Antigravity 桌面端通过插件管理页面启用），切勿跳过权限审阅。本机在用户明确授权后已通过该命令完成安装至 `%USERPROFILE%\.gemini\config\plugins\ai-hub`（`agy plugin list` 与语言服务器 `GetAllPlugins` 确认 `ai-hub 0.1.0, enabled`，组件为 `1 skill (ai-hub), 1 MCP server (ai-hub_hub)`）；桌面窗口内 `aux_pane` 人工点击交互与真实外部三平台消费仍保持 **`NOT_RUN`**。
3. **保存兼容安装包**：请将 `dist/ai-hub-0.1.0.zip` 与 `dist/ai-hub-0.1.0.manifest.json` 归档保存，作为未来升级失败时的兼容回退包。

---

## 4. 安全升级与迁移失败防重回退流程

升级遵循主方案第六节的硬性铁律：
> **升级前暂停派发、核对占用、备份账本，保留上个兼容安装包。迁移失败时禁用新提交，先对账，再回退兼容版本。严禁拿旧备份覆盖未决任务后直接重跑！**

### 4.1 升级前准备（暂停派发 + 一致性备份 + 归档兼容包）

在替换任何插件文件之前，必须先执行：

```powershell
$backupRoot = Join-Path $isolatedRoot "backups"

node scripts/lifecycle-cli.mjs prepare-upgrade `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir `
  --backup-dir $backupRoot `
  --compatible-zip dist/ai-hub-0.1.0.zip
```

该步骤原子完成以下动作：
1. **自动暂停全部已登记范围（含 0.2 全局工具箱 `proj_000000000000` 与全部旧项目）的新任务派发**（更新 `project_dispatch_controls.dispatch_paused = 1` 并写入审计事件）；
2. **全量盘点**所有在途任务（`running` / `queued` / `paused` / `reconciling` / `waiting_handoff`）、未结算预留（`SUM(reserved_delta_minor) > 0`）以及未释放自建远端算力实例；
3. **迁移前先备份**：若检测到旧版 `ai-hub.sqlite`（例如 0.1.0 的 `schemaVersion = 4`），升级准备器会在**触发任何 schema v5 迁移前**直接使用原始只读/事务连接执行 Node 24 原生 `node:sqlite` `backup()`（配合 `PRAGMA wal_checkpoint(TRUNCATE)`、只读 `PRAGMA integrity_check === 'ok'` 与 SHA-256 校验），一致性备份原 `ai-hub.sqlite`、`aistudio-state.sqlite` 及状态文件，并归档兼容版 `.zip` 与脱敏 `backup-manifest.json`。

### 4.1.1 0.1.0（schema v4）→ 0.2（schema v5 全局工具箱）归属不变量

升级执行后必须保持以下硬边界（由 **V25 / #45** 隔离演练自动化验证）：
- **同名旧项目绝不合并**：例如同名为 `"SharedDemo"` 的工作区项目与别名项目仍保持独立 `project_id` 与独立 `scope_kind`（`workspace` vs `legacy_alias`）；
- **旧项目授权绝不扩大至全局**：0.1.0 窄权限项目策略（例如仅 Flow、低限额）仅继续约束原旧项目，全局工具箱 `proj_000000000000` 升级后保持无策略、无放权初始态，直至用户本人显式配置；
- **旧数据 100% 归属可找回与持续监管**：历史任务、磁盘产物、未结算预留与活动/待释放实例（含 `RELEASE_PENDING`）均维持原 `project_id` 归属与监管状态；
- **桌面真环境边界不变**：上述升级/回退/卸载均在隔离 `os.tmpdir()` 目录验证；真实 Antigravity 桌面主环境安装与真实在线平台消费仍严格保持 **`NOT_RUN`**。

### 4.2 迁移失败时的保护态与安全回退步骤

当新版本执行 SQLite 数据库迁移中途失败时：
1. **事务自动回滚 + 迁移失败封锁（`MIGRATION_LOCKDOWN`）**：
   - SQLite 自动回滚失败的迁移事务（不会留下半迁移脏表，主库保持原兼容 `schemaVersion`）；
   - 系统立即激活 `MIGRATION_LOCKDOWN`（落盘 `lifecycle-state.json` 与 `hub_meta`），**硬性拒绝一切新的 `hub_submit` 提交**；
   - 只读查询（`hub_status`、`hub_jobs`、`hub_artifacts`）、诊断导出（`hub_diagnostics`）与原任务对账（`hub_control action="reconcile"`）仍保持可用。
2. **先对账、再执行防重安全回退（严禁盲覆盖旧备份）**：

```powershell
# 使用 prepare-upgrade 生成的具体备份目录（含 backup-manifest.json 与 compatible-package/*.zip）
node scripts/lifecycle-cli.mjs rollback `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir `
  --backup-dir "<具体备份目录，例如 backups/bkp_...>"
```

安全回退内部防重铁律：
- **绝对禁止**用旧备份快照盲覆盖已经发出的在途/待对账尝试记录（代码显式拒绝 `blindOverwritePendingTasks: true`）；
- 若当前 live 账本经 `PRAGMA integrity_check` 完整且 `schemaVersion <= 5`，回退只恢复兼容版本插件包并**直接保留 live 账本**（`preserve_live_ledger_no_blind_overwrite`）；
- 即使在极端情况下必须基于旧备份恢复，回退器也会先提取并事务合并所有更新的未决任务、尝试记录（`attempt_id` / `idempotency_token`）、远端引用（`remote_ref` / `expected_remote_ref`）、全局草稿（`global_drafts`）、不可变预算账本流水与未释放资源归属（`backup_base_with_merged_pending_attempts`）；
- 回退后**继续维持项目派发暂停状态**并标记 `postRollbackReconcile.pending = true`。
3. **重启兼容版服务并核查原任务**：
   - 启动回退后的兼容版 `ai-hub-server.mjs`，服务端启动钩子第一步即自动执行 `reconcileOnStartup()`，按原远端编号找回未决任务并完成单次结算（**重复执行次数 = 0、重复扣费 = 0**）；
   - 通过右侧栏「任务」/「预算」页确认原任务均已核清且无 `RELEASE_PENDING` 告警后，再由用户手动点击「恢复派发」。

---

## 5. 卸载前检查与安全卸载流程

卸载严格遵守三大红线：
1. **未证实释放的自建远端算力实例默认阻止静默卸载（`RELEASE_PENDING`）**；
2. **100% 完整保留用户项目工作区下的所有产物文件（`AIHub/outputs/...` 零删除）**；
3. **绝不触碰或误删外部工具的独立授权与登录资料**（`colab` CLI OAuth 凭据、`gflow-cli` 配置、浏览器 Cookie/Profile 一律零触碰；如需退出账号，请由原工具或浏览器自行完成）。

### 5.1 卸载前全量安全预检

也可以在右侧栏 **「设置 → 维护」** 卡片（`升级与卸载预检`）直接查看，或在命令行执行：

```powershell
node scripts/lifecycle-cli.mjs preflight-uninstall `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir
```

核查输出重点：
- `unreleasedResources`：若存在任何 `running` 或 `release_pending` 自建实例，`canUninstallDirectly` 为 `false`、`blockingCode` 为 `RELEASE_PENDING`。
- `pendingJobs` / `unsettledReservationJobs` / `waitingHandoffs`：确认在途任务、未结算预留与待网页接手步骤。
- `userArtifacts`：确认项目产物清单均标注为“完整保留、磁盘零删除”。

### 5.2 处理未释放实例并执行隔离卸载

- **首选方式（核实释放后卸载）**：先完成远端实例停止与后端 `sessions` 释放核验，重新运行 `preflight-uninstall` 确认 `canUninstallDirectly: true` 后执行：

```powershell
node scripts/lifecycle-cli.mjs uninstall `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir
```

- **备选方式（明确交还用户接管后卸载）**：若因网络或上游故障无法自动核实释放，必须先前往官方管理页（例如 `https://colab.research.google.com/`）确认或记录全部未释放实例 ID，再由用户显式签署逐一确认的交还清单后卸载：

```powershell
node scripts/lifecycle-cli.mjs uninstall `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir `
  --confirm-handback `
  --handback-ack-ids "<resourceId1>,<resourceId2>"
```

- **主环境桌面端卸载**：在完成上述核查后，在 Antigravity 桌面 App 的 **Customizations / Plugins** 页面卸载插件（或删除测试工作区的 `.agents/plugins/ai-hub/` 目录）。切勿手工编辑 `%USERPROFILE%\.gemini\config\config.json`。
- **外部凭据清理（按需由用户自行操作）**：
  - Google Colab：使用本机 `colab` CLI 自身登出命令或在 Google 账号安全页撤销授权；
  - Google Flow：在隔离的 `gflow-cli` 环境或浏览器中自行清理会话；
  - Google AI Studio：直接在浏览器退出 Google 账号即可。
