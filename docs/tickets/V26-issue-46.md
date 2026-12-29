# V26 / Issue #46 脱敏验收报告：跨平台接续选图、分析、试跑和回收

- **工单**：[#46 `[V26] 跨平台接续选图、分析、试跑和回收`](https://github.com/Huanzhi0526/AntigravityAIHub/issues/46)
- **分支 / 工作树**：`feat/v02-46`（独立 worktree，基于 `eecad49`）
- **数据库 Schema**：保持 `v5` 冻结，未修改 `src/storage/migrations.ts`；新增审计表 `cross_platform_runs` 通过 `ensureCrossPlatformRunsSchema(db)` 幂等建表。
- **HANDOFF 约定**：按 Wave 4B/5 集成契约未修改 `HANDOFF.md`（由集成负责人在合入时统一更新）。
- **脱敏声明**：本报告与相关代码、测试均不包含个人用户名、真实本地路径、账号邮箱、令牌、Cookie 或真实余额。

---

## 一、实现摘要

1. **共享类型（`src/shared/types.ts`）**：新增 `// V26 (#46)` 四级诚实验证类型（`CrossPlatformVerificationTier`：`controlled_verification` | `web_handoff_verification` | `real_single_platform` | `real_three_platform_autonomous`）、执行来源（`manual` | `agent` | `web_handoff` | `automated`）、选择性交接证据、复用实例证据、人工介入记录、故障恢复报告及 `cross_platform_runs` 视图类型；`WorkflowDeliveryManifest` 与 `AutonomyVerificationVerdict` 仅新增可选字段，100% 向后兼容既有 T15/T17。
2. **四级诚实验证与防伪硬门禁（`src/workflow/autonomy-verdict.ts`）**：
   - 新增 `evaluateCrossPlatformVerificationTier(...)`：严格区分受控验证、网页接手验证、真实单平台实测与真实三平台自主闭环；凡存在回环桥接、假 Flow CLI、假 Colab CLI、模拟产物或示例预算，一律硬拦截伪造声明（`forgedRealClaimRejected = true`），并强制保持 `real_single_platform` 与 `real_three_platform_autonomous` 为 `not_run`。
   - `buildHubLevelAutonomyVerdict` 对持久化清单JSON再次执行防伪复核，防止篡改 JSON 绕过硬门禁。
3. **跨平台编排器（`src/workflow/cross-platform-orchestrator.ts`，导出自 `src/workflow/index.ts`）**：
   - `executeReverseHandoffFlow`（Flow A 反向交接）：4 张 Flow PNG 参考图中仅选 2 张经 V08（`createAgentShare` / `receiveAgentShare`）受限交接，校验未选 2 张零暴露、零转移且不隐含新消费授权 → V19 `GeminiChatEngine` 仅引用所选 2 张进行分析 → V11 `ColabFileBrowserService` 上传授权目录内的所选 2 张与分析报告（SHA-256 核验）→ V12 `reuseRuntimeId` 复用已运行的手动 Colab 实例执行脚本（`colabNewRuntimeCallsDelta === 0`），严格遵循 `keep_for_user`（原回收期限未延长且无误报 `RELEASE_PENDING`）与 `release_after_run`（后端 `sessions` 核实释放）。
   - `executeAutonomousThreePlatformFlow`（Flow B 自主三平台门禁）：AI Studio 自动分析 → 4 张互异 Flow 图片 → 门禁未齐前 Colab 保持 0 次开机 → 齐备后按需新开 1 台或复用既有活跃实例（`duplicateRuntimeAvoided = true`，`colabNewRuntimeCallsDelta === 0`）→ 交付清单落盘。
   - `buildCrossPlatformFaultRecoveryReport`（Flow C 四类故障原位恢复审计）：核验同 `jobId`、网页接手导入、第三张失联仅补下载（`regenerationCount === 0`、`unsettledBlindResubmits === 0`）、用户手动暂停与恢复及 SQLite 冷重启原位续跑、零额外审批。
   - `enrichManifestWithCrossPlatformEvidence`：脱敏重算 `manifestSha256` 并原子更新磁盘 `delivery-manifest.json`、`workflow_deliveries` 与 `job_artifacts`。
4. **复用实例计数与交付清单（`src/workflow/pipeline.ts`、`src/workflow/delivery-manifest.ts`）**：
   - `countColabInstancesCreatedForJob` 剔除 V12 显式复用的 `reuseRuntimeId`，避免把手动启动后复用的机器误记为新开实例。
   - `generateAndPersistDeliveryManifest` 附加 `crossPlatformVerification`、`executionOriginsPresent`、`humanInterventions`、`runtimeReuseEvidence`，并正确区分 `keep_for_user` 与未证实的 `RELEASE_PENDING`。
5. **任务中心侧栏与 MCP 文本摘要（`src/panel/views/tasks.ts`、`src/panel/styles.css`、`src/server/snapshot.ts`）**：
   - 在 `renderJobCard` 交付清单中新增 `// V26 (#46)` 四级验证徽章与明细（真实单平台与真实三平台自主显式标 `NOT_RUN`）、执行来源标签、受限选图交接摘要、Colab 实例复用/释放摘要及可折叠人工介入日志；CSS 支持 `375px` 窄视口零横向溢出。
   - 在 `formatJobsResultAsText` 同步输出四级验证摘要、执行来源、选图边界与实例复用状态。

---

## 二、验收结果分级（严格区分）

### (a) 自动化 / 受控 / 模拟验证（`PASS`）

- `node --import tsx --test tests/unit/v26-cross-platform-verdict.test.ts tests/integration/v26-cross-platform-e2e.test.ts tests/ui/v26-cross-platform-panel.test.ts`：**11 / 11 PASS**（0 fail, 0 skipped）
  - Unit（7/7）：四级分类默认 `controlled_verification`、网页接手严格归类 `web_handoff_verification`、假 CLI / 回环 / 示例预算防伪拦截、非模拟单平台条件边界（三平台自主仍 `NOT_RUN`）、篡改持久化清单重检拦截、复用实例不计入新建数量、四类故障恢复审计规则。
  - Integration E2E（3/3）：
    - **Flow A**：4 张 Flow PNG → 仅选 2 张（V08）→ Gemini 仅见 2 张附件 → V11 上传 SHA-256 核验（2 图 + 分析 JSON）→ V12 复用手动 Colab 实例（`colabNewRuntimeCallsDelta === 0`，全程 `new` 调用总计 1）→ 分别验证 `keep_for_user`（原 `scheduledStopAt` 未延长、零误报 `RELEASE_PENDING`）与 `release_after_run`（`released_verified`）→ 交付清单磁盘 SHA-256 一致且零敏感命中。
    - **Flow B**：AI Studio 受控桥接分析 → 4 张互异 Flow PNG → Colab 门禁通过后新开 1 台核实释放；随后预留活跃实例再跑一轮，确认 `reusedExistingRuntime = true`、`colabNewRuntimeCallsDelta === 0`、`duplicateRuntimeAvoided = true`。
    - **Flow C**：同一 SQLite 文件与同一 `jobId` 依次经历 (i) AI Studio 网页接手暂停与四重校验导入、(ii) Flow 第 3 张断线失联（保留预留禁盲重投）并经 `reconcile` → `redownload_only`（`regenerationCount === 0`、`resubmitCount === 0`）、(iii) 第 4 张派发前用户手动暂停与恢复、(iv) 关闭 `HubDatabase` 后冷重启重开原 SQLite 文件并原位续跑完成交付清单与释放核验。
  - UI（1/1，真实无头 Chromium + 隔离 `sandbox="allow-scripts allow-same-origin"` SEP-1865 桥接，`375px` 视口）：4 张图仅勾选 2 张生成受限交接且预览/产物清单零暴露其余 2 张，交付清单准确渲染四级验证徽章、两个 `NOT_RUN` 标记、执行来源、复用证据与可折叠人工介入日志，横向溢出 `<= 1px`。
- 既有回归测试（T15 / T17 / V08 / V12 / V17 / V19，共 18 个测试文件）：**50 / 50 PASS**（0 fail, 0 cancelled, 0 skipped）。

### (b) 本机只读 / 严格构建校验（`PASS`）

- `npm run typecheck`：`tsc --noEmit` 退出码 `0`。
- `npm run build`：确定性构建通过（`panel.html`: `639.4 KiB`，`ai-hub-server.mjs`: `3837.9 KiB`，`dist/ai-hub-0.1.0.zip`: `939.3 KiB`, 7 files）。
- `npm run validate:plugin`：`plugin directory` 与 `plugin zip` 均 `errors=0, warnings=0, notes=0`，SHA-256 清单核对通过。

### (c) 待授权 / 尚未运行项（`NOT_RUN`）

- **真实桌面交互验收**（冷启动、重复打开、重开、绑定工作区后的完整 Antigravity 宿主右侧栏体验）：**`NOT_RUN`**
- **5 用户试用验收**：**`NOT_RUN`**
- **真实单平台在线消费实测（`real_single_platform`）**：**`NOT_RUN`**（需独立用户授权真实测试预算及真实在线账号执行）
- **真实三平台自主闭环在线实测（`real_three_platform_autonomous`）**：**`NOT_RUN`**（需独立真实测试预算并完成 AI Studio 真实 `aistudio.google.com`、真实 `gflow-cli` 与真实 Windows Colab 云端三平台最小闭环实测）

---

## 三、集成合并备注

- 零 `src/storage/migrations.ts` 变更，零 `HANDOFF.md` 变更，未触碰 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`。
- 所有改动文件严格限定于：`src/shared/types.ts`、`src/workflow/autonomy-verdict.ts`、`src/workflow/pipeline.ts`、`src/workflow/delivery-manifest.ts`、`src/workflow/cross-platform-orchestrator.ts`、`src/workflow/index.ts`、`src/panel/views/tasks.ts`、`src/panel/styles.css`、`src/server/snapshot.ts`、3 个新增 V26 测试文件与本报告 `docs/tickets/V26-issue-46.md`。
