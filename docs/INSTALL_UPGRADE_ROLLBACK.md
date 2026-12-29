# Antigravity AI Hub 安装、升级、安全回退与卸载手册（v0.2.0）

本手册面向 Windows 桌面版 Antigravity App（评估基线 `2.43.1` / `agy 1.5.30` / Node.js `v24+`），覆盖 **本地隔离演练安装、主环境受控安装指引、`0.1.0 (v4) → 0.2.0 (v5)` 升级前暂停与备份、迁移失败封锁与防重安全回退、卸载前远端资源核查与交还**，并明确界定当前安装包（`ai-hub v0.2.0`）**已验证能力**与**尚未启用 / 待授权实测（`NOT_RUN`）边界**。

- **0.2 发布验收总表（55 故事 + 11 场景 + 能力缺口）**：[RELEASE_ACCEPTANCE_0.2.md](./RELEASE_ACCEPTANCE_0.2.md)
- **依赖与开源许可清单**：[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)
- **相关工单验收报告**：[V25-issue-45.md](./tickets/V25-issue-45.md)（升级与集中维护） · [V27-issue-47.md](./tickets/V27-issue-47.md)（0.2 发布总验收） · [T18-issue-19.md](./tickets/T18-issue-19.md)（0.1 生命周期基线）

---

## 1. 本包能力边界（已验证能力 vs 尚未启用 / 待授权实测）

安装前请务必核对当前版本包（`ai-hub-0.2.0.zip`，SQLite 主库 `schemaVersion = 5`，兼容 0.1.0 `schemaVersion = 4` 原地迁移至全局工具箱归属）的真实边界。**自动化与模拟验证绝不等同于真实桌面宿主、陌生用户试用或真实平台消费实测。**

