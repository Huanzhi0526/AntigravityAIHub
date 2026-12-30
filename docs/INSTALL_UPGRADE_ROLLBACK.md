# Antigravity AI Hub 安装、升级、安全回退与卸载手册（v0.3.0）

本手册面向 Windows 桌面版 Antigravity App（评估基线 `agy 1.5.30` / Node.js `v24+`），覆盖 **本地隔离演练安装、主环境受控安装指引、`0.1.0 (v4) / 0.2.0 (v5) → 0.3.0 (v5)` 升级前暂停与备份、迁移失败封锁与防重安全回退、三平台受管组件维护与卸载前远端资源核查**，并明确界定 `ai-hub v0.3.0` **已验证能力**与**受阻 / 待授权实测（`BLOCKED` / `NOT_RUN`）边界**。

- **0.3 真实双入口总验收报告（57 故事 + 7 组验收 + 18 项能力）**：[RELEASE_ACCEPTANCE_0.3.md](./RELEASE_ACCEPTANCE_0.3.md)
- **依赖与开源许可清单**：[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)
- **相关工单验收报告**：[R30-issue-78.md](./tickets/R30-issue-78.md)（组件维护与回退） · [R32-issue-80.md](./tickets/R32-issue-80.md)（0.3 总验收） · [V25-issue-45.md](./tickets/V25-issue-45.md)（0.2 升级与集中维护）

---

## 1. 本包能力边界（已验证 vs 受阻 / 待实测）

**安装前先看这里。** 当前包可以识别已有 Colab CLI，但新机在线下载、Flow 受管安装及专用登录尚未接通。Flow 部分新功能尚无实际执行器，AI Studio 会员执行仍受阻。重复安装、尝试真实消费或自行搭建服务器都无法补齐这些缺口。请按[默认接入复核](./RELEASE_ACCEPTANCE_0.3.md)判断可用范围。

安装前请核对当前版本包（`ai-hub-0.3.0.zip`，SQLite 主库 `schemaVersion = 5`，无损承接 0.1.0 `v4` 与 0.2.0 `v5` 账本）的真实边界。**自动化与隔离验证绝不等同于真实桌面宿主、陌生用户试用或真实云端消费实测。**

