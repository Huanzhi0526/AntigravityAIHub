# R27 (#75) 验收报告 — 0.3 · 视频理解与创作

- **工单**：GitHub Issue #75（Parent #48 · AI Hub 0.3）
- **分支 / 基线**：`feat/r27-75`（基于 `main`，已包含 R04 #52、R06 #54、R20 #68 与 0.2 V24 #44 实现）
- **生产门禁状态**：`r04Verdict: "blocked"` · `productionUnlocked: false` · `channelLocked: "aistudio_web"` · `understandingDoesNotSubstituteCreation: true` · `flowCrossChannelBlocked: true` · `flowCrossChargeCount: 0` · `paidApiFallbackCount: 0`
- **消费与隐私边界**：零真实登录、零文件上传、零 AI Studio 在线提交、零 Flow 视频借道或扣量、零开发者付费 API 调用、零回环测试桥降级、零主配置修改、零敏感信息（无个人路径、邮箱、凭据、Token、Cookie 或真实余额）。`src/storage/migrations.ts` 未改动。

## 一、核心实现摘要

1. **新增双能力严格分离、严禁借道 Flow 的会员视频通道模块**（[`src/adapters/aistudio/video-member-channel.ts`](../../src/adapters/aistudio/video-member-channel.ts)）
   - 使用幂等建表 `ensureAiStudioVideoMemberSchema` 创建 `aistudio_video_member_runs`（零修改 `src/storage/migrations.ts`）。
   - **渠道排他硬门禁（`assertExclusiveAiStudioVideoChannel`）**：硬性拦截任何 `flow`、`gflow`、`flow_veo`、`google_flow`、`flow_credits`、`flow_artifact`、`developer_api`、`gemini_api`、`api_key`、`paid_api`、`loopback_http_bridge`、`local_mock_chromium`、`manual_copy_paste`、`test_double` 渠道与产物来源（抛出 `HUB_ERROR_CODES.CHANNEL_CHANGED`）。
   - **双能力状态完全独立（`getAiStudioVideoDualStatus` / `assertUnderstandingCannotSubstituteCreation`）**：严格分离 `understand_video`（视频理解）与 `create_video`（视频创作）的门禁检查、运行记录、资格确认、用量说明与可用状态；恒定携带 `understandingDoesNotSubstituteCreation: true` 与 `flowCrossChannelBlocked: true`。自然中文摘要 `summaryZh` 不含字面量 `NOT_RUN`。
   - **能力一：视频理解（`runMemberVideoUnderstanding`）**：
     - 校验授权目录范围与真实路径（符号链接越界、`..` 穿越与非法扩展名直接阻断，`uploadCalls = 0`）。
     - 复用 `inspectFlowVideoBytes` 校验 MP4/WebM 容器魔数与结构完整性，并纯 TypeScript 解析 MP4（`mvhd` / `tkhd`）与 WebM（`Info` / `Tracks`）的 `durationMs` 与分辨率元数据，计算 `sourceArtifactSha256`。
     - 实时执行 R20 会员门禁（生产默认 `r04_blocked`，`uploadCalls = 0`）。
     - **上传前披露与拒绝零上传**：未确认或用户拒绝即记录 `cancelled_zero_upload` / `disclosure_pending`，`uploadCalls = 0` 且绝不调用传输层。
     - **严格 `[0, durationMs]` 分镜校验（`validateStoryboardShotsStrictly`）**：越界、负数、起止倒置、`NaN` 或缺失时间戳统一标记为 `"unknown"`（`startMs: null, endMs: null`），并核对远端回传 `sourceArtifactSha256` 与源文件一致。
   - **能力二：视频创作（`runMemberVideoCreation`）**：
     - 独立执行 R20 门禁（`toolId: "video_create"`）并独立调用 `checkCreationEligibility` 核实会员端新视频创作资格、`nonPaidConfirmed: true` 与用量说明。
     - 对回传产物硬校验渠道来源（严禁 Flow/Veo 冒充），核验 MP4/WebM 容器魔数、时长、分辨率与 SHA-256（支持目标时长容差与最小宽高检查），并以 `.part` 临时文件 + `fsync` + 原子 `rename` 落盘，绝不覆盖已有文件或残留损坏文件。
   - **R06 防重复提交与对账恢复（`reconcileMemberVideoRun`）**：提交前通过 `SubmissionGuardLedger` 写入原子幂等锁与 `outcome_unknown` 生命周期；断线/结果不明后再次提交硬抛 `HUB_ERROR_CODES.SUBMISSION_UNKNOWN`，仅允许通过 `reconcileMemberVideoRun` 只读查对原会话（`reconcileOnlyZeroRegeneration: true`, `resubmitBlocked: true`）。
   - **隔离 Named Pipe 传输（`createNamedPipeVideoTransport`）**：复用 R20 `PerUserIpcClient`（Windows Named Pipe / POSIX Unix Socket，零 TCP/HTTP 端口）与 `encodeAttachmentChunks` 分块传输视频附件。
