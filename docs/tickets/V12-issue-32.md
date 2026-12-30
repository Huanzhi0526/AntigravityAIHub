# V12 (#32) 让 Agent 复用手动实例运行脚本与 Notebook — 验收报告

- **工单**：GitHub Issue #32 (`[V12] 让 Agent 复用手动实例运行脚本与 Notebook`)
- **父规格**：GitHub Issue #20（用户故事 19、21、22、23、24、44、46）
- **分支**：`feat/v02-32`（基线 `main` / `7c80877`）
- **数据库约束**：未修改 `src/storage/migrations.ts`（Core Schema 保持 **v5**）；新增表 `colab_runtime_handoffs` 通过 `ensureColabRuntimeHandoffSchema(db)` 幂等自举。

## 实现摘要

1. **手动实例复用与交接驱动**（`src/adapters/colab/runtime-reuse.ts`，经 `src/adapters/colab/index.ts` 与 `src/adapters/index.ts` 导出）
   - 核实目标实例存在且处于 `active`、归属 `hub_owned` 且属于当前项目、硬件匹配、`.py` / `.ipynb` 模板在当前项目已核准且 SHA-256 实时一致（防篡改返回 `SCRIPT_CHANGED`）、距原 `scheduledStopAt` 剩余时限足以覆盖执行与回收余量、本机 `whoami` 账号一致且后端 `sessions` 中仍存在目标会话。
   - **零静默新开实例**：指定 `reuseRuntimeId` 时全程只执行 `upload -> exec -> download`（`newCalls === 0`）；实例缺失、过期、不匹配、脚本被篡改或远端会话已消失时直接硬拦截，绝不偷偷申请新实例。
   - **原回收期限上限不变**：无论 `postRunPolicy` 为 `keep_for_user` 还是 `release_after_run`，均绝不延长原 `scheduledStopAt`；`release_after_run` 完成后经后端 `sessions` 核实释放，未确认时持久化 `RELEASE_PENDING`。
   - **任务结果与实例释放状态独立展示**：如脚本已完成但停机未获后端确认，持久化 `taskResultStatus: "脚本已完成"` + `releaseStatus: "release_pending"` 并返回 `RELEASE_PENDING`，不隐藏计费风险。
   - **崩溃、超时与暂停韧性**：保留运行期间落盘的检查点并支持 `lookupRemoteAttempt` 重启恢复（未重跑、未新开）；暂停时记录 `pausePreservesSupervisionNote`，明确监管未放弃。

2. **三种区分清晰的实例控制操作**（`HUB_CONTROL_ACTIONS` 扩展 `"interrupt_job"` 与 `"restart_kernel"`，与 `"early_stop_runtime"` 严格区分）
   - `interrupt_job`（中断作业）：仅停止当前运行作业、保留虚拟机；按实际 CLI 能力探测，默认 `google-colab-cli 0.8.1` 返回 `supported: false`、影响说明与替代建议，绝不伪造成功。
   - `restart_kernel`（重启内核）：重置内核变量与状态、保留虚拟机与磁盘文件；默认白名单未放行 `restart-kernel` 时返回 `supported: false`，绝不削弱既有 `whitelist.ts` / `exec-whitelist.ts` 安全边界。
   - `early_stop_runtime`（释放实例）：彻底终止 `hub_owned` 虚拟机并停止 CU 计费。

3. **共享接口与侧栏 UI**
   - `PlanStepInput` 与 `PLAN_STEP_INPUT_SCHEMA` 增量支持 `reuseRuntimeId?: string` 与 `postRunPolicy?: "keep_for_user" | "release_after_run"`。
   - `hub_handoff` 增量支持 `platform: "colab"` 与 `colab_reuse_runtime` / `colab_list_handoffs`；`hub_control` 增量支持 `interrupt_job` / `restart_kernel`。
   - `src/worker/engine.ts` 在 `reuseRuntimeId` 且 `postRunPolicy === "keep_for_user"` 且宿主未退出时，不触发 `completeScheduledRuntimeStop`，保持实例按原回收期限运行。
   - `src/panel/views/colab.ts` 仅新增 `renderColabReuseSection`（`data-testid="colab-reuse-section"`），未修改独立开机表单或文件浏览区块；包含实例选择、脚本/Notebook 选择、用后策略、`交给 Agent 复用运行` 按钮、三种区分影响的控制按钮与结果/释放独立状态列表。

