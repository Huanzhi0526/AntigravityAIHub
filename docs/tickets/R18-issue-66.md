# R18 · Issue #66 验收报告：Flow 视频编辑

- 分支：`feat/r18-66`（基于 `main` / `ea037e8`，已包含 R03 #51、R06 #54、R16 #64）
- 关联规格：Issue #48（用户故事 40）
- 数据库迁移：未修改 `src/storage/migrations.ts`（采用 `ensureFlowVideoEditPipelineSchema` 幂等建表，并复用 R06 `SubmissionGuardLedger`）

## 变更摘要

1. **新增真实 `gflow-cli 0.124.0` Flow 视频编辑/延长/场景流水线模块**（`src/adapters/flow/video-edit-pipeline.ts`）：
   - 与 0.2 V16 基线 `video-scene-editor.ts` 并存不冲突，全部既有 `v16-*` 测试保持 100% 绿灯。
   - 基于 `tests/fixtures/gflow-0.124.0-help-sample.json` 真实契约实现参数构造器，并全部经由 R03 `assertFlowArgsMatchRealContract(argv)` 校验：
     - `buildRealFlowVideoExtendArgv`：`SOURCE` 与 `PROMPTS` 为位置参数，段数使用 `--segments`，硬上限使用 `--max-credits`（严禁虚构 `--provider`、`--source`、`--model`、`--resolution`、`--count`、`--prompt`）；
     - `buildRealFlowVideoEditArgv`：`SOURCE` 与 `PROMPT` 为位置参数，模型仅限 `omni-1.2` / `omni-1.2-flash`，分辨率仅限 `360p` / `720p`，画幅仅限 `9:16` / `16:9`；
     - `buildRealFlowVideoAssembleArgv`（本机零积分拼接）、`buildRealFlowSceneCreateArgv` 与 `buildRealFlowSceneShowArgv`（顶层 `scene` 命令组）。
   - 实现 `assertIndependentVideoEditQuote(...)`：硬性拦截复用原始创建报价（`ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN`）、跨操作报价复用、过期报价、指纹不匹配、超限与未证明单池隔离的限制请求（`CREDIT_POOL_UNVERIFIABLE`）。
   - 实现 `buildVideoEditStepDisclosure(...)`：逐步骤披露 `locality: "local_zero_credit" | "cloud_spend"`、`requiresNetwork`、`uploadsToCloud`、`requiresIndependentQuote`、`disclosureLabel` 与真实 `real0124Argv`。
   - 实现 `FlowVideoEditPipelineEngine`：
     - 不可变原件 `v0` 与版本谱系（`v0 -> ext1 -> edit1 -> frame_first -> export`），原子写入不覆盖原片与历史版本，`verifyLineageIntegrity` 逐个校验磁盘 SHA-256；
     - 本机 0 积分提帧（可解码 PNG）、排镜头顺序、时间线裁剪、可播放 MP4 成片导出（ISO BMFF `ftyp`+`moov`(`mvhd`/`tkhd`)+`mdat`）与 SHA-256 清单 JSON；
     - 联动 R06 `SubmissionGuardLedger`：云端 `video extend` / `video edit` 提交前固化 `unsubmitted`，途中失联/超时进入 `outcome_unknown`，严禁盲目重投；支持 `reconcileUnknownStep` 补下载挂载或确认未提交恢复；
     - 取消、失联、导出失败后调用 `resumeVideoEditPipeline(pipelineId)` 严格从首个未完成步骤续接，已完成视频片段 100% 跳过，**`regeneratedExistingClips === 0`**；
     - 离线/无真实执行通道时如实返回 `ADAPTER_UNAVAILABLE`，绝不伪造云端成功。
2. **双端共享 `HubService` 与 MCP 工具挂载**：
   - `src/shared/types.ts`：新增 R18 类型并挂载 `PlatformStatusSummary.flowVideoEditPipelineSummary`。
   - `src/server/snapshot.ts`：挂载 `HubService.flowVideoEditPipeline`、`HubService.handleFlowVideoEditR18(...)`、`formatFlowVideoEditR18AsText(...)`，并在 `hub_status` 快照与文本摘要中暴露 R18 流水线摘要。
   - `src/server/mcp-server.ts`：新增独立工具 `hub_app_flow_video_edit_r18`（`visibility: ["app"]`）与 `hub_flow_video_edit_r18`（`visibility: ["model", "app"]`），共用同一 `HubService.handleFlowVideoEditR18` 入口（避免与 R15/R17/R19 schema 冲突）。
