# V08 (#28) 仅把选定文件或消息交给 Agent — 脱敏验收报告

- **分支**：`feat/v02-28`（基线 `c620106`）
- **关联规格**：GitHub Issue #20 / 子票 #28（Blocked by: #25, #27）
- **Schema 约束**：未修改 `src/storage/migrations.ts`（核心迁移保持 v5）；新增表 `agent_share_bundles` 与 `agent_share_items` 通过 `src/handoff/agent-share.ts` 的 `ensureAgentShareSchema(db)` 幂等自举创建，并由 SQLite `CHECK (grants_new_spend_auth = 0)` 强制固化零新增消费授权边界。

## 实现摘要

1. **选择性受限交接引擎（`src/handoff/agent-share.ts`、`src/handoff/index.ts`）**：
   - 严格子集共享：4 个产物勾选 2 个时，仅那 2 个产物写入交接包、预览与接收回读，未选中的对象绝不泄露；单条消息仅包含该条消息正文摘要与 UTF-8 SHA-256，不包含其他消息或整段会话。
   - 显式授权边界：`grantsNewSpendAuth` 恒为 `false`，提示文案为「仅共享所选对象，不隐含任何新的消费、上传或运行授权」。
   - 角色权限隔离：仅可信面板侧（`callerRole === "panel"`）可创建、收回或撤销交接；Agent 侧（`callerRole === "agent"`）无权自建或篡改状态（返回 `AUTH_REQUIRED`），且 `list_agent_shares` 仅可见 `active` / `received` 项。
   - 接收端多重校验：核验来源任务归属（`HANDOFF_ATTRIBUTION_MISMATCH`）、收回/撤销与过期拦截（`AUTH_REQUIRED`）、工作区上下文指纹切换拦截（`PATH_FORBIDDEN`）、磁盘可读性/软链接/敏感规则检查（`PATH_FORBIDDEN` / `SENSITIVE_ATTACHMENT_BLOCKED`）以及实时 SHA-256 完整性校验（内容被修改返回 `SCRIPT_CHANGED`）。
   - 幂等接收：重复调用 `receive_agent_share` 返回完全一致的已核验对象包，标记 `idempotentReplay: true`，零重复运行、零无关文件复制。
   - 脱敏与保留：返回视图及快照永不暴露真实磁盘绝对路径 `realPath`；用户收回/撤销后原文件完整保留未动。
2. **共享公开与面板专用接口（`src/server/snapshot.ts`、`src/server/mcp-server.ts`）**：
   - 向后兼容扩展 `hub_handoff`（`.strict()`），新增 `create_agent_share`、`list_agent_shares`、`receive_agent_share`、`reclaim_agent_share`、`revoke_agent_share`。
   - 新增仅面板可见工具 `hub_app_agent_share`（`visibility: ["app"]`）。
   - 在 `HubSnapshot.agentShares` 中同步当前可见交接摘要，使双端状态一致。
3. **右侧栏任务中心交互（`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/views/tasks.ts`、`src/panel/main.ts`）**：
   - 在任务产物列表增加逐项复选框（`toggle-share-artifact`）与「交给 Agent」按钮。
   - 内联预览区仅列出已选对象、目标说明、用途输入与授权边界提示；全部确认按钮均采用 `type="button"`，兼容无 `allow-forms` 严格沙箱。
   - 按宿主 SEP-1865 `hostCapabilities.message` 自动切换：支持时展示「发送到对话」（调用 `app.sendMessage`）；不支持时自动回落为可复制受限引用 `shareRef` 输入框、「复制受限引用」按钮及明确指引。
   - 同步提供「收回交接」按钮及独立消息交接列表区块。

## 验收证据分级

### (a) 自动化 / 模拟 / 受控验证（PASS）

- `npx tsx --test tests/unit/v08-selective-agent-handoff.test.ts tests/integration/v08-agent-share-stdio.test.ts tests/ui/v08-agent-share-panel.test.ts`：**5/5 PASS（0 fail）**
  - 单元测试（3/3）：4 选 2 严格子集、单条消息哈希与敏感凭据拦截、SQLite 约束防提权、角色边界、来源归属/工作区切换/过期/磁盘篡改/缺失文件拦截、收回后阻断且原文件保留、幂等重放。
  - stdio MCP 集成测试（1/1）：验证 `hub_app_agent_share` 仅 `app` 可见、Agent 无法创建或收回交接、4 选 2 子集回读与幂等接收、单条消息交接、篡改文件触发 `SCRIPT_CHANGED`、收回触发 `AUTH_REQUIRED`。
  - 无头 Chromium UI 测试（1/1）：375×800 沙箱 iframe 中覆盖「无 `ui/message` 宿主」回落复制受限引用流程与「有 `ui/message` 宿主」直发对话流程，验证预览严格排除未选对象、展示授权边界、点击收回后立即阻断 Agent 读取。
- 受影响回归测试：`npx tsx --test tests/unit/v05-workspace-and-storage.test.ts tests/unit/v07-task-center-control.test.ts tests/ui/v07-task-center-panel.test.ts`：**7/7 PASS（0 fail）**。

### (b) 本机只读 / 严格校验（PASS）

- `npm run typecheck`：退出码 0（0 errors）。
- `npm run build`：退出码 0（生成确定性 `build/plugin/`、`dist/ai-hub-0.1.0.zip` 与 manifest；`panel.html` 496.4 KiB，`ai-hub-server.mjs` 3258.1 KiB）。
- `npm run validate:plugin`：退出码 0（plugin directory / zip 均 `errors=0, warnings=0, notes=0`，manifest SHA-256 核验通过）。

### (c) 待授权 / 真实宿主与在线平台验证（`NOT_RUN`）

- Antigravity 桌面宿主主环境冷启动/真实右栏与对话直发 `ui/message` 联调：`NOT_RUN`（本票未修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）。
- 5 位陌生用户可用性试用：`NOT_RUN`。
- 真实外部三平台（Colab / Flow / AI Studio）在线登录、上传与付费消费实测：`NOT_RUN`（本票不授予任何真实消费权限）。