## 验收证据

### (a) 自动化 / 模拟 / 受控验证（PASS）

- `npx tsx --test tests/unit/v12-colab-runtime-reuse.test.ts tests/integration/v12-colab-reuse-stdio.test.ts tests/ui/v12-colab-reuse-panel.test.ts`：**7 / 7 PASS（0 failures）**
  - 单元测试（5/5 PASS）：
    - 复用手动实例运行 `.py`（`keep_for_user`，原 `scheduledStopAt` 未变）与 `.ipynb`（`release_after_run`，后端确认释放），`newCalls === 0`。
    - 硬拦截缺失实例（`RUNTIME_NOT_FOUND`）、硬件不匹配（`AUTH_REQUIRED`）、被篡改脚本（`SCRIPT_CHANGED`）与超原期限（`BUDGET_BLOCKED`），`newCalls === 0`、`execCalls === 0`。
    - `stopLeavesRuntimeAlive` 时保持 `taskResultStatus === "脚本已完成"` 与 `releaseStatus === "release_pending"` 独立。
    - 默认 `interrupt_job` / `restart_kernel` 诚实返回 `supported: false` 与替代建议；受控 opt-in 能力下 `restart_kernel` 与运行中 `interrupt_job` 均保留虚拟机 `active`。
    - 超时保留已发出检查点、暂停记录 `pausePreservesSupervisionNote`、模拟崩溃 `lookupRemoteAttempt` 保持监管未放弃且 `newCalls === 0`。
  - 打包服务端 stdio MCP 集成测试（1/1 PASS）：
    - `build/plugin/bin/ai-hub-server.mjs` 全链路验证手动开机 -> `hub_plan`/`hub_submit` 复用 `.py`（`keep_for_user` 原期限不变）-> `hub_control` `interrupt_job`/`restart_kernel` 诚实不支持 -> `hub_handoff` 复用 `.ipynb`（`release_after_run` 核实释放）；全程仅 1 次 `colab new`。
  - 无头 Chromium SEP-1865 面板桥接 UI 测试（1/1 PASS）：
    - `375px` 宽无横向溢出，渲染复用表单与三类操作影响说明，点击不支持操作展示诚实提示，切换 `keep_for_user` 交接运行后结果与释放状态独立显示。
- 回归测试（前次联合运行 `task-195` 中全部通过）：
  - `tests/unit/v10-colab-standalone-runtime.test.ts`：3 / 3 PASS
  - `tests/integration/v10-colab-standalone-stdio.test.ts`：1 / 1 PASS
  - `tests/ui/v10-colab-standalone-panel.test.ts`：1 / 1 PASS
  - `tests/unit/colab-short-job.test.ts`：6 / 6 PASS
  - `tests/unit/colab-long-job.test.ts`：9 / 9 PASS
  - `tests/unit/v07-task-center-control.test.ts`：2 / 2 PASS
  - 合计：**31 / 31 PASS（含重跑后 V12 7/7）**。

### (b) 本机只读 / 严格校验（PASS）

- `npm run typecheck`：exit 0
- `npm run build`：exit 0（`panel.html` 569.5 KiB，`ai-hub-server.mjs` 3495.0 KiB，`dist/ai-hub-0.1.0.zip` 858.8 KiB，SHA-256 清单一致）
- `npm run validate:plugin`：exit 0（plugin dir 与 zip 均 `errors=0, warnings=0, notes=0`）

### (c) 待授权与真机验收（`NOT_RUN`）

- 真实桌面宿主冷启动 / 交互验收：`NOT_RUN`
- 5 位陌生用户试用：`NOT_RUN`
- 真实在线 Colab 账号开机、复用运行 `.py`/`.ipynb`、真实 CU 扣用及停机核实：`NOT_RUN`（本票不授予任何真实消费权限）

## 安全与脱敏核查

- 未修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。
- 未执行真实云端登录、上传或付费调用；全部测试均使用隔离临时目录与 `tests/fixtures/fake-colab-cli.mjs`。
- 代码、测试与报告中不包含任何个人用户名、真实路径、邮箱、Token、凭据或真实余额。
