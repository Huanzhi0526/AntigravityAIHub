# R10（Issue #58）· 0.3 Colab 文件往返 · 验收报告

- **工单编号**：`#58` / `R10`（父规格 `#48`，用户故事 13、29）
- **分支 / 基线**：`feat/r10-58`（基于 `main`，包含 0.2.0、R08 `#56` 与 R09 `#57`）
- **日期**：2026-12-30
- **状态**：离线 / 受控 / 隔离自动化验证与严格包校验全部 `PASS`；真实云端 Colab 0.8.1 文件浏览、真实上传下载往返与云盘归档联调、Antigravity 真实桌面端侧栏交互与陌生用户试用保持 `NOT_RUN`。
- **架构与安全边界核验**：
  - `src/storage/migrations.ts` **零修改**（使用幂等 `CREATE TABLE IF NOT EXISTS colab_r10_transfers` 与 `colab_r10_drive_auth` 持久化传输记录与独立云盘归档授权）。
  - `HANDOFF.md` **零修改**（由集成负责人合入主干时统一更新）。
  - 未修改 `%USERPROFILE%\.gemini\config`、`%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。
  - 未执行任何真实云端登录、文件上传、Colab 开机/停机、消费或 `git push`。
  - 保留 `src/adapters/colab/file-browser.ts` 与既有 0.2 V11 测试兼容；仅修正 `src/adapters/colab/exec-whitelist.ts` 以放行真实 `0.8.1` 顶层 `ls -s <aihub-*> <remoteDir>`，并同步更新 `tests/unit/v11-colab-file-transfer.test.ts` 中已记录的 0.2 错误断言。
  - **额外发现并顺手修复主干预存缺陷**：`main` 分支（合入 R19 `0434d5a` 后）`src/server/mcp-server.ts` 存在重复注册 `hub_app_set_tab`，导致调用 `createHubMcpServer` 的 UI 测试启动即报 `Tool hub_app_set_tab is already registered`；已移除重复的一处注册，保留末尾唯一注册。

## 一、变更摘要

1. **真实 `google-colab-cli 0.8.1` 白名单与纯文本解析（修改 `src/adapters/colab/exec-whitelist.ts`、新增 `src/adapters/colab/file-roundtrip.ts`）**
   - 核对上游 `google-colab-cli 0.8.1` `files.py`：`colab files` 子命令不存在（退出 2），真实顶层命令为：
     - `colab ls -s <SESSION> <REMOTE_DIR>`（逐行纯文本名称，目录末尾带 `/`，无 `sizeBytes` / `sha256` / `isSymlink` / `mtime`）
     - `colab upload -s <SESSION> <LOCAL_FILE> <REMOTE_DEST>`
     - `colab download -s <SESSION> <REMOTE_FILE> <LOCAL_DEST>`
   - 移除 `DENIED_EXEC_SUBCOMMANDS` 中的 `"ls"`，新增严格白名单分支：仅放行 `ls -s <aihub-*> </content|/content/...>`；`rm`、`edit`、`drivemount` 及只读发现白名单 `src/adapters/colab/whitelist.ts` 仍保持硬拦截。
   - 导出 `parseRealColabLsPlainText(stdout, remoteDir)`：
     - 剥离 ANSI 控制码，逐行解析文件名与目录标记（末尾 `/`）。
     - 识别 `[colab] Error:` 并抛明确异常；拒绝旧版伪结构化标记 `AIHUB_FILES_JSON:`；过滤 `..`、斜杠、控制字符等异常行。
     - 缺失元数据一律诚实标为 `null` / `"unknown"`（`sizeStatus` / `sha256Status` / `symlinkStatus` / `mtimeStatus` 均为 `"unknown"`），附带 `COLAB_REAL_LS_HONESTY_NOTE`：**绝不伪造完整性或元数据**。
2. **受权范围往返校验与 `.part` 原子下载（`src/adapters/colab/file-roundtrip.ts`，经 `src/adapters/colab/index.ts` 导出）**
   - 提供 `ColabRealFileRoundtripService`（同时支持 R09 `colab_daily_runtimes` 与 V10 `colab_standalone_runtimes`）：
     - 校验 `hub_owned` 与实时 `whoami` / `sessions`；过期、已释放或后端已消失实例一律拦截并返回 `RUNTIME_EXPIRED`。
     - 硬性拦截路径穿越（`..`）、未授权目录（`UNAUTHORIZED_DIR`）、软链接逃逸（`SYMLINK_ESCAPE_BLOCKED`）、敏感文件名（`.env` 等）与同名静默覆盖（默认 `conflictStrategy: "fail"`，返回 `OVERWRITE_BLOCKED`；显式 `"rename"` 时安全重命名且绝不覆盖原文件）。
     - 下载先写入唯一 `.part` 临时文件，遇中断、超时、`ENOSPC`、截断或 SHA-256 不一致时立即删除 `.part` 并完整保留已有成品文件（`partCleanedUp: true`、`existingFilePreserved: true`），仅在校验通过且目标仍不存在时原子 `renameSync`。
     - `verifyRoundtrip()` 完成真实字节与 SHA-256 往返校验，记录 `integrityBasis: "local_roundtrip_sha256"`。
   - **Google Drive 归档独立授权**：
     - 独立存储于 `colab_r10_drive_auth`，默认关闭（`false`），Agent 严禁自行开启（`DRIVE_AUTH_PANEL_ONLY`）。
     - 拒绝 Drive 归档返回 `DRIVE_ARCHIVE_UNAUTHORIZED` 且零调用 `drivemount`；**拒绝后本机上传、下载与往返校验仍 100% 可用**。
     - 即使右栏独立开启授权，仍诚实标注 `DRIVE_CHANNEL_NOT_WIRED`，不伪造真实云盘上传成功。
3. **双入口共享 MCP 与右栏视图**
   - `src/shared/types.ts`：新增 `ColabRealRemoteFileEntry`、`ColabRealLsListingResult`、`ColabRealTransferRecord`、`ColabRealDriveAuthState`、`ColabRealFileRoundtripSummary`、`ColabRealFileRoundtripOperationResult` 等类型，扩展 `PlatformStatusSummary.colabFileRoundtrip`。
   - `src/server/index.ts`、`src/server/snapshot.ts`：装配共享 `colabFileRoundtripService` 与 `HubService.handleColabFileRoundtrip()`。
   - `src/server/mcp-server.ts`：新增独立工具 `hub_app_colab_files_r10`（仅面板 `visibility: ["app"]`）与 `hub_colab_files_r10`（Agent `visibility: ["model", "app"]`），避免与 R11 修改冲突。
   - 新增 `src/panel/views/colab-file-roundtrip.ts` 并在 `src/panel/views/colab.ts` 以两行挂钩接入，同步更新 `src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts`：
     - 展示 `未知（不伪造）` 元数据徽章、独立 Drive 授权开关、自然中文文案（**不含字面量 `NOT_RUN`**）、375px 零横向溢出。

## 二、变更文件清单

- 新增：
  - `src/adapters/colab/file-roundtrip.ts`
  - `src/panel/views/colab-file-roundtrip.ts`
  - `tests/unit/r10-colab-file-roundtrip.test.ts`
  - `tests/integration/r10-colab-file-roundtrip-stdio.test.ts`
  - `tests/ui/r10-colab-file-roundtrip-panel.test.ts`
  - `docs/tickets/R10-issue-58.md`
- 修改：
  - `src/adapters/colab/exec-whitelist.ts`
  - `src/adapters/colab/index.ts`
  - `src/shared/types.ts`
  - `src/server/index.ts`
  - `src/server/snapshot.ts`
  - `src/server/mcp-server.ts`（含顺手修复主干重复注册的 `hub_app_set_tab`）
  - `src/panel/types.ts`
  - `src/panel/state.ts`
  - `src/panel/views/colab.ts`
  - `src/panel/main.ts`
  - `tests/unit/v11-colab-file-transfer.test.ts`（更新 0.2 错误断言以匹配真实 0.8.1 `ls`）

## 三、分层验证证据

### (a) 离线 / 受控 / 隔离自动化验证（`PASS`）

| 套件 / 命令 | 结果 |
|---|---|
| `npm run typecheck` | `PASS`（0 错误） |
| `npm run build` | `PASS`（`panel.html` 971.9 KiB，`ai-hub-server.mjs` 5606.4 KiB，`dist/ai-hub-0.2.0.zip` sha256=`dacf54dbd80072e3...`） |
| R10 新增测试（`r10-colab-file-roundtrip.test.ts`、`r10-colab-file-roundtrip-stdio.test.ts`、`r10-colab-file-roundtrip-panel.test.ts`） | **7 / 7 PASS**（unit 5 + bundled stdio 1 + Playwright SEP-1865 UI 1；覆盖真实 `0.8.1` `ls` 纯文本解析与 `unknown` 元数据诚实标注、往返 SHA-256 校验、穿越/未授权目录/软链接/敏感文件/同名静默覆盖硬拦截、中断与损坏 `.part` 清理且保留已有成品文件、Drive 拒绝独立性、过期/失联实例 `RUNTIME_EXPIRED`、零字面量 `NOT_RUN` 与 375px 零横向溢出） |
| Colab 回归测试（`v11-*`、`r09-*`、`r08-*`、`colab-adapter.test.ts`） | **32 / 32 PASS**（concurrency=2，零失败） |

### (b) 本地只读 / 严格包校验（`PASS`）

- `npm run validate:plugin`：`PASS`（plugin directory / plugin zip / package manifest SHA-256 均 `errors=0, warnings=0, notes=0`，`files=7, zipSha256=dacf54dbd80072e3...`）。
- `detectSensitivePatterns` 扫描全部新增与修改文件（含本报告）：**`0` 命中**。

### (c) 真实在线执行 / 真实桌面 / 陌生用户（`NOT_RUN`）

- 真实云端 `google-colab-cli 0.8.1` 在线目录浏览 `colab ls -s`、真实文件上传下载往返校验与中断重连：**`NOT_RUN`**
- 真实 Google Drive 云盘归档授权与挂载通道联调：**`NOT_RUN`**
- Antigravity 真实桌面端侧栏交互与 5 位陌生用户试用：**`NOT_RUN`**

## 四、给 R31（#79 跨平台成片）的导出接口

- `ColabRealFileRoundtripService`（经 `src/adapters/colab/index.ts` 导出）：
  - `listRemoteFiles(input)`
  - `uploadFile(input)`
  - `downloadFile(input)`
  - `verifyRoundtrip(input)`
  - `getDriveArchiveAuth(projectId)` / `setDriveArchiveAuthorization(input)`
  - `archiveToDrive(input)`
  - `listTransfers(projectId, opts?)`
  - `getSummary(projectId)`
- 辅助函数与常量：`COLAB_REAL_CLI_FILES_CONTRACT`、`COLAB_REAL_LS_HONESTY_NOTE`、`ensureColabRealFileRoundtripSchema`、`buildRealColabLsArgv`、`buildRealColabUploadArgv`、`buildRealColabDownloadArgv`、`parseRealColabLsPlainText`、`ColabRoundtripError`。
