# V17 · Issue #37 验收报告：核对 Flow 失联项并只补下载缺失成果

- 分支：`feat/v02-37`（基线 `main` / `ff29572`）
- 关联规格：Issue #20（用户故事 30、31、45、46、52、53）
- 数据库迁移：未修改 `src/storage/migrations.ts`（核心 Schema 保持 **v5**），复用既有 `flow_image_items`、`flow_video_items`、`reconcile_attempt_records`、`budget_ledger_entries` 与 `control_commands` 表。

## 变更摘要

1. **新增统一 Flow 失联对账决策与恢复摘要模块**（`src/adapters/flow/reconcile-recovery.ts`，经 `src/adapters/flow/index.ts` 与 `src/adapters/index.ts` 导出）：
   - `evaluateFlowReconcileDecision`：纯函数三分支远端证据判定，覆盖图片与视频：
     - `remote_unknown` / `remote_still_running` → `waiting`，保持预留冻结，禁止盲目重投（`SUBMISSION_UNKNOWN`），返回“可能已扣积分”提示与 Flow 官方核对入口。
     - `remote_succeeded` → `redownload_only`，即使本地文件缺失或损坏也仅按原 `remoteId` / `remoteArtifactRef` 补下载（`regenerations === 0`）。
     - `remote_confirmed_not_submitted` → `retry_unsubmitted`，仅对已证实未提交的该单项安全退回预留并放行重试。
   - `evaluateFlowContinuationGuard`：续派第 4 张或后续子项前严格复核暂停状态（项目/任务/取消/宿主退出）、授权策略状态与实时报价/剩余预算（报价上涨或预算不足即阻断）。
   - `buildFlowRecoverySummary` / `buildFlowRecoverySummaryFromDb`：基于既有 SQLite 账本与本地文件完整性校验生成统一 `FlowRecoverySummary`（可打开保留数、冻结预留积分、重新生成计数、逐次尝试结算计数与 `exactlyOnceSettled` 审计标记）。
2. **共享类型与幂等控制增强**（均为增量标记 `// V17 (#37)`）：
   - `src/shared/types.ts`：新增 `FlowRemoteEvidenceState`、`FlowRecoveryDecision`、`FlowContinuationGuardView`、`FlowRecoveryItemDecisionView`、`FlowRecoverySummary`，并在 `JobDetailView` 与 `HubControlResult` 上挂载可选 `flowRecoverySummary`。
   - `src/worker/control.ts`：为 `reconcile` / `retry_unsubmitted` / `redownload_artifact` 复用既有 `control_commands` 增加 `commandId` 跨进程重启幂等重放保护（对未成功的 `redownload_artifact` 不落墓碑，允许瞬时失败后正常重试）。
   - `src/worker/engine.ts` / `src/worker/reconcile.ts` / `src/server/snapshot.ts`：向 Agent 与任务中心对称暴露 `flowRecoverySummary`，并在手动暂停拦截续派时追加显式控制日志。
3. **任务中心 UI 与双击防重**（`src/panel/views/tasks.ts`、`src/panel/main.ts`）：
   - 新增 `renderFlowRecoverySummaryBanner` 及失联单项“可能已扣积分”警示条；待核对状态下隐藏任何盲目重投按钮，仅展示“核对原任务”“打开官网核对”，仅在需要补下载或已证实未提交时分别显示“补下载原图/原视频（不重生成）”或“重试未提交项”。
   - 对“核对原任务”和“补下载原图/原视频”增加 `state.busy` 互斥锁与轮次级 `commandId` 防双击重放。

## 验收证据

### (a) 自动化 / 模拟 / 受控验证（PASS）

- 新增测试：
  - `node --import tsx --test tests/unit/v17-flow-reconcile-recovery.test.ts` → **10/10 PASS**
  - `node --import tsx --test tests/integration/v17-flow-reconcile-stdio.test.ts` → **3/3 PASS**（真实独立打包子进程 stdio MCP + 隔离本地假 `gflow` CLI，覆盖：4 图第 3 张失联保留前两张与冻结预留/第 4 张零派发、`remote_unknown` 禁重投、本地损坏 PNG/MP4 仅补下载且 `regenerations === 0`、真实重启 + `commandId` 重放 + 迟到回执严格单次结算 SQLite 校验、`confirmed_not_submitted` 仅重试第 3 张、手动暂停与报价暴涨阻断第 4 张、输出脱敏零敏感模式）
  - `node --import tsx --test tests/ui/v17-flow-reconcile-panel.test.ts` → **1/1 PASS**（真实无头 Chrome/Edge SEP-1865 桥接验证任务中心 `flow-recovery-summary-*` 横幅、“可能已扣积分”告警、零盲重投按钮、375px 零横向溢出、双击“核对原任务”仅发送 1 条带 `commandId` 请求及损坏 PNG 后仅补下载零重生成）
- 回归测试（`--test-concurrency=4`）：
  - `tests/unit/worker-reconcile.test.ts`、`tests/integration/reconcile-recovery-stdio.test.ts`、`tests/ui/reconcile-panel-bridge.test.ts`、`tests/unit/flow-image-generation.test.ts`、`tests/unit/flow-video-generation.test.ts`、`tests/unit/v13-flow-image-workflow.test.ts`、`tests/unit/v15-flow-video-spec-pricing.test.ts` → **25/25 PASS**（0 fail）

### (b) 本机只读 / 严格构建与校验（PASS）

- `npm run typecheck` → exit 0
- `npm run build` → exit 0（`build/plugin/`、`panel.html` 561.7 KiB、`ai-hub-server.mjs` 3422.0 KiB、`dist/ai-hub-0.1.0.zip` SHA-256 `f3ffad2c655c42b7...`）
- `npm run validate:plugin` → exit 0（插件目录与 ZIP 均 `errors=0, warnings=0, notes=0`，清单 SHA-256 核对一致）

### (c) 待授权 / 真实环境验证（`NOT_RUN`）

- 真实桌面 Antigravity 主窗口交互抽查（未修改 `%USERPROFILE%\.gemini\config\plugins` 与 `config.json`）：`NOT_RUN`
- 5 位陌生用户试用测试：`NOT_RUN`
- 真实在线 Google Flow 账号小额预算生成、断线对账与补下载实测（本票不授予任何真实消费权限）：`NOT_RUN`

## 安全与隐私说明

- 所有源码、测试与文档均未包含个人路径、用户名、邮箱、令牌、Cookie 或真实账户余额。
- 未执行任何真实云端登录、上传、扣费或外部网络调用；未执行 `git push` 或修改主目录与主配置目录。
