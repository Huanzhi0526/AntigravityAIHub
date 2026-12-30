# R25 (#73) 验收报告 — 0.3 · 录音转写与字幕

- **工单**：GitHub Issue #73（Parent #48 · 用户故事 49 · AI Hub 0.3）
- **分支 / 基线**：`feat/r25-73`（base `b0d2a26`）
- **前置依赖**：R06 (#54)、R20 (#68)（均已合入基线）
- **生产门禁裁决**：**`status: "r04_blocked"`** · **`productionUnlocked: false`** · **`paidApiFallbackCount: 0`** · **零上传、零回环桥降级、零开发者 API 回退**
- **隐私与主配置边界**：零真实登录、零文件上传、零 AI Studio 在线提交、零开发者付费 API 调用、零主配置修改、零敏感信息（无个人路径、邮箱、凭据、Token、Cookie 或真实余额）。未修改 `src/storage/migrations.ts`。

## 一、实现摘要

1. **新增 R25 会员通道录音转写与字幕模块**（[`src/adapters/aistudio/audio-member-channel.ts`](../../src/adapters/aistudio/audio-member-channel.ts)）
   - 使用幂等建表 `ensureAudioMemberChannelSchema(db)` 创建 `aistudio_audio_member_runs` 表（零改动 `src/storage/migrations.ts`）。
   - **上传前完整披露与零上传硬门禁（`buildAudioUploadDisclosure`）**：复用路径安全、容器魔数（WAV/MP3/OGG/M4A/FLAC）与真实时长校验，结合 R20 `memberConnector` 核对目标账号、计费状态（`member_web_free_verified` / `paid_project_detected` / `billing_unknown`）与用户显式单文件授权。拒绝授权、待确认、路径越界、伪造音频或计费异常时，`uploadAllowed = false` 且 `uploadCalls = 0`。
   - **R20 门禁与隔离 Native Messaging IPC 执行（`runMemberAudioTranscription`）**：
     - 生产默认严格受 R04/R20 阻断（`status: "r04_blocked"`、`productionUnlocked: false`、`uploadCalls: 0`）。
     - 显式隔离 Native Messaging IPC 协议测试模式下，产出可读转写正文、结构化纪要（`summary` + `keyPoints` + `actionItems`）与带起止时间点的字幕片段。
   - **严格时间点校验与不可辨识标注**：
     - 每个字幕片段和纪要待办事项 `[startMs, endMs]` 均逐条核对真实录音时长 `[0, durationMs]`；越界、倒置、负数、缺失或时长未知一律标记 `"unknown"`（绝不伪造或截断）。
     - 自动识别 `[不可辨识]` / `[听不清]` / `[inaudible]` 等文本标记与显式 `unintelligible: true` 字段，汇总为 `unintelligibleSegments` / `unintelligibleCount`。
   - **保留已有结果与 R06 防重投守卫**：
     - 取消（`cancelled`）、超限（`limit_exceeded`）、换号（`account_switched`）或会话变化（`session_changed`）时 100% 保留已有转写/字幕/纪要结果，并标记对应的 `preservationState`。
     - 提交前写入 R06 `submission_lifecycle_records`（`unsubmitted` → `outcome_unknown` → `saved`）；结果不明时锁定防重投，二次同 `requestKey` 调用返回 `queryOnly: true`、`resubmitted: false`、`uploadCalls: 0`，仅查原 `remoteSessionRef`。
   - **原音时间定位与原子导出**：
     - `resolveAudioSeekPosition(transcript, targetMs)` 核验目标毫秒在 `[0, durationMs]` 内并匹配对应已核验片段。
     - `exportAudioArtifactAtomically` 支持 **SRT**（`HH:MM:SS,mmm --> HH:MM:SS,mmm`）、**WebVTT**（`WEBVTT` 头 + `HH:MM:SS.mmm --> HH:MM:SS.mmm` + `NOTE` 保留未知片段）、**Markdown 纪要（`minutes_md`）**、**Markdown** 与 **JSON**，经 `.part` 临时文件原子重命名、SHA-256 校验与脱敏检查写入。
2. **兼容增强 V22 引擎与双入口同源接线**
   - [`src/adapters/aistudio/audio-transcriber.ts`](../../src/adapters/aistudio/audio-transcriber.ts)：新增并导出 `detectUnintelligibleMarker`、`formatSrtTimestamp`、`formatVttTimestamp`、`extractUnintelligibleSegments`、`buildSrtSubtitleContent`、`buildVttSubtitleContent`、`buildMinutesMarkdownContent`；`saveTranscript` 向后兼容扩展 `srt`、`vtt`、`minutes_md`。
   - [`src/shared/types.ts`](../../src/shared/types.ts)：新增 `AiStudioAudioExportFormat`、`AiStudioAudioActionItemInput/View`、`AiStudioAudioMinutesView`、`AiStudioAudioUnintelligibleItem`、`AiStudioAudioUploadDisclosure`、`AiStudioAudioPreservationState`、`AiStudioAudioSeekResult`、`AiStudioAudioSubtitleExportResult`、`AiStudioAudioMemberRunResult`。
   - [`src/adapters/aistudio/index.ts`](../../src/adapters/aistudio/index.ts)：导出 `./audio-member-channel.js`。
   - [`src/server/snapshot.ts`](../../src/server/snapshot.ts) 与 [`src/server/mcp-server.ts`](../../src/server/mcp-server.ts)：在 `hub_handoff` 与 `hub_app_aistudio_audio`（`.strict()`）同源新增 `audio_upload_disclosure` 与 `audio_member_transcribe` 动作，并将 `audioSaveFormat` 扩展至 `md | json | srt | vtt | minutes_md`。
3. **右栏面板体验更新**（[`src/panel/views/aistudio-audio.ts`](../../src/panel/views/aistudio-audio.ts)、[`src/panel/main.ts`](../../src/panel/main.ts)、[`src/panel/types.ts`](../../src/panel/types.ts)、[`src/panel/state.ts`](../../src/panel/state.ts)、[`src/panel/styles.css`](../../src/panel/styles.css)）
   - 日常界面文案使用自然中文（无字面量 `NOT_RUN`）。
   - 展示诚实的会员网页直连受限提示（无假会员执行按钮）、上传范围与计费披露卡、单文件授权复选框、纪要摘要与待办事项、不可辨识徽章、可点击原音定位时间按钮（同步 `<audio>` 控件与精确 `ms` 定位读数）、结果保留提示以及 SRT / VTT / 纪要 / Markdown / JSON 导出按钮，375px 窄栏零横向溢出。

## 二、改动文件清单

- 新增：
  - `src/adapters/aistudio/audio-member-channel.ts`
  - `tests/unit/r25-aistudio-audio-subtitles.test.ts`
  - `tests/integration/r25-aistudio-audio-subtitles-stdio.test.ts`
  - `tests/ui/r25-aistudio-audio-subtitles-panel.test.ts`
  - `docs/tickets/R25-issue-73.md`
- 修改：
  - `src/shared/types.ts`
  - `src/adapters/aistudio/audio-transcriber.ts`
  - `src/adapters/aistudio/index.ts`
  - `src/server/snapshot.ts`
  - `src/server/mcp-server.ts`
  - `src/panel/types.ts`
  - `src/panel/state.ts`
  - `src/panel/main.ts`
  - `src/panel/views/aistudio-audio.ts`
  - `src/panel/styles.css`

## 三、分层验证证据

### (a) 离线 / 受控 / 隔离 IPC 自动化验证（PASS）

- `tests/unit/r25-aistudio-audio-subtitles.test.ts`：**4/4 PASS**
  - 生产默认严格 `r04_blocked`、`productionUnlocked=false`、`uploadCalls=0`、拒绝 `developer_api` / `loopback_http_bridge`。
  - 上传披露核验单文件范围/SHA-256/真实时长/账号/计费；拒绝授权、路径越界、伪造魔数与付费项目均零上传拦截。
  - 隔离 Named Pipe IPC 完整流程：转写正文、结构化纪要、`[0, durationMs]` 严格核对、不可辨识标注、原音定位校验及 SRT/VTT/纪要原子导出（无 `.part` 残留、SHA-256 一致、脱敏 0 命中）。
  - 取消、超限、换号、会话变化 100% 保留原有转写结果；`outcome_unknown` 受 R06 守卫限制，二次同键仅查原会话不重投。
- `tests/integration/r25-aistudio-audio-subtitles-stdio.test.ts`：**1/1 PASS**（真实独立打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP：双入口一致强制上传披露、拒权零上传、R04 生产门禁、`.strict()` 拒绝 `bypassR04Gate`，以及 SRT/VTT/纪要原子导出与磁盘脱敏核验）。
- `tests/ui/r25-aistudio-audio-subtitles-panel.test.ts`：**1/1 PASS**（Playwright 无头 Chromium SEP-1865 隔离桥接 iframe：自然中文门禁提示且不含 `NOT_RUN`、上传披露零上传属性、不可辨识徽章、点击精准定位 `1250 ms` 更新 `<audio>` 与读数、SRT 导出写入及 375px 零横向溢出）。
- 回归测试（V22 / R04 / R20 全套）：
  - `tests/unit/v22-aistudio-audio.test.ts`：**4/4 PASS**
  - `tests/integration/v22-aistudio-audio-flow.test.ts`：**1/1 PASS**
  - `tests/ui/v22-aistudio-audio-panel.test.ts`：**1/1 PASS**
  - `tests/unit/r04-aistudio-feasibility.test.ts`：**4/4 PASS**
  - `tests/integration/r04-aistudio-feasibility-stdio.test.ts`：**1/1 PASS**
  - `tests/ui/r04-aistudio-feasibility-panel.test.ts`：**1/1 PASS**
  - `tests/unit/r20-aistudio-member-connector.test.ts`：**4/4 PASS**
  - `tests/integration/r20-aistudio-member-connector-stdio.test.ts`：**1/1 PASS**
  - `tests/ui/r20-aistudio-member-connector-panel.test.ts`：**1/1 PASS**
- 合计：**24/24 PASS**（0 fail，0 skipped）。

### (b) 本地构建 / 宿主包严格校验（PASS）

- `npm run typecheck`：PASS（exit 0）。
- `npm run build`：PASS（`build/plugin/panel.html` 852.0 KiB，`build/plugin/bin/ai-hub-server.mjs` 4739.8 KiB，`dist/ai-hub-0.2.0.zip` 1158.1 KiB，7 files）。
- `npm run validate:plugin`：PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，SHA-256 清单核验通过）。
- 敏感信息扫描（`detectSensitivePatterns`）：全部新增/修改文件与本报告扫描 **0 hits**。

### (c) 真实在线 / 真实桌面 / 主观听感与用户试用（`NOT_RUN` / `BLOCKED`）

- 真实在线 `aistudio.google.com/audio` 录音上传、转写、纪要、字幕与扣量核验：**`NOT_RUN`（BLOCKED — 受 R04/R20 门禁与无上传/无消费边界限制）**。
- 真实音频文件端到端播放与主观听感定位核对：**`NOT_RUN`**。
- 真实 Antigravity 桌面端侧栏冷启动/重开交互与 5 用户试用：**`NOT_RUN`**。
