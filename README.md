# Antigravity AI Hub

Windows 桌面版 Antigravity 的原生四页全局工具箱插件。按用途判断下一步、按需准备受管组件（优先复用本机兼容工具），支持在右栏直接完成任务，或将选中的任务、文件与实例在授权边界内交给 Agent 自主执行。无需先建项目，按需关联工作区。

**当前实现为 `0.3.0`（Spec #48 全部 32/32 子工单 `R01–R32` / Issues `#49–#80` 已合入本地 `main`）。** 已完成 0.3 确定性打包、`agy` 严格校验、全仓自动化测试、本机 `google-colab-cli 0.8.1` 严格只读对照与隔离未登录真实 `gflow-cli 0.124.0 --help --json` 契约实测。**AI Studio R04 生产会员门禁当前保持 `BLOCKED`，真实 Antigravity 桌面人工验收、5 位陌生用户试用、主观语音试听与真实三平台在线消费实测保持 `NOT_RUN`。**

## 文档与入口

| 目的 | 入口 |
|---|---|
| 查看 0.3 总验收与阻塞项 | [0.3 真实双入口总验收报告](./docs/RELEASE_ACCEPTANCE_0.3.md) · [32 份逐票验收报告](./docs/tickets/) |
| 了解 0.3 使用与连接设计 | [0.3 首次使用与连接方案](./AI-Hub-0.3-首次使用与连接方案.md) · [可点击离线演示](./方案附件/AI-Hub-0.3-首次使用体验稿.html) |
| 安装、升级、回退与卸载 | [操作手册（v0.3.0）](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [第三方开源组件说明](./THIRD_PARTY_NOTICES.md) |
| 接手开发与历史归档 | [项目交接](./HANDOFF.md) · [0.3 规格 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) · [协作约定](./AGENTS.md) · [历史版本记录](./docs/HISTORY.md) |

已安装时，从 Antigravity 侧栏「＋ → AI Hub」打开，或在对话中让 Agent 打开工具箱。默认先做零消费预估与就绪检查，绝不静默切换开发者付费 API。

## 本地开发与验证

运行环境：Node.js `24+`、`agy` CLI 与本机 Chrome 或 Edge。在仓库根目录运行：

```powershell
npm ci
npm run typecheck
npm run build
npm run validate:plugin
node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.3.0.zip
npm test
```

构建产物位于 `build/plugin/` 与 `dist/ai-hub-0.3.0.zip`（均不入库）。请先在隔离目录或独立测试工作区试用，严禁脚本自动改动 `%USERPROFILE%\.gemini\config*`。真实登录、上传、开机或消费需要单独授权和独立预算。
