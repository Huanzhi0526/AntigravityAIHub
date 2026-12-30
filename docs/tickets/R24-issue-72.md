# R24 (#72) 验收报告 — 0.3 · 单人及多人配音

- **工单**：GitHub Issue #72（Parent #48 · AI Hub 0.3）
- **分支 / 基线**：`feat/r24-72`（基于 `main`，已包含 R04 #52、R06 #54、R20 #68 与 0.2 V21 #41 实现）
- **消费与隐私边界**：零真实登录、零文件上传、零 AI Studio 在线提交、零开发者付费 API 调用、零回环测试桥降级、零主配置修改、零敏感信息（无个人路径、邮箱、凭据、Token、Cookie 或真实余额）。`src/storage/migrations.ts` 未改动。

## 核心实现摘要

1. **新增 R20 门禁受控单人/多人配音会员通道模块**（[`src/adapters/aistudio/speech-member-channel.ts`](../../src/adapters/aistudio/speech-member-channel.ts)）：
   - **生产严格受阻（Fail-Closed）**：每次执行前实时调用 R20 `memberConnector.assertReadyForToolExecution({ projectId, toolId: "speech", requiredModel, expectedAccountAlias, executionChannel })`。默认生产模式严格保持 `r04_blocked`（`productionUnlocked: false`），硬拒绝 `loopback_http_bridge`、`developer_api`、`manual_copy_paste` 等替代渠道。
   - **双模式保序与角色-音色-语气风格绑定**：支持 `single_narrator`（向后兼容 V21 别名 `single`）与 `multi_speaker`，通过 `buildOrderedSpeechScript` 严格保留台词顺序（`lineOrderPreserved: true`）及角色名、音色、语气/朗读风格完整映射（`speakerMappingIntegrity: true`）。
   - **隔离 Native Messaging IPC 与真实容器完整性校验**：导出 `createNamedPipeSpeechTransport(ipcClient)` 复用 R20 `PerUserIpcClient`（Windows Named Pipe / POSIX Unix Socket，零 TCP/HTTP 端口）与 `encodeAttachmentChunks` / `AttachmentChunkAssembler` 分块校验重组；`inspectMemberAudioContainer` 校验 WAV（RIFF/WAVE/fmt/data）、MP3（ID3v2 + 有效 MPEG 帧同步/码率/采样率）与 OGG（OggS v0 + 页段表与载荷完整性），记录真实格式、`durationMs`、模型名、平台来源（`aistudio_web`）与 SHA-256。
   - **非破坏性版本化落盘**：新运行按 `<runId>-v<version>.<ext>` 原子写入独立文件并记录 `previousRunId` / `previousAudioSha256`；新一轮生成失败、取消、账号切换或音频容器损坏绝不覆盖已有成品音频文件与原台词草稿。
   - **复用 R06 `SubmissionGuardLedger` 防重与对账**：提交前固化生命周期（`unsubmitted` -> `outcome_unknown`）与原子幂等锁；仅对已存在的非 `unsubmitted` 记录调用 `assertEligibleForUnsubmittedRetry` 硬抛 `HUB_ERROR_CODES.SUBMISSION_UNKNOWN`，严禁盲目重投。导出 `reconcileMemberSpeechRun` 执行只读查原任务恢复（`reconcileOnlyZeroRegeneration: true`）。
   - **诚实双维度验收**：严格分离 `(a) fileValidityStatus`（`valid` / `invalid` / `not_generated`，自动化可验）与 `(b) humanListeningEvaluation`（`{ naturalness: "NOT_RUN", speakerDistinction: "NOT_RUN", humanAudited: false }`）。`assertHonestHumanListeningEvaluation` 硬性拒绝任何自动化传入 `humanAudited: true` 或非 `NOT_RUN` 的伪造结论。
