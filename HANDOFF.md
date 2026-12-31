# AI Hub 项目交接

2026-12-31 13:02（UTC+8） · Windows · Node.js 24.16.0 · SQLite v5

**[重构 #81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81) 六阶段已完成，本地离线抽验通过。** 当前停在同步与安装前，尚未开始下一版。

| 位置 | 本次核对结果 |
| --- | --- |
| 本地 `main` | `4f94d0f`，领先远端 14 个提交。新包在 `dist/ai-hub-0.3.0.zip`，SHA-256 以 `c27390e0` 开头。 |
| GitHub | `main` 仍在 `4f55bd2`，#81 仍开着，未发布 Release。 |
| 日常安装 | 仍为旧包，7 个文件均匹配 `backups/packages/0.3.0/` 中的回退包（`e71df71c…`）。新旧均标为 0.3.0，须按清单或哈希区分。 |

## 验收边界

- Codex 本次重建并校验安装包，复跑上轮 Flow 余额、视频编辑对账和 Colab 验证归属三组问题，8/8 场景、10/10 集成测试通过。Gemini 另记录了六轮子代理审阅及全仓 597/597 通过。命令、完整哈希与证据见 [#81 验收报告](./docs/REFACTOR_ACCEPTANCE_ISSUE_81.md)。
- 真实登录、上传、开机、生成、扣量、释放、完整桌面走查、试听和 5 人试用仍为 `NOT_RUN`。AI Studio 会员执行保持 `BLOCKED`（#52、#68）。#55、#61 的真实下载与交互登录，以及 #80 总验收仍归 [0.3 规格 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 跟踪，见 [默认接入复核](./docs/RELEASE_ACCEPTANCE_0.3.md)。

## 新会话接手

1. 读 [AGENTS.md](./AGENTS.md)，运行 `git status -sb`、`git log -n 5 --oneline`，核对 GitHub 与工作区。不要合回 `archive/local-03-before-sync`。
2. 用户已安排同步 `main`、关闭 #81。由用户自行安装插件，不发 Release。未经授权不改主配置、不执行线上任务、不消费。
3. 用户决定开始下一版时，沿用单份 Spec、一个 GitHub Issue 的工作流，不拆工单。

[安装与回退](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [历史记录](./docs/HISTORY.md)