| 模块 / 平台 | 当前状态 | 已通过自动化 / 只读 / 严格校验验证的能力 | 尚未启用或待授权实测（`NOT_RUN`） | 外部工具凭据与隔离边界 |
|---|---|---|---|---|
| **Antigravity 插件包、原生四页右侧栏与全局工具箱** | 0.2.0 确定性打包、严格校验与无头桥接全通过；真实桌面与 5 人试用 `NOT_RUN` | 1. `build/plugin/` 与 `dist/ai-hub-0.2.0.zip` 均通过 `agy plugin validate --strict --json`（0 error / 0 warning）与确定性 SHA-256 清单核验<br>2. 无头 Chromium + 严格默认 CSP（`default-src 'none'`）+ SEP-1865 桥接验证原生四页侧栏（总览/Colab/Flow/AI Studio + 顶栏任务中心/设置）、`320/375/420/860/1000 px`、明暗双主题、`125%/150%` 缩放、全键盘可达、IME/焦点/选区/`scrollTop` 稳定性及消除 `text_only` 误报<br>3. 全局工具箱免建项目直入、按任务关联工作区与单次复制、选择性交接（`grantsNewSpendAuth = 0`）、统一双入口预算/任务中心、5 类执行渠道真值与日常页零工程墙<br>4. 隔离安装、`v4 → v5` 迁移前备份（同名不合并、权限不扩宽）、迁移失败封锁、防重回退与卸载守卫闭环 | 1. 真实 Antigravity 桌面窗口冷启动、连续唤起、重开、账号/工作区切换、输入中刷新与缩放核验：**`NOT_RUN`**<br>2. 5 位陌生用户可用性试用（10/30/90s 与风险辨认）：**`NOT_RUN`** | 自动化与演练脚本严禁触碰 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json` |
| **Google Colab（4 项能力）** | 本机只读对照已验证；独立开停、文件传输、手动复用与长短任务仅隔离假 CLI 验证；真实云端 `NOT_RUN` | 1. **T02 / V09**：本机 `google-colab-cli 0.8.1` 只读对照一致，5 态数据状态、最多 48 点真实曲线（不足 2 点不画假折线）、混合总 CU（非纯赠额）与三态实例归属<br>2. **V10 / T09 / T10**：隔离假 CLI 验证无脚本独立开机/释放（`highMem`/倒计时/`sessions` 核实）、受监督短任务五步闭环与长任务检查点监管及 `RELEASE_PENDING` 告警<br>3. **V11 / V12**：隔离假 CLI 验证指定实例文件浏览与原子 SHA-256 收发（`execCount = 0`、Drive 独立）、Agent 复用手动实例（`newCalls = 0`）与 `interrupt_job`/`restart_kernel` 诚实探测 | 真实 Windows 云端算力独立开机、文件收发、短/长任务、复用与实际 CU 扣费/后端释放实测：**`NOT_RUN`**（需本人确认 `windowsExecutionVerified` 与独立测试预算） | 沿用本机 `colab` CLI 独立授权；卸载绝不删除 OAuth 凭据，撤销登录由原工具完成 |
| **Google Flow（5 项能力）** | 只读解析、按张生图/改图、四维报价生视频/场景编排与失联补下载仅隔离假 CLI 验证；真实平台 `NOT_RUN` | 1. **T03 / V13 / V14**：隔离固定版 `gflow-cli v0.124.0` 多积分池与张数双约束、`Nano Banana` 同名分渠道、原图不可覆盖谱系、5 类改图/放大/提取诚实路由与 SVG XSS 防护<br>2. **T12 / V15 / V16**：四输入模式视频生成与 `specKey` 防复用报价、变价/换号/过期拦截、MP4/WebM 容器检验、本机 0 积分抽帧/场景编排导出一致性与网页/云端分层<br>3. **V17 / T08**：失联项三分支远端证据判定、零重生成单张补下载（`regenerateCalls = 0`）与 `commandId` 跨重启幂等 | 隔离安装真实 `gflow-cli v0.124.0`、官网余额对照与真实生图/改图/生视频扣分及补下载实测：**`NOT_RUN`** | `gflow-cli` 不随插件分发；未核实剪辑命令不默认开放给 Agent；卸载绝不触碰 `gflow` 配置或浏览器登录态 |
| **Google AI Studio（9 类用途 + 跨平台协作）** | 全 9 类用途面板、草稿、网页接手、离线模拟 DOM 许可与多进程跨平台闭环已验证；真实在线安全关闭（`NOT_RUN`） | 1. **T04 / T13 / T14 / V18**：Fail-Closed 四态计费与表面核验（含 `specialized_tool` 净化入口、零付费 API 回退）、按用途草稿与附件预检、四重防注入导入、默认 `bridge = null` 保持 `handoff_required`<br>2. **V19–V24**：Gemini 多轮对话与干净分支、AI Studio Nano Banana 连续改图（锁定 `aistudio_web`）、单/多人配音（WAV/MP3/OGG 校验）、录音转写与 `[0, durationMs]` 时间点边界核验、普通推理 vs `Gemini Decision` 示例与工具禁扩权、Lyria/视频/Live/Build/Agents 5 项实验可用性矩阵（硬锁设备与部署/发布）<br>3. **T15 / T17 / V26**：跨平台受控闭环（Flow 4 选 2 → Gemini 分析 → Colab 复用手动实例零重复开机 + 自主 4 图门禁 + 四类故障冷重启零重投）与四层防伪终验裁决 | 1. 真实在线 `aistudio.google.com` 9 类工具与网页接手实测：**`NOT_RUN`**（默认自动提交安全关闭）<br>2. 主观语音自然度与角色区分度人工试听（V21）：**`NOT_RUN`**<br>3. 真实单平台与真实三平台最小闭环在线消费实测（V26）：**`NOT_RUN`**（`realOnlineAutonomousVerified` 硬锁定为 `false`） | 登录完全在宿主/用户浏览器完成；账本不存 Cookie/Key，卸载绝不触碰浏览器资料 |

---

## 2. 构建与核验可复现安装包

运行前提：本机已安装 Node.js `v24.0.0+` 与 `agy` CLI。

```powershell
# 1. 静态类型检查
npm run typecheck

# 2. 确定性构建插件目录（build/plugin/）、版本压缩包（dist/ai-hub-0.2.0.zip）与校验清单（dist/ai-hub-0.2.0.manifest.json）
npm run build

# 3. 宿主严格校验（目录与 .zip 均要求 0 error / 0 warning）并核对 manifest SHA-256
npm run validate:plugin

# 4. 使用生命周期脚本核验压缩包白名单、脱敏扫描与逐文件 SHA-256
node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.2.0.zip
```

> 确定性说明：`scripts/build.mjs` 使用固定条目顺序与固定 ZIP 时间戳，在相同源码下多次运行 `npm run build` 产出的 `dist/ai-hub-0.2.0.zip` 字节级 SHA-256 完全一致，可直接与 `dist/ai-hub-0.2.0.manifest.json` 比对。

---

## 3. 安装方式

### 3.1 隔离测试环境安装（推荐先演练，零触碰主配置目录）

使用独立的临时目录存放插件与账本数据，**完全不触碰 `%USERPROFILE%\.gemini\config`**：

```powershell
$isolatedRoot = Join-Path $env:TEMP "ai-hub-0.2-isolated-demo"
$pluginsDir   = Join-Path $isolatedRoot "plugins"
$dataDir      = Join-Path $isolatedRoot "data"

