# V07（Issue #27）验收报告：从任务中心和对话控制同一任务

- **对应工单**：[Issue #27](https://github.com/Huanzhi0526/AntigravityAIHub/issues/27) · 父规格 [Issue #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)
- **分支 / 基线**：`feat/v02-27`（基于 `main` / `214c799`）
- **核心数据库迁移变更**：无（`HUB_MIGRATIONS` 维持 **v5**；任务来源与范围元数据通过 `src/worker/control.ts` 中的幂等 `ensureJobOriginMetaSchema` 建表 `job_origin_meta` 存储）
- **隐私与消费边界**：零真实外部登录、零真实云端上传、零付费调用、零真实消费；未修改主配置目录。

## 1. 改动摘要

1. **任务来源与范围元数据及多维查询**（`src/shared/types.ts`、`src/worker/types.ts`、`src/worker/control.ts`、`src/worker/engine.ts`、`src/server/snapshot.ts`、`src/server/mcp-server.ts`）
   - 新增幂等表 `job_origin_meta`，为任务持久化 `triggerSource: "manual" | "agent"`（面板 `hub_submit` 传 `source: "panel"` 记为 `"manual"`，模型/默认记为 `"agent"`）及 `scopeMode: "global" | "workspace_bound" | "legacy_project"`。
   - 向后兼容扩展 `hub_jobs`（`.strict()`）：可选 `includeAllScopes`、`triggerSource`、`platform`、`scopeMode`、`status`；返回结构化 `listState: "empty" | "loaded" | "no_matches" | "error"`、`unfilteredTotalCount` 与 `appliedFilters`。
   - 跨范围视图（`includeAllScopes: true` 及全局工具箱总览）自动脱敏其他工作区的 `outputDir` 与 `unsavedFiles`，默认不传 `includeAllScopes` 时仍严格执行项目隔离。
   - `JobDetailView` 补充 `triggerSourceLabel`、`scopeModeLabel`、`platforms`、按单位聚合的 `usageSummary`（预留/退回/结算/待核）、`ongoingChargeWarning`、`preservedArtifactsCount` 与清晰的默认 `nextAction`。
2. **两端共享控制一致性与诚实语义**（`src/worker/control.ts`）
   - `pause_job` / `pause_project` 仅阻止后续新步骤派发，不再漏报运行中实例：同步检查在途步骤与 `running` 状态实例，在 `inFlightNotice.warningMessage` 与 `ongoingChargeWarning` 中明确说明未中断/未停机与可能持续计费。
   - `resume_job` / `resume_project` 继续在派发前重新核验策略、账号、报价、预算、渠道与项目暂停状态。
   - `cancel_job` 在警告信息中明确列出未结算/冻结预留用量与已保留完成步骤产物数量。
   - 保留重复 `commandId` 幂等重放与过期 `expectedVersion` 的 `STALE_COMMAND` 拒绝语义。
3. **全局任务中心界面**（`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/views/tasks.ts`、`src/panel/main.ts`、`src/panel/styles.css`）
   - 新增紧凑 4 维筛选控件：状态分段（全部 / 进行中 / 待处理 / 已完成）、来源（全部来源 / 手动 / Agent）、平台（全部平台 / Colab / Flow / AI Studio）、范围（全部范围 / 全局 / 工作区 / 旧项目）。
   - 明确区分真正空态（3 平台快捷入口 `tasks-empty-state`）、筛选零匹配态（`tasks-no-matches` + `"重置筛选"` 按钮）与错误态（`tasks-error-state` + `"重试刷新"` 按钮）。
   - 卡片展示来源徽章、范围徽章、平台标签、各单位用量汇总、持续消耗提醒、取消后保留产物提示与 `nextAction`；所有任务级操作按钮携带 `data-project-id` 支持全局任务中心跨范围控制，并在前端增加 `state.busy` 同步防连点保护。

## 2. 验收分层结果

### (a) 自动化 / 模拟 / 受控验证（PASS）

- `tests/unit/v07-task-center-control.test.ts`：**2/2 PASS**（空态/零匹配/加载态区分、4 轴筛选、跨工作区路径脱敏、严格隔离保留、诚实暂停提醒、重复 `commandId` 幂等、陈旧版本 `STALE_COMMAND`、恢复前撤权阻塞重核、取消未结算与保留产物、重开数据库零重投恢复）。
- `tests/integration/v07-task-center-stdio.test.ts`：**1/1 PASS**（打包服务 `build/plugin/bin/ai-hub-server.mjs` 真实 stdio MCP 链路：空态、手动/Agent 来源区分、4 轴筛选与跨范围脱敏、Agent 暂停→面板读到同任务及版本递增→面板恢复→Agent 看到完成、重复 `commandId` 幂等、陈旧版本拒绝、服务端进程重启恢复零重投、敏感信息零泄露）。
- `tests/ui/v07-task-center-panel.test.ts`：**1/1 PASS**（本机无头 Chromium + 打包插件面板：空态 3 平台入口、来源/范围/用量/`nextAction` 渲染、多维筛选与零匹配重置、关闭并重开 iframe 不取消在途任务、面板点击暂停同步至 Agent、独立错误态 `tasks-error-state`）。
- 相关回归测试：
  - `tests/unit/worker-control-supervision.test.ts`：**5/5 PASS**
  - `tests/integration/worker-control-stdio.test.ts`：**2/2 PASS**
  - `tests/ui/control-panel-bridge.test.ts`：**1/1 PASS**
  - `tests/ui/v03-native-four-tab-panel.test.ts`：**1/1 PASS**

> 合计本次执行测试：**13/13 PASS（0 fail）**。

### (b) 本机只读 / 严格校验（PASS）

- `npm run typecheck`：退出码 0（无 TS 错误）。
- `npm run build`：退出码 0（确定性构建 `build/plugin/`、`dist/ai-hub-0.1.0.zip`、`dist/ai-hub-0.1.0.manifest.json`）。
- `npm run validate:plugin`：退出码 0（插件目录与 ZIP 均 `errors=0, warnings=0, notes=0`，SHA-256 清单核对一致）。

### (c) 真实桌面交互 / 5 用户试用 / 真实云端在线消费（NOT_RUN）

- `NOT_RUN`：Antigravity 真实桌面窗口重新安装与冷启动/重开交互验收。
- `NOT_RUN`：5 位未参与开发者陌生用户试用。
- `NOT_RUN`：Google Colab / Flow / AI Studio 真实线上登录与独立预算在线消费实测（本票不授予任何真实消费权限）。
