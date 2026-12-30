# AI Hub 项目交接

更新于 2026-12-30 09:38（UTC+8） · Windows · `main` · 0.2.0 基线 `0c1530f` · 0.3 已建单，未开工

## 从这里继续

1. 看 [0.3 方案](./AI-Hub-0.3-首次使用与连接方案.md) 和 [18 项离线演示](./方案附件/AI-Hub-0.3-首次使用体验稿.html)。首次使用按需一键准备。手动右栏与授权内 Agent 都要能独立完成任务，不能用网页代操作、模拟或 API 换渠道交差。
2. [0.3 规格 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 含 57 条故事、7 组验收。已逐票回读核对 32 张原生子工单（R01–R32，#49–80）和 63 条直接依赖。首批无前置的是 [#49 用途引导](https://github.com/Huanzhi0526/AntigravityAIHub/issues/49)、[#50 Colab 识别](https://github.com/Huanzhi0526/AntigravityAIHub/issues/50)、[#51 Flow 命令](https://github.com/Huanzhi0526/AntigravityAIHub/issues/51)、[#52 AI Studio 可行性](https://github.com/Huanzhi0526/AntigravityAIHub/issues/52)。若 #52 不可行，#68 及依赖它的上线工作保持阻塞。
3. 开工前运行 `git status -sb` 和 `git log -1 --oneline`。核对时本地领先 GitHub 主干 `438eb58` 共 58 个提交，远端还没有这批 0.2 实现。开发以含 `0c1530f` 的工作树为准。未推送本地代码或文档。

## 三个优先验证点

| 平台 | 已知事实 | 下一步 |
|---|---|---|
| Colab | 本机官方 CLI 0.8.1 可自动发现，版本、用量、会话只读通过。Windows 不在上游支持承诺内 | 纠正 ls 命令和文本解析，验证受管安装、自建机器开停和文件往返 |
| Flow | 图片按模型限次，视频积分独立。现有报价和补下载命令与上游有差异 | 先用真实固定版检查命令，再核对登录、用量和实际产物 |
| AI Studio | 只有离线测试桥。会员日额度限网页内使用 | 先核实服务许可和能否自动操作、回读及核验计费。客户无需部署服务器 |

## 验收和边界

- 0.2 本地历史证据见[发布验收](./docs/RELEASE_ACCEPTANCE_0.2.md)。已做单次桌面巡查和 0.3 演示测试，详见[版本记录](./docs/HISTORY.md)。完整桌面、陌生用户、主观试听、真实生成、开停和传输仍为 `NOT_RUN`。
- 用户已确认以共享 Hub 公开行为为验收入口，分别验证右栏与 Agent，再核验平台回执、产物、扣量、资源释放。发单不授权消费或修改主配置。命令见 [AGENTS](./AGENTS.md)，恢复见[安装与回退手册](./docs/INSTALL_UPGRADE_ROLLBACK.md)。
- 本轮精简文档、归档旧设计入口并发布工单。0.2 的 #20–47 均已按完成关闭。未改插件，npm 测试为 `NOT_RUN`。旧开发流水用 `git show 0c1530f:HANDOFF.md` 查阅。
