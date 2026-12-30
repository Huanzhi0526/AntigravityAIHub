# AI Hub 项目交接

2026-12-30（UTC+8） · Windows · Node.js 24.16.0 · `main` · Issue #81 第二轮独立验收修复完成待复核（前序 `e57354a` / 基线 `4f55bd2`） · SQLite v5

## 当前状态

[重构规格 #81](https://github.com/Huanzhi0526/AntigravityAIHub/issues/81) 已完成[第二轮独立验收报告](./docs/ISSUE_81_INDEPENDENT_REVIEW_2.md)全部四项问题（A/B/C/D）的业务规则与架构级修复，并排查对齐同类执行路径、将新增反例纳入正式回归测试，**本地提交，未推送，等待 Codex 第三轮独立验收**。

- **本轮核心修复（Schema 保持 `v5`，仅幂等辅助建表 `direct_budget_reservations`）**：
  - **A（高）Flow 视频共享预算账本与并发原子预留**：新增 `src/policy/direct-budget.ts`（`DirectBudgetCoordinator`），与 `WorkerEngine` / `PolicyEngine` 复用同一 `account_cycle_budgets`、`project_budget_usage` 表及 `computeUnitBudgetAvailability` 计算；R16（`video-contract-driver.ts`）、R17（`video-multi-asset.ts`）与 R18（`video-edit-pipeline.ts` 云端扩展/编辑步骤）均统一在派发前于同一 `BEGIN IMMEDIATE` 事务内完成防重检查 + 预算原子预留 + 幂等锁（`flow_credits` + `video_count`），按结局结算/释放/挂起未决预留；超额拦截 `BUDGET_BLOCKED` 时零上传、零 CLI 调用、不污染 `requestKey`。
  - **B（高）明确拒绝优先权**：R16/R17/R18（右栏与 Agent 双入口）统一在所有确认与常设策略之前核验显式 `costConfirmed === false` / `executionApproved === false`，一律返回 `CONFIRMATION_REQUIRED`、零 CLI 调用且不污染 `requestKey`（即使已有数据库预览确认记录亦不得覆盖）；省略确认字段时仍保留常设策略授权下的 Agent 独立执行能力。
  - **C（高）Colab 新旧版本未知失败关闭**：`src/adapters/colab/start-eligibility.ts` 去除仅在历史版本非空时才校验当前版本的漏洞，并对历史 `cli_version` 为 `NULL`/空一律返回 `READ_ONLY_BLOCKED`（`env_drifted`），同步覆盖独立、日常、短任务与长任务全部创建入口；`src/adapters/colab/supervised-verify.ts` 在 `colab new` 前强制执行 `version` 探测、禁止写入 `NULL` `cli_version` 证据，同时始终保留自建实例核对与释放能力。
  - **D（中）视频草稿与作用域全字段隔离**：`src/panel/{types.ts,state.ts,main.ts,views/flow-video-multi-asset.ts,views/flow-video-limits.ts}` 将 `flowVideoT2vMaxCredits`、`flowPromptDraft`、`mode`、规格与素材路径全部按 `(projectId, accountAlias, draftId)` 隔离缓存，支持切草稿、`A → B → A`、切账号及重开面板仅恢复同作用域可编辑草稿（不继承旧确认或已通过清单），并清理 `HubService` 重复构造 `PolicyEngine`。
- **验证摘要**：全仓 `npm test` **587/587 通过**（249 suites，0 fail / 0 cancelled / 0 skipped / 0 todo，542.7 s）；R12 窄栏测试连续单跑 **3/3 通过**（2.59 s / 2.81 s / 2.71 s）；12/12 离线复现探针全部 `EXIT=0`（`tmp/issue81-round2/*` 7/7 + `tmp/issue81-review/*` 5/5，脚本均未修改）；`validate:plugin` 0 error / 0 warning / 0 note；`verify-package` `valid: true` / `sensitiveHits: 0`；`panel.html` 零 `node:` 依赖；`$env:TEMP` 隔离生命周期演练通过；新包 `dist/ai-hub-0.3.0.zip`（1551415 B / 7 文件）SHA-256 为 `8bbe97201a225ac0c8139e3f9ab31bc584a330cb97d2cfbbb3ed0a1acfc41758`。详请见[实现与修复验收报告](./docs/REFACTOR_ACCEPTANCE_ISSUE_81.md)。
- **保留未改材料**：两轮独立验收报告（`docs/ISSUE_81_INDEPENDENT_REVIEW.md`、`docs/ISSUE_81_INDEPENDENT_REVIEW_2.md`）与 `tmp/issue81-review/`、`tmp/issue81-round2/` 均原样保留未改动、未入库。
- **`NOT_RUN` 与 `BLOCKED`**：真实线上登录、上传、开机、生成、扣量与释放，真实桌面完整交互走查，主观试听与 5 人试用均为 `NOT_RUN`；AI Studio R04/R20 生产门禁保持 `BLOCKED`；#55、#61 真实下载与交互登录传输、#52 会员执行、#68 与 #80 仍按各自工单独立跟踪。
- 接手先运行 `git status -sb`、`git log -n 12 --oneline`。本机原始历史保留在 `archive/local-03-before-sync`，不要合回。回退包与清单在 `backups/packages/0.3.0/`，不含用户数据。

## 下一步

1. 等待 Codex 针对本轮提交进行 #81 第三轮独立验收（重点复跑 `tmp/issue81-round2/*`、`tmp/issue81-review/*`、核对 `dist/ai-hub-0.3.0.zip` SHA-256 `8bbe97201a225ac0...` 及双换行确定性重建）。独立验收通过后再决定是否推送和更新 Issue。
2. 旧功能缺口仍由 [#48](https://github.com/Huanzhi0526/AntigravityAIHub/issues/48) 跟踪。#55、#61 的真实下载与交互登录传输需另补实现，#52 结论仍受阻，#68 会员执行保持关闭，#80 的线上验收独立保留。
3. 未获单独授权前，不修改 `%USERPROFILE%\.gemini\config*` 与 `config.json`，不执行登录、上传、开机、消费或 `git push`。

[运行与验证命令](./AGENTS.md) · [安装与回退](./docs/INSTALL_UPGRADE_ROLLBACK.md) · [历史记录](./docs/HISTORY.md)
