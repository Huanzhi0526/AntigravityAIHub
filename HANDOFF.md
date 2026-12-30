# AI Hub 项目交接

2026-12-30（UTC+8） · Windows · Node.js 24.16.0 · `main` · 0.3.0 实现 `fa5a47e` · SQLite v5

## 当前状态

用户已安装试用。右栏和 Agent 共用 Hub，目标是从首次准备到取回成果都能在任一入口完成。[规格 #48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 的 32 项均有代码和[逐票报告](./docs/tickets/)，真实双入口验收尚未完成，未发 Release。

- 本轮收尾已核对 7 个安装文件，构建与清单逐项 SHA-256 一致。严格校验和敏感项检查通过。修正双帧预览测试的等待条件后，Windows 重新执行 `npm test` 通过 562/562，未跳过。两种 Git 换行设置下重新检出构建，ZIP 一致。接入缺口见[总验收](./docs/RELEASE_ACCEPTANCE_0.3.md)。
- 本机已有 Colab 0.8.1 只读核对和 Flow 0.124.0 帮助采样证据。真实云端开停、上传、生成、扣量及释放，完整桌面矩阵、主观试听与 5 人试用均为 `NOT_RUN`。
- 已将代码与文档同步到 GitHub `main`，逐票复核 32 张子工单和 63 条依赖。#50、#52 按本票范围完成，8 张 `needs-verification` 待实测，22 张 `blocked` 仍需补实现或解决前置条件。总规格 #48 保持开放。
- 接手先运行 `git status -sb`、`git log -1 --oneline`。本机原始历史保留在 `archive/local-03-before-sync`，不要合回。回退包与清单在 `backups/packages/0.3.0/`，不含用户数据。

## 下一步

1. 先从 [#49](https://github.com/Huanzhi0526/AntigravityAIHub/issues/49) 核对三种未就绪状态、原稿恢复和真实下一步。用默认打包服务跑两入口，核实 #53 授权和 #54 失联恢复。
2. 优先补 [#55 Colab 下载](https://github.com/Huanzhi0526/AntigravityAIHub/issues/55)、[#61 Flow 安装登录](https://github.com/Huanzhi0526/AntigravityAIHub/issues/61) 和 [#51 Flow 命令](https://github.com/Huanzhi0526/AntigravityAIHub/issues/51)。沿 `src/server/index.ts` 和 `src/server/snapshot.ts` 核对 #62–67 实际调用的驱动。
3. [#52](https://github.com/Huanzhi0526/AntigravityAIHub/issues/52) 评估结论为受阻。许可、分发与七项在线验证未通过前，#68 会员执行保持关闭。不得用开发者 API、模拟或用户网页代操作替代。登录、上传、开机、消费与更改日常配置须另行授权。
4. 最终按 [#80](https://github.com/Huanzhi0526/AntigravityAIHub/issues/80) 分别核对右栏和 Agent，留存真实回执、产物、用量与资源释放证据。

[运行与验证命令](./AGENTS.md) · [安装与回退](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [历史记录](./docs/HISTORY.md)
