# R21 (#69) 验收报告 — 0.3 · Gemini 连续对话

- **工单**：GitHub Issue #69（Parent #48 · AI Hub 0.3，关联用户故事 43–45）
- **分支 / 基线**：`feat/r21-69`（基于 `main`，已合入 R04 #52、R06 #54、R20 #68）
- **日期**：2026-12-30
- **生产门禁裁决**：**`productionUnlocked: false`** · **`r04Verdict: "blocked"`** · **`r20State: "r04_blocked"`** · **`paidApiFallbackCount: 0`** · **`loopbackBridgeFallbackCount: 0`**
- **消费与隐私边界**：零真实登录、零真实文件上传、零 AI Studio 在线提交、零开发者付费 API 调用、零主配置修改、零敏感信息（无个人路径、邮箱、凭据、Token、Cookie 或真实余额）。`src/storage/migrations.ts` 未改动；`HANDOFF.md` 由项目集成负责人合并时统一更新。

## 一、核心实现与架构边界

1. **新增 R21 会员通道连续对话执行层**（[`src/adapters/aistudio/chat-member-channel.ts`](../../src/adapters/aistudio/chat-member-channel.ts)）
   - 基于 `GeminiChatEngine` + R20 `AiStudioMemberConnector` + R06 `SubmissionGuardLedger` 构建；使用幂等建表 `aistudio_chat_member_session_bindings` 与 `aistudio_chat_member_turns`（零修改 `src/storage/migrations.ts`）。
   - **默认生产严格阻塞（Fail-Closed）**：每次执行前调用 `memberConnector.assertReadyForToolExecution({ projectId, toolId: "chat", ... })`；在 R04 阻塞期间立即返回 `ok: false, blockedByGate: true, sentToRemote: false, externalUploadCount: 0, paidApiFallbackCount: 0, loopbackBridgeFallbackCount: 0`，严禁虚假发送、严禁回退开发者付费 API 或 `127.0.0.1` 回环测试桥。
   - **硬拦截禁用通道**：`executionChannel` 若为 `loopback_http_bridge`、`developer_api`、`local_mock_chromium`、`manual_copy_paste`、`manual_web_handoff` 或 `test_double`，立即拒绝且零外部发送。
   - **双阶段复查与分块附件传输（隔离 Named Pipe / Unix Socket IPC）**：
     - 仅允许显式选择的**图像与文档**附件（复用 `inspectLocalAttachments` + MIME 白名单检查，拒绝可执行文件、密钥、越界路径）。
     - **Gate 1（`pre_upload`）**：在发送任何附件字节前重新查询 `session_observe`，复查授权、账号、模型与会员免费计费模式（失败则零字节上传、零提交）。
     - **分块 SHA-256 传输**：通过 `encodeAttachmentChunks` + `attachment_chunk` 帧经每用户隔离本机 IPC 发送并校验逐块与全量 SHA-256。
     - **Gate 2（`pre_submit`）**：上传完成后、正式提交前再次查询 `session_observe`，捕获上传与提交之间发生的**切号、模型漂移、付费项目/API Key 出现、计费未知或会话过期**（任一失败则零 `chat_turn_send` 提交）。
   - **严格本轮增量检测（防旧历史回读）**：要求 `remoteSessionRef` 精确匹配、`turnSeq > priorTurnSeq`、`isNewTurnDelta !== false`、且 `remoteMessageRef` 非空且未在历史轮次中出现；检测到旧回复时累加 `staleReplyRejectedCount`，绝不写入会话历史，保持 `outcome_unknown` 等待回查。
   - **停止、重开、失联与 R06 防重**：
     - `stopMemberChatTurn`：向远端发 `chat_turn_stop`（如可用），记录 `stopped`、`possibleConsumption: true`、`consumptionCheckRequired: true` 与 `partialReplyText`，并联动 R06 账本写入 `pending_settlement`（停止不代表退款或安全重投）。
     - `reconcileMemberChatTurn`：失联/重开后按绑定 `remoteSessionRef` 只读回查 `chat_turn_reconcile`；`completed` 时做增量校验并幂等落库（`duplicateResendBlocked: true`），`unsubmitted` 且 `confirmedUnsubmitted: true` 时才放行安全重试（并复用原 `turnId`，避免 `(chat_session_id, request_key)` 唯一约束冲突）。
     - `recoverUnsettledMemberChatTurns`：启动时将滞留的 `submitting` / `pre_submit_verified` 转为 `outcome_unknown`（禁止自动重发）。
   - **复制、保存与单条回答选择性交接**：复用 `GeminiChatEngine` 实现 `copyReply`、`saveReply` 与 `shareReplyWithAgent`（强制断言 `items.length === 1` 与 `grantsNewSpendAuth === false` / `0`，排除其余轮次）。
