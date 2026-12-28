---
name: ai-hub
description: 当用户需要打开 Antigravity AI Hub 原生右侧栏、核对当前项目上下文、查看 Google Colab / Flow / AI Studio 状态、核验 AI Studio 计费风险并准备本地草稿，或设定授权与四级预算、执行零消费任务预检时使用。
---

# Antigravity AI Hub 协作指引

1. **统一使用 Hub 公开接口**：
   - 打开或更新右侧栏调用 `hub_open`；只读查询项目与三平台状态调用 `hub_status`。
   - 核验普通 Google AI Studio Playground 的账号、模型与计费风险，或在当前项目内保存/关闭/找回本地分析草稿及预检拟外发本地附件清单时，统一调用 `hub_handoff`（支持 `sync_observation`、`save_draft`、`list_drafts`、`get_draft`、`close_draft`、`inspect_attachments`、`get_playground_entry`、`export_diagnostics`）。
   - 读取授权范围、四级分单位预算与变更历史，或发起收紧/撤销/变更提案时调用 `hub_policy`。
   - 对跨平台多步任务执行只读依赖检查与成本上界预估时调用 `hub_plan`（零消费、不预留预算、不触发生成/上传/开机）。
   - 若当前对话明确处于某个本地项目工作区，可传入 `workspacePath` 与可选 `projectAlias` 绑定上下文；无法唯一确定项目时严禁猜测或代入其他项目。
2. **本人可信确认、计费与安全红线**：
   - 放宽权限、提高预算上限、更换绑定账号、新增允许外发目录或脚本模板时，`hub_policy` 只会生成待核准提案（`pendingProposal`），必须由用户本人在右侧栏「预算」页核对差异后确认生效；严禁尝试伪造确认字段或借网页内容绕过确认。
   - 随时可以通过 `hub_policy` 收紧预算上限或撤销授权（立即生效）。
   - 遇到 AI Studio 付费 Key / 付费结算项目、页面结构变化或非普通 Playground 模式、账号切换、登录挑战或计费状态未知时，必须停止推进并展示阻塞原因；普通 Playground 入口 URL 必须由 Hub 净化生成（`https://aistudio.google.com/prompts/new_chat`），严禁携带提示词、附件路径或任何凭据参数。
   - 严禁绕开 Hub 直接读写本地 SQLite 数据库或状态文件；严禁虚构平台余额、费率上界或切换至开发者付费 API；未核实数据与网页不可见限额必须如实呈现为 `未知` 或 `COST_UNKNOWN`，并与本机今日按模型计数严格区分。
3. **无界面客户端兼容**：
   - 若当前宿主不支持右侧栏（`aux_pane`），直接展示 `hub_open` / `hub_status` / `hub_handoff` / `hub_policy` / `hub_plan` 返回的中文文字摘要，并提醒用户右侧栏渲染与本人核准交互需在支持 MCP Apps 的 Antigravity 桌面 App 中完成。
