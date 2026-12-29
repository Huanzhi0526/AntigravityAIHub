# V15（#35）验收报告 · 按规格核价并生成 Flow 视频

- **GitHub 工单**：`#35 [V15] 按规格核价并生成 Flow 视频`（父规格：`#20`，用户故事 27、28、30、32、49、51）
- **分支 / 基线**：`feat/v02-35`（基线 `main` / `a2b7aaf`）
- **SQLite Schema 变更**：无（保持 `schemaVersion === 5`，未修改 `src/storage/migrations.ts`；通过既有 `flow_video_items.quote_signature` 持久化规范 `specKey` 并向后兼容解析输入模式与保留远端引用标志）
- **敏感数据审查**：零个人路径、零真实账号/余额、零令牌/凭据、零真实云端调用或消费

## 一、实现摘要

1. **四种视频输入模式与规格兼容矩阵（`src/adapters/flow/constants.ts`、`src/adapters/flow/video-driver.ts`、`src/policy/types.ts`、`src/policy/engine.ts`、`src/server/mcp-server.ts`）**
   - 向后兼容扩展 `PlanStepInput` 与 `PLAN_STEP_INPUT_SCHEMA`（`videoInputMode` / `startFramePath` / `endFramePath` / `referenceAssetPaths` / `quoteSpecFingerprint` / `quoteExpiresAt`）。
   - 支持四种视频输入模式：`text_to_video`（文字生成）、`image_to_video`（图片生视频）、`first_last_frame`（首尾帧过渡）、`reference_assets`（角色/素材参考，1–3 张）。
   - 新增 `4s` 时长支持（允许 `4s` / `5s` / `8s`）及模型兼容性矩阵 `FLOW_VIDEO_MODEL_CAPABILITIES`（例如 `veo-3-fast` 明确拒绝 `reference_assets`，`veo-2` 明确拒绝 `1080p`）。
   - 强化输入文件校验：经授权目录 `realpath` 校验（越权返回 `PATH_FORBIDDEN`）+ 文件扩展名与 PNG/JPEG/WebP 魔数检查（缺失尾帧、非图片文件、伪造扩展名、超过 3 张参考图均返回 `INVALID_INPUT`）。
2. **按规格绑定核价与防复用/变价/换号/过期复核（`src/adapters/flow/video-driver.ts`、`src/policy/engine.ts`、`src/worker/engine.ts`）**
   - 新增规范规格键 `specKey = ${model}|${durationSeconds}s|${resolution}|${aspectRatio}|${videoInputMode}`，写入 `quote_signature` 并在核价/提交两端严格比对。
   - 严禁复用图片报价（含图片 `0` 积分观测）或其他视频规格报价（如 `4s 720p` 指纹不可用于 `8s 1080p`），不匹配或过期一律阻断为 `COST_UNKNOWN`。
   - 提交前复核：报价上浮（即使总预算充足）返回 `BUDGET_BLOCKED` 要求重新核价；绑定账号切换返回 `ACCOUNT_MISMATCH`；报价过期返回 `COST_UNKNOWN`；全程锁定 `--provider flow`，绝不静默切换付费或第三方渠道。
3. **远端长任务持久化跟踪与真实容器核验（`src/adapters/flow/video-ledger.ts`、`src/shared/types.ts`、`src/adapters/flow/video-driver.ts`）**
   - 扩展 `FlowVideoItemView` 可选只读字段：`videoInputMode`、`videoInputModeLabel`、`specKey`、`quoteExpiresAt`、`remoteRefPreserved`。
   - 保留既有 MP4（ISO BMFF `ftyp`/`moov`/非空 `mdat`）与 WebM（EBML `Segment` + 有效媒体子元素）二进制容器可打开性、字节长度与 SHA-256 核验；失败或待对账时严格保留原远端任务引用 `remoteId`。