| 模块 / 平台 | 当前状态 | 已通过自动化 / 只读 / 严格校验的能力 | 保持阻塞或待授权实测（`BLOCKED` / `NOT_RUN`） | 外部工具与隔离边界 |
|---|---|---|---|---|
| **插件包、原生四页右侧栏、全局工具箱与组件维护（R01 / R05 / R06 / R30 / R32）** | 0.3.0 确定性打包、严格校验与无头桥接全通过；真实桌面与 5 人试用 `NOT_RUN` | `build/plugin/` 与 `dist/ai-hub-0.3.0.zip` 均通过 `agy plugin validate --strict --json`（`0 error / 0 warning / 0 notes`）与确定性 SHA-256 清单核验；5 态用途就绪路由、统一授权与零消费 `quoteOnly` 屏障、6 阶段失联防重提交、三平台受管组件维护回退；无头 Chromium 覆证 320–1000 px、明暗双主题、125%–150% 缩放、IME/键盘与日常页零工程墙 | 1. 真实 Antigravity 桌面冷启动、连续唤起、换号、跨区、关栏、刷新与缩放人工核验：**`NOT_RUN`**<br>2. 5 位陌生用户试用（10/30/90s）：**`NOT_RUN`** | 严禁自动修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json` |
| **Google Colab（R02 / R07–R12）** | 本机 `0.8.1` 只读实测 PASS；受管安装/开停/真实 `0.8.1` 文件往返/脚本/复用长任务已隔离自动化验证；真实云端 `NOT_RUN` | 本机 `google-colab-cli 0.8.1` 严格只读对照一致（`mutatingCommandsExecuted = 0`）；锁定 `0.8.1` SHA-256 受管安装；首次受监督开停验证与日常多档位开停；真实 `0.8.1` `ls -s` 纯文本解析（未知元数据不伪造）+ `.part` 往返；已批准 `.py`/`.ipynb` SHA-256 运行；指定实例复用（`newRuntimeCalls=0`、`externalReleaseCalls=0`）与长任务零重复阶段恢复 | 真实 Windows 新机安装、云端算力开停、文件上传下载、脚本运行、长任务与实际 CU 扣费/释放：**`NOT_RUN`** | 优先复用本机兼容 CLI；受管安装隔离于受管目录，卸载绝不删除用户外部工具或 OAuth 凭据 |
| **Google Flow（R03 / R13–R19）** | 隔离未登录真实 `gflow-cli 0.124.0 --help --json` 实测 PASS；安装登录/生图改图/生视频/场景/补下载已隔离自动化验证；真实线上 `NOT_RUN` | 实跑未登录真实 `gflow-cli 0.124.0 --help --json` 修正全部过时命令假设；锁定 `0.124.0` 隔离 `GFLOW_CLI_HOME`（剥离供应商 Key/`.env`）；按模型限次与共享池生图（24h 重置、逐项恢复）、原图不可覆盖改图与 SVG XSS 净化、四模式独立核价生视频、本机 0 积分抽帧与顶层 `scene` 编排、真实 `data media`/`data download` 补下载 | 真实登录 Flow 账号并执行真实生图、改图、生视频扣分与远端补下载：**`NOT_RUN`** | `gflow-cli` 不随插件分发；卸载仅删受管目录，绝不触碰浏览器登录态或用户外部配置 |
| **Google AI Studio 与跨平台成片（R04 / R20–R29 / R31）** | R04 生产门禁保持 **`BLOCKED`**；无服务器 IPC、9 类工具与跨平台成片已隔离自动化验证；真实在线 `NOT_RUN` | R04 5 条路线评估与 7 项最小核验矩阵（默认 `overallVerdict = "blocked"`，严禁回环桥/网页接力/付费 API 替代）；R20 零自建服务器 Named Pipe / POSIX IPC + 32 位 Native Messaging 连接器；R21–R29 全 9 类工具防回退护栏；R31 跨平台 4 阶段成片与断线/缺额零重复恢复 | 1. **R04 生产会员门禁：`BLOCKED`**（待条款合规、扩展分发与 7 项在线核验通过）<br>2. 主观语音人工试听：**`NOT_RUN`**<br>3. 真实三平台在线成片：**`NOT_RUN`** | 零自建服务器；数据库不存 Cookie 或 API Key；严禁静默切换开发者付费 API |

---

## 2. 构建与核验可复现安装包（v0.3.0）

运行前提：本机已安装 Node.js `v24.0.0+` 与 `agy` CLI。

```powershell
# 1. 静态类型检查
npm run typecheck

# 2. 确定性构建 build/plugin/、dist/ai-hub-0.3.0.zip 与 dist/ai-hub-0.3.0.manifest.json
npm run build

# 3. 宿主严格校验（目录与 .zip 均要求 0 error / 0 warning / 0 notes）并核对 manifest SHA-256
npm run validate:plugin

# 4. 校验压缩包白名单、脱敏扫描（sensitiveHits = 0）与逐文件 SHA-256
node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.3.0.zip
```

构建脚本固定 ZIP 条目顺序和时间戳。[换行规则](../.gitattributes) 固定原样复制的五个文件及面板模板的换行格式。Windows 本机使用同一套依赖，在 `core.autocrlf=true` 和 `false` 下分别检出重建，ZIP 均与[收尾记录](./RELEASE_ACCEPTANCE_0.3.md)中的 SHA-256 一致。

升级前把已验证的 ZIP 和同名清单另存到构建目录之外。本机收尾副本位于 `backups/packages/0.3.0/`，不随 Git 分发。回退安装包仅包含插件文件。需要恢复任务、授权和账本时，另按第 4 节准备数据备份。

---

## 3. 安装方式

### 3.1 隔离测试环境安装（推荐优先演练，零触碰主配置目录）

```powershell
$isolatedRoot = Join-Path $env:TEMP "ai-hub-0.3-isolated-demo"
$pluginsDir   = Join-Path $isolatedRoot "plugins"
$dataDir      = Join-Path $isolatedRoot "data"

# 1. 校验并解压安装至隔离插件目录
node scripts/lifecycle-cli.mjs install --zip dist/ai-hub-0.3.0.zip --plugins-dir $pluginsDir

