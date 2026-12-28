# Antigravity AI Hub

面向 Windows 桌面版 Antigravity App 的原生插件，旨在让对话中的 Agent 与原生会话右侧栏共享同一套本地任务与状态接口，在用户明确设定的授权与预算边界内统一管理 Google Colab、Flow 和 AI Studio 的会员权益。

- [唯一主方案](./反重力三平台插件制造方案.md)
- [项目交接记录](./HANDOFF.md)
- [技术选型与复用依据](./方案附件/技术选型与复用依据.md)
- [第三方开源组件与许可声明](./THIRD_PARTY_NOTICES.md)
- [GitHub 总规格 Issue #1](https://github.com/Huanzhi0526/AntigravityAIHub/issues/1)

## 当前进展（Wave 1 · T01 / Issue #2）

当前已实现并验证 **T01（版本 `0.1.0`）**：

- **原生插件清单与打包**：生成自包含的 `build/plugin/` 与 `dist/ai-hub-0.1.0.zip`，通过 `agy plugin validate --strict --json` 零错误零警告校验。
- **共享 MCP stdio 服务**：声明 `resources` 与 `tools` 能力，提供 `ui://ai-hub/panel.html`（`text/html;profile=mcp-app`）、公开工具 `hub_open`（含 `aux_pane` 入口且全参数可选）与 `hub_status`，以及仅面板可见的 `hub_app_poll`、`hub_app_select_project`、`hub_app_set_tab`。
- **严格项目隔离与持久化**：基于 Node 24 内置 `node:sqlite` 保存项目注册表、会话当前项目绑定、单调递增 `stateVersion` 与项目级审计记录；空参数 `{}` 首次启动且无法唯一确定项目时强制要求选择项目，绝不默认暴露其他项目数据。
- **三平台未连接诊断**：Colab、Flow、AI Studio 均独立封装为可插拔适配器，T01 阶段不发起任何平台登录、CLI 调用、生成、云端开机或付费 API 回退，所有未核实余额严格标为「未知」。
- **无障碍与窄屏右侧栏**：基于 `@modelcontextprotocol/ext-apps` 构建单文件自包含 HTML（满足默认 CSP `default-src 'none'`），支持深浅色主题联动、全键盘导航与 `320px`/`375px`/`860px` 零水平溢出。

## 目录结构

```text
plugin/                  插件静态清单、mcp_config.json、logo.svg、SKILL.md 与插件 README
src/
  shared/                公共类型、统一错误码、脱敏工具、项目上下文校验
  storage/               node:sqlite 迁移框架与项目隔离状态库
  adapters/              PlatformAdapter 统一接口与故障隔离注册表
    colab/               Colab 适配器（T01 未连接占位，供 Issue #3 独立扩展）
    flow/                Flow 适配器（T01 未连接占位，供 Issue #4 独立扩展）
    aistudio/            AI Studio 适配器（T01 未连接占位，供 Issue #5 独立扩展）
  policy/                授权与预算摘要占位（供 Issue #6 独立扩展）
  worker/                任务队列摘要占位（供 Issue #7+ 独立扩展）
  server/                MCP stdio 服务端、状态快照、文字摘要与面板加载器
  panel/                 MCP Apps 右侧栏前端（打包为单文件 HTML）
scripts/                 esbuild 打包脚本与 agy 严格校验脚本
tests/                   单元测试、stdio MCP 集成测试、无头浏览器桥接测试与打包校验测试
build/plugin/            构建产出的独立插件目录（已 gitignore）
dist/ai-hub-0.1.0.zip    构建产出的版本化插件压缩包（已 gitignore）
```

## 本地构建、测试与严格校验

运行前提：Node.js 24+、已安装 `agy` CLI，以及本机已安装 Chrome 或 Edge（用于 `tests/ui/` 无头浏览器测试，可通过环境变量 `AI_HUB_BROWSER_PATH` 指定浏览器路径）。

```powershell
# 1. 安装锁定依赖
npm ci

# 2. 静态类型检查
npm run typecheck

# 3. 构建独立插件目录（build/plugin/）与版本包（dist/ai-hub-0.1.0.zip）
npm run build

# 4. 使用本机 agy 对插件目录与 ZIP 执行严格校验（要求 0 error、0 warning）
npm run validate:plugin

# 5. 运行全量自动化测试（单元测试 + stdio MCP 集成测试 + 无头浏览器 SEP-1865 桥接测试 + 插件包校验）
npm test
```

## 隔离环境桌面验收步骤（待用户授权后手动执行）

为严守“未经单独授权不修改用户日常主配置目录”的红线，本项目自动化流程不会自动安装到 `%USERPROFILE%\.gemini\config\plugins`。当您希望在真实 Antigravity 桌面 App 中人工核验原生右侧栏时，可按以下隔离或受控步骤操作：

1. 先运行 `npm run build` 与 `npm run validate:plugin`，确认产物最新且 0 错误 0 警告。
2. 若希望先在工作区隔离目录试用，可将 `build/plugin/` 复制到独立测试工作区的 `.agents/plugins/ai-hub/` 目录（或经您确认后通过 `agy plugin install .\dist\ai-hub-0.1.0.zip` 安装）。
3. 在 Antigravity 桌面 App 打开该测试工作区，依次核验：
   - 从侧栏「＋」手动点击 **AI Hub**（空参数 `{}` 启动）：确认弹出项目选择视图，未泄露其他项目数据。
   - 用键盘选择或登记项目后，确认顶部项目名更新且 Colab / Flow / AI Studio 均显示「未连接」与「未知」指标。
   - 在对话中让 Agent 连续调用两次 `hub_open`：确认复用同一侧栏标签页，状态版本递增且无重复任务。
   - 关闭右侧栏标签后重新打开：确认恢复刚才选定的项目与活动标签页。
4. 验收完成后，在 Antigravity **Customizations / Plugins** 页面禁用或卸载测试插件，或直接删除测试工作区内的 `.agents/plugins/ai-hub/` 目录。
