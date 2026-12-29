# V19（#39）验收报告：在 Gemini 会话里分析附件并连续追问

- **工单**：GitHub Issue #39（归属总规格 #20，前置 #38）
- **分支 / 基线**：`feat/v02-39`（基于 `main` `ff29572`）
- **验收边界声明**：本票未授予真实消费权限；未修改 `%USERPROFILE%\.gemini\config\plugins` 或 `config.json`；未调用真实线上 `aistudio.google.com` 或开发者付费 API（`paidApiFallbackCount === 0`）；未修改 `src/storage/migrations.ts`（核心 Schema 保持 v5）。

## 1. 实现摘要

1. **多轮 Gemini 会话引擎（`src/adapters/aistudio/gemini-chat.ts`）**：
   - 在 `aistudio-state.sqlite` 内幂等创建 `aistudio_chat_sessions` 与 `aistudio_chat_turns` 表（`ensureGeminiChatSchema`），未改动 `src/storage/migrations.ts`。
   - 定义 `GEMINI_CHAT_MODEL_SPECS`（`gemini-2.5-pro` / `gemini-2.5-flash`），显式约束允许文件扩展名/MIME 类型、单轮附件数量上限、单文件体积与上下文 token 上限；复用 `inspectLocalAttachments` 拦截 `.env`、密钥、Cookie、路径穿越、远程 URL、敏感符号链接及不支持的可执行/二进制文件。
   - **发送前透明预检（`previewTurn`）**：明确列出目标账号别名、模型、系统指令、仅显式添加的授权附件清单（含 SHA-256）、执行渠道（`direct_controlled` / `web_handoff` / `local_draft`）、历史上下文轮次与预计 tokens、本机计数变化（`current -> projected`）及 `paidApiFallbackCount: 0`；绝不读取或发送未选择文件或其他会话消息。
   - **三渠道诚实分离**：生产默认不挂载直连驱动，未接入受控桥接时拒绝伪造直连（`AUTO_RUN_UNAVAILABLE`）并默认诚实落入 `web_handoff` / `local_draft`；测试可注入受控本地响应器（`setControlledResponder`）分别核验：
     - `direct_sidebar_chat`（受控侧栏对话）
     - `web_handoff_import`（网页接手导入）
     - `local_draft`（本地草稿）
   - **多轮连续性、防重与断线恢复**：按 `chat_session_id` + `turn_index` 严格持久化轮次，`request_key` 幂等防重；受控发送前落盘 `submitting`，进程重启/库重开时自动转为 `reconciling` 并阻止盲目重复提交。
   - **模型/账号变更保护**：已有轮次的会话变更账号抛出 `ACCOUNT_MISMATCH`、变更模型抛出 `CONTEXT_PROTECTION_REQUIRED`，保护原会话完整不变；仅在显式 `forkSession: true` 或调用 `chat_fork_session` 时创建干净分支会话（记录 `parentSessionId` 与 `forkedAtTurnCount`）。
   - **回答复制、保存与 V08 受限共享**：支持单条 assistant 回答原子 `.part` 写入 `.md`/`.txt`（含 SHA-256），并复用 `createAgentShare`（V08）创建仅包含该单条回答的 `shareRef`（排除其余轮次与会话，且严格保持仅 `panel` 可发起共享的信任边界）。
2. **公开与面板接口（`src/server/snapshot.ts`, `src/server/mcp-server.ts`, `src/shared/types.ts`, `src/shared/errors.ts`）**：
   - 保持 `hub_handoff` `.strict()` 向后兼容，新增 9 项会话动作：`chat_create_session`、`chat_list_sessions`、`chat_get_session`、`chat_preview_turn`、`chat_send_turn`、`chat_import_reply`、`chat_save_reply`、`chat_share_reply`、`chat_fork_session`。
   - 新增面板专用 `hub_app_aistudio_chat`（`visibility: ["app"]`），`HubSnapshot` 新增紧凑 `aistudioChatSessions` 摘要列表。
   - 新增错误码 `CONTEXT_PROTECTION_REQUIRED`。
