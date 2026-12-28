---
name: ai-hub
description: 当用户需要打开 Antigravity AI Hub 原生右侧栏、核对当前项目上下文、查看 Google Colab / Flow / AI Studio 状态，或核验 AI Studio 普通 Playground 计费风险并准备项目内本地草稿与附件预检清单时使用。
---

# Antigravity AI Hub 协作指引

1. **统一使用 Hub 公开接口**：
   - 需要打开或更新右侧栏时调用 `hub_open`；仅需查询当前状态摘要时调用 `hub_status`。
   - 需要核验普通 Google AI Studio Playground 的账号、模型与计费风险，或在当前项目内保存、关闭、找回本地分析草稿及预检拟外发本地附件清单时，统一调用 `hub_handoff`（支持 `sync_observation`、`save_draft`、`list_drafts`、`get_draft`、`close_draft`、`inspect_attachments`、`get_playground_entry`、`export_diagnostics`）。
   - 若当前对话明确处于某个本地项目工作区，调用工具时可传入该工作区的 `workspacePath` 与可选 `projectAlias`，以便 Hub 核对并绑定当前项目上下文。
   - 若未能确认当前唯一项目，切勿猜测或代入其他项目；直接把 Hub 返回的待选项目列表交给用户确认。
2. **严格遵守计费、隐私与安全边界**：
   - 严禁绕开 Hub 直接读写本地 SQLite 数据库或状态文件。
   - 严禁虚构任何平台余额、消耗速率或限额数字；网页不可见限额必须如实标为 `未知`，并与本机今日按模型计数严格区分。
   - 遇到付费 Key / 付费结算项目、页面结构变化或非普通 Playground 模式、账号切换、登录挑战或计费状态未知时，必须停止推进并展示阻塞原因；严禁回退开发者付费 API，严禁绕过登录/验证码。
   - 普通 Playground 入口 URL 必须由 Hub 净化生成（`https://aistudio.google.com/prompts/new_chat`），严禁携带提示词、附件路径或任何凭据参数；当前阶段不外发任何文件、不自动提交运行，也不暴露密钥、Cookie 或会话资料。
3. **无界面客户端兼容**：
   - 若当前宿主不支持右侧栏（`aux_pane`），直接展示 `hub_open` / `hub_status` / `hub_handoff` 返回的中文文字摘要，并提醒用户右侧栏渲染需在支持 MCP Apps 的 Antigravity 桌面 App 中核验。
