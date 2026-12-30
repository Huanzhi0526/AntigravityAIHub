# Antigravity AI Hub

Windows 桌面版 Antigravity 的全局工具箱。可从右栏使用 Colab、Flow 与 AI Studio，也可把选中的任务与成果交给 Agent。无需先建项目，按需关联工作区。

**当前实现为 0.2.0，0.3 已拆成 32 张工单，尚未开工。** 已有四页侧栏、任务、预算和成果管理。本机已验证 Colab 用量及会话读取。真实云端开停、Flow 生成和 AI Studio 会员网页自动操作尚未通过线上验收。

## 从哪里开始

| 目的 | 入口 |
|---|---|
| 看下一版怎么用 | [0.3 使用与连接方案](./AI-Hub-0.3-首次使用与连接方案.md) · [可点击的离线演示](./方案附件/AI-Hub-0.3-首次使用体验稿.html) |
| 安装、升级或回退 | [操作手册](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [0.2 验收与缺口](./docs/RELEASE_ACCEPTANCE_0.2.md) |
| 接手开发 | [当前进度](./HANDOFF.md) · [0.3 规格与工单 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) · [协作约定](./AGENTS.md) |
| 查旧版本 | [历史与验收报告](./docs/HISTORY.md) · [第三方说明](./THIRD_PARTY_NOTICES.md) |

已安装时，从反重力侧栏「＋ → AI Hub」打开，或在对话中让 Agent 打开工具箱。可先看平台状态和零消费预估。体验稿用浏览器打开，所有操作只在内存中模拟。

## 本地开发

使用 Node.js 24+、`agy` 和 Chrome 或 Edge。在仓库根目录运行：

```powershell
npm ci
npm run typecheck
npm run build
npm run validate:plugin
node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.2.0.zip
npm test
```

构建产物位于 `build/plugin/` 和 `dist/`。先用隔离环境试用。真实登录、上传、开机或生成需要独立授权和预算。
