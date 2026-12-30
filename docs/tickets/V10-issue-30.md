# V10（Issue #30）· 独立启动 Colab 运行时并核实释放

- **分支 / 工作树**：`feat/v02-30`（基于 `main` / `c620106`）
- **关联规格**：[Issue #20](https://github.com/Huanzhi0526/AntigravityAIHub/issues/20)（用户故事 17、18、21、23、24、48）
- **前置依赖**：#26（V06）、#29（V09）
- **Schema 变更**：**无**（保持 v5，未修改 `src/storage/migrations.ts`；新增表 `colab_standalone_runtimes` 通过 `CREATE TABLE IF NOT EXISTS` 幂等自举，并复用 `colab_owned_runtimes` / `job_runtimes` 台账）

## 变更摘要

1. **无脚本独立运行时驱动与台账（`src/adapters/colab/standalone-runtime.ts`）**：
   - 新增 `colab:provision_runtime` 动作与 `highMem?: boolean` 字段（无需 `scriptId`）。
   - 提供硬件可用性目录 `COLAB_HARDWARE_CATALOG` / `listColabHardwareOptions`，支持 `cpu` / `t4` / `l4` / `a100` / `v100` / `tpu`；诚实将 `v100` 标为当前 `google-colab-cli` 不支持（拒绝静默回退至 A100），并对 `tpu` 禁用高内存。
   - **开机前门禁**：Windows 未核验（`windowsExecutionVerified=false`）时严格拦截真实开机（`READ_ONLY_BLOCKED`，`new === 0`）；强制核验允许硬件白名单、账号一致性（`whoami`）、实时 CU 余额（`usage`）、保守费率上界、最长运行时长、最低回收余量与并发上限。
   - **超时防重与安全生命周期**：`colab new` 超时或异常退出时先查询后端 `sessions` 查重，若已存在则直接绑定复用（`timeoutDedupReuses`，零重复开机）；确认未创建才标记 `not_created` 退回预留；无法核实则标记 `release_pending` 持续告警。
   - **提前释放、到期与重启核实**：新增 `verify_release` 控制动作（`hub_control`）；`early_stop_runtime` 与 `verify_release` 均严格校验 `hub_owned` 归属（硬拦截 `external_owned` 与 `ownership_unknown`，`RUNTIME_OWNERSHIP_FORBIDDEN`）及未保存数据风险确认；启动对账（`reconcileStandaloneRuntimesOnStartup`）覆盖 `creating` 查重、到期（`scheduledStopAt <= now`）自动停机核验与 `release_pending` 持续跟踪。
   - `WorkerEngine` 对 `colab:provision_runtime` 跳过步骤完成后立即自动停机（`completeScheduledRuntimeStop`），保持独立运行时为 `active` 状态直至到期、提前释放、取消或重启回收核验。
2. **原生白名单扩展（`src/adapters/colab/exec-whitelist.ts`）**：
   - 保持既有 `SUPPORTED_COLAB_EXEC_HARDWARE` 与 `mapColabHardwareToCliFlags` 100% 向后兼容；新增 `mapStandaloneColabHardwareToCliFlags(hardware, highMem)`，并在 `new` 受控白名单允许可选尾部 `--high-mem`（禁止 TPU + `--high-mem`）。
3. **Colab 侧栏原生新建与释放交互（`src/panel/views/colab.ts`、`src/panel/main.ts`、`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/styles.css`）**：
   - 新增「新建运行时」表单（`data-testid="colab-standalone-launch-form"`）：硬件下拉（标注不可用/未核验状态）、高内存开关（TPU/V100 自动禁用）、最长时长输入、实时费率上界/回收余量/预计上限显示。
   - 使用 `type="button"` 适配无 `allow-forms` 沙箱：「预估用量」调用 `hub_plan` 零消费预检；「启动运行时」在 Windows 已核验且预检通过后调用 `hub_app_submit_manual`（`manualSingleRun: true`）。
   - Hub 自建独立运行时卡片展示实时倒计时（就地 1s 刷新不丢焦点）、规格/高内存标签、关联任务列表、「释放实例」内联风险确认框（实例 ID、关联任务、未保存数据风险勾选）及 `RELEASE_PENDING` 时的「核实释放结果」按钮。
4. **共享文件最小增量**：
   - `src/shared/types.ts`、`src/policy/types.ts`、`src/policy/engine.ts`、`src/worker/execution-channel.ts`、`src/worker/control.ts`、`src/worker/engine.ts`、`src/adapters/colab/long-job-driver.ts`、`src/adapters/colab/index.ts`、`src/server/mcp-server.ts`、`src/server/snapshot.ts`、`src/server/index.ts`（均以 `// V10 (#30)` 标记）。
   - `tests/fixtures/fake-colab-cli.mjs` 增量支持 `--high-mem` 与 `High-RAM` 记录。

## 验收矩阵

### (a) 自动化 / 模拟 / 受控隔离验证（PASS）

- `node --import tsx --test tests/unit/v10-colab-standalone-runtime.test.ts tests/integration/v10-colab-standalone-stdio.test.ts tests/ui/v10-colab-standalone-panel.test.ts`：**5 / 5 PASS**（0 fail）
  - 单元测试：硬件白名单与 `--high-mem` / V100 防回退 / TPU 高内存拦截；Windows 未核验拦截（`READ_ONLY_BLOCKED`，`new === 0`）同时允许 `hub_plan` 估算；`newTimeoutAfterCreate` → `sessions` 查重复用（`newCalls === 1`、`timeoutDedupReuses === 1`）；外部实例硬拦截停机且保持未触碰；`stopLeavesRuntimeAlive` 持久化 `RELEASE_PENDING`；推进时钟后启动对账验证释放并清除告警。
  - Stdio 集成测试（打包后 `build/plugin/bin/ai-hub-server.mjs`）：隔离环境运行零消费 `hub_plan`（`new === 0`）、无脚本 T4+高内存独立开机、`early_stop_runtime` 未确认返回 `CONFIRMATION_REQUIRED`、模拟后端未释放持久化 `RELEASE_PENDING`、**冷重启子进程后告警依然持久化**、`verify_release` 确认释放后告警清除且外部会话原封不动。
  - Headless Chromium MCP Apps UI 测试（真实 `build/plugin/bin/panel.html`，375px 宽）：Windows 未核验禁用启动并展示指引、TPU 禁用高内存、T4+高内存显示 `2.60 CU/h`、点击「预估用量」调用 `hub_plan`、核准后点击「启动运行时」调用 `hub_app_submit_manual`、渲染活动卡片与 `自动释放倒计时`、内联释放风险确认勾选前禁用确认按钮、后端未释放出现「核实释放结果」按钮并点击完成 `已核实释放`、零横向溢出、零页面错误。
- 相关 Colab 回归测试（`colab-short-job`, `colab-long-job`, `v09-colab-usage-and-runtimes`, `v09-colab-readonly-stdio`, `v09-colab-panel`, `colab-card-ui`）：**24 / 24 PASS**（0 fail）。

### (b) 本机只读 / 严格校验实测（PASS）

- `npm run typecheck`：exit 0。
- `npm run build`：exit 0（`panel.html` 503.2 KiB、`ai-hub-server.mjs` 3293.7 KiB、`dist/ai-hub-0.1.0.zip` 804.6 KiB）。
- `npm run validate:plugin`：exit 0（plugin directory / zip 均 `errors=0, warnings=0, notes=0`，manifest SHA-256 核验通过）。

### (c) 待授权 / 真实环境验证（`NOT_RUN`）

- 真实 Windows 桌面 Antigravity 主窗口交互与冷启动/重开验收：`NOT_RUN`。
- 5 位陌生用户试用验收：`NOT_RUN`。
- 真实在线 Colab 账号（`google-colab-cli`）独立开机、真实 CU 扣用与远端释放实测：`NOT_RUN`（本票不授予任何真实消费权限）。
