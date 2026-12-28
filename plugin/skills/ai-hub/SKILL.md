---
name: ai-hub
description: 当用户需要打开 Antigravity AI Hub 原生右侧栏、核对当前项目上下文，或查看 Google Colab、Flow 和 AI Studio 的连接状态与能力级别时使用。
---

# Antigravity AI Hub 协作指引

1. **统一使用 Hub 公开接口**：
   - 需要打开或更新右侧栏时调用 `hub_open`；仅需查询当前状态摘要时调用 `hub_status`。
   - 若当前对话明确处于某个本地项目工作区，调用 `hub_open` 或 `hub_status` 时可传入该工作区的 `workspacePath` 与可选 `projectAlias`，以便 Hub 核对并绑定当前项目上下文。
   - 若未能确认当前唯一项目，切勿猜测或代入其他项目；直接把 Hub 返回的待选项目列表交给用户确认。
2. **严格遵守边界与隐私**：
   - 严禁绕开 Hub 直接读写本地 SQLite 数据库或状态文件。
   - 严禁虚构任何平台余额、消耗速率或限额数字；服务端返回 `未知` 时必须如实呈现为 `未知`。
   - 当前版本（0.1.0 / T01）不执行平台登录、不外发本地文件、不调用生成接口、不申请云端实例，也不切换到开发者付费 API。
3. **无界面客户端兼容**：
   - 若当前宿主不支持右侧栏（`aux_pane`），直接展示 `hub_open` / `hub_status` 返回的中文文字摘要，并提醒用户右侧栏渲染需在支持 MCP Apps 的 Antigravity 桌面 App 中核验。