# 1. 校验并解压安装至隔离插件目录
node scripts/lifecycle-cli.mjs install --zip dist/ai-hub-0.2.0.zip --plugins-dir $pluginsDir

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
> 3. **先在独立测试工作区隔离验证，再决定是否升级/安装至用户主插件目录。**

**选项 A：仅在单个独立测试工作区加载（推荐首次 0.2 桌面真机验收）**
1. 运行 `npm run build` 与 `npm run validate:plugin` 确认 `build/plugin/` 零错误零警告。
2. 将 `build/plugin/` 复制到独立测试工作区的 `.agents/plugins/ai-hub/` 目录。
3. 使用 Antigravity 桌面 App 打开该测试工作区，在 **Customizations / Plugins** 页面确认出现 **Antigravity AI Hub（0.2.0）**，从侧栏「＋」打开 **AI Hub**（空参数启动），对照 [RELEASE_ACCEPTANCE_0.2.md](./RELEASE_ACCEPTANCE_0.2.md) 第 5 节逐项核验。

**选项 B：由用户本人安装或从 0.1.0 升级至主环境**
1. **升级前务必先暂停派发并备份旧账本与兼容旧包**（见第 4 节）。
2. 确保 `.\build\plugin` 通过 `agy plugin validate .\build\plugin --strict --json`。
3. 由用户本人执行 `agy plugin install .\build\plugin`（或在 Antigravity 桌面端插件管理页启用）。
4. **归档兼容包**：请妥善保存上一版本的 `.zip` 以及 `dist/ai-hub-0.2.0.zip` 与 `dist/ai-hub-0.2.0.manifest.json`，作为升级失败时的兼容回退包。

---

## 4. 安全升级（0.1.0 v4 → 0.2.0 v5）与迁移失败防重回退流程

升级遵循硬性铁律：
> **升级前暂停派发、核对占用、备份账本，保留上个兼容安装包。迁移失败时禁用新提交，先对账，再回退兼容版本。严禁拿旧备份覆盖未决任务后直接重跑！**

### 4.1 升级前准备（暂停派发 + 一致性备份 + 归档兼容包）

在替换任何插件文件之前，必须先执行：

```powershell
$backupRoot = Join-Path $isolatedRoot "backups"

node scripts/lifecycle-cli.mjs prepare-upgrade `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir `
  --backup-dir $backupRoot `
  --compatible-zip "<当前兼容版插件包，例如 dist/ai-hub-0.2.0.zip 或旧版 0.1.0.zip>"
```

该步骤原子完成以下动作：
1. **自动暂停全部已登记范围（含 0.2 全局工具箱 `proj_000000000000` 与全部旧项目）的新任务派发**（更新 `project_dispatch_controls.dispatch_paused = 1` 并写入审计事件）；
2. **全量盘点**所有在途任务（`running` / `queued` / `paused` / `reconciling` / `waiting_handoff`）、未结算预留（`SUM(reserved_delta_minor) > 0`）以及未释放自建远端算力实例；
3. **迁移前先备份**：若检测到旧版 `ai-hub.sqlite`（例如 0.1.0 的 `schemaVersion = 4`），升级准备器会在**触发任何 schema v5 迁移前**直接使用原始只读/事务连接执行 Node 24 原生 `node:sqlite` `backup()`（配合 `PRAGMA wal_checkpoint(TRUNCATE)`、只读 `PRAGMA integrity_check === 'ok'` 与 SHA-256 校验），一致性备份原 `ai-hub.sqlite`、`aistudio-state.sqlite` 及状态文件，并归档兼容版 `.zip` 与脱敏 `backup-manifest.json`。

### 4.1.1 0.1.0（schema v4）→ 0.2.0（schema v5 全局工具箱）归属不变量

升级执行后必须保持以下硬边界（由 **V25 / #45** 与 **V27 / #47** 隔离演练自动化验证）：
- **同名旧项目绝不合并**：例如同名为 `"SharedDemo"` 的工作区项目与别名项目仍保持独立 `project_id` 与独立 `scope_kind`（`workspace` vs `legacy_alias`）；
- **旧项目授权绝不扩大至全局**：0.1.0 窄权限项目策略仅继续约束原旧项目，全局工具箱 `proj_000000000000` 升级后保持无策略、无放权初始态，直至用户本人显式配置；
- **旧数据 100% 归属可找回与持续监管**：历史任务、磁盘产物、未结算预留与活动/待释放实例（含 `RELEASE_PENDING`）均维持原 `project_id` 归属与监管状态；
- **桌面真环境边界不变**：上述升级/回退/卸载均在隔离 `os.tmpdir()` 目录验证；真实 Antigravity 桌面主环境升级与真实在线平台消费仍严格保持 **`NOT_RUN`**。

### 4.2 迁移失败时的保护态与安全回退步骤

当新版本执行 SQLite 数据库迁移中途失败时：
1. **事务自动回滚 + 迁移失败封锁（`MIGRATION_LOCKDOWN`）**：
   - SQLite 自动回滚失败的迁移事务（不留脏表，主库保持原兼容 `schemaVersion`）；
   - 系统立即激活 `MIGRATION_LOCKDOWN`，**硬性拒绝一切新的 `hub_submit` 提交**；
   - 只读查询（`hub_status`、`hub_jobs`、`hub_artifacts`）、诊断导出（`hub_diagnostics`）与原任务对账（`hub_control action="reconcile"`）仍保持可用。
2. **先对账、再执行防重安全回退（严禁盲覆盖旧备份）**：

```powershell
node scripts/lifecycle-cli.mjs rollback `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir `
  --backup-dir "<具体备份目录，例如 backups/bkp_...>"