3. **右栏 Flow「编辑」模式专用卡片**：
   - 新增 `src/panel/views/flow-video-edit-card.ts`，并在 `src/panel/views/flow.ts` 通过 2 行挂点引入；`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts` 仅做最小化状态与动作接线。
   - 全部日常界面可见文本使用自然中文（不含字面量工程标识 `NOT_RUN`），逐步骤显示「本机 0 积分」与「需联网上传 · 消费积分」徽章、版本谱系、时间线镜头、「核查步骤与报价隔离」、「从断点继续（零重生成）」与「取消后续步骤」控件，并支持 375px 零横向溢出。

## 分层验收证据

### (a) 离线 / 受控 / 隔离自动化验证（PASS）

- 新增 R18 单元测试：`node --import tsx --test tests/unit/r18-flow-video-edit.test.ts` → **5/5 PASS**
  - 真实 `gflow-cli 0.124.0` `video extend` / `video edit` / `video assemble` / `scene create` / `scene show` 参数通过 `assertFlowArgsMatchRealContract` 且拦截虚构旧参数；
  - 硬性拦截复用原始创建报价（`ORIGINAL_CREATION_QUOTE_REUSE_FORBIDDEN`）与未证明单池隔离（`CREDIT_POOL_UNVERIFIABLE`）；
  - 不可变 `v0 -> ext1 -> edit1` 谱系、本机 0 积分 PNG 提帧、排镜头/时间线裁剪、可播放 MP4 导出（时长 11s / 720p）与清单 SHA-256 校验；
  - 失联（R06 `outcome_unknown` 禁盲目重投）、取消保留已完成步骤、补下载挂载、导出失败恢复续接，全程 `regeneratedExistingClips === 0`；
  - 无真实云端执行器时诚实返回 `ADAPTER_UNAVAILABLE`，不伪造成功。
- 新增 R18 MCP stdio 集成测试：`node --import tsx --test tests/integration/r18-flow-video-edit-stdio.test.ts` → **2/2 PASS**
  - 打包产物 `build/plugin/bin/ai-hub-server.mjs` stdio 暴露 R18 摘要、逐步骤披露、拦截原始创建报价复用；
  - Agent 与右栏共享同一流水线，导出中断后从断点续接成功且 `skippedCompletedSteps === 2`、`regeneratedExistingClips === 0`。
- 新增 R18 无头 Chrome/Edge SEP-1865 面板测试：`node --import tsx --test tests/ui/r18-flow-video-edit-panel.test.ts` → **1/1 PASS**
  - 验证本机 0 积分 / 云端上传消费徽章、零字面量 `NOT_RUN` 文案、步骤与报价隔离披露按钮、从断点继续导出完成（重生成 0 次）与 375px 零横向溢出。
- 回归测试（R03 / R16 / V16 单元 + stdio）：**20/20 PASS**
- 回归测试（R03 / R16 / V16 面板 UI）：**3/3 PASS**

### (b) 本地类型 / 构建 / 严格打包校验（PASS）

- `npm run typecheck` → exit 0
- `npm run build` → exit 0（`panel.html` 920.2 KiB，`ai-hub-server.mjs` 5301.7 KiB，`dist/ai-hub-0.2.0.zip` sha256 `e809c3a0e78caf09...`）
- `npm run validate:plugin` → PASS（目录、ZIP、manifest SHA-256 均 `errors=0, warnings=0, notes=0`）

### (c) 真实线上 / 桌面 / 陌生用户验证（`NOT_RUN`）

- 真实在线 Google Flow 登录、上传本地原视频、`video extend` / `video edit` 实际扣费与结算回执（本票不授权登录、上传、消费）：`NOT_RUN`
- 真实 Antigravity 桌面宿主右栏加载与交互（未触碰 `%USERPROFILE%\.gemini\config\plugins` 与 `config.json`）：`NOT_RUN`
- 5 位陌生用户首用体验测试：`NOT_RUN`

## 变更文件清单

- `src/shared/types.ts`
- `src/adapters/flow/video-edit-pipeline.ts`（新增）
- `src/adapters/flow/index.ts`
- `src/adapters/index.ts`
- `src/server/snapshot.ts`
- `src/server/mcp-server.ts`
- `src/panel/views/flow-video-edit-card.ts`（新增）
- `src/panel/views/flow.ts`
- `src/panel/types.ts`
- `src/panel/state.ts`
- `src/panel/main.ts`
- `tests/unit/r18-flow-video-edit.test.ts`（新增）
- `tests/integration/r18-flow-video-edit-stdio.test.ts`（新增）
- `tests/ui/r18-flow-video-edit-panel.test.ts`（新增）
- `docs/tickets/R18-issue-66.md`（新增）

## 安全与隐私核验

- 已对全部新增与修改文件执行 `detectSensitivePatterns` 扫描（结果：**0 命中**）。
- 未修改 `src/storage/migrations.ts`；未触碰 `%USERPROFILE%\.gemini\config`、`config.json` 或主仓库目录；未执行 `git push` 或任何真实云端登录/上传/生成/消费。
