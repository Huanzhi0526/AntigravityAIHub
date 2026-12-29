# V11（Issue #31）· 浏览指定运行时并核验文件传输

- **分支 / 工作树**：`feat/v02-31`（基于 `main` / `ff29572`）
- **关联规格**：[Issue #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)（用户故事 9、11、12、20、53）
- **前置依赖**：#25（V05）、#30（V10）
- **Schema 变更**：**无**（保持 v5，未修改 `src/storage/migrations.ts`；新增表 `colab_file_transfers` 在 `src/adapters/colab/file-browser.ts` 中通过 `CREATE TABLE IF NOT EXISTS` 幂等自举）

## 变更摘要

1. **受控运行时文件浏览与核验传输服务（`src/adapters/colab/file-browser.ts`）**：
   - 提供 `listRemoteFiles`、`uploadFileToRuntime`、`downloadFileFromRuntime` 与 `listTransfers`，并经 `src/adapters/colab/index.ts` 与 `src/adapters/index.ts` 导出。
   - **严格绑定校验**：每次操作前均核实：
     1. 目标 `runtimeId` 存在于当前上下文且归属严格为 `hub_owned`、状态为 `active`（拒绝未知/跨项目/过期/已释放实例 `RUNTIME_NOT_FOUND` 与外部非自建实例 `RUNTIME_OWNERSHIP_FORBIDDEN`）；
     2. 实时 `whoami` 核实登录账号与策略绑定及实例归属一致（无法核实仅提示人工核对 `AUTH_REQUIRED`；不一致抛出 `ACCOUNT_MISMATCH` 并拒绝传输）；
     3. 实时 `sessions` 确认远端会话仍然存活；
     4. 源与目标路径安全校验（拦截 `..` 穿越、非 `/content/` 路径、本地/远端软链接逃逸、`PATH_FORBIDDEN`，以及 `.env`/密钥/凭据等敏感文件 `SENSITIVE_ATTACHMENT_BLOCKED`）；上传仅放行 `policy.allowedInputDirs` 或当前任务 `task_workspace_bindings` 显式授权的输入项（拒绝同工作区内未选中的兄弟文件）。
   - **原子 `.part` + SHA-256 核验下载**：
     - 下载先落盘至唯一 `.part` 临时文件，校验大小与 SHA-256 后再原子重命名至工具箱默认保存目录（`toolbox_default`）或已绑定的本地工作区目录（`workspace_bound`）。
     - 断线、磁盘空间不足（`ENOSPC`）、摘要损坏或同名文件冲突（默认自动重命名为 `name (1).ext`，`conflictStrategy='fail'` 时安全拒绝）均自动清理 `.part` 且绝不损坏/覆盖已有本地文件；重试仅补下载，不重跑任何远端计算（`execCountDelta === 0`）。
   - **Google Drive 授权边界**：所有接口返回值与持久化记录显式固定 `driveArchiveAuthorized: false`（不随本地工作区关联自动开启）。
2. **受控白名单与隔离测试夹具（`src/adapters/colab/exec-whitelist.ts`、`tests/fixtures/fake-colab-cli.mjs`）**：
   - 新增 `assertSafeColabRemoteDirPath`，在保持既有 `ls` 禁令不变的前提下，仅允许严格绑定自建会话名的 `files ls -s <aihub-*> </content|/content/...>` 只读目录列举。
   - `fake-colab-cli.mjs` 增量支持 `files ls`、`upload` 写入会话远端文件映射及 `download` 断线/损坏/`ENOSPC` 故障测试。
3. **共用 Hub 接口扩展（`src/server/snapshot.ts`、`src/server/mcp-server.ts`、`src/server/index.ts`、`src/shared/types.ts`）**：
   - 在完全保持 `.strict()` 与向后兼容前提下扩展 `hub_artifacts` action：`colab_list_files`、`colab_upload_file`、`colab_download_file`、`colab_list_transfers`。
   - `HubSnapshot` Colab 平台摘要新增 `colabFileTransfers` 与 `colabDriveArchiveAuthorized: false`，确保 Agent 与侧栏读取同一份核验记录与 SHA-256。
4. **Colab 侧栏原生文件管理区（`src/panel/views/colab.ts`、`src/panel/main.ts`、`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/styles.css`）**：
   - 仅新增独立 `renderColabFilesSection`（`data-testid="colab-files-section"`），未修改独立开机表单与实例列表/复用区域。
   - 含活动 `hub_owned` 实例选择器、远端目录输入与「浏览远端目录」（`type="button"`）、带大小/SHA 与敏感/软链接拦截状态的文件列表、「下载到工具箱」/「下载到工作区」、授权路径上传表单、「Google Drive 归档：未授权（不随本地关联自动开启）」显式提醒，以及双端共享传输回执列表。

## 验收矩阵

### (a) 自动化 / 模拟 / 受控隔离验证（PASS）

- `node --import tsx --test tests/unit/v11-colab-file-transfer.test.ts tests/integration/v11-colab-files-stdio.test.ts tests/ui/v11-colab-files-panel.test.ts`：**6 / 6 PASS**（0 fail）
  - 单元测试（4 / 4）：`files ls` 白名单与禁令拦截；未知/外部/已释放实例、`whoami` 无法核实与账号不一致拦截；上传授权目录与单任务工作区显式文件放行，拦截未授权目录、同工作区未选中兄弟文件、穿越、`symlink` 逃逸与 `.env`；远程列表识别 `.env` 与越界软链接并拦截下载；原子 `.part` + SHA-256 下载、`fail`/`rename` 冲突保护、`ENOSPC`/断线/摘要损坏不破坏已有文件且零计算重跑（`execCount === 0`）、绑定本地工作区后 `driveArchiveAuthorized === false`。
  - Stdio 集成测试（1 / 1，打包后 `build/plugin/bin/ai-hub-server.mjs`）：启动独立 `hub_owned` 运行时，绑定仅含 `input.csv` 的工作区，拦截未授权文件上传，放行授权上传、面板列举、Agent 核验下载并验证双端定位完全一致的 `transferId` 与 SHA-256（`execCount === 0`、`driveArchiveAuthorized === false`）。
  - Headless Chromium MCP Apps UI 测试（1 / 1，真实 `build/plugin/bin/panel.html`）：展示「管理运行时文件」与 Drive 未授权提示、浏览远端目录、禁用 `.env` 下载按钮、完成核验下载与授权文件上传、回执显示 SHA-256/`Drive 归档：未授权`/`计算重跑：0 次`，且 Agent 端 `colab_list_transfers` 定位一致。
- 受影响回归测试（`v10-colab-standalone-runtime`, `v10-colab-standalone-stdio`, `v10-colab-standalone-panel`, `v05-workspace-and-storage`, `colab-short-job`）：**17 / 17 PASS**（0 fail）。

### (b) 本机只读 / 严格校验实测（PASS）

- `npm run typecheck`：exit 0。
- `npm run build`：exit 0（`panel.html` 570.7 KiB、`ai-hub-server.mjs` 3451.1 KiB、`dist/ai-hub-0.1.0.zip` 849.8 KiB）。
- `npm run validate:plugin`：exit 0（plugin directory / zip 均 `errors=0, warnings=0, notes=0`，manifest SHA-256 核验通过）。

### (c) 待授权 / 真实环境验证（`NOT_RUN`）

- 真实 Windows 桌面 Antigravity 主窗口交互与冷启动/重开验收：`NOT_RUN`。
- 5 位陌生用户试用验收：`NOT_RUN`。
- 真实在线 Colab 实例（`google-colab-cli`）远端目录浏览、文件收发与 Google Drive 额外授权实测：`NOT_RUN`（本票不授予任何真实消费或云盘授权）。