2. **协议与双入口同源接线**
   - [`src/adapters/aistudio/native-messaging-protocol.ts`](../../src/adapters/aistudio/native-messaging-protocol.ts)：最小增补 `chat_turn_send` / `chat_turn_result` / `chat_turn_stop` / `chat_turn_stop_result` / `chat_turn_reconcile` / `chat_turn_reconcile_result` 消息类型。
   - [`src/adapters/aistudio/gemini-chat.ts`](../../src/adapters/aistudio/gemini-chat.ts)：新增 `recordVerifiedMemberTurnPair` 辅助方法以幂等写入已核验的会员通道对话轮次。
   - [`src/shared/types.ts`](../../src/shared/types.ts)：新增 R21 类型定义并在 `AiStudioChatSessionDetail` 与 `HubSnapshot` 挂载向后兼容的可选字段。
   - [`src/adapters/aistudio/index.ts`](../../src/adapters/aistudio/index.ts)：导出 `chat-member-channel.ts`。
   - [`src/server/snapshot.ts`](../../src/server/snapshot.ts) 与 [`src/server/mcp-server.ts`](../../src/server/mcp-server.ts)：保持全部 9 个既有 `chat_*` 动作向后兼容，向 `hub_handoff` 与 `hub_app_aistudio_chat` 统一新增 `chat_member_status`、`chat_member_send_turn`、`chat_member_stop_turn`、`chat_member_reconcile_turn`（`.strict()` 严格校验）。
3. **右栏对话视图最小挂接（未改动其余 8 项工具视图与顶层目录）**
   - 新增 [`src/panel/views/aistudio-chat-controls.ts`](../../src/panel/views/aistudio-chat-controls.ts)（零 `node:*` 依赖），在 `chat` 视图展示诚实的 R04/R20 阻塞徽章、`pre_upload` / `pre_submit` 双阶段门禁指示器、`付费 API 回退：0 · 回环桥回退：0`、门禁复查按钮及轮次级停止/回查控件（375px 窄栏零横向溢出）。
   - 最小修改 [`src/panel/views/aistudio.ts`](../../src/panel/views/aistudio.ts) 与 [`src/panel/main.ts`](../../src/panel/main.ts)。

## 二、改动文件清单

- 新增：
  - `src/adapters/aistudio/chat-member-channel.ts`
  - `src/panel/views/aistudio-chat-controls.ts`
  - `tests/unit/r21-gemini-continuous-chat.test.ts`
  - `tests/integration/r21-gemini-continuous-chat-stdio.test.ts`
  - `tests/ui/r21-gemini-continuous-chat-panel.test.ts`
  - `docs/tickets/R21-issue-69.md`
- 修改：
  - `src/adapters/aistudio/native-messaging-protocol.ts`
  - `src/adapters/aistudio/gemini-chat.ts`
  - `src/adapters/aistudio/index.ts`
  - `src/shared/types.ts`
  - `src/server/snapshot.ts`
  - `src/server/mcp-server.ts`
  - `src/panel/views/aistudio.ts`
  - `src/panel/main.ts`

## 三、分层验证证据

### (a) 自动化 / 离线受控 / 隔离 IPC 验证（全部 PASS）

- **R21 新增测试（重建后复验）**：**6/6 PASS**（0 fail）
  - `tests/unit/r21-gemini-continuous-chat.test.ts`：**4/4 PASS**（生产默认 R04/R20 阻塞与禁用通道拒绝；真实 Named Pipe IPC 两轮连续对话 + 图像与文档分块 SHA-256 附件 + 第二轮引用第一轮 + 拒绝旧历史回答回读；`pre_upload` 拦截零上传及上传与提交之间切号/付费项目/模型漂移拦截零提交；停止标注可能消耗与 R06 `pending_settlement` + 重开恢复 + `remoteSessionRef` 回查防重与确认未提交后安全重试；复制/保存/单条回答交接 `grantsNewSpendAuth=0`）。
  - `tests/integration/r21-gemini-continuous-chat-stdio.test.ts`：**1/1 PASS**（真实独立打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP：Agent 与右栏对 `chat_member_status` 与 `chat_member_send_turn` 生产阻塞完全一致、拒绝禁用通道、`.strict()` 拒绝 `bypassR04Gate`、双轮连续会话及单条回答受限共享不含第 1 轮且 `grantsNewSpendAuth=false`）。
  - `tests/ui/r21-gemini-continuous-chat-panel.test.ts`：**1/1 PASS**（Playwright 无头 Chromium SEP-1865 隔离桥接 iframe：诚实 R04/R20 阻塞徽章、`pre_upload`/`pre_submit` 双阶段门禁、刷新门禁按钮实调 stdio MCP、R01 阻塞提示保留、所有按钮均为 `type="button"`、375px 与 860px 零横向溢出）。
