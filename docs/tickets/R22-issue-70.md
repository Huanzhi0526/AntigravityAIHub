# R22 (#70) 验收报告 — 0.3 · AI Studio 生图改图

- **工单**：GitHub Issue #70（Parent #48 · AI Hub 0.3，关联用户故事 46）
- **分支 / 基线**：`feat/r22-70`（基于 `main`，已合入 R04 #52、R06 #54、R20 #68）
- **生产门禁裁决**：**`memberGateState: "r04_blocked"`** · **`productionUnlocked: false`** · **`r04Verdict: "blocked"`** · **`platform: "aistudio"`** · **`channelLocked: "aistudio_web"`** · **`flowCrossChargeCount: 0`**
- **消费与隐私边界**：零真实登录、零文件上传、零 AI Studio 在线提交、零 Flow 混用/扣量、零开发者付费 API 调用、零主配置修改、零敏感信息（无个人路径、邮箱、凭据、Token、Cookie 或真实余额）。`src/storage/migrations.ts` 未改动；`HANDOFF.md` 由项目集成负责人合并时统一更新。

## 一、实现摘要

1. **新增 AI Studio 会员渠道图像引擎**（[`src/adapters/aistudio/image-member-channel.ts`](../../src/adapters/aistudio/image-member-channel.ts)）
   - 使用幂等建表 `ensureAiStudioImageMemberSchema` 创建 `aistudio_image_member_turns` 与 `aistudio_image_model_usage`（零修改 `src/storage/migrations.ts`），并与 V20 共用 `aistudio_image_versions` 表与受管目录 `aistudio-images/<projectId>/`。
   - **R04/R20 生产门禁约束（Fail-Closed）**：每次状态查询、提交及核对均调用 `AiStudioMemberConnector.assertReadyForToolExecution({ projectId, toolId: "image", requiredModel, expectedAccountAlias })`。默认生产模式保持 `r04_blocked`（`productionUnlocked: false`、`canSubmitMemberOnline: false`），零假发送、零回环桥降级、零开发者付费 API 回退。
   - **严格独占渠道与防 Flow 混用**：`assertExclusiveAiStudioImageChannel` 硬性拒绝 `flow`、`gflow`、`flow_image`、`flow_nano_banana`、`developer_api`、`gemini_api`、`api_key`、`loopback_http_bridge` 等跨渠道请求；若远端 IPC 响应声明非 `aistudio_web` 或 `flowCrossChargeCount > 0`，立即拦截并拒绝落盘，确保 `platform: "aistudio"`、`channelLocked: "aistudio_web"`、`flowCrossChargeCount: 0`。
   - **真实原图校验与谱系留版本（`v0 -> v1 -> v2`）**：复用 `inspectFlowImageBytes` 仅作为纯字节魔数/尺寸/CRC/SHA-256 解码器（零调用 Flow CLI、零跨渠道扣量），通过 `flag: "wx"` 原子写盘且严禁覆盖已有原件或历史版本；完整记录 `chainId`、`parentVersionId`、`revisionIndex`、`originalSha256`、`provenance: "aistudio_web"` 与按模型（`nano-banana` / `nano-banana-pro`）独立的用量账本。
   - **失败 / 取消 / 切号全量保留 & R06 `outcome_unknown` 只读核对**：
     - 任一轮改图失败、取消或检测到账号切换（`ACCOUNT_MISMATCH`）时，100% 校验并完整保留全部前序版本与原图 SHA-256。
     - 复用 R06 `SubmissionGuardLedger`（`acquireOrDeduplicateSubmissionInTx`、`recordPreSubmitCommitmentInTx`、`transitionSubmissionLifecycleInTx`、`assertEligibleForUnsubmittedRetry`）：提交前固化记录；遇 IPC 中断或结果不明转为 `outcome_unknown` 并硬性阻断同链/同键盲目重投（抛出 `SUBMISSION_UNKNOWN`）。
     - `reconcileMemberImageTurn` 仅允许按原持久化 `remoteSessionRef` 发送 `image_reconcile`（`reconcileOnly: true`，绝不发送 `image_generate` / `image_edit`），错误引用硬拦截；若远端确认已保存则返回并核验落盘（不覆盖前序版本），若证实明确未提交则解除锁，若仍未知则保持锁定。
2. **协议与双入口同源接线**
   - [`src/adapters/aistudio/native-messaging-protocol.ts`](../../src/adapters/aistudio/native-messaging-protocol.ts)：注册 R22 隔离 IPC 消息类型 `image_generate` / `image_edit` / `image_reconcile` 及其 `*_result`（仍严格禁用 TCP/HTTP 与越权字段）。
   - [`src/shared/types.ts`](../../src/shared/types.ts)：新增 `AiStudioImageMemberTurnState`、`AiStudioImageModelUsageRecord`、`AiStudioImageLineageNode`、`AiStudioImageLineageChain`、`AiStudioImageMemberTurnView`、`AiStudioImageMemberChannelStatus`、`AiStudioImageReconcileResult` 及 `AI_STUDIO_IMAGE_CHANNEL_ISOLATION_BADGE`；向后兼容扩展 `AiStudioOverviewDetail.imageMemberChannel` 与 `AiStudioImageInspectResult.imageMemberChannel`。
   - [`src/adapters/aistudio/index.ts`](../../src/adapters/aistudio/index.ts)：导出 `./image-member-channel.js`。
   - [`src/server/snapshot.ts`](../../src/server/snapshot.ts) 与 [`src/server/mcp-server.ts`](../../src/server/mcp-server.ts)：实例化 `HubService.imageMemberChannel`，在 `hub_status` / `hub_open` 挂载 `aistudio.imageMemberChannel`；在 `hub_handoff`（Agent）与 `hub_app_aistudio_image`（右栏面板）新增严格枚举动作 `image_member_status` 与 `image_reconcile_turn`（`.strict()` 拒绝越权字段），并在文本摘要中同步输出渠道隔离、R04 门禁、模型独立用量与未决核对状态。