# 2. 对安装后的隔离目录执行 agy 严格校验（要求 0 error / 0 warning）
agy plugin validate (Join-Path $pluginsDir "ai-hub") --strict --json

# 3. 验证独立服务端版本
node (Join-Path $pluginsDir "ai-hub\bin\ai-hub-server.mjs") --version
```

> 安全红线：`scripts/lifecycle-cli.mjs` 内置隔离路径硬守卫，指向 `%USERPROFILE%\.gemini\config` 或 `config.json` 将直接返回 `PATH_FORBIDDEN` 拒绝。

### 3.2 Antigravity 桌面主环境受控安装指引（仅在用户本人明确授权后手工执行）

- **严禁脚本或手工直接编辑 `%USERPROFILE%\.gemini\config\config.json`**。
- **推荐首次真机验收**：将通过 `validate:plugin` 的 `build/plugin/` 复制到独立测试工作区的 `.agents/plugins/ai-hub/`，在 Antigravity 桌面端打开该测试工作区并对照 [RELEASE_ACCEPTANCE_0.3.md](./RELEASE_ACCEPTANCE_0.3.md) 第 5 节人工核验。
- **主环境升级/安装**：先完成第 4 节的暂停派发与备份，再由用户本人执行 `agy plugin install .\build\plugin`，并妥善留存上一兼容版本的 `.zip` 与 `.manifest.json`。

---

## 4. 安全升级（0.1.0 v4 / 0.2.0 v5 → 0.3.0 v5）与迁移失败防重回退

升级铁律：**升级前暂停派发、核对使用中资源与未决结算、备份账本并保留兼容旧包；迁移失败进入 `MIGRATION_LOCKDOWN` 禁止新提交，先对账，再回退兼容版本，严禁拿旧备份覆盖未决任务后直接重跑。**

```powershell
$backupRoot = Join-Path $isolatedRoot "backups"

# 1. 升级前暂停派发 + 一致性备份（v4 迁移前先使用 node:sqlite backup() 备份）
node scripts/lifecycle-cli.mjs prepare-upgrade `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir `
  --backup-dir $backupRoot `
  --compatible-zip "<当前兼容版插件包，例如 dist/ai-hub-0.3.0.zip 或旧版 0.2.0.zip>"

# 2. 若迁移失败（MIGRATION_LOCKDOWN），先对账再执行防重安全回退
node scripts/lifecycle-cli.mjs rollback `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir `
  --backup-dir "<具体备份目录，例如 backups/bkp_...>"
```

- **Schema v5 兼容不变量**：0.3.0 保持核心 SQLite `schemaVersion = 5`，所有 0.3 扩展表按需幂等创建；0.1.0（v4）同名旧项目绝不合并、旧权限绝不扩至全局，0.2.0（v5）已有任务、草稿、预算与资源记录原地无损承接。
- **三平台受管组件维护（R30）**：在右侧栏「设置 → 组件与维护」中可检查、修复、回退或移除本插件受管组件；若存在运行中实例或未决结算（`RESOURCE_OR_SETTLEMENT_IN_USE`），破坏性移除将被强制锁止，且绝不触碰用户原有的外部 CLI 或浏览器凭据。

---

## 5. 卸载前检查与安全卸载流程

1. 未证实释放的自建远端算力实例默认阻止静默卸载（`RELEASE_PENDING`）；
2. 100% 完整保留用户项目工作区与工具箱保存目录下的所有产物文件；
3. 绝不删除外部工具独立凭据（`colab` OAuth、`gflow` 外部配置、浏览器登录态）。

```powershell
# 1. 卸载前安全预检
node scripts/lifecycle-cli.mjs preflight-uninstall --plugins-dir $pluginsDir --data-dir $dataDir

# 2. 确认 canUninstallDirectly = true 后执行隔离卸载
node scripts/lifecycle-cli.mjs uninstall --plugins-dir $pluginsDir --data-dir $dataDir

# （若需在确认交还用户接管未释放实例后卸载）
node scripts/lifecycle-cli.mjs uninstall `
  --plugins-dir $pluginsDir `
  --data-dir $dataDir `
  --confirm-handback `
  --handback-ack-ids "<resourceId1>,<resourceId2>"
```
