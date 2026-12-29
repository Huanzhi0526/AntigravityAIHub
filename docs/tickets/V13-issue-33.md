# V13（Issue #33）验收报告：在 Flow 预估并逐张生成图片

- 工单：`#33` (`[V13] 在 Flow 预估并逐张生成图片`)
- 总规格：`#20`（用户故事 25、30、32、47、49、51）
- 分支：`feat/v02-33`
- 基线：`a2b7aaf`（Wave 2 合入完成，SQLite Schema v5，未修改 `src/storage/migrations.ts`）
- 变更边界：仅升级 Flow 图片模式（`renderFlowImagePoolStrip`、`renderFlowImageGallery`、`renderFlowImageEstimateResult`、`renderFlowImageComposer`），未改动视频模式函数；共享文件增量均以 `// V13 (#33)` 标记。

## 变更摘要

1. **模型别名统一与单请求上限常量**（`src/adapters/flow/constants.ts`）：
   - 将 `"nano-banana"` 与 `"nano-banana-pro"` 纳入 `ALLOWED_FLOW_IMAGE_MODELS`。
   - 新增 `FLOW_IMAGE_MODEL_ALIAS_MAP`、`normalizeFlowImageModelAlias()` 与 `MAX_FLOW_IMAGE_COUNT_PER_REQUEST = 8`，统一 UI、PolicyEngine 与 `FlowImageStepDriver` 的模型别名映射（`"Nano Banana"` → `"nano-banana"`、`"Nano Banana Pro"` → `"nano-banana-pro"`、`"imagen-4"` → `"imagen-4"`）。
2. **双入口校验与防跨池/跨平台回退**（`src/policy/engine.ts`、`src/adapters/flow/image-driver.ts`）：
   - `PolicyEngine.previewPlan` 与 `FlowImageStepDriver.validateFlowImageStepParams` 共享 `normalizeFlowImageModelAlias`，强制 `realpath` 授权参考图校验与仅 Flow 渠道锁。
   - 在 `quoteStep` 与 `executeStep` 中强化积分不足/跨池/跨平台拦截：当所选积分池余额不足、CLI 返回 `insufficient_credits`/`pool_exhausted`/`fallback_to_ai_credits`/`platform_swap`/`fallback_platform` 或 `credit_pool: "ai_credits"` 时，硬性以 `BUDGET_BLOCKED` 阻止并保留已完成前序图片，禁止换池、切平台或使用第三方付费服务。
3. **原生 Flow 图片模式界面**（`src/panel/views/flow.ts`、`src/panel/main.ts`、`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/styles.css`）：
   - 新增顶部积分池与次数条（`flow-image-pool-strip`）：每日 Flow 积分、月度 Flow 积分、其他 AI 积分（显式标注“不自动补扣”）、图片次数限制。
   - 升级图片模式编辑区：提示词、授权参考图路径（`flow-image-refs`）、模型（`Nano Banana` / `Nano Banana Pro` / `imagen-4`）、画幅（`16:9` / `1:1` / `9:16` / `4:3` / `3:4`）、数量（`1 张` / `2 张` / `4 张`）、积分池（每日/月度）、可选单张报价上界（留空视为未知触发 `COST_UNKNOWN`）。
   - 两个 `type="button"` 动作按钮（兼容严格沙盒无 `allow-forms`）：「预估用量」（`btn-flow-image-estimate`，调用 `hub_plan` 零消费预检，`expandPerImage: true`）与「生成图片」（`btn-flow-image-generate`，仅在 `canDispatch === true` 时启用，经 `hub_app_submit_manual` 发起单次手动执行）。
   - 内联零消费预估回显（`flow-image-estimate-result`）：展示实际渠道、逐张核价、数量/限额、积分池余额、授权附件列表、零消费审计（上传 0 · 预留 0 · 真实提交 0）与阻塞项。
   - 逐张进度与原图列表（`flow-image-gallery`）：展示每张状态、可解码徽标（`可解码`/`损坏不可解码`/`待核验`）、实测像素尺寸、SHA-256 短摘要、保存路径、扣用依据，以及部分失败时的已保留提示；支持单张对账与补下载（保留 `overview-flow-image-*` 既有测试标识）。
   - 参数或项目切换时自动作废旧预估，防止陈旧计划误提交。

## 验收证据分类

### (a) 自动化 / 模拟 / 受控验证（PASS）

- `node --import tsx --test tests/unit/v13-flow-image-workflow.test.ts tests/integration/v13-flow-image-stdio.test.ts`：**3/3 通过**（0 失败）
  - 模型别名归一化、画幅校验、`realpath` 越界拦截、`COST_UNKNOWN` 与 `ai_credits` 零消费拦截（上传 0 / 预留 0 / 真实提交 0）。
  - 4 张逐张独立核价/预留/远端引用；第 3 张积分不足并尝试换池/切平台回退时硬性拦截，第 4 张 0 派发，第 1–2 张完整保留且具备可解码 PNG、实测像素尺寸 `128×96`、SHA-256 与保存路径；`hub_artifacts` 与 `hub_jobs` 一致（`simulated_verified` 诚实标注）。
- `node --import tsx --test tests/ui/v13-flow-image-panel.test.ts`：**1/1 通过**（0 失败）
  - 无头 Chromium 连接打包服务端 `build/plugin/bin/ai-hub-server.mjs` 与 `ui://ai-hub/panel.html`：验证四项积分池条、未知报价禁用「生成图片」、填写报价后零消费预估通过并启用「生成图片」、提交后逐张图库展示「可解码」/尺寸/SHA-256/保存路径并与 `hub_jobs` 一致，以及 `320px`/`375px`/`860px` 零横向溢出。
- Flow 既有回归测试（`flow-image-generation`、`flow-image-stdio`、`flow-image-panel-bridge`、`flow-panel-bridge`）：**9/9 通过**（0 失败）。

### (b) 本机只读 / 严格校验（PASS）

- `npm run typecheck`：退出码 0，零类型错误。
- `npm run build`：退出码 0，产出 `build/plugin/`（`panel.html` 500.3 KiB、`ai-hub-server.mjs` 3217.7 KiB）与 `dist/ai-hub-0.1.0.zip`（789.9 KiB，7 files）。
- `npm run validate:plugin`：退出码 0，插件目录与 zip 均 `errors=0, warnings=0, notes=0`，SHA-256 清单核验通过。

### (c) 真实桌面交互 / 5 用户试用 / 真实线上平台消费（NOT_RUN）

- Antigravity 真实桌面窗口加载与冷启动/重开交互验收：**NOT_RUN**（本单未改动 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）。
- 5 位陌生用户可用性试用：**NOT_RUN**。
- 真实 Google Flow 在线账号、`gflow-cli` 实网生图与真实积分扣用实测：**NOT_RUN**（本票不授予真实消费权限；所有测试均使用隔离临时目录与受控假 CLI，零真实外发、零真实登录、零真实消费）。
