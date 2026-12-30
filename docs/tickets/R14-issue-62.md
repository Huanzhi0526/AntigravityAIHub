# R14 · Issue #62 验收报告：Flow 图片生成

- 分支：`feat/r14-62`（基线 `fd1a4be`，已包含 R03 #51、R06 #54 与 R13 #61）
- 关联规格：Issue #48（用户故事 34–36）
- 数据库迁移：未修改 `src/storage/migrations.ts`（在 `src/adapters/flow/image-quota.ts` 中使用幂等 `CREATE TABLE IF NOT EXISTS flow_image_model_quotas` 与 `flow_image_batch_items`）

## 变更摘要

1. **新增 Flow 官方零积分按模型滚动 24h 配额与真实 `0.124.0` 命令模块**（`src/adapters/flow/image-quota.ts`）：
   - 固化 `FLOW_IMAGE_MODEL_QUOTA_RULES`（遵循 [Google 官方图片配额规则](https://support.google.com/flow/answer/16729550?hl=en)）：
     - `nano-banana`（CLI `nano2`）与 `nano2-lite`（CLI `nano2-lite`）归入 `nano_banana_standard_pool` 共享池（显式标注 `poolMembership: "shared"`）；
     - `nano-banana-pro`（CLI `nano3`）与 `nano2.1`（CLI `nano2.1`）为各自独立滚动池（`poolMembership: "standalone"`），供共享池耗尽后由本人手动改选；
     - `imagen-4` 如实标注 `supportedInGflow0124: false`、`zeroCreditVerified: false`，严禁私自映射至其他模型或 Gemini API。
   - 实现 `computeRolling24hResetAt(...)`：严格按「首次使用时间 + 24 小时」滚动计算重置时间，绝不按本地午夜清零。
   - 实现 `FlowImageQuotaManager`：
     - 明确区分四类口径：共享池归属、官方参考上限（注明非个人余量）、本机 24 小时记录（滚动窗口）、服务端确认余量（未返回时如实标 `unknown_unreported` / `null`，绝不用 `cap - localCount` 冒充跨设备剩余）；
     - 额度耗尽时输出 `buildExhaustionGuidance(...)`：保留待生队列、`autoSwitchModel: false`、`autoFallbackGeminiApi: false`、`extraPurchasePathAvailable: false`，仅列出已授权、位于独立池且未耗尽的备选模型；
     - 持久化批处理项状态（`saved` / `paused_quota_exhausted` / `paused_disconnected` / `pending_reconcile`）并提供 `pauseRemainingBatchItems(...)`。
   - 实现 `buildRealFlowImageArgv(...)`：严格构造 R03 核实的 `gflow-cli 0.124.0` 单张命令：
     - `image t2i <PROMPT> --provider flow --model <MODEL> --aspect <ASPECT> --count 1 --out <DIR> --json`
     - `image i2i <PROMPT> --ref <FILE> --provider flow --model <MODEL> --aspect <ASPECT> --count 1 --out <DIR> --json`
     - 提示词为位置参数（禁用 `--prompt`），强制锁定 `--provider flow`、`--count 1`、`--out <DIR>`，绝不传递 `--max-credits`、`--pool`、`--item-index`、`--idempotency-key` 或 `-o <filepath>`，且构造后强制经过 R03 `assertFlowArgsMatchRealContract(argv)` 守卫校验。
   - 导出 `verifySavedFlowImage(...)`：复用真实二进制校验核对 PNG/JPEG/WebP 魔数、尺寸、SHA-256 与非重复性。
2. **扩展 Flow 图片执行驱动支持真实 `0.124.0` 零积分契约模式**（`src/adapters/flow/image-driver.ts`）：
   - 新增 `contractMode?: "legacy_0_2" | "gflow_0_124_0"`（默认保持 `legacy_0_2` 以兼容既有 0.2 全部回归测试）与 `quotaManager` / `profile` 选项，并导出 `getQuotaSummary()`。
   - `gflow_0_124_0` 模式下：
     - `quoteStepReal0124(...)` 不再调用上游不存在的 `image quote` 命令，直接依据已核实零积分规则与本地滚动配额放行或保留队列拦截（不要求视频报价或视频积分池，同时仍拦截 `ai_credits` 与未支持模型）；
     - `executeStepReal0124(...)` 在拉起外部子进程前写入 R06 `SubmissionGuardLedger`（`outcome_unknown` 提交前持久化锁），阻止未知结果项盲目重投；
     - 真实命令通过 `assertFlowArgsMatchRealContract` 校验，`--out` 临时目录取回原图并执行 PNG/JPEG/WebP 魔数、尺寸、SHA-256 与去重校验；
     - 批次中途失联时保留已保存图片、将失联项标为 `pending_reconcile` / `outcome_unknown`、暂停后续未提交项且绝不重跑整批；
     - 配额耗尽时标记共享池耗尽、保留待生队列，绝不私自换模型或切换 Gemini API。
3. **最小化 PolicyEngine 零积分图片支持**（`src/policy/types.ts`、`src/policy/engine.ts`）：
   - 在 `PlanStepInput` 与 `StepQuoteResult` 新增可选 `zeroCreditVerified?: boolean`（仅对图片生效，视频严禁复用）。
   - 对已核实零积分图片路径不再要求填写 `flowCredits` 预算上限、视频报价或视频积分池（`allowedCreditPools`），仍严格强制 `image_count` 上限与禁止 `ai_credits`。
4. **共享 Hub 服务与双端暴露**（`src/shared/types.ts`、`src/server/snapshot.ts`、`src/adapters/flow/index.ts`、`src/adapters/index.ts`）：
   - 新增 `FlowImageQuotaSummary`、`FlowImageModelQuotaSnapshot`、`FlowImageRetainedQueueItem`、`FlowImageExhaustionGuidance` 等共享类型并挂载 `PlatformStatusSummary.flowImageQuota`。
   - `HubService` 挂载 `readonly flowImageQuota: FlowImageQuotaManager` 并在 `hub_status` 结构化快照与 Agent 文本摘要中完整暴露。
5. **右栏图片零积分限次卡片**（`src/panel/views/flow-image-quota.ts` + `src/panel/views/flow.ts`）：
   - 仅挂载于 Flow「图片」模式（未修改「视频」模式代码，避免与 R16 合并冲突）；
   - 展示「官方当前 0 积分」「无需视频报价/积分池」徽章、逐模型共享池/独立池徽章、官方参考上限说明、本机 24h 记录、首次使用后 24h 滚动重置时间（注明非本地午夜）、未知服务端余量提示及耗尽保留队列横幅（含可手动改选的独立额度模型）。

## 分层验收证据

### (a) 离线 / 受控 / 隔离自动化验证（PASS）

- 新增 R14 测试套件（全部通过）：
  - `tests/unit/r14-flow-image-generation.test.ts` → **5/5 PASS**
  - `tests/integration/r14-flow-image-generation-stdio.test.ts` → **2/2 PASS**（含真实打包产物 `build/plugin/bin/ai-hub-server.mjs` stdio 暴露 `flowImageQuota` / 零积分 `hub_plan` 以及严格拒绝 0.2 虚构参数的 `0.124.0` 假 CLI 子进程 `t2i` / `i2i` / 断线 / 耗尽验证）
  - `tests/ui/r14-flow-image-generation-panel.test.ts` → **1/1 PASS**（Playwright 无头 Chrome SEP-1865 桥接验证零积分标识、共享池/独立池、滚动 24h 重置、未知服务端余量、耗尽保留队列及 375px 零横向溢出）
- 既有 Flow / R03 / R13 / V13 / V14 回归测试：
  - `tests/unit/flow-adapter.test.ts`、`flow-image-generation.test.ts`、`v13-flow-image-workflow.test.ts`、`v14-flow-image-edit.test.ts`、`r03-flow-command-contract.test.ts`、`r13-flow-managed-setup.test.ts`、`tests/integration/flow-image-stdio.test.ts`、`r03-flow-command-contract-stdio.test.ts`、`r13-flow-managed-setup-stdio.test.ts`、`tests/ui/flow-panel-bridge.test.ts`、`v13-flow-image-panel.test.ts`、`r03-flow-command-contract-panel.test.ts`、`r13-flow-managed-setup-panel.test.ts` → **45/45 PASS**

### (b) 本地类型 / 构建 / 严格打包校验（PASS）

- `npm run typecheck` → exit 0
- `npm run build` → exit 0（`panel.html` 837.1 KiB，`ai-hub-server.mjs` 4688.6 KiB，`dist/ai-hub-0.2.0.zip` sha256 `626c95ac90aa28ff...`）
- `npm run validate:plugin` → PASS（插件目录、ZIP 与 SHA-256 清单均 `errors=0, warnings=0, notes=0`）

### (c) 真实线上 / 桌面 / 陌生用户验证（`NOT_RUN`）

- 真实登录 Google Flow 账号并执行在线 `gflow image t2i` / `gflow image i2i` 生成、取回真实原图与跨设备余量核对（本票不授权登录、上传、消费）：`NOT_RUN`
- 真实 Antigravity 桌面宿主右栏加载与交互（未触碰 `%USERPROFILE%\.gemini\config\plugins` 与 `config.json`）：`NOT_RUN`
- 5 位陌生用户首次使用体验验收：`NOT_RUN`

## 供后续工单复用的导出接口（R15 / R19 / R31）

- `FLOW_IMAGE_QUOTA_DOCS_URL`、`FLOW_IMAGE_ROLLING_WINDOW_MS`、`FLOW_IMAGE_RESET_RULE_SUMMARY`、`FLOW_IMAGE_NO_EXTRA_PURCHASE_NOTE`
- `FLOW_IMAGE_REAL_ASPECT_RATIOS`、`FLOW_IMAGE_REAL_RESOLUTIONS`、`FLOW_IMAGE_REAL_CLI_MODELS`、`FLOW_IMAGE_MODEL_QUOTA_RULES`
- `ensureFlowImageQuotaSchema`、`getFlowImageModelQuotaRule`、`isFlowImageModelZeroCreditVerified`、`computeRolling24hResetAt`、`resolveRealGflowImageModelArg`、`buildRealFlowImageArgv`、`verifySavedFlowImage`
- `FlowImageQuotaManager`、`FlowImageStepDriver`（`contractMode: "gflow_0_124_0"`）
- `HubService.flowImageQuota` 与 `PlatformStatusSummary.flowImageQuota`
- `renderFlowImageQuotaCard`（`src/panel/views/flow-image-quota.ts`）

## 变更文件清单

- `src/adapters/flow/image-quota.ts`（新增）
- `src/adapters/flow/image-driver.ts`
- `src/adapters/flow/index.ts`
- `src/adapters/index.ts`
- `src/policy/types.ts`
- `src/policy/engine.ts`
- `src/shared/types.ts`
- `src/server/snapshot.ts`
- `src/panel/views/flow-image-quota.ts`（新增）
- `src/panel/views/flow.ts`
- `tests/unit/r14-flow-image-generation.test.ts`（新增）
- `tests/integration/r14-flow-image-generation-stdio.test.ts`（新增）
- `tests/ui/r14-flow-image-generation-panel.test.ts`（新增）
- `docs/tickets/R14-issue-62.md`（新增）

## 安全与隐私核验

- 已对全部新增与修改文件执行 `detectSensitivePatterns` 扫描（结果：**0 命中**）。
- 未触碰 `%USERPROFILE%\.gemini\config`、`config.json` 或主仓库目录；未执行 `git push` 或任何真实云端登录/上传/生成/消费。
