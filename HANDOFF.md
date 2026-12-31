# AI Hub 项目交接

2026-12-31 13:04（UTC+8） · Windows · Node.js 24.16.0 · SQLite v5

**[重构 #81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81) 已完成并关闭。** 六阶段代码和验收文档已同步至 GitHub `main`。下一版尚未开始。

| 位置 | 本次核对结果 |
| --- | --- |
| GitHub `main` | 已核对远端包含重构代码 `4f94d0f` 和[验收文档 `751f17e`](https://github.com/Huanzhi0526/AntigravityAIHub/commit/751f17e4ee4489b49480e1fd6994c18b4a762a9d)。#81 已按 `completed` 关闭，未发布 Release。 |
| 本地安装包 | `dist/ai-hub-0.3.0.zip` 已构建并校验，SHA-256 以 `c27390e0` 开头。由用户自行安装，构建产物不入库。 |
| 日常安装 | 交接时核对为旧包，7 个文件均匹配 `backups/packages/0.3.0/` 中的回退包（`e71df71c…`）。新旧均标为 0.3.0，须按清单或哈希区分。 |

## 验收边界

- Codex 本次重建并校验安装包，复跑上轮 Flow 余额、视频编辑对账和 Colab 验证归属三组问题，8/8 场景、10/10 集成测试通过。Gemini 另记录了六轮子代理审阅及全仓 597/597 通过。命令、完整哈希与证据见 [#81 验收报告](./docs/REFACTOR_ACCEPTANCE_ISSUE_81.md)。
- 真实登录、上传、开机、生成、扣量、释放、完整桌面走查、试听和 5 人试用仍为 `NOT_RUN`。AI Studio 会员执行保持 `BLOCKED`（#52、#68）。#55、#61 的真实下载与交互登录，以及 #80 总验收仍归 [0.3 规格 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 跟踪，见 [默认接入复核](./docs/RELEASE_ACCEPTANCE_0.3.md)。

## 新会话接手

1. 读 [AGENTS.md](./AGENTS.md)，运行 `git status -sb`、`git log -n 5 --oneline`，核对 GitHub 与工作区。不要合回 `archive/local-03-before-sync`。
2. 本轮同步和关单已完成。用户自行安装插件，后续以实际安装清单为准。未经授权不改主配置、不执行线上任务、不消费、不发布。
3. 用户决定开始下一版时，沿用单份 Spec、一个 GitHub Issue 的工作流，不拆工单。

[安装与回退](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [历史记录](./docs/HISTORY.md)