- **回归测试（V19、R04、R20）**：**18/18 PASS**（修复重试 `turnId` 复用前已全量通过，该修复仅作用于 `chat-member-channel.ts` 新增的 `reusableTurnId` 分支，不影响 V19/R04/R20 路径）
  - `tests/unit/v19-gemini-multiturn-chat.test.ts`：**4/4 PASS**
  - `tests/integration/v19-gemini-chat-stdio.test.ts`：**1/1 PASS**
  - `tests/ui/v19-gemini-chat-panel.test.ts`：**1/1 PASS**
  - `tests/unit/r04-aistudio-feasibility.test.ts`：**4/4 PASS**
  - `tests/integration/r04-aistudio-feasibility-stdio.test.ts`：**1/1 PASS**
  - `tests/ui/r04-aistudio-feasibility-panel.test.ts`：**1/1 PASS**
  - `tests/unit/r20-aistudio-member-connector.test.ts`：**4/4 PASS**
  - `tests/integration/r20-aistudio-member-connector-stdio.test.ts`：**1/1 PASS**
  - `tests/ui/r20-aistudio-member-connector-panel.test.ts`：**1/1 PASS**
- 合计：**24/24 PASS**（0 fail，0 skip）。

### (b) 本机只读 / 类型检查 / 打包构建与宿主严格校验（PASS）

- `npm run typecheck`：PASS（0 错误）。
- `npm run build`：PASS（`build/plugin/panel.html` 839.4 KiB，`build/plugin/bin/ai-hub-server.mjs` 4723.6 KiB，`dist/ai-hub-0.2.0.zip` 1151.5 KiB，7 文件，`sha256=4aa3d2b51886fa97...`）。
- `npm run validate:plugin`：PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，7 文件清单 SHA-256 核验通过）。
- 敏感信息扫描（`detectSensitivePatterns`）：全部新增与修改文件及本报告扫描 **0 hits**。

### (c) 真实在线 / 真实桌面 / 5 用户试用（`NOT_RUN` / `BLOCKED`）

- 真实在线 `aistudio.google.com` 会员网页两轮连续对话、模型与 `systemInstruction` 实效、图像与文档真实上传及增量回读实测：**`NOT_RUN`（BLOCKED by R04/R20）**。
- 真实在线停止生成扣量核验与关栏重开恢复实测：**`NOT_RUN`（BLOCKED by R04/R20）**。
- Chrome Web Store 分发与 Native Messaging Host 真实注册表安装实测：**`NOT_RUN`（BLOCKED）**。
- 真实 Antigravity 桌面端冷启动/重开交互与 5 用户试用：**`NOT_RUN`**。

## 四、供 R31 (#79) 与后续工单复用的导出接口

- `src/adapters/aistudio/chat-member-channel.ts`（经 `src/adapters/aistudio/index.ts` 重导出）：
  - `GeminiChatMemberChannel`：`getMemberChatStatus`、`listMemberTurns`、`executeMemberChatTurn`、`stopMemberChatTurn`、`reconcileMemberChatTurn`、`copyReply`、`saveReply`、`shareReplyWithAgent`、`setIpcClient`
  - `ensureGeminiChatMemberSchema`、`recoverUnsettledMemberChatTurns`、`R21_TICKET_ID`
- MCP 公开入口（右栏与 Agent 同源）：
  - `hub_handoff`（Agent）与 `hub_app_aistudio_chat`（右栏）：`action: "chat_member_status" | "chat_member_send_turn" | "chat_member_stop_turn" | "chat_member_reconcile_turn"`
  - `HubSnapshot.aistudioMemberChatStatus`