3. **AI Studio `chat` 工具视图（`src/panel/views/aistudio.ts`, `src/panel/main.ts`, `src/panel/types.ts`, `src/panel/state.ts`, `src/panel/styles.css`）**：
   - 仅升级 `selectedAiStudioToolId === "chat"` 的详情视图（其余 8 个 AI Studio 工具视图保持零改动）。
   - 提供会话切换与新建、模型/渠道选择、可折叠系统指令、授权附件输入框、发送前透明确认条、多轮消息流（含来源徽章 `侧栏对话` / `网页接手导入` / `本地草稿`、网页回答导入、待对账提示）、每条回答的 `"复制"` / `"保存回答"` / `"仅将此回答交给 Agent"`（全部 `type="button"`），以及模型/账号变更时的上下文保护警告与 `"新建分支会话"` 按钮。
   - 所有动态区块显式补充 `data-patch-key`，避免 `patchDom` 增量更新时节点位移重复。

## 2. 验证结果分类

### (a) 自动化 / 模拟 / 受控验证（PASS）

- `tests/unit/v19-gemini-multiturn-chat.test.ts`：**4 / 4 PASS**（模型附件白名单/敏感拦截/上下文超限；受控侧栏对话 / 网页接手导入 / 本地草稿各自 2 轮依赖连续性与跨会话零泄漏；`requestKey` 幂等防重与重启 `submitting -> reconciling` 恢复；模型/账号变更保护、干净分支、原子保存 SHA-256、V08 单条回答受限共享与 Agent 越权拦截）。
- `tests/integration/v19-gemini-chat-stdio.test.ts`：**1 / 1 PASS**（打包后 `build/plugin/bin/ai-hub-server.mjs` stdio 全链路：预检透明、2 轮网页接手、幂等重放、模型变更拦截与分支、`aistudioChatSessions` 快照摘要、原子保存磁盘 SHA-256、Agent `chat_share_reply` 拒绝与 `hub_app_aistudio_chat` 单条受限共享）。
- `tests/ui/v19-gemini-chat-panel.test.ts`：**1 / 1 PASS**（无头 Chromium 加载真实 `panel.html` 桥接 stdio 服务：发送前披露条、全部 `type="button"`、网页接手导入与来源徽章、保存/单条受限共享反馈、切换模型触发上下文保护警告与分支、`375px` 与 `860px` 零横向溢出）。
- 受影响回归测试（`v18-aistudio-session-handoff`、`v18-aistudio-handoff-stdio`、`v18-aistudio-handoff-panel`、`v08-selective-agent-handoff`、`v08-agent-share-stdio`、`v08-agent-share-panel`）：**11 / 11 PASS**。
- 合计本次执行：**17 / 17 PASS，0 FAIL**。

### (b) 本机只读 / 严格校验（PASS）

- `npm run typecheck`：退出码 `0`（0 错误）。
- `npm run build`：退出码 `0`（产出 `build/plugin/`、`dist/ai-hub-0.1.0.zip`、`dist/ai-hub-0.1.0.manifest.json`）。
- `npm run validate:plugin`：退出码 `0`（`plugin directory`: errors=0, warnings=0, notes=0；`plugin zip`: errors=0, warnings=0, notes=0；manifest SHA-256 核对通过）。

### (c) 待人工/授权实测（`NOT_RUN`）

- Antigravity 真实桌面窗口内的手动交互验收（冷启动、重开侧栏恢复多轮会话、真机明暗主题与 125%/150% 缩放）：**`NOT_RUN`**。
- 5 位未参与开发者陌生用户试用：**`NOT_RUN`**。
- 真实线上 `aistudio.google.com` 多轮对话、真实附件上传与账号额度扣用实测：**`NOT_RUN`**（需单独预算与用户明确授权）。

## 3. 集成与合并备注

- `src/storage/migrations.ts` 零修改（保持 v5）。
- `src/panel/views/aistudio.ts` 仅替换 `toolId === "chat"` 分支（`renderAiStudioChatView`），不影响 Wave 4B（#40–#44）其余 8 个 AI Studio 工具视图。
- `src/shared/errors.ts`、`src/shared/types.ts`、`src/server/snapshot.ts`、`src/server/mcp-server.ts`、`src/panel/types.ts`、`src/panel/state.ts`、`src/panel/main.ts`、`src/panel/styles.css` 均为严格增量改动并标注 `// V19 (#39)`。
- 提醒：若集成后并行合入其他 Wave 4A 分支，注意 `HubSnapshot`、`AiStudioHandoffAction` 与 `HANDOFF.md` 顶部的增量合并顺序。
