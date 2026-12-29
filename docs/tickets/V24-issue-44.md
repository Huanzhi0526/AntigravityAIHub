# V24 (#44) 验收报告 — 核实音乐、视频、实时与开发实验的可用入口

- **工单**：GitHub Issue #44（Parent #20 · AI Hub 0.2）
- **分支 / 基线**：`feat/v02-44`（base `eecad49`）
- **消费与隐私边界**：零真实外部 API 调用、零付费消费、零设备采集、零部署/发布、零敏感信息（无个人路径、邮箱、凭据、Token 或真实余额）。`src/storage/migrations.ts` 保持 schema v5 未改动；`HANDOFF.md` 由集成负责人合并时统一更新。

## 交付内容概览

1. **后端模块**（`src/adapters/aistudio/media-experiments.ts`，由 `src/adapters/aistudio/index.ts` 导出）：
   - 幂等 SQLite 表 `aistudio_experiment_records`（`ensureAiStudioExperimentsSchema`，严格按 `project_id` 隔离）。
   - **5 入口完整可用性矩阵** `evaluateAiStudioExperimentalMatrix`：`lyria_music`、`aistudio_video_gen_understand`（明确与 Flow Veo / Flow 积分隔离）、`aistudio_live`（麦克风/摄像头/屏幕共享默认 `denied`）、`aistudio_build`（部署/发布默认 `blocked`）、`aistudio_agents`（外部发布/付费 API 默认 `blocked`）。
   - 逐项显式记录 `accountCondition`、`devicePermissions`、`billingBoundary`（区分 `ai_studio_web_membership` / `developer_paid_api` / `flow_credits`）、`inputs`、`outputs`、`manualAvailability`、`agentAvailability`、`blockedReason`、`handoffPath`、`retestCondition` 与 `linkOnlyIsDirectVerified: false`。
   - **硬性安全门禁** `assertNoUnsafeExperimentFlags`：拒绝未经授权自动开启麦克风/摄像头/屏幕共享、拒绝回退开发者付费 API（`paidApiFallbackCount: 0`）、拒绝自动部署或发布、拒绝将单纯官方链接视为直连验收。
   - **媒体与结果校验**：WAV/MP3 音频真实魔数与结构校验（`inspectExperimentAudioBytes`）；MP4/WebM 视频复用 `inspectFlowVideoBytes` 容器完整性校验；结构化视频分析 JSON 导入（保留 `timestampStatus: "verified" | "unknown"`）；人工网页接手结果显式标注 `executionOrigin: "web_handoff"` 与 `playableVerified: false`；持久化仅保存文件名基名，避免本机绝对路径泄露。
2. **MCP 与快照契约**（`src/shared/types.ts`、`src/server/snapshot.ts`、`src/server/mcp-server.ts`，均为增量 `// V24 (#44)` 标注）：
   - `hub_handoff`（`.strict()` 向后兼容）新增 `experiment_matrix`、`experiment_prepare`、`experiment_import_result`、`experiment_list_records`。
   - `HubSnapshot.aistudioExperiments` 暴露精简 5 入口矩阵、近期记录与安全门禁摘要。
3. **侧栏面板 UI**（新模块 `src/panel/views/aistudio-experiments.ts`，`src/panel/views/aistudio.ts` 仅增加 `music` / `video` / `experiments` 最小分支）：
   - 全部交互按钮使用 `type="button"` 与 `data-action="..."`，具备稳定 `data-patch-key` 槽位。
   - 显式展示默认安全门禁横幅、三路计费边界区分（AI Studio 网页会员 / 开发者付费 API / Flow 独立积分池，明确标注 AI Studio 视频与 Flow Veo 隔离）、5 入口矩阵卡片、草稿与任务引用表单、结果回导校验（报错时保留用户输入）与 375px 零横向溢出。

## 验证证据分层

### (a) 自动化 / 受控模拟验证（PASS）
- `tests/unit/v24-aistudio-media-experiments.test.ts`：**4/4 PASS**（5 入口矩阵与计费/设备/部署门禁、安全开关拒绝与 URL 净化、WAV/MP3 魔数校验与损坏/伪装拦截、草稿/媒体/视频分析/网页接手持久化及跨项目隔离）。
- `tests/integration/v24-aistudio-media-flow.test.ts`：**1/1 PASS**（真实独立打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP 全流程：`hub_open`、`experiment_matrix`、`experiment_prepare`、`experiment_import_result`[WAV + 结构化视频分析]、不安全开关拒绝、`.strict()` 拒绝未知字段、`experiment_list_records`）。
- `tests/ui/v24-aistudio-experiments-panel.test.ts`：**1/1 PASS**（无头 Chromium SEP-1865 隔离桥接 iframe：`music` / `video` / `experiments` 三视图、安全门禁与三路计费隔离展示、草稿关联 `jobId`、非法 JSON 报错保留输入、有效结构化分析导入展示、375px 视口零横向溢出）。
- V04 / V18 回归测试：**13/13 PASS**（`v04-capability-search` 5/5、`v04-capability-search-stdio` 1/1、`v04-capability-search-panel` 1/1、`v18-aistudio-session-handoff` 4/4、`v18-aistudio-handoff-stdio` 1/1、`v18-aistudio-handoff-panel` 1/1）。

### (b) 本机只读 / 宿主严格校验（PASS）
- `npm run typecheck`：PASS（exit 0）。
- `npm run build`：PASS（exit 0，`build/plugin/`、`dist/ai-hub-0.1.0.zip`、`dist/ai-hub-0.1.0.manifest.json`）。
- `npm run validate:plugin`：PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，SHA-256 清单核对通过）。

### (c) 真实桌面交互 / 5 用户试用 / 真实在线平台（NOT_RUN）
- 桌面端真实 Antigravity 宿主窗口冷启动/重开交互验收：`NOT_RUN`
- 5 用户试用验证：`NOT_RUN`
- 真实在线 `aistudio.google.com` Lyria 地区权限、视频生成与理解、Live 浏览器设备权限、Build 部署与 Agents 外发实测：`NOT_RUN`（本票不授予任何真实消费、设备采集或发布权限）。