4. **原生 Flow 标签页 · 视频模式 UI（`src/panel/views/flow.ts`、`src/panel/main.ts`、`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/styles.css`）**
   - 严格保持 `flowMode === "image"` 原有实现不变，仅升级 `flowMode === "video"` 区域。
   - 提供输入方式选择器、按模式切换的已授权文件路径输入框、实时不兼容提示（`data-testid="flow-video-compat-hint"`）、规格参数选择器（模型/时长/分辨率/画幅/计费池）、可选单条积分上界输入。
   - 提供双按钮（均为 `type="button"`）：`按规格核价`（`data-testid="btn-flow-video-estimate"`，调用零消费 `hub_plan` 并展示规格指纹、附件、计费池与报价卡片）与 `生成视频`（`data-testid="btn-flow-video-generate"`，通过 `hub_app_submit_manual` 携带 `planId` 与 `manualSingleRun: true` 提交）。
   - 视频列表容器（`data-testid="flow-video-list"`，保留每行 `data-testid="overview-flow-video-<stepId>"`）展示规格、远端任务编号、阶段徽章、MP4/WebM 容器校验徽章与短 SHA-256、交付位置及失败保留的远端引用。

## 二、验证证据分层

### (a) 自动化 / 模拟 / 受控验证（PASS）

- **新增 V15 单元测试**（`npx tsx --test tests/unit/v15-flow-video-spec-pricing.test.ts`）：**3/3 PASS**
  - 覆盖 4 种输入模式、兼容矩阵、`specKey` 持久化、非图片/伪造 PNG/缺尾帧/越权路径/超 3 张参考图/不支持模型拦截、复用图片或跨规格报价拦截、过期报价、变价（8→13，`BUDGET_BLOCKED` 且 0 生成调用）、换号（`ACCOUNT_MISMATCH` 且 0 生成调用）、MP4/WebM 容器校验。
- **新增 V15 打包服务端 stdio 集成测试**（`npx tsx --test tests/integration/v15-flow-video-stdio.test.ts`）：**1/1 PASS**
  - 基于 `build/plugin/bin/ai-hub-server.mjs` 与隔离伪 CLI 子进程，验证不兼容输入拦截、跨规格指纹复用阻断、变价拦截、以及异步排队远端长任务在 **服务端重启** 后仍保留 `remoteId`、`videoInputMode`、`specKey` 与 `remoteRefPreserved`，对账后零重投完成 MP4 容器校验与交付归档。
- **新增 V15 真实无头 Chromium SEP-1865 UI 测试**（`npx tsx --test tests/ui/v15-flow-video-panel.test.ts`）：**1/1 PASS**
  - 覆盖 4 种输入方式切换、实时不兼容提示、`按规格核价` 调用 `hub_plan`、`生成视频` 调用 `hub_app_submit_manual`、MP4 容器与交付位置渲染、`320px`/`375px`/`860px` 零横向溢出、以及侧栏重开后持久化状态恢复。
- **既有 Flow 视频回归测试**（`npx tsx --test tests/unit/flow-video-generation.test.ts tests/integration/flow-video-stdio.test.ts tests/ui/flow-video-panel-bridge.test.ts`）：**8/8 PASS**（含 6 个单元、1 个 stdio 集成、1 个 Chromium UI 桥接回归）。

### (b) 本机只读 / 严格校验（PASS）

- `npm run typecheck`：PASS（exit 0，零类型错误）
- `npm run build`：PASS（exit 0，`build/plugin/` 与 `dist/ai-hub-0.1.0.zip` 确定性生成）
- `npm run validate:plugin`：PASS（exit 0，目录与 ZIP 均为 `errors=0, warnings=0, notes=0`，SHA-256 清单核对通过）

### (c) 待授权 / 真实环境验证（NOT_RUN）

- **NOT_RUN**：Antigravity 桌面主窗口真实交互验收（未修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`）
- **NOT_RUN**：5 位陌生用户试用测试
- **NOT_RUN**：真实 Google Flow 账号在线登录、真实积分核价与真实视频生成扣费实测（本票不授予真实消费权限）

## 三、合入说明

- 严格遵守 Wave 3 文件边界：未修改 `src/storage/migrations.ts`，未重写 `src/panel/views/flow.ts` 中的图片模式（由 #33 负责）。
- 所有共享文件（`src/shared/types.ts`、`src/policy/types.ts`、`src/policy/engine.ts`、`src/worker/types.ts`、`src/worker/engine.ts`、`src/server/mcp-server.ts`、`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts`、`src/panel/styles.css`）的修改均已以 `// V15 (#35)` 标记为纯增量。
