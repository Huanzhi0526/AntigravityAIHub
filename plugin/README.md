# Antigravity AI Hub 插件

Antigravity AI Hub 为 Windows 桌面版 Antigravity App 提供统一的本地 MCP 服务与 MCP Apps 会话右侧栏，用于在单一面板中核对当前项目并查看 Google Colab、Flow 与 AI Studio 的连接状态、能力级别与后续任务摘要。

## 当前版本范围（0.1.0 · T01）

- 提供 `hub_open`（绑定 `ui://ai-hub/panel.html` 与 `aux_pane` 右侧栏入口）及 `hub_status` 共享状态查询接口。
- 支持从对话由 Agent 调用或从侧栏「＋」空参数手动启动；重复打开复用同一会话状态。
- 严格执行项目隔离：项目未明确时提示选择项目，不默认展示或泄露其他项目的记录、草稿或路径。
- 展示 Colab、Flow、AI Studio 三项服务的未连接状态、缺失前提与下一步提示，所有未核实额度统一标注为「未知」，不发起任何付费或云端调用。

## 运行前提

- 本机已安装 Node.js 24 或更高版本（内置 `node:sqlite`）。
- 仅在受信任的本地环境加载；升级、回退与数据目录管理请参考项目仓库文档。