2. **双入口同源接线与向后兼容**：
   - [`src/shared/types.ts`](../../src/shared/types.ts)：新增 R24 类型定义与 `HubSnapshot.aistudioSpeechMemberStatus`，向后兼容扩展 `AiStudioSpeechSpeakerInput.readingStyle`、`AiStudioSpeechSpeakerAssignment.readingStyle` 与 `AiStudioSpeechRunView` 可选字段。
   - [`src/adapters/aistudio/speech-studio.ts`](../../src/adapters/aistudio/speech-studio.ts)：保留 V21 全部行为与 `planHash` 兼容，透传可选 `readingStyle` 并附加诚实的 `platformOrigin`、`fileValidityStatus`、`humanListeningEvaluation: NOT_RUN`、`lineOrderPreserved`、`speakerMappingIntegrity`。
   - [`src/adapters/aistudio/index.ts`](../../src/adapters/aistudio/index.ts)：导出 `./speech-member-channel.js` 供 R31 (#79 跨平台成片) 直接复用。
   - [`src/server/snapshot.ts`](../../src/server/snapshot.ts) 与 [`src/server/mcp-server.ts`](../../src/server/mcp-server.ts)：保留 `hub_app_aistudio_speech` 兼容，新增 `speech_member_status` 动作与 `AISTUDIO_SPEECH_SPEAKER_SCHEMA.readingStyle`，在 `hub_open` / `hub_status` / `hub_handoff` 文本与结构化输出中如实返回 R04 阻塞、双维度状态与零回退边界。
3. **右栏语音工作台增强**：
   - [`src/panel/views/aistudio-speech.ts`](../../src/panel/views/aistudio-speech.ts)、[`src/panel/main.ts`](../../src/panel/main.ts)、[`src/panel/styles.css`](../../src/panel/styles.css)：展示 R20/R04 阻塞状态卡片、`single_narrator` / `multi_speaker` 模式说明、逐角色 `readingStyle` 语气输入、有序预览校验提示、独立的 `文件有效性` 与 `人工试听：NOT_RUN` 徽章、已校验文件的 `<audio controls>` 试听占位与窄栏 375px 自动换行。

## 供 R31 (#79 跨平台成片) 复用的公共接口

- `runControlledMemberSpeechSynthesis(input, deps)`（导出自 `src/adapters/aistudio/index.ts` / `speech-member-channel.ts`）
- `reconcileMemberSpeechRun(params, deps)`
- `getSpeechMemberChannelStatus(options)`
- `buildOrderedSpeechScript(params)` / `normalizeSpeechMode(mode)` / `inspectMemberAudioContainer(bytes)`
- `assertHonestHumanListeningEvaluation(candidate)` / `createNamedPipeSpeechTransport(ipcClient, options?)`

## 改动文件清单

- 新增：`src/adapters/aistudio/speech-member-channel.ts`
- 新增：`tests/unit/r24-aistudio-speech-member.test.ts`
- 新增：`tests/integration/r24-aistudio-speech-member-stdio.test.ts`
- 新增：`tests/ui/r24-aistudio-speech-member-panel.test.ts`
- 新增：`docs/tickets/R24-issue-72.md`
- 修改：`src/shared/types.ts`、`src/adapters/aistudio/speech-studio.ts`、`src/adapters/aistudio/index.ts`、`src/server/snapshot.ts`、`src/server/mcp-server.ts`、`src/panel/views/aistudio-speech.ts`、`src/panel/main.ts`、`src/panel/styles.css`

## 验证证据分层

### (a) 自动化 / 离线受控 / 隔离 IPC 验证（全部 PASS）

- 命令：`npm run typecheck` -> PASS（0 错误）。
- 命令：`npm run build` -> PASS（`panel.html` 837.5 KiB，`ai-hub-server.mjs` 4639.2 KiB，`dist/ai-hub-0.2.0.zip` 1137.0 KiB）。
- 命令：`node --import tsx --test tests/unit/r24-aistudio-speech-member.test.ts tests/integration/r24-aistudio-speech-member-stdio.test.ts tests/ui/r24-aistudio-speech-member-panel.test.ts tests/unit/v21-aistudio-speech.test.ts tests/integration/v21-aistudio-speech-flow.test.ts tests/ui/v21-aistudio-speech-panel.test.ts tests/unit/r04-aistudio-feasibility.test.ts tests/integration/r04-aistudio-feasibility-stdio.test.ts tests/ui/r04-aistudio-feasibility-panel.test.ts tests/unit/r20-aistudio-member-connector.test.ts tests/integration/r20-aistudio-member-connector-stdio.test.ts tests/ui/r20-aistudio-member-connector-panel.test.ts`
- 结果：**28/28 PASS**（12 suites，0 fail，0 skipped，耗时 6.88s）：
  - `tests/unit/r24-aistudio-speech-member.test.ts`：**5/5 PASS**（生产 R04/R20 阻塞与禁用回环桥/付费 API；`single_narrator`/`multi_speaker` 台词保序与语气映射；隔离 Windows Named Pipe IPC 下 WAV/MP3/OGG 真实容器校验、时长、SHA-256 与拒绝伪造人工试听；失败/取消/换号不覆盖旧成品与原台词；R06 `outcome_unknown` 只查原任务不重投）。
  - `tests/integration/r24-aistudio-speech-member-stdio.test.ts`：**1/1 PASS**（真实独立打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP：`hub_open` 与 `hub_handoff(speech_member_status)` 诚实报告 `r04_blocked` 与 `NOT_RUN`，`speech_preview` 保留 `readingStyle`，`.strict()` 拒绝 `forceHumanAudited`）。
  - `tests/ui/r24-aistudio-speech-member-panel.test.ts`：**1/1 PASS**（Playwright 无头 Chromium SEP-1865 隔离桥接 iframe：R04 阻塞卡片、独立 `文件有效性` 与 `人工试听：NOT_RUN` 徽章、逐角色语气输入、保序预览与 375px 零横向溢出）。
  - 回归套件（V21 语音 9/9、R04 可行性 6/6、R20 会员连接 6/6）：**21/21 PASS**。

### (b) 本机只读 / 严格包校验（PASS）

- `npm run validate:plugin`：
  - `[validate] PASS (plugin directory): errors=0, warnings=0, notes=0`
  - `[validate] PASS (plugin zip): errors=0, warnings=0, notes=0`
  - `[validate] PASS (package manifest SHA-256): files=7, zipSha256=255f07772b4a2807...`
- 敏感信息扫描（`detectSensitivePatterns`）：所有新增与修改文件扫描 **0 hits**。

### (c) 真实在线 / 真实桌面 / 人工主观试听（`NOT_RUN` / `BLOCKED`）

- 真实在线 `aistudio.google.com/generate-speech` 会员网页配音生成、扣量与文件下载实测：**`NOT_RUN`（BLOCKED by R04）**。
- 人工主观试听自然度（`humanListeningEvaluation.naturalness`）：**`NOT_RUN`**。
- 人工主观试听角色区分度（`humanListeningEvaluation.speakerDistinction`）：**`NOT_RUN`**。
- 真实 Antigravity 桌面端侧栏音频播放/另存与 5 用户试用：**`NOT_RUN`**。