2. **双入口同源接线与最小改动合并策略**
   - [`src/shared/types.ts`](../../src/shared/types.ts)：新增 R27 双视频能力与分镜/规格/对账类型，及 `HubSnapshot.aistudioVideoMemberStatus`。
   - [`src/adapters/aistudio/native-messaging-protocol.ts`](../../src/adapters/aistudio/native-messaging-protocol.ts)：新增 8 个 `video_*` 消息类型。
   - [`src/adapters/aistudio/index.ts`](../../src/adapters/aistudio/index.ts)：导出 `./video-member-channel.js`。
   - [`src/server/snapshot.ts`](../../src/server/snapshot.ts) 与 [`src/server/mcp-server.ts`](../../src/server/mcp-server.ts)：`hub_status` 挂载 `aistudioVideoMemberStatus`；`hub_handoff`（`.strict()`）新增 `video_member_status` 与 `video_member_reconcile` 动作及文本摘要输出。
   - [`src/panel/views/aistudio-video-member.ts`](../../src/panel/views/aistudio-video-member.ts)（新浏览器安全模块）与 [`src/panel/views/aistudio-experiments.ts`](../../src/panel/views/aistudio-experiments.ts)（仅在 `tab === "video"` 分支挂接 2 行，未触碰 `music` / `experiments` 分支）：独立渲染「视频理解（已有视频）」与「视频创作（会员新成片）」两张卡片与渠道排他横幅，**日常可见正文全部使用自然中文，不含字面量 `NOT_RUN`**。

## 二、改动文件清单

- 新增：
  - `src/adapters/aistudio/video-member-channel.ts`
  - `src/panel/views/aistudio-video-member.ts`
  - `tests/unit/r27-aistudio-video-member.test.ts`
  - `tests/integration/r27-aistudio-video-member-stdio.test.ts`
  - `tests/ui/r27-aistudio-video-member-panel.test.ts`
  - `docs/tickets/R27-issue-75.md`
- 修改：
  - `src/shared/types.ts`
  - `src/adapters/aistudio/native-messaging-protocol.ts`
  - `src/adapters/aistudio/index.ts`
  - `src/server/snapshot.ts`
  - `src/server/mcp-server.ts`
  - `src/panel/views/aistudio-experiments.ts`

## 三、分层验证证据

### (a) 离线 / 受控 / 隔离 Named Pipe IPC 自动化验证（全部 PASS）

- `npm run typecheck`：**PASS**（0 错误）。
- `npm run build`：**PASS**（`panel.html` 861.6 KiB，`ai-hub-server.mjs` 4806.2 KiB，`dist/ai-hub-0.2.0.zip` 1174.8 KiB，`sha256=053eb5c8bb23a601...`）。
- `tests/unit/r27-aistudio-video-member.test.ts`：**4/4 PASS**
  - 生产默认 `r04_blocked`、`productionUnlocked=false`、`uploadCalls=0`、`flowCrossChargeCount=0`、`paidApiFallbackCount=0`、`summaryZh` 无字面量 `NOT_RUN`。
  - 硬拦截 Flow / gflow / Veo / Flow 积分与产物 / 开发者付费 API / 回环测试桥（`CHANNEL_CHANGED`）。
  - 真实 Windows Named Pipe IPC（`PerUserIpcServer` + `PerUserIpcClient` + `AttachmentChunkAssembler`）下验证视频理解：越界路径阻断（0 上传）、上传前披露拒绝（`cancelled_zero_upload`，0 上传）、严格 `[0, durationMs]` 分镜时间点（越界/倒置/负数/NaN 标记 `unknown`）、来源 SHA-256 不匹配拦截、**理解通过绝不替代创作通过**。
  - 验证 WebM 与 MP4 元数据解析与创作规格核验（`durationMs` / `width` / `height` / `sha256`）、独立资格与非付费未确认阻断（`BILLING_RISK_BLOCKED`）、损坏 HTML 伪装拦截、原子 `.part` 落盘无残留、R06 `outcome_unknown` 阻止盲目重投（`SUBMISSION_UNKNOWN`）及仅查原会话对账恢复（`reconciled_completed`，`reconcileOnlyZeroRegeneration=true`）。
- `tests/integration/r27-aistudio-video-member-stdio.test.ts`：**1/1 PASS**（真实独立打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP：`hub_status`、`video_member_status`、`video_member_reconcile`、`.strict()` 拒绝 `useFlowVeoFallback`、自然中文无 `NOT_RUN` 泄露、脱敏 0 命中）。
- `tests/ui/r27-aistudio-video-member-panel.test.ts`：**1/1 PASS**（Playwright 无头 Chromium SEP-1865 隔离桥接 iframe：视频页独立渲染「视频理解」与「视频创作」两卡、渠道排他横幅、诚实 `r04_blocked` 中文状态且正文零 `NOT_RUN` 泄露、375px 视口零横向溢出）。
- 回归套件（R04 可行性 6/6、R20 会员连接 6/6、V24 实验矩阵 6/6）：**18/18 PASS**。
- 合计：**24/24 PASS**（0 fail，0 skipped）。

### (b) 本地只读 / 严格插件包校验（PASS）

- `npm run validate:plugin`：
  - `[validate] PASS (plugin directory): errors=0, warnings=0, notes=0`
  - `[validate] PASS (plugin zip): errors=0, warnings=0, notes=0`
  - `[validate] PASS (package manifest SHA-256): files=7, zipSha256=053eb5c8bb23a601...`
- 敏感信息扫描（`detectSensitivePatterns`）：所有新增与修改文件扫描 **0 hits**。

### (c) 真实在线 / 真实桌面 / 用户试用（`NOT_RUN` / `BLOCKED`）

- 真实在线 `aistudio.google.com` 视频理解上传、分镜定位与视频来源核对实测：**`NOT_RUN`（BLOCKED by R04）**。
- 真实在线 `aistudio.google.com` 会员端新视频创作资格核实、非付费确认、真实可播放成片下载与扣量核对实测：**`NOT_RUN`（BLOCKED by R04）**。
- 真实 Antigravity 桌面端冷启动/重开交互与 5 用户试用：**`NOT_RUN`**。
