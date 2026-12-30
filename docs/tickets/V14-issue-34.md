# V14（#34）基于原图编辑、放大和提取素材 — 验收报告

- **工单**：GitHub Issue #34 (`[V14] 基于原图编辑、放大和提取素材`)
- **分支 / 基线**：`feat/v02-34`（基于 `main` / `7c80877`）
- **数据库约束**：未修改 `src/storage/migrations.ts`（核心 Schema 保持 v5）；新表 `flow_image_versions` 在 `src/adapters/flow/image-editor.ts` 中通过 `ensureFlowImageVersionsSchema(db)` 幂等自举。
- **边界守卫**：`src/panel/views/flow.ts` 仅在 `mode === "edit"` 新增图片编辑区块 `renderFlowImageEditSection`，未改动图片生成模式、视频生成模式，且将视频/场景编辑器留给 #36。

## 1. 交付能力摘要

1. **Flow 图片编辑、放大与提取素材引擎**（[`src/adapters/flow/image-editor.ts`](../../src/adapters/flow/image-editor.ts)，导出自 `src/adapters/flow/index.ts` 与 `src/adapters/index.ts`）：
   - 支持 5 类显式编辑操作：`reference_edit`（参考改图）、`inpaint_local`（局部修改）、`upscale`（放大）、`extract_asset`（提取素材）、`svg_edit`（SVG 编辑）。
   - **逐操作能力与限额核验**（`inspectCapability`）：按操作、账号、输入格式、单日次数上限、积分可用性与 Flow 禁用态诚实返回通道（`direct` | `web_handoff` | `blocked`）及原因与下一步。`inpaint_local`（缺乏交互式局部蒙版编辑器）与 `svg_edit`（无直连矢量 API）诚实路由至 `web_handoff`；SVG 执行 `upscale` 明确返回 `blocked`。
   - **严格谱系、原图不可覆盖与防越界**：
     - 维护 `v1 (original)` -> `v2` -> `v3` 衍生链（记录 `versionId`、`versionNumber`、`sourceArtifactId`、`sourceImageId`、`parentVersionId`、`sourceSha256`、`origin`、`relativePath`、`sha256`、`width`、`height` 等）。
     - 写入新文件前与失败后均校验原图存在且 SHA-256 不变，原图永不覆盖。
     - 严格锁定 `--provider flow`（拒绝第三方供应商，抛 `POLICY_CONFLICT`）；额外参考图经 `resolveAndValidateAttachmentFile` 校验，越界/敏感/缺失/软链接逃逸均拦截并抛 `PATH_FORBIDDEN`。
   - **受验网页接手导入**（`importEditedImage`）：核对 `handoffRef`、`sourceArtifactId` 与 `jobId` 任务归属（错挂抛 `HANDOFF_ATTRIBUTION_MISMATCH`），阻止重复回放（`IDEMPOTENCY_CONFLICT`），复用 `inspectFlowImageBytes` 校验 PNG/JPEG/WebP 可解码性并新增 SVG 安全检查（拦截 `<script>`、内联 `on*=`、`javascript:`/`vbscript:`/`data:text/html`、`<foreignObject>`、`<iframe>`/`<object>`/`<embed>`/`<link>`/`<meta http-equiv>` 及外部 URL 引用），显式标记来源 `web_handoff_import`。
2. **共用 Hub 公开接口**（`src/server/snapshot.ts`、`src/server/mcp-server.ts`、`src/shared/types.ts`）：
   - `hub_artifacts` 在保留 `.strict()` 与默认 `action="list"` 向后兼容前提下，扩展 `flow_inspect_image_edit`、`flow_edit_image`、`flow_import_edited_image`、`flow_list_image_versions`。
   - `HubSnapshot` 与 Flow `PlatformStatusSummary` 增暴露精简脱敏的 `flowImageVersions` 列表（无绝对私有路径与凭据）。
