# R16 · Issue #64 验收报告：Flow 文字视频

- 分支：`feat/r16-64`（基于 `main` / `fd1a4be`，已包含 R03 #51、R06 #54、R13 #61）
- 关联规格：Issue #48（用户故事 34、38、39）
- 数据库迁移：未修改 `src/storage/migrations.ts`（直接复用 R06 `SubmissionGuardLedger` 幂等建表）

## 变更摘要

1. **新增真实 `gflow-cli 0.124.0` 5 维控费与文生视频契约驱动**（`src/adapters/flow/video-contract-driver.ts`）：
   - 严格基于 R03 (#51) 核实的 `tests/fixtures/gflow-0.124.0-help-sample.json` 固化真实枚举：
     - 模型：`omni-1.2-flash` / `omni-1.2` / `veo-lite` / `veo-lite-lp`（拒绝虚构的 `veo-3-fast`）
     - 分辨率：`360p` / `720p`（拒绝 `t2v` 上的 `1080p`——`1080p` 仅限 `video upscale --scale`）
     - 画幅：`9:16` / `16:9`（拒绝 `1:1`）
     - 时长：`3–15` 秒整数（`--duration` 为纯数字字符串，如 `5`）
     - 输入方式：`t2v` / `i2v` / `first_last_frame` / `r2v`
   - 实现 `computeFlowVideo5DimSpecKey(...)`：按**模型、时长、分辨率、数量、输入方式（5 维，另附画幅）**生成唯一 `specKey` 与 16 位 SHA-256 `specFingerprint`；任意维度变化均触发旧核查作废与强制重查（`staleSpecInvalidated: true`、`recheckRequired: true`）。
   - 实现 `FLOW_VIDEO_0_124_0_SPEC_MATRIX` 与 `lookupFlowVideo0124SpecCredits(...)`：按官方视频用量说明维护 5 维保守参考上限，**绝不套用图片零积分或其他规格价格**；未核实单价规格（如 11–15 秒）默认返回 `null`，由守卫以 `COST_UNKNOWN` 在提交前拦截。
   - 实现 `evaluateFlowVideoLimitAndPoolGuard(...)`：
     - 拦截非 0.124.0 真实枚举（`INVALID_INPUT`）、未知价格规格（`COST_UNKNOWN`）、缺少独立上限（`POLICY_CONFLICT`）、超限（`BUDGET_BLOCKED`）；
     - **积分池诚实隔离守卫**：`gflow credits user --json` 仅返回总积分且无 `--pool` 参数。当用户授权限定单一积分池（如 `daily_flow_credits`）且 `poolIsolationProven !== true` 时，硬性停止提交并返回 `CREDIT_POOL_UNVERIFIABLE`（`hubErrorCode: BILLING_RISK_BLOCKED`），**绝不假装总量 `--max-credits` 能保证单池隔离，也绝不回退 Gemini 开发者 API**（`paidApiFallbackAllowed: false`）。
   - 实现 `buildRealFlowVideoT2vArgv(...)`：构造真实 `gflow video t2v <PROMPT> --model <M> --aspect <A> --resolution <R> --duration <D> --count <C> --max-credits <MAX> --out-dir <DIR> --json`（提示词为位置参数，目录使用 `--out-dir`），强制经由 R03 `assertFlowArgsMatchRealContract(argv)` 校验；**零虚构** `video quote`、`--pool`、`--item-index`、`--idempotency-key`、`--provider`、`--prompt`、`-o <filepath>`。
   - 实现 `verifyFlowVideoPreSubmitCliContract(...)`：验证目标 CLI 在提交前能够通过 `--max-credits` 拒绝超限（退出码 `45`），且 Hub 在未知价格时前置阻断（零虚构 `video quote` 或 `--pool`）。
   - 实现 `extractMp4StreamMetadata(...)` 与 `inspectPlayableVideoFile(...)`：复用既有 `inspectFlowVideoBytes` 校验 MP4（ISO BMFF `ftyp`+`moov`+`mdat`）/ WebM（EBML）容器魔数与盒结构，并直接解析 `mvhd`/`tkhd` 校验实际时长与分辨率。
   - 实现 `FlowRealTextToVideoRunner`：接入 R06 `SubmissionGuardLedger`（原子幂等防重 + 提交前固化 `unsubmitted`）：
     - 超时（`timedOut: true`）或未知失败立即转入 `outcome_unknown` 待对账状态，后续重试命中防重拦截（`duplicateGenerationCount: 0`），**绝不再发一次生成**；
     - 成功时校验 `mediaId`、可播放容器、时长、分辨率与真实结算状态（`settled` / `pending_settlement`，不虚构已结算）。
2. **双端共享接口挂载**：
   - `src/shared/types.ts`：新增 R16 类型并挂载 `PlatformStatusSummary.flowVideoContractSummary`。
   - `src/adapters/flow/video-driver.ts`、`src/adapters/flow/index.ts`、`src/adapters/index.ts`：向后兼容重导出 `video-contract-driver.ts` 全部 API（不破坏 0.2 `FlowVideoStepDriver` 与 `v15` / `flow-video-generation` 测试）。
   - `src/server/snapshot.ts`：挂载 `HubService.flowVideoT2vRunner`、`HubService.handleFlowVideoT2v(...)`、`formatFlowVideoT2vAsText(...)`，并在 `hub_status` 快照与文本摘要中暴露 `flowVideoContractSummary`。
   - `src/server/mcp-server.ts`：新增面板工具 `hub_app_flow_video_t2v`（`visibility: ["app"]`）与 Agent 工具 `hub_flow_video_t2v`（`visibility: ["model", "app"]`），共用同一 `HubService.handleFlowVideoT2v` 入口。
3. **右栏视频模式卡片挂载（不触碰图片/编辑模式）**：
   - 新增 `src/panel/views/flow-video-limits.ts` 并仅挂载于 `src/panel/views/flow.ts` 的视频模式分支，展示 5 维枚举、分池诚实隔离边界、禁虚构契约提示、参数变更强制重查告警与 375px 适配。
   - 修复实测捕获的 `dom-patch.ts` 条件插槽移位问题：为 `dirtyWarningHtml`、`poolWarningHtml`、`checkResultHtml` 及 `.composer-box` 补充稳定 `data-patch-key`。
   - `src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts`：补充最小化 5 维核查状态与参数变更失效监听。

## 分层验收证据

### (a) 离线 / 受控 / 隔离自动化验证（PASS）

- 新增 R16 单元测试：`node --import tsx --test tests/unit/r16-flow-text-video.test.ts` → **5/5 PASS**
- 新增 R16 MCP stdio 集成测试：`node --import tsx --test tests/integration/r16-flow-text-video-stdio.test.ts` → **2/2 PASS**（含真实打包产物 `build/plugin/bin/ai-hub-server.mjs` stdio 核验、单池拦截、离线不伪造成功与 Agent+面板双入口防重）
- 新增 R16 无头 Chrome SEP-1865 面板测试：`node --import tsx --test tests/ui/r16-flow-text-video-panel.test.ts` → **1/1 PASS**（验证 5 维卡片、分池诚实警告、参数变化失效重查、单池阻断与 375px 零横向溢出）
- 回归测试（R03 / R13 / R16 / T12 `flow-video` / V15 单元 + stdio）：**36/36 PASS**
- 面板回归测试（`flow-video-panel-bridge` / `r03` / `r13` / `r16` 无头 Chrome SEP-1865）：**4/4 PASS**

### (b) 本地只读 / 类型 / 严格打包校验（PASS）

- `npm run typecheck` → exit 0
- `npm run build` → exit 0（`panel.html` 841.9 KiB，`ai-hub-server.mjs` 4691.9 KiB，`dist/ai-hub-0.2.0.zip` sha256 `3a461900cd549ea2...`）
- `npm run validate:plugin` → PASS（目录、ZIP、SHA-256 清单均 `errors=0, warnings=0, notes=0`）

### (c) 真实线上 / 桌面 / 陌生用户验证（`NOT_RUN`）

- 真实在线 Google Flow 登录、真实积分扣量、`gflow video t2v` 实际生成与结算回执（本票不授权登录、上传、消费）：`NOT_RUN`
- 真实 Antigravity 桌面宿主加载与交互（未触碰 `%USERPROFILE%\.gemini\config\plugins` 与 `config.json`）：`NOT_RUN`
- 5 位陌生用户首用体验测试：`NOT_RUN`

## 供后续工单复用的导出接口（R17 / R18 / R19）

- 常量与矩阵：`FLOW_VIDEO_USAGE_DOCS_URL`、`FLOW_VIDEO_0_124_0_MODELS`、`FLOW_VIDEO_0_124_0_RESOLUTIONS`、`FLOW_VIDEO_0_124_0_ASPECTS`、`FLOW_VIDEO_0_124_0_DURATIONS`、`FLOW_VIDEO_0_124_0_INPUT_MODES`、`FLOW_VIDEO_0_124_0_FORBIDDEN_TOKENS`、`FLOW_VIDEO_POOL_ISOLATION_NOTE`、`FLOW_VIDEO_0_124_0_SPEC_MATRIX`
- 纯函数守卫：`computeFlowVideo5DimSpecKey(...)`、`lookupFlowVideo0124SpecCredits(...)`、`buildRealFlowVideoT2vArgv(...)`、`evaluateFlowVideoLimitAndPoolGuard(...)`、`extractMp4StreamMetadata(...)`、`inspectPlayableVideoFile(...)`、`verifyFlowVideoPreSubmitCliContract(...)`、`buildFlowVideoContractSummary(...)`
- 执行器与运行器：`NodeFlowRealCliExecutor`、`FlowRealTextToVideoRunner`、`type FlowRealCliExecutor`、`type FlowRealCliExecRequest`、`type FlowRealTextToVideoRunInput`
- Hub / MCP 入口：`HubService.flowVideoT2vRunner`、`HubService.handleFlowVideoT2v(...)`、`formatFlowVideoT2vAsText(...)`、`hub_app_flow_video_t2v`、`hub_flow_video_t2v`

## 变更文件清单

- `src/shared/types.ts`
- `src/adapters/flow/video-contract-driver.ts`（新增）
- `src/adapters/flow/video-driver.ts`
- `src/adapters/flow/index.ts`
- `src/adapters/index.ts`
- `src/server/snapshot.ts`
- `src/server/mcp-server.ts`
- `src/panel/views/flow-video-limits.ts`（新增）
- `src/panel/views/flow.ts`
- `src/panel/types.ts`
- `src/panel/state.ts`
- `src/panel/main.ts`
- `tests/unit/r16-flow-text-video.test.ts`（新增）
- `tests/integration/r16-flow-text-video-stdio.test.ts`（新增）
- `tests/ui/r16-flow-text-video-panel.test.ts`（新增）
- `docs/tickets/R16-issue-64.md`（新增）

## 安全与隐私核验

- 已对全部新增与修改文件执行 `detectSensitivePatterns` 扫描（结果：**0 命中**）。
- 未触碰 `%USERPROFILE%\.gemini\config`、`config.json` 或主仓库目录；未执行 `git push` 或任何真实云端登录/上传/生成/消费。