```

安全回退内部防重铁律：
- **绝对禁止**用旧备份快照盲覆盖已经发出的在途/待对账尝试记录（显式拒绝 `blindOverwritePendingTasks: true`）；
- 若当前 live 账本经 `PRAGMA integrity_check` 完整且 `schemaVersion <= 5`，回退只恢复兼容版本插件包并**直接保留 live 账本**；
- 即使在极端情况下必须基于旧备份恢复，回退器也会先提取并事务合并所有更新的未决任务、尝试记录、远端引用、`global_drafts`、不可变预算账本流水与未释放资源归属；
- 回退后**继续维持项目派发暂停状态**并标记 `postRollbackReconcile.pending = true`。
3. **重启兼容版服务并核查原任务**：
   - 启动回退后的兼容版 `ai-hub-server.mjs`，启动钩子第一步自动执行 `reconcileOnStartup()`，按原远端编号找回未决任务并单次结算（**重复执行次数 = 0、重复扣费 = 0**）；
   - 通过右侧栏「任务中心」与「设置 → 维护」确认无未决异常及 `RELEASE_PENDING` 告警后，再由用户手动恢复派发。

---

## 5. 卸载前检查与安全卸载流程

卸载严格遵守三大红线：
1. **未证实释放的自建远端算力实例默认阻止静默卸载（`RELEASE_PENDING`）**；
2. **100% 完整保留用户项目工作区与工具箱保存目录下的所有产物文件（磁盘零删除）**；
3. **绝不触碰或误删外部工具的独立授权与登录资料**（`colab` CLI OAuth 凭据、`gflow-cli` 配置、浏览器 Cookie/Profile 一律零触碰）。

### 5.1 卸载前全量安全预检

可在右侧栏 **「设置 → 维护」** 卡片直接查看，或在命令行执行：

```powershell
node scripts/lifecycle-cli.mjs preflight-uninstall `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir
```

### 5.2 处理未释放实例并执行隔离卸载

- **首选方式（核实释放后卸载）**：完成远端实例停止与后端 `sessions` 释放核验，确认 `canUninstallDirectly: true` 后执行：

```powershell
node scripts/lifecycle-cli.mjs uninstall `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir
```

- **备选方式（明确交还用户接管后卸载）**：若因网络或上游故障无法自动核实释放，须先前往官方管理页确认全部未释放实例 ID，再显式签署交还清单后卸载：

```powershell
node scripts/lifecycle-cli.mjs uninstall `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir `
  --confirm-handback `
  --handback-ack-ids "<resourceId1>,<resourceId2>"
```

- **主环境桌面端卸载**：在完成上述核查后，在 Antigravity 桌面 App 的 **Customizations / Plugins** 页面卸载插件（或删除测试工作区的 `.agents/plugins/ai-hub/` 目录）。切勿手工编辑 `%USERPROFILE%\.gemini\config\config.json`。
- **外部凭据清理（按需由用户自行操作）**：Colab 使用 `colab` CLI 自身登出或 Google 安全页撤销；Flow 在隔离环境/浏览器清理；AI Studio 在浏览器退出 Google 账号。