3. **右栏面板升级（向后兼容 V20）**
   - [`src/panel/views/aistudio-image.ts`](../../src/panel/views/aistudio-image.ts) 与 [`src/panel/main.ts`](../../src/panel/main.ts)：新增会员渠道状态卡片，展示 **`AI Studio 独立渠道（不混用 Flow）`** 徽章、R04 门禁受阻说明、按模型独立用量、`v0 → v1 → v2` 版本谱系与 `originalSha256`、`outcome_unknown` 专属「按原会话核对（不重投）」按钮；在 R04 受阻且处于 `controlled` 会员在线模式时禁用生成按钮（零假在线提交按钮），完整保留全部既有 V20 `data-testid` 与窄栏换行无溢出布局。

## 二、变更文件清单

- 新增：
  - `src/adapters/aistudio/image-member-channel.ts`
  - `tests/unit/r22-aistudio-image-edit.test.ts`
  - `tests/integration/r22-aistudio-image-edit-stdio.test.ts`
  - `tests/ui/r22-aistudio-image-edit-panel.test.ts`
  - `docs/tickets/R22-issue-70.md`
- 修改：
  - `src/adapters/aistudio/native-messaging-protocol.ts`
  - `src/adapters/aistudio/index.ts`
  - `src/shared/types.ts`
  - `src/server/snapshot.ts`
  - `src/server/mcp-server.ts`
  - `src/panel/views/aistudio-image.ts`
  - `src/panel/main.ts`

## 三、分层验证证据

### (a) 离线 / 受控 / 隔离 IPC 自动化验证（全部 PASS）

| 套件 | 命令 | 结果 |
|---|---|---|
| R22 单元测试 | `node --import tsx --test tests/unit/r22-aistudio-image-edit.test.ts` | PASS（4/4：生产 R04 阻断、拒绝 Flow/付费 API/回环桥、隔离命名管道 IPC 文生图+参考图+`v0→v1→v2`+独立用量+防伪造 Flow 响应、失败/取消/切号保留前序版本+`outcome_unknown` 只读核对防重投） |
| R22 stdio MCP 集成 | `node --import tsx --test tests/integration/r22-aistudio-image-edit-stdio.test.ts` | PASS（1/1：Agent `hub_handoff` 与面板 `hub_app_aistudio_image` 状态/谱系完全一致、R04 门禁如实受阻、拒绝 Flow 混用与越权参数 `.strict()`、零敏感泄露） |
| R22 Playwright UI | `node --import tsx --test tests/ui/r22-aistudio-image-edit-panel.test.ts` | PASS（1/1：独立渠道徽章、R04 受阻提示、受控模式提交按钮禁用无假发送、`v0 → v1 → v2` 谱系与双模型用量、375px 零横向溢出） |
| 回归验证（V20 + R04 + R20） | `node --import tsx --test tests/unit/v20-*.ts tests/integration/v20-*.ts tests/ui/v20-*.ts tests/unit/r04-*.ts tests/integration/r04-*.ts tests/ui/r04-*.ts tests/unit/r20-*.ts tests/integration/r20-*.ts tests/ui/r20-*.ts` | PASS（18/18：V20 6/6、R04 6/6、R20 6/6，全部零回归） |

> 合计自动化验证：**24/24 PASS**（0 失败，0 跳过）。

### (b) 本机只读 / 构建与宿主包校验（PASS）

- `npm run typecheck`：PASS（exit 0，0 错误）。
- `npm run build`：PASS（exit 0，`panel.html` 837.5 KiB，`ai-hub-server.mjs` 4704.0 KiB，`dist/ai-hub-0.2.0.zip` 1148.8 KiB，`sha256=aaf6a6876765cb0a...`）。
- `npm run validate:plugin`：PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，7 文件 SHA-256 核验通过）。
- 敏感信息扫描（`detectSensitivePatterns`）：全部新增与修改文件扫描 **0 hits**。

### (c) 真实在线 / 真实桌面 / 用户试用（`NOT_RUN` / `BLOCKED`）

- 真实在线 AI Studio 会员渠道 `Nano Banana` / `Nano Banana Pro` 生图与连续改图实测：**`NOT_RUN`（BLOCKED by R04 #52）**。
- 真实在线账号切换、计费状态回读、失联对账实测：**`NOT_RUN`（BLOCKED by R04 #52）**。
- 真实 Antigravity 桌面端冷启动/重开交互与 5 位陌生用户试用：**`NOT_RUN`**。
- 本票不授予登录、上传、开机、消费或修改主配置的权限。

## 四、给后续工单的接口说明

- **会员图像引擎**：从 `src/adapters/aistudio/index.ts` 导出 `AiStudioImageMemberChannel`、`ensureAiStudioImageMemberSchema`、`assertExclusiveAiStudioImageChannel`，并通过 `HubService.imageMemberChannel` 统一提供。
- **双入口 MCP 工具**：
  - `hub_status` / `hub_open`：`structuredContent.aistudio.imageMemberChannel`
  - `hub_handoff` / `hub_app_aistudio_image`：`action: "image_member_status" | "image_reconcile_turn"`（支持 `turnId` / `requestKey` / `remoteSessionRef` / `imageVersionId`）
