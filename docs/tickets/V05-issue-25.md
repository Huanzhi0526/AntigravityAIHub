# V05（#25）全局保存、单次复制与按任务关联工作区 — 验收报告

- **工单**：GitHub Issue #25 `[V05] 全局保存、单次复制与按任务关联工作区`（父规格 #20）
- **分支 / 基线**：`feat/v02-25`（基于 `main` / `214c799`）
- **日期**：2026-12-29
- **约束遵守**：未修改 `src/storage/migrations.ts`（核心 `HUB_MIGRATIONS` 维持 v5）；未触碰 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`；未触发任何真实云端登录、外发上传或消费；所有测试均在隔离 `os.tmpdir()` 中执行。

## 一、实现摘要

1. **幂等存储 Schema 与工具箱默认保存目录**（[`src/workspace/schema.ts`](../../src/workspace/schema.ts)、[`src/workspace/storage-manager.ts`](../../src/workspace/storage-manager.ts)）
   - 使用幂等 `CREATE TABLE IF NOT EXISTS` 创建 `artifact_copy_records` 与 `task_workspace_bindings`（`ensureWorkspaceSchema(db)`），零迁移版本递增。
   - 在 `hub_meta` 中以键 `toolbox_default_save_dir` 持久化全局默认输出目录（未配置时默认 `<dataDir>/toolbox-outputs`，对外部返回脱敏标签 `<toolbox-default>/toolbox-outputs` 或 `<custom-dir>/<basename>`）。
   - 无工作区/全局工具箱模式下可直接配置默认目录；严格拒绝 `..` 目录穿越、URL 协议、UNC/设备路径、控制字符、敏感目录/文件及软链接/目录联接（`lstat`/`realpath`）。
2. **原子单次复制与另存副本（保留原件、不改默认位置）**（[`src/workspace/storage-manager.ts`](../../src/workspace/storage-manager.ts)）
   - 支持 `copy_to_workspace` 与 `save_as`：采用独占创建 `.part` 临时文件 + `fsync` + 长度与 SHA-256 核验 + 原子 `rename`；原件与 `toolbox_default_save_dir` 保持不变。
   - 支持冲突策略 `conflictStrategy: "rename" | "fail"`（默认 `"rename"` 自动生成 `name (1).ext`，绝不静默覆盖既有文件或原件）；目标不可写、非法或非目录时安全清理临时文件并返回结构化 `HubError`，原件 100% 保留。
   - 完整记录脱敏复制历史至 `artifact_copy_records`。
3. **按任务可信工作区绑定与隔离防线**（[`src/workspace/task-binding.ts`](../../src/workspace/task-binding.ts)）
   - 支持将可信工作区、`allowedInputPaths` 显式输入白名单、`outputSubdir`（默认 `AIHub/outputs/<taskRef>/`）、目标账号别名与目标平台仅绑定到单个计划/任务（`planId` / `jobId`），不影响全局默认模式或其他任务。
   - 严格执行逐段 `lstat` 软链接/联接逃逸拦截、`realpath` 边界校验、`..` 穿越拒绝、敏感文件拦截（`SENSITIVE_ATTACHMENT_BLOCKED`）以及未在显式白名单内的文件外发拦截（`PATH_FORBIDDEN`）。
   - 切换工作区/窗口、撤销绑定或出现迟到响应时：不迁移旧任务归属/预算/输出位置、不混用数据或同名旧别名/工作区项目，撤权立即阻止新增提交与外发；工作区探测失败时全局工具箱仍正常运行。
4. **共享公开接口与侧栏交互**（[`src/shared/types.ts`](../../src/shared/types.ts)、[`src/server/snapshot.ts`](../../src/server/snapshot.ts)、[`src/server/mcp-server.ts`](../../src/server/mcp-server.ts)、[`src/panel/`](../../src/panel/)）
   - 扩展 `hub_artifacts`（默认 `action: "list"` 100% 向后兼容）支持 `get_storage_config`、`set_default_dir`、`copy_to_workspace`、`save_as`、`bind_task_workspace`、`get_task_binding`、`revoke_task_binding`。
   - 扩展 `hub_plan` 支持可选 `taskWorkspaceBinding`，预检阶段即校验并展示工作区别名/指纹、输入范围、目标账号、平台与输出子目录；`hub_submit` 自动将绑定附着到 `jobId` 并在撤权后拦截新提交。
   - `HubSnapshot` 新增脱敏摘要 `workspaceStorage`。
   - **设置 → 项目**（未改动预算、诊断、维护区）新增 `toolbox-default-dir-form`（使用 `type="button"` 点击触发以兼容无 `allow-forms` 的严格沙盒 iframe，同时保留 `submit` 监听）；**任务中心**新增单任务工作区绑定提示与产物 `"保存到当前工作区"` / `"另存副本"` 按钮及冲突重命名反馈，切换项目时清空反馈状态并丢弃迟到反馈。

## 二、验证证据分层

### (a) 自动化 / 模拟 / 受控验证（`PASS`）

- **新增 V05 测试与 Wave 1 + 核心回归测试**：`46 / 46 PASS`（21 个测试套件，0 失败，0 跳过，耗时 23.5s）
  - `tests/unit/v05-workspace-and-storage.test.ts`（4/4 PASS）：无工作区默认目录配置与非法/软链接拦截、原子复制/另存原件保留与默认位置不变、重名自动重命名与 `fail` 策略、非目录不可写目标安全失败零 `.part` 残留、单任务绑定越界/联接逃逸/敏感文件/未授权外发拦截、撤权阻断新操作但保留原任务信息、工作区探测失败容错与同名别名/工作区项目隔离。
  - `tests/integration/v05-workspace-storage-stdio.test.ts`（1/1 PASS）：打包后独立 stdio MCP 服务验证默认 `hub_artifacts` 向后兼容、无工作区 `set_default_dir`、重名 `save_as` 自动重命名、`hub_plan` `taskWorkspaceBinding` 拦截未授权外发与返回脱敏绑定摘要（`detectSensitivePatterns === []`）。
  - `tests/ui/v05-workspace-storage-panel.test.ts`（1/1 PASS）：无头 Chromium + 严格沙盒 `iframe`（无 `allow-forms`）验证设置→项目保存默认目录、任务中心点击「另存副本」重名自动重命名并保留原件、全局默认目录未变更。
  - 回归覆盖：`v01-*`、`v02-*`、`v03-*`、`storage-and-isolation`、`snapshot-consistency`、`policy-and-budget`、`mcp-stdio`、`policy-and-plan-stdio`、`worker-submit-stdio`、`panel-bridge`、`policy-panel-bridge` 全部通过。
- **沙盒实测修复**：首轮无头 Chromium UI 测试捕获到严格沙盒 `iframe`（无 `allow-forms`）阻止 `<button type="submit">` 提交的问题，已改为 `type="button"` 点击事件处理器并保留 `submit` 监听，复测通过。

### (b) 本机只读 / 严格校验（`PASS`）

- `npm run typecheck`：退出码 `0`（0 错误）。
- `npm run build`：退出码 `0`（`panel.html` 397.2 KiB、`ai-hub-server.mjs` 3102.6 KiB、`dist/ai-hub-0.1.0.zip` 742.0 KiB / 7 文件，SHA-256 `1d998969b9c9e3da...`）。
- `npm run validate:plugin`：退出码 `0`（目录校验 `errors=0, warnings=0, notes=0`；ZIP 校验 `errors=0, warnings=0, notes=0`；manifest SHA-256 一致）。

### (c) 待授权 / 真实宿主 / 在线实测（`NOT_RUN`）

- Antigravity 真实桌面窗口重装加载、冷启动/重开及真实文件系统 ACL 只读卷实测：`NOT_RUN`。
- 5 位陌生用户试用：`NOT_RUN`。
- 真实三平台（Colab / Flow / AI Studio）在线登录、外发上传与小额消费实测：`NOT_RUN`（本票不授予真实消费权限）。

## 三、合入集成说明

- 所有共享文件改动均集中标记 `// V05 (#25)`，零 `HUB_MIGRATIONS` 版本变更，未触碰 `src/panel/views/settings.ts` 中的预算（#26）、诊断与维护（#45）区块，也未触碰 `src/panel/views/overview.ts`、`colab.ts`、`flow.ts`、`aistudio.ts`。
- 集成后需与 #24/#26/#27/#29/#45 合并执行全量 `npm test` 与 `npm run validate:plugin`。
