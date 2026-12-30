# AI Hub 项目交接

2026-12-30 21:55（UTC+8） · Windows · Node.js 24.16.0 · `main` · 第三轮问题修复待 Codex 第四轮独立验收 · SQLite v5

## 当前状态

[重构规格 #81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81) 本地领先 `origin/main` 13 个提交，未推送。**已按[第三轮独立验收报告](./docs/ISSUE_81_INDEPENDENT_REVIEW_3.md)修复全部三组高优先级缺口并纳入正式回归，等待 Codex 再次独立验收。** 详见[实现方记录](./docs/REFACTOR_ACCEPTANCE_ISSUE_81.md)、[第三轮](./docs/ISSUE_81_INDEPENDENT_REVIEW_3.md)、[第二轮](./docs/ISSUE_81_INDEPENDENT_REVIEW_2.md)与[第一轮](./docs/ISSUE_81_INDEPENDENT_REVIEW.md)。

- **三组问题架构级收口**：① `computeUnitBudgetAvailability` 与 `DirectBudgetCoordinator` 按 `(account_alias, platform, unit_key)` 在 `BEGIN IMMEDIATE` 预留事务内扣减在途未决预留及采样后已结算占用（不重复扣除采样前已反映的历史结算），`FlowReadOnlyAdapter` 以 `credits_user` 采样时刻标定因果时间戳，`HubService` 将已核实平台余额传入 R18 每一个付费 `video_extend` / `video_edit` 步骤（拒绝调用方虚报余额，保留 0 积分本地步骤）；② `DirectBudgetCoordinator` 支持对 `pending_reconcile` 执行幂等结算/释放，R18 在 `flow_r18_edit_steps` 持久化 `budget_reservation_id` 与尝试关联键，同事务打通 `confirm_unsubmitted`（释放预留并允许按原授权续跑一次）与 `attach_verified_download`（校验可播放容器后结算一次），无有效证据或损坏容器保持预留且禁重投；③ `ColabSupervisedVerifyService` 在 `colab new` 前持久化 `launch_cli_version`、`launch_cli_path_fingerprint`、`launch_account_alias`、`launch_verification_mode`，回收自建实例不受环境变化阻碍，仅当版本、路径指纹、登录账号与验证模式同开机记录一致时才写入解锁证据并解锁普通开机，跨进程重启与测试/真实隔离完整保留。
- **验证结果**：三轮独立复现脚本共 **24/24 全部通过**（`tmp/issue81-review/` 5/5、`tmp/issue81-round2/` 7/7、`tmp/issue81-round3/` 12/12，均未改动原脚本）；新增正式回归套件 `tests/integration/issue81-round3-budget-reconcile-verify.test.ts`（4/4）；全仓 `npm test` **591/591 通过**（250 套件，0 失败 / 0 跳过 / 0 取消）；`validate:plugin` 与 `verify-package` 通过（7 文件，敏感命中 0，`panel.html` 零 `node:*` 依赖），双 `core.autocrlf` 重建 ZIP SHA-256 一致（`acee3575c6b8959dc02f4d654fbaabac321150aba6c4b4244e3a50ccfc523f58`），本机 Colab 0.8.1 只读核对（`mutatingCommandsExecuted = 0`）与隔离目录升级回退卸载演练均通过。三轮独立报告仍保持未入库，日常安装仍为旧包。
- **`NOT_RUN` 与 `BLOCKED`**：真实线上登录、上传、开机、生成、扣量与释放，真实桌面完整交互走查，主观试听与 5 人试用均为 `NOT_RUN`；AI Studio R04/R20 生产门禁保持 `BLOCKED`；#55、#61 真实下载与交互登录传输、#52 会员执行、#68 与 #80 仍按各自工单独立跟踪。
- 接手先运行 `git status -sb`、`git log -n 13 --oneline`。本机原始历史保留在 `archive/local-03-before-sync`，不要合回。回退包与清单在 `backups/packages/0.3.0/`，不含用户数据。

## 下一步

1. 由 Codex 对 #81 执行第四轮独立验收（复跑 `tmp/issue81-round3/`、`tmp/issue81-round2/`、`tmp/issue81-review/` 及全仓回归）。通过后再决定推送与工单更新。
2. 旧功能缺口仍由 [#48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 跟踪。#55、#61 的真实下载与交互登录传输需另补实现，#52 结论仍受阻，#68 会员执行保持关闭，#80 的线上验收独立保留。
3. 未获单独授权前，不修改 `%USERPROFILE%\.gemini\config*` 与 `config.json`，不执行登录、上传、开机、消费或 `git push`。

[运行与验证命令](./AGENTS.md) · [安装与回退](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [历史记录](./docs/HISTORY.md)
