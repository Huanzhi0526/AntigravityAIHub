# R20 (#68) 验收报告 — 0.3 · AI Studio 会员连接

- **工单**：GitHub Issue #68（Parent #48 · AI Hub 0.3，关联用户故事 2–7、42、43）
- **分支 / 基线**：`feat/r20-68`（base `0ff6ab5`）
- **前置依赖**：R01 (#49)、R04 (#52)（均已合入基线）
- **生产门禁裁决**：**`state: "r04_blocked"`** · **`productionUnlocked: false`** · **`r04Verdict: "blocked"`** · **`requiresUserDeployServer: false`** · **`openTcpPort: false`** · **`isolatedFromLoopbackBridge: true`**
- **消费与隐私边界**：零真实登录、零文件上传、零 AI Studio 在线提交、零开发者付费 API 调用、零主配置修改、零敏感信息（无个人路径、邮箱、凭据、Token、Cookie 或真实余额）。`src/storage/migrations.ts` 未改动；`HANDOFF.md` 由项目集成负责人合并时统一更新。

## 核心实现与架构边界

1. **严格遵守 R04 (#52) 生产门禁（Fail-Closed）**：
   - `AiStudioMemberConnector` 在每次生产状态查询、准备、核验、恢复及 `assertReadyForToolExecution` 前均实时调用 `canUnlockR20ProductionGate(feasibility)`。
   - 默认生产状态硬锁定为 `r04_blocked`（`productionUnlocked: false`），绝不解锁在线发送、绝不回退 `127.0.0.1` 回环测试桥（`loopback-http-bridge.ts`）、绝不切换开发者付费 API、绝不要求人工复制粘贴网页结果。
   - 即使在显式隔离协议测试模式（`executionMode: "isolated_protocol_harness"`）下，`productionUnlocked` 仍严格按 R04 裁决保持 `false`，避免离线/协议验证冒充真实在线放行。
2. **零自建服务 Native Messaging + 每用户隔离本机 IPC（与回环测试桥彻底隔离）**：
   - `src/adapters/aistudio/native-messaging-protocol.ts`：
     - 实现 Chrome Native Messaging 标准 32-bit little-endian 长度前缀 UTF-8 JSON 编码与流式分片/粘包解码器（强制 1 MiB Host→Extension 上限）。
     - 严格校验协议信封与禁止越权字段（拒绝 `allowAllUrls`、`readCookies`、`switchToDeveloperApi`、`openTcpPort`、`useLoopbackBridge`、`readOtherTabs` 等）。
     - 严格校验扩展来源 `chrome-extension://<32位a-p固定ID>/` 与页面域名 `https://aistudio.google.com/*`（拒绝 HTTP、子域伪造、跨站域名及内嵌凭据，并标记 `/api-keys`、`/billing`、`/projects` 等风险路径）。
     - 实现分块附件传输（默认 256 KiB 分块、20 MiB 单文件上限、10 个并发上限）与逐块/全量 SHA-256 完整性校验。
     - 基于 `node:net` 实现按当前操作系统用户哈希隔离的真实本机 IPC（Windows Named Pipe `\\.\pipe\ai-hub-aistudio-nm-<userHash>` / POSIX Unix Domain Socket，**零 TCP 端口、零 HTTP 服务**），构造即拒绝 `http://`、`tcp://` 或 `127.0.0.1`。
3. **最小权限扩展规格与受管卸载清单（供 R30 复用）**：
   - `src/adapters/aistudio/extension-manifest-spec.ts`：
     - 生成 Manifest V3 规格：`permissions: ["nativeMessaging"]`、`host_permissions: ["https://aistudio.google.com/*"]`、`content_scripts.matches: ["https://aistudio.google.com/*"]`；硬校验拒绝 `<all_urls>`、`cookies`、`tabs`、`debugger`、`webRequest` 等宽泛/高危权限。
     - 生成标准 Native Messaging Host 清单（`name: "com.antigravity.aihub.aistudio"`、`type: "stdio"`、精确 `allowed_origins`）。
     - 输出完整安装前披露（来源、权限、分发要求、不承诺静默安装、不引导开发者模式）与受管卸载规格（仅清理 `<dataDir>/managed-tools/aistudio/` 与单项 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.antigravity.aihub.aistudio` 键，绝不触碰浏览器主配置或 `config.json`）。
4. **完整会话核验、重开恢复与 Fail-Closed 暂停状态机**：
   - `src/adapters/aistudio/member-connector.ts`：
     - 状态机覆盖 `r04_blocked`、`not_prepared`、`awaiting_login`、`verifying`、`verified_bound`、`paused_account_switched`、`paused_paid_project`、`paused_billing_unknown`、`paused_session_expired`、`paused_escalation_rejected`、`paused_cross_tab_rejected`。
     - 核验顺序：权限扩大 → 域名与专用标签页/会话隔离 → 会话活跃/过期 → 账号切换 → 付费项目/API Key/计费路径 → 正面确认会员免费计费模式（无钥匙图标不等于免费）→ 会话引用与模型完整性。
     - 持久化存储于 `aistudio-state.sqlite` 内幂等建表的 `aistudio_member_connections`（未修改 `src/storage/migrations.ts`），进程/面板重开后按 `remoteSessionRef` + `boundTabId` 做只读复核恢复，绝不盲目重投。
     - 导出供 R21–R29 统一调用的前置守卫 `assertReadyForToolExecution(context)`。

## 改动文件清单

- 新增：`src/adapters/aistudio/native-messaging-protocol.ts`
- 新增：`src/adapters/aistudio/extension-manifest-spec.ts`
- 新增：`src/adapters/aistudio/member-connector.ts`
- 新增：`src/panel/views/aistudio-connection.ts`
- 修改：`src/shared/types.ts`（新增 R20 类型及 `AiStudioOverviewDetail.memberConnection`）
- 修改：`src/adapters/aistudio/store.ts`（新增幂等 `aistudio_member_connections` 表与读写方法）
- 修改：`src/adapters/aistudio/index.ts`（导出 3 个新模块并在 `getOverviewDetail` / `exportDiagnostics` 挂载 `memberConnection`）
- 修改：`src/server/snapshot.ts`（新增 `member_connection_status`、`prepare_member_connection` 动作及文本摘要输出）
- 修改：`src/server/mcp-server.ts`（`hub_handoff` 严格枚举注册 2 个新动作）
- 修改：`src/panel/views/aistudio.ts`（挂接 `renderAiStudioConnectionCard(ai)`）
- 新增测试：
  - `tests/unit/r20-aistudio-member-connector.test.ts`
  - `tests/integration/r20-aistudio-member-connector-stdio.test.ts`
  - `tests/ui/r20-aistudio-member-connector-panel.test.ts`

## 供 R21–R29 与 R30 复用的公共契约

- `AiStudioMemberConnector.assertReadyForToolExecution(context)`：入参 `{ projectId, toolId, requiredModel?, expectedAccountAlias?, requestedUrl?, requestedPermissions?, executionChannel? }`；返回 `{ allowed, state, productionUnlocked, code, reason, blockingReasons, binding }`。
- `buildPreInstallDisclosure()` / `buildManagedUninstallSpec()`：提供 R30 安装前披露与受管范围卸载清单（`scope: "managed_only"`）。
- MCP `hub_status` -> `structuredContent.aistudio.memberConnection`；`hub_handoff` -> `action: "member_connection_status" | "prepare_member_connection"`（`.strict()` 拒绝越权字段）。

## 验证证据分层

### (a) 自动化 / 离线受控 / 隔离 IPC 验证（全部 PASS）
- `tests/unit/r20-aistudio-member-connector.test.ts`：**4/4 PASS**
  - 生产默认严格 `r04_blocked`、`productionUnlocked=false`，硬拒绝 `loopback_http_bridge` / `local_mock_chromium` / `developer_api` / `manual_copy_paste` 及伪造 R04 解锁输入。
  - MV3 最小权限校验、Native Messaging Host 清单与 R30 受管卸载范围校验、扩展来源与域名严格校验。
  - 32-bit LE Native Messaging 分片/粘包编解码、1 MiB 上限、越权字段拦截、分块附件 SHA-256 重组与篡改检测。
  - 真实 `node:net` Windows Named Pipe 往返、SQLite 跨重启 `remoteSessionRef` 只读恢复、6 类 Fail-Closed 暂停状态（越权、跨标签/跨站、会话过期、切号、付费项目/Key、计费未知）。
- `tests/integration/r20-aistudio-member-connector-stdio.test.ts`：**1/1 PASS**（真实独立打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP：`hub_status`、`member_connection_status`、`prepare_member_connection` 严格阻断、`.strict()` 拒绝 `bypassR04Gate`、敏感扫描 0 命中）。
- `tests/ui/r20-aistudio-member-connector-panel.test.ts`：**1/1 PASS**（Playwright 无头 Chromium SEP-1865 隔离桥接 iframe：R04 阻塞徽章、零自建服务/零 TCP 端口属性、权限与卸载披露展开、零假连接/假提交按钮、375px 零横向溢出）。
- AI Studio 回归测试（全部 PASS）：
  - `tests/unit/r04-aistudio-feasibility.test.ts`：**4/4 PASS**
  - `tests/integration/r04-aistudio-feasibility-stdio.test.ts`：**1/1 PASS**
  - `tests/ui/r04-aistudio-feasibility-panel.test.ts`：**1/1 PASS**
  - `tests/unit/aistudio-risk-and-drafts.test.ts`：**6/6 PASS**
  - `tests/unit/v18-aistudio-session-handoff.test.ts`：**4/4 PASS**
  - `tests/integration/v18-aistudio-handoff-stdio.test.ts`：**1/1 PASS**
  - `tests/ui/aistudio-panel.test.ts`：**1/1 PASS**
  - `tests/ui/v18-aistudio-handoff-panel.test.ts`：**1/1 PASS**
  - 合计：**25/25 PASS**（0 fail）。

### (b) 本机只读 / 构建与宿主包校验（PASS）
- `npm run typecheck`：PASS（exit 0）。
- `npm run build`：PASS（exit 0，`build/plugin/panel.html` 788.8 KiB，`build/plugin/bin/ai-hub-server.mjs` 4380.0 KiB，`dist/ai-hub-0.2.0.zip` 1072.9 KiB）。
- `npm run validate:plugin`：PASS（目录与 ZIP 均 `errors=0, warnings=0, notes=0`，7 文件 SHA-256 核验通过）。
- 敏感信息扫描（`detectSensitivePatterns`）：所有新增与修改文件扫描 **0 hits**。

### (c) 真实在线 / 商店分发 / 真实桌面与用户试用（`NOT_RUN` / `BLOCKED`）
- Google 服务条款放行、Chrome Web Store 审核上架、固定扩展 ID 签发与 Windows 本人安装确认实测：**`NOT_RUN`（BLOCKED）**。
- 真实在线 `aistudio.google.com` 登录、会话绑定、计费回读、切号检测、付费项目暂停与重开恢复实测：**`NOT_RUN`（BLOCKED）**。
- 真实 Native Messaging Host 二进制注册表安装与卸载实测（留待 R04 解除阻塞及 R30 专项授权验收）：**`NOT_RUN`**。
- 真实 Antigravity 桌面端冷启动/重开交互与 5 用户试用：**`NOT_RUN`**。
