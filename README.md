# Antigravity AI Hub

Windows 桌面版 Antigravity 的原生四页侧栏全局工具箱（`v0.4.0`）。打开右栏先做事，也可在对话中委托 Agent 共享同一份范围任务账本、授权、预算和成果。无需先建项目，按需关联工作区。

**0.4.0 已完成全仓 610/610 自动化回归与隔离桌面分步联测。** 已安装时，从 Antigravity 侧栏「＋ → AI Hub」打开，或在对话里让 Agent 打开工具箱。

| 平台 | v0.4.0 正式包的实际可用边界 |
|---|---|
| Colab | 优先复用本机官方 `google-colab-cli 0.8.1`（只读识别已实测），正式包已接通受管隔离安装、首屏合并开机工作区、首次受监督试开验证释放、日常开停、真实 `0.8.1` 文件往返与已核准 `.py`/`.ipynb` 运行。 |
| Flow | 编辑器优先首屏（未连接也可先写草稿并选素材），正式包已接通 `uv` + Python 3.13 + `gflow-cli==0.124.0` 一键隔离安装、专用浏览器交互登录与免重启全能力热绑定，对齐四图片模型、四视频模型与 `360p/720p` 直出契约。 |
| AI Studio | 提供九类用途本机草稿工作台、受控素材选择器与内置浏览器一次性只读状态检查；会员网页真实在线生成保持 Fail-Closed（`BLOCKED`，转入 0.5 [#83](https://github.com/Huanzhi0526/AntigravityAIHub/issues/83) 迭代），严禁回退开发者付费 API。 |

## 文档与入口

| 目的 | 入口 |
|---|---|
| 查看 0.4 验收、桌面联测与 18 项能力边界 | [阶段 05–06 验收与 18 项能力对照](./docs/STAGE_05_06_ACCEPTANCE.md) · [阶段 01 原型与基线](./docs/STAGE_01_PROTOTYPE_AND_BASELINE.md) · [会员接入调研](./docs/AI_STUDIO_0.4_RESEARCH.md) |
| 安装、升级、回退与卸载 | [操作手册（v0.4.0）](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [第三方开源组件说明](./THIRD_PARTY_NOTICES.md) |
| 接手开发与历史归档 | [项目交接](./HANDOFF.md) · [0.5 规格 #83](https://github.com/Huanzhi0526/AntigravityAIHub/issues/83) · [0.4 规格 #82](https://github.com/Huanzhi0526/AntigravityAIHub/issues/82) · [协作约定](./AGENTS.md) · [历史版本记录](./docs/HISTORY.md) |

## 本地开发与验证

运行环境：Node.js `24+`、`agy` CLI 与本机 Chrome 或 Edge。在仓库根目录运行：

```powershell
npm ci
npm run typecheck
npm run build
npm run validate:plugin
node scripts/lifecycle-cli.mjs verify-package --zip dist/ai-hub-0.4.0.zip
npm test
```

构建产物位于 `build/plugin/` 与 `dist/ai-hub-0.4.0.zip`（均不入库）。未获用户明确授权不得自动改动 `%USERPROFILE%\.gemini\config*`；真实登录、上传、开机或消费须由本人确认授权并设定预算上限。
