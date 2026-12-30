# R26 (#74) 验收报告 — 0.3 · 原创音乐

- **工单**：GitHub Issue #74（Parent #48 · AI Hub 0.3，用户故事 50）
- **分支 / 基线**：`feat/r26-74`（基于 `main`，已包含 R04 #52、R06 #54、R20 #68、R24 #72 与 0.2 V24 #44 实现）
- **消费与隐私边界**：零真实登录、零文件上传、零 AI Studio 在线提交、零开发者付费 API 调用、零回环测试桥降级、零 Flow 积分消耗、零主配置修改、零敏感信息（无个人路径、邮箱、凭据、Token、Cookie 或真实余额）。`src/storage/migrations.ts` 未改动；`src/adapters/aistudio/media-experiments.ts` 未改动。

## 核心实现摘要

1. **新增 R20/R04 门禁受控原创音乐（Lyria）会员通道模块**（[`src/adapters/aistudio/music-member-channel.ts`](../../src/adapters/aistudio/music-member-channel.ts)）：
   - **生产严格受阻（Fail-Closed）**：`verifyMusicMemberEligibility` 与 `runMemberMusicCreation` 每次执行前实时调用 R20 `memberConnector.assertReadyForToolExecution({ projectId, toolId: "music", requiredModel, expectedAccountAlias, requestedUrl, requestedPermissions, executionChannel })`。默认生产环境保持 `r04_blocked`（`productionUnlocked: false`），硬性拒绝 `loopback_http_bridge`、`developer_api`、`manual_copy_paste` 等替代渠道。
   - **独立账号/地区/模型/非付费资格核验与双能力**：支持按风格/曲风/情绪、速度、乐器与描述执行 `generate`（原创生成）与 `variation`（基于原件 `parentVersionId` 的变体创作）。复用 R20 `PerUserIpcClient`（Windows Named Pipe / POSIX Unix Socket，零 TCP/HTTP 端口）提供 `createNamedPipeMusicTransport`。
   - **真实音频容器 + 非静音/非空白占位校验**：`inspectRealMusicAudioBuffer(bytes)` 复用 `inspectAudioContainer` 校验 WAV / MP3 / OGG 头部与 `durationMs > 0`，并额外核验非静音与非空白占位载荷（拒绝全零 PCM、恒定直流偏移、极低振幅以及全零/全同字节 MP3/OGG 占位），命中即返回 `BLANK_PLACEHOLDER_AUDIO_REJECTED`（`blankPlaceholderRejected: true`），绝不落盘为有效版本或计入用量。
   - **版本血缘、模型独立用量与原子持久化**：在模块内幂等建表（`aistudio_music_member_drafts`、`aistudio_music_member_versions`、`aistudio_music_member_model_usage`），完整记录格式、时长、来源（`aistudio_web`）、SHA-256、模型独立用量及父子版本关系（`v0 -> var1 -> var2`），先写 `.tmp` 再 `renameSync` 原子落盘，绝不覆盖历史原件。
   - **受阻留草稿与 R06 防重对账**：遇到 `quota_exhausted`、`model_unavailable`、`region_unavailable`、`paid_project_required` 或空白占位被拒时，一律留在原任务中保留原创作草稿（`stayedInOriginalTask: true`、`draftRetained: true`、`channelSwitched: false`、`paidApiFallback: false`、`flowCreditsUsed: 0`）。复用 R06 `submission-guard.ts` 原子幂等锁与提交前固化；仅当 `(jobId, stepId)` 已存在历史生命周期且非 `unsubmitted` 时调用 `assertEligibleForUnsubmittedRetry` 抛出 `SUBMISSION_UNKNOWN` 阻止盲目重投。导出 `reconcileMemberMusicRun` 执行只读查原会话恢复（`reconcileOnlyZeroRegeneration: true`）。
2. **双入口同源接线（最小合并面）**：
   - [`src/shared/types.ts`](../../src/shared/types.ts)：新增 R26 类型定义及 `HubSnapshot.aistudioMusicMemberStatus`。
   - [`src/adapters/aistudio/index.ts`](../../src/adapters/aistudio/index.ts)：新增 1 行导出 `./music-member-channel.js`。
   - [`src/server/snapshot.ts`](../../src/server/snapshot.ts) 与 [`src/server/mcp-server.ts`](../../src/server/mcp-server.ts)：`hub_open` / `hub_status` 返回 `aistudioMusicMemberStatus`；`hub_handoff`（`.strict()`）新增 `music_member_status` 与 `music_reconcile` 动作及可选 `musicModelId`、`musicStepId` 字段。保留原有 `experiment_*` 动作 100% 向后兼容。
