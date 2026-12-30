# Antigravity AI Hub

Windows 桌面版 Antigravity 的四页侧栏工具箱。可从右栏或 Agent 查询平台状态、准备任务、管理预算和成果。无需先建项目，按需关联工作区。

**0.3.0 已安装试用，未正式发布。** 32 项都有实现记录，部分操作只在隔离测试中跑通。已安装时，从 Antigravity 侧栏「＋ → AI Hub」打开，或在对话里让 Agent 打开工具箱。

| 平台 | 当前安装包的实际边界 |
|---|---|
| Colab | 已验证本机已有官方 CLI 0.8.1 的只读识别。新机自动下载尚未接通，云端开停、传输及释放待实测。 |
| Flow | 已核对 0.124.0 命令帮助。内置安装和登录尚未接通，默认生成与编辑路径仍需修复。 |
| AI Studio | 会员通道保持禁用。无需自行部署服务器，也不会自动改用付费 API。 |

## 文档与入口

| 目的 | 入口 |
|---|---|
| 查看 0.3 总验收与阻塞项 | [0.3 验收与默认接入缺口](./docs/RELEASE_ACCEPTANCE_0.3.md) · [历版逐票报告](./docs/tickets/) |
| 了解 0.3 使用与连接设计 | [0.3 首次使用与连接方案](./AI-Hub-0.3-首次使用与连接方案.md) · [可点击离线演示](./方案附件/AI-Hub-0.3-首次使用体验稿.html) |
| 安装、升级、回退与卸载 | [操作手册（v0.3.0）](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [第三方开源组件说明](./THIRD_PARTY_NOTICES.md) |
| 接手开发与历史归档 | [项目交接](./HANDOFF.md) · [0.3 规格 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) · [协作约定](./AGENTS.md) · [历史版本记录](./docs/HISTORY.md) |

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