3. **Flow 标签页「编辑」模式 UI**（`src/panel/views/flow.ts`、`src/panel/main.ts`、`src/panel/types.ts`、`src/panel/state.ts`）：
   - 在 `mode === "edit"` 新增 `data-testid="flow-image-edit-section"`：原图/版本选择器与 SHA-256/尺寸元信息、5 类操作与实时通道/限额徽章、编辑说明与授权参考图输入、「核验能力与限额」/「执行或准备编辑」/「导入网页编辑结果」按钮（均为 `type="button"`），以及「原图 vs 衍生版本对照列表」（`data-testid="flow-image-lineage-list"`）与「基于此版本继续编辑」按钮。

## 2. 验证证据分级

### (a) 自动化 / 模拟 / 受控验证（PASS）

- `tests/unit/v14-flow-image-edit.test.ts`：**3 / 3 PASS**
  - 覆盖 5 类操作通道核验（`direct` / `web_handoff` / `blocked`）、供应商锁定 `flow`、余额不足/禁用/未授权参考图拦截。
  - 覆盖 `v1 -> v2 (reference_edit) -> v3 (upscale)` 谱系链、单日上限拦截、驱动失败后原图文件与 SHA-256 100% 未变更、未授权参考图 `PATH_FORBIDDEN`、第三方供应商 `POLICY_CONFLICT`。
  - 覆盖网页接手准备、XSS `<script>` / `onload=` / `javascript:` / `<foreignObject>` / 外部 URL SVG 拦截、HTML 错误页与截断 PNG 拦截、任务归属错挂拦截、越界路径拦截、原图自覆盖拦截、合法 SVG 与 PNG 导入并标记 `web_handoff_import`、重复回放拦截及对 SVG 执行 `upscale` 拦截。
- `tests/integration/v14-flow-image-edit-stdio.test.ts`：**1 / 1 PASS**（真实打包 `build/plugin/bin/ai-hub-server.mjs` stdio MCP）
  - 覆盖 `hub_artifacts` 默认 `list` 向后兼容、`flow_inspect_image_edit`、第三方供应商拦截、越界参考图拦截、`svg_edit` 网页接手准备、XSS SVG 与错挂 `jobId` 拦截、安全 SVG 导入、`HubSnapshot.flowImageVersions` 暴露及原图 SHA-256 未变更。
- `tests/ui/v14-flow-image-edit-panel.test.ts`：**1 / 1 PASS**（无头 Chromium + SEP-1865 iframe 桥接）
  - 覆盖 Flow「编辑」模式渲染、原图尺寸与 SHA-256 展示、`inpaint_local` 核验显示「网页接手」、`svg_edit` 准备产生 `v2 待网页导入`、导入安全 SVG 后显示「网页导入」及尺寸、点击「基于此版本继续编辑」切换父版本、原图文件未变更。
- **V13 Flow 图片回归测试**：
  - `tests/unit/v13-flow-image-workflow.test.ts`：**2 / 2 PASS**
  - `tests/integration/v13-flow-image-stdio.test.ts`：**1 / 1 PASS**
  - `tests/ui/v13-flow-image-panel.test.ts`：**1 / 1 PASS**

### (b) 本机只读 / 严格校验（PASS）

- `npm run typecheck`：退出码 0
- `npm run build`：退出码 0（`panel.html` 573.5 KiB，`ai-hub-server.mjs` 3469.5 KiB，`dist/ai-hub-0.1.0.zip` 854.2 KiB）
- `npm run validate:plugin`：退出码 0（插件目录与 ZIP 均 `errors=0, warnings=0, notes=0`，SHA-256 清单核对通过）

### (c) 待实测边界（NOT_RUN）

- **NOT_RUN**：Antigravity 桌面宿主冷启动/重开真实交互验收。
- **NOT_RUN**：5 位陌生用户可用性试用。
- **NOT_RUN**：真实外部 Google Flow 在线账号图片编辑/放大/提取素材与网页接手消费实测（本票不授予真实消费权限）。