3. **右栏原创音乐卡片（自然中文日常文案）**：
   - 新增 [`src/panel/views/aistudio-music-member.ts`](../../src/panel/views/aistudio-music-member.ts)，仅在 [`src/panel/views/aistudio-experiments.ts`](../../src/panel/views/aistudio-experiments.ts) 的 `music` 分支用 2 行挂接（未改动 `video` 与 `experiments` 分支，便于 R27/R29 并行合并），并在 [`src/panel/styles.css`](../../src/panel/styles.css) 添加窄栏响应式样式。
   - 日常界面可见正文全部使用自然中文（`暂未开放（需先完成接入准入核验）`、`在线实测：暂未实测`、`人工试听：尚未试听`），不在可见正文渲染字面量工程标识 `NOT_RUN`（仅在结构化 JSON 字段与验收报告保留 `NOT_RUN`）。

## 改动文件清单

- 新增：
  - `src/adapters/aistudio/music-member-channel.ts`
  - `src/panel/views/aistudio-music-member.ts`
  - `tests/unit/r26-aistudio-music-member.test.ts`
  - `tests/integration/r26-aistudio-music-member-stdio.test.ts`
  - `tests/ui/r26-aistudio-music-member-panel.test.ts`
  - `docs/tickets/R26-issue-74.md`
- 修改：
  - `src/shared/types.ts`
  - `src/adapters/aistudio/index.ts`
  - `src/server/snapshot.ts`
  - `src/server/mcp-server.ts`
  - `src/panel/views/aistudio-experiments.ts`
  - `src/panel/styles.css`

## 验证证据分层

### (a) 自动化 / 离线受控 / 隔离 IPC 验证（全部 PASS）

- 命令：`npm run typecheck` -> **PASS**（0 错误）。
- 命令：`npm run build` -> **PASS**（`panel.html` 853.6 KiB，`ai-hub-server.mjs` 4737.2 KiB，`dist/ai-hub-0.2.0.zip` 1159.8 KiB，7 files）。
- 命令：`node --import tsx --test tests/unit/r26-aistudio-music-member.test.ts tests/integration/r26-aistudio-music-member-stdio.test.ts tests/ui/r26-aistudio-music-member-panel.test.ts tests/unit/v24-aistudio-media-experiments.test.ts tests/integration/v24-aistudio-media-flow.test.ts tests/ui/v24-aistudio-experiments-panel.test.ts tests/unit/r04-aistudio-feasibility.test.ts tests/integration/r04-aistudio-feasibility-stdio.test.ts tests/ui/r04-aistudio-feasibility-panel.test.ts tests/unit/r20-aistudio-member-connector.test.ts tests/integration/r20-aistudio-member-connector-stdio.test.ts tests/ui/r20-aistudio-member-connector-panel.test.ts`
- 结果：**26/26 PASS**（12 suites，0 fail，0 cancelled，0 skipped，耗时 6.31s）：
  - `tests/unit/r26-aistudio-music-member.test.ts`：**5/5 PASS**（生产 R04/R20 阻断与拒绝替代渠道；WAV/MP3/OGG 真实容器与非静音/非空白占位拦截；隔离 Named Pipe IPC 下 `generate` `v0` + `variation` `var1`/`var2` 版本血缘、跨模型独立用量统计、空白占位拒收不写版本不计用量；`quota_exhausted`/`model_unavailable`/`region_unavailable`/`paid_project_required` 留原任务保留草稿且零渠道/API 切换；R06 `outcome_unknown` 防盲目重投与只读对账补取恢复）。
  - `tests/integration/r26-aistudio-music-member-stdio.test.ts`：**1/1 PASS**（真实独立打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP：`hub_open` 与 `hub_handoff(music_member_status)` 状态一致、`.strict()` 拒绝 `allowBlankPlaceholder`、`music_reconcile` 零重生成对账、脱敏扫描 0 命中）。
  - `tests/ui/r26-aistudio-music-member-panel.test.ts`：**2/2 PASS**（Playwright 无头 Chromium SEP-1865 隔离桥接 iframe：受阻状态、自然中文徽章、可见正文不含字面量 `NOT_RUN`、375px 视口零横向溢出；`v0 -> var1` 血缘、模型用量与 `<audio controls>` 试听渲染校验）。
  - 回归套件（V24 实验 6/6、R04 可行性 6/6、R20 会员连接 6/6）：**18/18 PASS**。

### (b) 本机只读 / 严格包校验（PASS）

- `npm run validate:plugin`：
  - `[validate] PASS (plugin directory): errors=0, warnings=0, notes=0`
  - `[validate] PASS (plugin zip): errors=0, warnings=0, notes=0`
  - `[validate] PASS (package manifest SHA-256): files=7, zipSha256=aeb4b1ac5b4cc2bc...`
- 敏感信息扫描（`detectSensitivePatterns`）：所有新增与修改文件扫描 **0 hits**。

### (c) 真实在线 / 真实桌面 / 人工试听（`NOT_RUN` / `BLOCKED`）

- 真实在线 `aistudio.google.com/lyria` 会员资格核实、原创生成、变体创作与音频下载实测：**`NOT_RUN`（BLOCKED by R04）**。
- 人工主观试听（乐曲质量、变体连贯度与风格匹配）：**`NOT_RUN`**。
- 真实 Antigravity 桌面端冷启动/重开、音频试听与 5 用户试用：**`NOT_RUN`**。
