# V01（GitHub Issue #21）验收与交付记录：无需创建项目即可打开全局工具箱

- **对应工单**：[Issue #21 — [V01] 无需创建项目即可打开全局工具箱](https://github.com/Huanzhi0526/AntigravityAIHub/issues/21)（隶属总规格 [Issue #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)，覆盖用户故事 1、2、6、13、14、15）
- **实现分支**：`feat/v02-21`（隔离 Git Worktree，基于 `main` / `438eb58`，未执行 `git push`）
- **绝对安全与零消费声明**：
  - 未触碰或修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`；
  - 所有自动化测试均隔离 `PATH`、`USERPROFILE`、`HOME`、`LOCALAPPDATA`、`APPDATA` 并清除真实平台环境变量，使用离线控制桩/临时目录，零真实登录、零外发上传、零云端调用、零扣费；
  - 代码、测试与文档均不包含个人用户名、真实路径、邮箱、凭据、令牌或真实账户余额；
  - 真实桌面宿主交互、5 人陌生用户试用与三平台真实在线消费实测均诚实标注为 `NOT_RUN`。

---

## 1. 实现摘要

1. **稳定全局归属与 SQLite 迁移 v5（`005_global_toolbox_and_drafts`）**：
   - 在浏览器安全的 `src/shared/types.ts`（并从 `src/shared/project.ts` 再导出）新增 `GLOBAL_TOOLBOX_PROJECT_ID = "proj_000000000000"`、`GLOBAL_TOOLBOX_ALIAS = "全局工具箱"`、`isGlobalToolboxId()`，兼容全部既有 `proj_[a-f0-9]{12}` 校验器与外键约束，避免 `node:crypto` 进入面板浏览器打包产物。
   - 在 `src/shared/types.ts` 扩展 `ProjectScopeKind`（`global` / `workspace` / `legacy_alias`）、`HubScopeMode`（`global` / `workspace_bound` / `legacy_project`）、`DetectedWorkspaceCandidate`、`GlobalDraftSummary`/`GlobalDraftDetail` 及向后兼容的 `HubSnapshot` 可选字段（`scopeMode`、`detectedWorkspace`、`legacyProjects`、`globalDrafts`）。
   - 在 `src/storage/migrations.ts` 新增 Migration **v5（`005_global_toolbox_and_drafts`）**：为 `projects` 表添加 `scope_kind` 并按 `workspace_fingerprint IS NOT NULL` 回填 `'workspace'` / `'legacy_alias'`（绝不修改、删除或合并任何旧行，包括同名工作区项目与别名项目）；插入稳定全局归属行 `'proj_000000000000'`；新建 `global_drafts` 表及双索引。
   - 同步更新 `scripts/build.mjs` `databaseSchemaVersion: 5` 与 `src/lifecycle/capabilities.ts` `COMPATIBLE_SCHEMA_CEILING = 5`。

2. **无强制项目向导的全局入口与只读工作区候选（`src/server/snapshot.ts`、`src/server/mcp-server.ts`）**：
   - 空参 `hub_open({})`、仅含 `workspacePath`（无 `projectAlias`/`projectId`）、存在 `AI_HUB_TRUSTED_WORKSPACE` 以及无任何可信目录启动，全部直接进入 **全局工具箱**（`projectResolution: "resolved"`、`scopeMode: "global"`、`activeProject.projectId === GLOBAL_TOOLBOX_PROJECT_ID`），不出现强制别名登记，不自动关联、授权或读取工作区文件。
   - 检测到工作区时仅以纯字符串规范化 + SHA-256 指纹生成只读 `snapshot.detectedWorkspace`（`boundToCurrentTask: false`）。
   - 连续重复调用 `hub_open` 复用既有会话，不创建重复项目或草稿。
   - 显式传入 `projectId`（含旧版 0.1.0 项目）或 `projectAlias` 仍严格按隔离模式解析（`workspace_bound` / `legacy_project`），旧项目策略、预算、预留、任务与实例均保持 100% 只读/原样可读。

3. **全局草稿持久化与严格跨会话 / Agent 隐私边界**：
   - 在 `src/storage/database.ts` 实现 `global_drafts` CRUD（`saveGlobalDraft`、`listGlobalDrafts`、`getGlobalDraft`、`closeGlobalDraft`），支持 `draftId` 幂等原地更新；在 `listSelectableProjects()`/`listLegacyProjects()` 中排除全局归属行并区分 `scopeKind`。
   - 扩展 `hub_handoff`（保持 Zod `.strict()`）支持 `save_global_draft`、`list_global_drafts`、`get_global_draft`、`close_global_draft`，并确保 `hub_handoff` 的 `save_draft` 在全局工具箱模式下可直接落入 `GLOBAL_TOOLBOX_PROJECT_ID`。
   - 新增仅限面板调用的 `hub_app_global_draft`（`visibility: ["app"]`）；模型可见工具在服务端强制绑定 `trustedCallerRole: "agent"`（忽略参数中任何伪造的 `source: "panel"`），确保 `session_panel_a` 中默认 `sharedWithAgent: false` 的草稿在重开面板与服务重启后仍可找回，但对 `session_other` 与 Agent 的 `hub_open`/`hub_status`/`hub_handoff` 完全不可见（除非显式标记 `sharedWithAgent: true`）。

4. **最小侧栏接入（完整四主导航重构留给 #23）**：
   - 更新 `src/panel/state.ts` 与 `src/panel/main.ts`：全局工具箱模式直接渲染「全局工具箱」头部、只读工作区候选提示与可折叠的「旧项目」查阅列表（区分「工作区项目」与「别名项目」，含「返回全局工具箱」按钮），不再强制弹出项目向导。
   - 新增紧凑的「全局草稿」卡片与编辑区（保存按钮使用 `type="button"` + `data-action="global-draft-save"`，实测兼容无 `allow-forms` 的严格沙箱 iframe），支持新建、保存、重开编辑与关闭草稿，默认不勾选「显式共享给 Agent」。

---

## 2. 分层验证结论

### (a) 自动化 / 模拟 / 受控验证（PASS）

- 新增测试：
  - `tests/unit/v01-global-toolbox.test.ts`（3/3 PASS）：空参 / 仅 `workspacePath` / `AI_HUB_TRUSTED_WORKSPACE` / 无可信目录直接进入全局工具箱且不自动关联登记；全局草稿重开与重启持久化、`save_draft` 全局兼容、跨会话与 Agent 隐私边界（含伪造 `source: "panel"` 拦截）；真实 v4 SQLite 数据库（含同名 `"Demo"` 工作区项目与 `"Demo"` 别名项目、旧策略/预留/任务/实例）无损迁移至 v5、不合并且可分别显式查阅。
  - `tests/integration/v01-global-toolbox-stdio.test.ts`（2/2 PASS）：打包后独立 `ai-hub-server.mjs` stdio 进程下验证空参/仅工作区/`AI_HUB_TRUSTED_WORKSPACE` 进入全局工具箱、重复打开复用会话、未共享草稿防越权读取（含伪造 `source: "panel"`）、共享草稿跨重启恢复以及真实 v4 DB 同名 `"Demo"` 升级读取。
  - `tests/ui/v01-global-toolbox-panel.test.ts`（1/1 PASS）：无头 Chromium + 严格默认 CSP + 无 `allow-forms` 的 SEP-1865 沙箱 iframe 下验证直入全局工具箱、只读工作区提示、新建并保存未共享全局草稿、面板刷新恢复、Agent 侧 0 泄露、展开旧项目区分同名 `Demo · 工作区项目` 与 `Demo · 别名项目` 及返回全局工具箱（零控制台报错、零页面报错）。
- 回归与适配：
  - 同步更新断言旧 `schemaVersion === 4` 或旧空参 `selection_required` 行为的既有测试文件（`storage-and-isolation`、`validate-package`、`diagnostics-and-cleanup`、`lifecycle-manager`、`mcp-stdio`、`aistudio-handoff-mcp`、`diagnostics-cleanup-stdio`、`lifecycle-e2e-stdio`、`panel-bridge`、`lifecycle-panel-bridge`、`aistudio-auto-playground`、`aistudio-handoff-workflow`、`flow-video-generation`、`worker-reconcile`、`workflow-three-platform`）。
  - 全量 `npm test` 套件共 164 项：首次运行 157/164 PASS，修复上述剩余 7 项旧 v4 / 旧空参断言后复跑 7 个受影响文件（含 `aistudio-handoff-mcp`、`lifecycle-panel-bridge` 及 5 个 `schemaVersion` 断言测试）全部 PASS（详见最终汇总计数）。

### (b) 本机只读 / 严格校验实测（PASS）

- `npm run typecheck`：退出码 0（严格模式 0 错误）。
- `npm run build`：退出码 0（生成 `build/plugin/`、`dist/ai-hub-0.1.0.zip`、`dist/ai-hub-0.1.0.manifest.json`）。
- `npm run validate:plugin`：退出码 0，插件目录与 ZIP 均通过 `agy plugin validate --strict --json`（`errors=0, warnings=0, notes=0`），SHA-256 清单核对一致。

### (c) 待授权 / 未运行项（`NOT_RUN`）

- 真实 Antigravity 桌面宿主加载新版 `build/plugin/` 与 `aux_pane` 人工交互验证：`NOT_RUN`（本单严禁修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）。
- 5 位陌生用户首次打开与草稿路径试用：`NOT_RUN`。
- 真实 Google Colab / Flow / AI Studio 在线账号登录、操作与任何小额付费消费实测：`NOT_RUN`。

---

## 3. 给集成负责人（Integration Lead）的合入说明

- **数据库版本**：本分支按 Wave 1 契约独占 SQLite 迁移 **v5（`005_global_toolbox_and_drafts`）**，并同步更新了 `scripts/build.mjs`、`src/lifecycle/capabilities.ts` 及所有旧 `schemaVersion === 4` 测试断言；合入 `#22` 与 `#23` 时两者不应再新增 SQL 迁移。
- **浏览器安全导出**：`GLOBAL_TOOLBOX_PROJECT_ID` / `GLOBAL_TOOLBOX_ALIAS` / `isGlobalToolboxId` 实际定义在 `src/shared/types.ts`（零 Node 内置依赖），由 `src/shared/project.ts` 再导出；`src/panel/*` 请统一从 `../shared/types.js` 导入，勿直接导入含 `node:crypto` 的 `../shared/project.js`。
- **与 #23 的衔接**：#23 重构 `src/panel/` 四主导航与模块化视图时，请保留 `hub_app_global_draft` 与 `scopeMode === "global"` 行为、`detectedWorkspace` 只读提示、`legacyProjects` 区分 `scopeKind` 的兼容查阅入口，以及无 `allow-forms` 沙箱 iframe 下使用 `type="button"` 触发草稿保存的做法。
- **隐私边界提醒**：模型可见的 `hub_handoff` / `hub_open` / `hub_status` 在 `src/server/mcp-server.ts` 强制传 `callerRole: "agent"`，与 `input.source` 参数解耦，后续合入请勿放宽此参数传递。
