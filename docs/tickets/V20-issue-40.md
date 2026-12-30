# V20 (#40) 验收报告：通过 AI Studio 的 Nano Banana 生图和连续改图

- **工单**：GitHub Issue #40（`[V20] 通过 AI Studio 的 Nano Banana 生图和连续改图`）
- **分支 / 基线**：`feat/v02-40`（基于 `6fe2121`）
- **设计约束**：未修改 `src/storage/migrations.ts`（保持 schema v5）与 `HANDOFF.md`（由集成负责人在合入时统一更新）。

## 交付内容

1. **新增后端模块**：[`src/adapters/aistudio/nano-banana-studio.ts`](../../src/adapters/aistudio/nano-banana-studio.ts)（经 [`src/adapters/aistudio/index.ts`](../../src/adapters/aistudio/index.ts) 导出）
   - 幂等建表 `ensureAiStudioImageSchema(db)` 创建 `aistudio_image_versions`（不修改全局迁移）。
   - 支持并披露 `Nano Banana`（最多 4 张参考图）与 `Nano Banana Pro`（最多 8 张参考图）、画幅 `1:1` / `16:9` / `9:16` / `4:3` / `3:4` 与单次 `1–4` 张限制。
   - **严格锁定渠道**为 `ai_studio_web`（`providerLocked: "aistudio_web"`、`flowFallbackCount: 0`、`paidApiFallbackCount: 0`）；请求切换 `flow`、`developer_api` 或 `paid_api` 时直接以 `POLICY_CONFLICT` 拒绝。
   - 复用 `inspectLocalAttachments` 拦截敏感文件（如 `.env`、凭据、目录穿越、URL）与非图片参考输入。
   - 从原图（`v0`）支持连续两次改图（`v0 -> v1 -> v2`），保留完整溯源（`chainId`、`parentVersionId`、`revisionIndex`、`originalSha256`），采用原子临时文件 + `rename` 写入独立唯一文件名，**绝不覆盖原件与历史版本**并在改图前后校验原件 SHA-256。
   - 复用 `inspectFlowImageBytes` 对 PNG/JPEG/WebP 魔数、CRC/zlib 可解码性与尺寸进行真伪核验，拒绝空字节、截断或 HTML 错误页伪装文件；API/快照仅返回脱敏相对路径（`aistudio-images/<projectId>/<fileName>`），不泄露本机用户绝对路径。
   - 诚实区分来源状态：`draft`（本地草稿）、`waiting_web_handoff`（待网页接手）、`generated_controlled`（受控生成已核验）、`imported_web_handoff`（网页接手导入已核验）、`failed`（执行失败，原件与提示词保留）；计费变为 `paid_key_detected` 或未知时阻止自动提交，未接入驱动时绝不伪造“已生成”。
2. **MCP 与快照扩展（增量、向后兼容）**
   - `hub_handoff`（`.strict()`）新增 `image_inspect`、`image_generate`、`image_edit`、`image_import`、`image_list_versions`、`image_select_version`、`image_preview`；新增面板专用工具 `hub_app_aistudio_image`（`visibility: ["app"]`）。
   - `HubSnapshot` 新增可选紧凑字段 `aistudioImageVersions`。
3. **新增专属侧栏视图**：[`src/panel/views/aistudio-image.ts`](../../src/panel/views/aistudio-image.ts)
   - `src/panel/views/aistudio.ts` 仅新增最小 `if (toolId === "image")` 分支。
   - 全部交互按钮使用 `type="button"` + `data-action="..."`（兼容严格沙盒 iframe），关键区域带稳定 `data-patch-key` 槽位。
   - 展示账号、计费状态、`ai_studio_web` 渠道锁定、`Flow 回退：0`、`付费 API 回退：0`、版本来源标签、原图预览 `<img>` 以及 375px 零横向溢出自适应布局。

## 分级验收证据

### (a) 自动化 / 受控 / 模拟验证（PASS）

- `tests/unit/v20-aistudio-nano-banana.test.ts`：**4 / 4 PASS**
  - 幂等建表、模型/画幅/张数/参考图披露与敏感附件拦截（`.env` / 非图片拒绝）。
  - `provider: "flow" | "developer_api" | "paid_api"` 严格以 `POLICY_CONFLICT` 拒绝。
  - `v0 -> v1 -> v2` 连续两次受控改图，链式溯源与磁盘独立文件 SHA-256 校验通过，原件未被覆盖，可切换选用 `v1` 并加载真实预览 Data URL。
  - 计费变更为 `paid_key_detected` 阻止自动提交（转 `waiting_web_handoff`），驱动抛错保留提示词与原件，HTML 伪装图导入被拒，真实 PNG 网页接手导入记为 `imported_web_handoff`。
- `tests/integration/v20-aistudio-nano-banana-flow.test.ts`：**1 / 1 PASS**
  - 隔离离线环境下经真实 `stdio` MCP 服务验证 `image_inspect`、`POLICY_CONFLICT` 渠道锁、无驱动草稿安全降级、假 HTML 拒绝、`v0 -> v1 -> v2` 网页导入、`image_list_versions`、`image_select_version`、`image_preview`、快照 `aistudioImageVersions` 同步与零本机绝对路径泄露。
- `tests/ui/v20-aistudio-image-panel.test.ts`：**1 / 1 PASS**
  - 本机无头 Chromium + SEP-1865 桥接验证进入「生成与编辑图片」、展示账号/渠道/零回退信息、检查型号与限额、导入 `v0` 及连续 `v1`/`v2`、预览真实解码 `<img>`（`naturalWidth > 0`）以及 375px 视口零横向溢出。
- **V18 回归测试**（unit + stdio + panel）：**6 / 6 PASS**（合计 **12 / 12 PASS，0 FAIL**）。

### (b) 本机只读 / 严格打包校验（PASS）

- `npm run typecheck`：退出码 0（无错误）。
- `npm run build`：退出码 0（产物：`build/plugin/panel.html` 654.4 KiB，`ai-hub-server.mjs` 3900.6 KiB，`dist/ai-hub-0.1.0.zip` 951.3 KiB）。
- `npm run validate:plugin`：退出码 0（plugin 目录与 zip 均 `errors=0, warnings=0, notes=0`，SHA-256 清单核对通过）。

### (c) 真实桌面交互 / 5 人试用 / 真实在线云端消费（`NOT_RUN`）

- Antigravity 桌面宿主冷启动、重开及绑定真实工作区后的实时交互验收：**`NOT_RUN`**。
- 5 名用户试用验证：**`NOT_RUN`**。
- 真实在线 `aistudio.google.com` Nano Banana 生图/改图与账号权益扣用实测：**`NOT_RUN`**（本票不授予真实消费权限）。

## 脱敏声明

本报告及所有源码、测试均不包含个人用户名、真实本机路径、邮箱、凭据、Cookie、令牌或真实账户余额。
